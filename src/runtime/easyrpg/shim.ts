/**
 * Runs in an RPG Maker 2000/2003 game's page (see route.ts), after the game's
 * start-up data (/play/<id>/__rpgp__/boot.js) and before EasyRPG Player's own
 * script, which it then starts.
 *
 * What it does:
 *  - Starts EasyRPG with a save folder that lives in the app's save store
 *    (save-fs.ts), so each game keeps its own saves and they back up and
 *    restore like MV/MZ saves.
 *  - Shows "Tap to start", which also unlocks sound (iOS needs a tap first).
 *    Every sound EasyRPG makes goes through one shared audio context that the
 *    tap wakes up.
 *  - Sends the app's touch-control buttons and the keyboard to the game.
 *  - Reports errors and missing files to the app, and turns "Quit" into a
 *    return to the library.
 */
import { applySaveChanges, openDB, type SaveChange } from '../../shared/db';
import type { ShimApi } from '../mvmz';
import type { EasyRpgPageConfig } from './route';
import { hideGamepads } from '../gamepads-off';
import { KEYBOARD_KEYS } from '../keys';
import { blockNativeZoom } from '../zoom-guard';
import { createSaveFs, saveFilesFromBoot, SAVE_KEY_PREFIX, type EmFs, type SaveDiff } from './save-fs';

interface Boot {
  gameId: string;
  engine: string;
  title: string;
  /** [area, key, value (JSON-safe), time] */
  saves?: Array<[string, string, unknown, number]>;
}

/** The player's internal Module object, as far as it is used here. */
interface EmModule {
  FS: EmFs;
  arguments: string[];
  onExit?: (code: number) => void;
  initApi?: () => void;
}

type Button = Parameters<ShimApi['press']>[0];

type EasyRpgFactory = (moduleArg: Record<string, unknown>) => Promise<EmModule>;

(() => {
  const w = window as unknown as {
    __RPGP__?: Boot;
    __RPGP_EASYRPG__?: EasyRpgPageConfig;
    __RPGP_API__?: ShimApi;
    createEasyRpgPlayer?: EasyRpgFactory;
    webkitAudioContext?: typeof AudioContext;
  };
  const boot = w.__RPGP__;
  if (!boot || w.__RPGP_API__) return;
  // The app reads controllers and presses the game's buttons (src/app/gamepad.ts).
  hideGamepads(window);
  const gameId = boot.gameId;
  const page = w.__RPGP_EASYRPG__ ?? { args: [] };
  let isStarted = false;

  const toApp = (msg: Record<string, unknown>) => {
    try {
      if (window.parent !== window) window.parent.postMessage({ source: 'rpgp-game', gameId, ...msg }, location.origin);
    } catch {
      // the app page is gone; nothing to tell
    }
  };
  const errorMessage = (e: unknown) => String((e as Error)?.message ?? e);

  // ---- Saves ----
  void openDB().catch((e: unknown) => toApp({ type: 'save-error', message: errorMessage(e) }));
  let mod: EmModule | null = null;
  const saveFs = createSaveFs({
    getFs() {
      if (!mod) throw new Error('The player is not running yet');
      return mod.FS;
    },
    files: saveFilesFromBoot(boot.saves ?? []),
    async store(diff: SaveDiff) {
      const t = Date.now();
      const changes: SaveChange[] = [
        ...diff.changed.map(([rel, data]): SaveChange => ({ area: 'fs', key: SAVE_KEY_PREFIX + rel, entry: { v: data, t } })),
        ...diff.removed.map((rel): SaveChange => ({ area: 'fs', key: SAVE_KEY_PREFIX + rel, entry: null })),
      ];
      try {
        await applySaveChanges(gameId, changes);
      } catch (e) {
        toApp({ type: 'save-error', message: errorMessage(e) });
        throw e;
      }
    },
  });
  const flushSaves = () => saveFs.flush().catch(() => {});
  window.addEventListener('pagehide', () => void flushSaves());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushSaves();
  });

  // ---- Sound: one shared audio context, woken by the first tap ----
  // EasyRPG makes a context to read the sample rate and SDL makes another to
  // play. Handing out the same one means the tap only has to unlock one, and
  // a context made after the tap is already unlocked.
  const RealAudioContext = window.AudioContext ?? w.webkitAudioContext;
  let shared: AudioContext | null = null;
  const sharedContext = (): AudioContext | null => {
    if (!shared && RealAudioContext) {
      try {
        shared = new RealAudioContext();
        // SDL closes its context when sound shuts down; the shared one stays.
        Object.defineProperty(shared, 'close', { configurable: true, value: () => Promise.resolve() });
      } catch {
        return null;
      }
    }
    return shared;
  };
  if (RealAudioContext) {
    const SharedAudioContext = function SharedAudioContext() {
      const ctx = sharedContext();
      if (!ctx) throw new DOMException('Audio is not available', 'NotSupportedError');
      return ctx;
    } as unknown as typeof AudioContext;
    SharedAudioContext.prototype = RealAudioContext.prototype;
    window.AudioContext = SharedAudioContext;
    if (w.webkitAudioContext) w.webkitAudioContext = SharedAudioContext;
  }
  const wakeAudio = () => {
    const ctx = sharedContext();
    if (!ctx || ctx.state === 'running' || ctx.state === 'closed') return;
    ctx.resume().catch(() => {});
    try {
      // Older iOS only unlocks after a sound is started inside the tap.
      const src = ctx.createBufferSource();
      src.buffer = ctx.createBuffer(1, 1, 22050);
      src.connect(ctx.destination);
      src.start(0);
    } catch {
      // fine
    }
  };
  for (const type of ['touchend', 'click', 'keydown', 'pointerup']) {
    window.addEventListener(type, () => {
      if (isStarted) wakeAudio();
    }, { capture: true, passive: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (!shared || !isStarted) return;
    if (document.visibilityState === 'hidden') shared.suspend().catch(() => {});
    else shared.resume().catch(() => {});
  });

  // ---- The game's picture and keyboard ----
  // No browser zoom (double-tap or pinch); the app has its own pinch zoom.
  blockNativeZoom(document);
  // After quitting, EasyRPG swaps the canvas for a picture with the same id.
  const canvas = () => document.getElementById('canvas');
  const focusGame = () => {
    try {
      canvas()?.focus({ preventScroll: true });
    } catch {
      // fine
    }
  };
  // SDL listens for keys on the canvas only. Keys that reach the page while
  // something else has focus are passed on to it.
  for (const type of ['keydown', 'keyup'] as const) {
    window.addEventListener(type, (e) => {
      const target = canvas();
      if (!target || e.target === target || !e.isTrusted) return;
      const copy = keyEvent(type, e.key, e.code, e.keyCode, e);
      target.dispatchEvent(copy);
      if (copy.defaultPrevented) e.preventDefault();
    });
  }
  function keyEvent(type: 'keydown' | 'keyup', key: string, code: string, keyCode: number, from?: KeyboardEvent): KeyboardEvent {
    const ev = new KeyboardEvent(type, {
      key,
      code,
      location: from?.location ?? 0,
      repeat: from?.repeat ?? false,
      shiftKey: from?.shiftKey ?? false,
      ctrlKey: from?.ctrlKey ?? false,
      altKey: from?.altKey ?? false,
      metaKey: from?.metaKey ?? false,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
    Object.defineProperty(ev, 'which', { get: () => keyCode });
    return ev;
  }

  // ---- Tap to start ----
  const overlay = document.createElement('div');
  overlay.id = 'rpgp-start';
  const touch = matchMedia('(pointer: coarse)').matches;
  overlay.innerHTML =
    `<div style="text-align:center;padding:24px;max-width:90vw">` +
    `<div style="font:600 20px/1.3 system-ui,-apple-system,sans-serif;margin-bottom:14px;opacity:.85"></div>` +
    `<div style="display:inline-block;font:700 17px/1 system-ui,-apple-system,sans-serif;padding:14px 26px;border-radius:999px;background:#fff;color:#111">${touch ? 'Tap to start' : 'Click to start'}</div>` +
    `</div>`;
  (overlay.firstElementChild!.firstElementChild as HTMLElement).textContent = boot.title;
  const style = document.createElement('style');
  style.textContent =
    '#rpgp-start{position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;' +
    'background:rgba(0,0,0,.82);color:#fff;cursor:pointer;-webkit-user-select:none;user-select:none;touch-action:none}';
  document.documentElement.appendChild(style);
  const swallow = (e: Event) => e.stopPropagation();
  for (const type of ['touchstart', 'touchmove', 'touchend', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'wheel']) {
    overlay.addEventListener(type, swallow, { passive: true });
  }
  const start = () => {
    if (isStarted) return;
    isStarted = true;
    wakeAudio();
    overlay.remove();
    document.removeEventListener('keydown', onStartKey, true);
    focusGame();
    toApp({ type: 'started' });
  };
  const onStartKey = (e: KeyboardEvent) => {
    e.stopPropagation();
    e.preventDefault();
    start();
  };
  overlay.addEventListener('click', (e) => {
    e.stopPropagation();
    start();
  });
  document.addEventListener('keydown', onStartKey, true);
  document.documentElement.appendChild(overlay);

  // ---- Problems ----
  window.addEventListener('error', (e) => {
    toApp({ type: 'error', message: e.message, source: e.filename, line: e.lineno });
  });
  window.addEventListener('unhandledrejection', (e) => {
    toApp({ type: 'error', message: errorMessage(e.reason) });
  });
  // EasyRPG writes what goes wrong to the console: fatal errors with
  // console.error, most missing pictures with console.warn, and missing
  // sounds and battle sprites with console.debug.
  const reported = new Set<string>();
  const missing = (path: string) => {
    if (reported.has(path)) return;
    reported.add(path);
    toApp({ type: 'missing', path });
  };
  const watch = (level: 'error' | 'warn' | 'debug', check: (text: string) => void) => {
    const original = console[level];
    console[level] = function (this: Console, ...args: unknown[]) {
      try {
        if (typeof args[0] === 'string') check(args[0]);
      } catch {
        // never let reporting break logging
      }
      return original.apply(this, args);
    };
  };
  // Not problems with the game: the browser fetching the player, and the MIDI
  // synthesizer saying it has no sound font (EasyRPG then uses its own).
  const BENIGN_ERRORS = /^(wasm streaming compile failed|falling back to ArrayBuffer instantiation|warning: \d+ FS\.syncfs operations in flight|fluidsynth: )/;
  watch('error', (text) => {
    if (!BENIGN_ERRORS.test(text)) toApp({ type: 'error', message: text });
  });
  watch('warn', (text) => {
    const m = /^Image not found: (.+)$/.exec(text);
    if (m) missing(m[1]);
  });
  watch('debug', (text) => {
    const m = /^(Music|Sound|Image) not found: (.+)$/.exec(text);
    if (m) missing(m[2].includes('/') ? m[2] : `${m[1]}/${m[2]}`);
  });

  // ---- Starting EasyRPG ----
  const run = () => {
    canvas()?.addEventListener('contextmenu', (e) => e.preventDefault());
    const factory = w.createEasyRpgPlayer;
    if (typeof factory !== 'function') {
      toApp({ type: 'error', message: 'The RPG Maker 2000/2003 player did not load.' });
      return;
    }
    const moduleArg: Record<string, unknown> = {
      saveFs: saveFs.type,
      // Called on the player's own Module object, which the save folder needs.
      locateFile(this: EmModule, path: string, dir: string) {
        mod ??= this;
        return dir + path;
      },
      onRuntimeInitialized(this: EmModule) {
        mod ??= this;
        // Extra command-line options for this game (text encoding, engine).
        this.arguments.push(...page.args);
      },
      onAbort(what: unknown) {
        toApp({ type: 'error', message: `The player stopped: ${errorMessage(what)}` });
      },
    };
    factory(moduleArg).then(
      (m) => {
        mod ??= m;
        try {
          m.initApi?.();
        } catch {
          // only needed for EasyRPG's own download/upload buttons
        }
        const shownExit = m.onExit;
        m.onExit = (code: number) => {
          try {
            shownExit?.call(m, code);
          } catch {
            // no "safe to turn off" picture; keep what is on screen
          }
          // Quitting from the title screen goes back to the library. After a
          // fatal error the message stays on screen instead.
          if (code === 0 || code === undefined) void flushSaves().finally(() => toApp({ type: 'exit' }));
        };
        toApp({ type: 'loaded' });
      },
      (e: unknown) => toApp({ type: 'error', message: `The player could not start: ${errorMessage(e)}` }),
    );
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
  else run();

  // ---- Buttons from the app's touch controls ----
  const KEYS: Record<Button, [string, string, number]> = {
    up: ['ArrowUp', 'ArrowUp', 38],
    down: ['ArrowDown', 'ArrowDown', 40],
    left: ['ArrowLeft', 'ArrowLeft', 37],
    right: ['ArrowRight', 'ArrowRight', 39],
    ok: ['Enter', 'Enter', 13],
    cancel: ['x', 'KeyX', 88],
    menu: ['Escape', 'Escape', 27],
    dash: ['Shift', 'ShiftLeft', 16],
    pageup: ['PageUp', 'PageUp', 33],
    pagedown: ['PageDown', 'PageDown', 34],
  };
  const fireKey = (key: string, code: string, keyCode: number, down: boolean) => {
    if (!isStarted) {
      // The press that starts the game isn't passed on, so it doesn't also pick a menu item.
      if (down) start();
      return;
    }
    canvas()?.dispatchEvent(keyEvent(down ? 'keydown' : 'keyup', key, code, keyCode));
  };
  const api: ShimApi = {
    press(button, down) {
      const k = KEYS[button];
      if (k) fireKey(k[0], k[1], k[2], down);
    },
    key(code, down) {
      const k = KEYBOARD_KEYS.get(code);
      if (k) fireKey(k[0], code, k[1], down);
    },
    started: () => isStarted,
  };
  w.__RPGP_API__ = api;

  window.addEventListener('pointerdown', () => focusGame(), { capture: true, passive: true });
  window.addEventListener('focus', () => {
    if (isStarted) focusGame();
  });
})();
