/**
 * Runs inside an MV or MZ game's page, before any of the game's own scripts.
 * The service worker adds it to the game's index.html, right after the game's
 * start-up data (/play/<id>/__rpgp__/boot.js: settings, saves, file list).
 *
 * What it does:
 *  - Gives each game its own saves. All games share one web address, so MV's
 *    localStorage saves ("RPG File1") would otherwise overwrite each other.
 *    localStorage and MZ's localforage are replaced by per-game copies kept in
 *    memory (loaded instantly from the start-up data) and written through to
 *    the app's database.
 *  - PC mode (on by default): imitates NW.js, the desktop runtime PC releases
 *    are built for, so plugins that use files or the window keep working.
 *    Saves made this way land in the same place as above (nwjs.ts, vfs.ts).
 *  - Renames any other IndexedDB database the game opens, per game.
 *  - Shows "Tap to start", which also unlocks sound (iOS needs a tap first).
 *  - Makes the picture fill the screen, picks a sound format the browser can
 *    play, and turns "quit game" into a return to the library.
 *  - Hides game controllers from the game: the app reads them instead, with
 *    the player's button choices.
 *  - Reports errors to the app.
 *  - Autosave: saves the game to a slot of its own when the player leaves
 *    (and every few minutes), and offers "Continue from autosave" at the start
 *    (src/shared/autosave.ts).
 */
import { AUTOSAVE_AREA, AUTOSAVE_EVERY_MS, AUTOSAVE_KEY, autosaveTimeText, isAutosave, makeAutosave, type Autosave } from '../shared/autosave';
import { applySaveChanges, getMeta, openDB, putMeta, setDbOpener, type SaveChange } from '../shared/db';
import { fromJsonSafe } from '../shared/encode';
import type { SaveArea } from '../shared/types';
import { hideGamepads } from './gamepads-off';
import { KEYBOARD_KEYS } from './keys';
import { installNwjs } from './nwjs';
import { blockNativeZoom } from './zoom-guard';
import { createSyncReader } from './sync-read';
import { FsError, GameFs, type AreaMap, type FileData, type SaveCell } from './vfs';

interface ShimConfig {
  gameId: string;
  engine: 'mv' | 'mz';
  title: string;
  mzGameId?: number;
  /** PC mode (NW.js stand-in). */
  nwjs?: boolean;
  addedAt?: number;
  /** [area, key, value (JSON-safe), time] */
  saves?: Array<[SaveArea, string, unknown, number]>;
  /** The game's files, for PC mode. `pre` holds contents sent along: [index, text or bytes]. */
  vfs?: { paths: string[]; sizes: number[]; pre: Array<[number, unknown]> };
}

type Button = 'up' | 'down' | 'left' | 'right' | 'ok' | 'cancel' | 'menu' | 'dash' | 'pageup' | 'pagedown';

export interface ShimApi {
  press(button: Button, down: boolean): void;
  /** Presses a keyboard key (a KeyboardEvent.code from KEYBOARD_KEYS in keys.ts), for buttons the player added. */
  key(code: string, down: boolean): void;
  /** The keys this game can take from key(), when that is fewer than all of KEYBOARD_KEYS. */
  keys?: readonly string[];
  started(): boolean;
  /**
   * MV and MZ: the game as it is now, for the autosave slot, or null when it
   * can't be saved right now (title screen, an event or message under way,
   * saving turned off by the game, nothing played since the last autosave).
   */
  takeAutosave?(): { savedAt: number; json: string } | null;
}

declare global {
  interface Window {
    __RPGP__?: ShimConfig;
    __RPGP_API__?: ShimApi;
    webkitAudioContext?: typeof AudioContext;
  }
}

(() => {
  const cfg = window.__RPGP__;
  if (!cfg || window.__RPGP_API__) return;
  // The app reads controllers and presses the game's buttons (src/app/gamepad.ts).
  hideGamepads(window);
  // Games here don't use peer-to-peer connections, and those are a way to send
  // data to other sites that the Content Security Policy doesn't cover in
  // every browser. (A hurdle, not a wall: see GAME_CSP in src/sw/shell.ts.)
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {
    try {
      Object.defineProperty(window, name, { configurable: true, writable: true, value: undefined });
    } catch {
      // fine
    }
  }
  const gameId = cfg.gameId;
  const w = window as unknown as Record<string, any>;
  // State used by several parts below (declared first: PC mode can need it while starting).
  let isStarted = false;
  const autostartKey = `rpgp-autostart:${gameId}`;
  const learned = new Set<string>();
  let reloading = false;

  const toApp = (msg: Record<string, unknown>) => {
    try {
      if (window.parent !== window) window.parent.postMessage({ source: 'rpgp-game', gameId, ...msg }, location.origin);
    } catch {
      // the app page is gone; nothing to tell
    }
  };
  const saveFailed = (err: unknown) => toApp({ type: 'save-error', message: String((err as Error)?.message ?? err) });

  // ---- Our own database access must bypass the per-game renaming below ----
  const idbProto = IDBFactory.prototype;
  const realOpen = idbProto.open;
  const realDelete = idbProto.deleteDatabase;
  const realDatabases = (idbProto as { databases?: IDBFactory['databases'] }).databases;
  setDbOpener((name, version) => realOpen.call(indexedDB, name, version));
  void openDB().catch(saveFailed);

  // ---- Saved values, shared by localStorage, localforage and PC-mode files ----
  const areas: Record<SaveArea, AreaMap> = { ls: new Map(), lf: new Map(), fs: new Map() };
  // The autosave is the app's, not the game's: kept out of the game's storage.
  let autosave: Autosave | null = null;
  for (const [area, key, value, t] of cfg.saves ?? []) {
    if (area === AUTOSAVE_AREA && key === AUTOSAVE_KEY) {
      const v = fromJsonSafe(value);
      if (isAutosave(v)) autosave = v;
      continue;
    }
    areas[area]?.set(key, { v: fromJsonSafe(value), t });
  }

  // Changes are written in one transaction per moment, so a save that renames
  // and rewrites files (as MZ's PC version does) lands all at once.
  const pending = new Map<string, SaveChange>();
  let flushing: Promise<void> | null = null;
  const flush = async (): Promise<void> => {
    flushing = null;
    const changes = [...pending.values()];
    pending.clear();
    try {
      await applySaveChanges(gameId, changes);
    } catch (e) {
      // Kept for the next write (unless a newer value is already waiting), so a
      // save that failed for lack of space isn't lost once there is room again.
      // Not when the value itself can't be stored: it would fail every time,
      // and take the later saves down with it.
      const name = (e as DOMException)?.name;
      if (name !== 'DataError' && name !== 'DataCloneError') {
        for (const c of changes) {
          const k = `${c.area}\u0000${c.key}`;
          if (!pending.has(k)) pending.set(k, c);
        }
      }
      saveFailed(e);
      throw e;
    }
  };
  const persist = (area: SaveArea, key: string, cell: SaveCell | null): Promise<void> => {
    pending.set(`${area}\u0000${key}`, { area, key, entry: cell ? { v: cell.v, t: cell.t } : null });
    return (flushing ??= new Promise<void>((resolve) => setTimeout(resolve, 0)).then(flush));
  };
  const persistQuietly = (area: SaveArea, key: string, cell: SaveCell | null) => void persist(area, key, cell).catch(() => {});
  window.addEventListener('pagehide', () => {
    if (pending.size > 0) void flush().catch(() => {});
  });
  // The count of automatic restarts (see learn below) is for one start of the game:
  // once it has run a while, a later start gets its own three.
  setTimeout(() => {
    try {
      sessionStorage.removeItem(`rpgp-reloads:${gameId}`);
    } catch {
      // fine
    }
  }, 30_000);

  installLocalStorage();
  if (cfg.nwjs && cfg.vfs) {
    try {
      installPcMode(cfg.vfs);
    } catch (e) {
      toApp({ type: 'error', message: `PC mode could not start: ${(e as Error)?.message ?? e}` });
    }
  }

  // ---- Every other IndexedDB database: renamed per game ----
  const dbPrefix = `game:${gameId}:`;
  idbProto.open = function (this: IDBFactory, name: string, version?: number) {
    return version === undefined ? realOpen.call(this, dbPrefix + name) : realOpen.call(this, dbPrefix + name, version);
  } as IDBFactory['open'];
  idbProto.deleteDatabase = function (this: IDBFactory, name: string) {
    return realDelete.call(this, dbPrefix + name);
  };
  if (realDatabases) {
    idbProto.databases = async function (this: IDBFactory) {
      const all = await realDatabases.call(this);
      return all
        .filter((d) => d.name?.startsWith(dbPrefix))
        .map((d) => ({ ...d, name: d.name!.slice(dbPrefix.length) }));
    };
  }

  // ---- Sound: remember every audio context so a tap can wake them all ----
  const contexts = new Set<AudioContext>();
  const track = (Base: typeof AudioContext | undefined) => {
    if (!Base) return Base;
    return class TrackedAudioContext extends Base {
      constructor(...args: ConstructorParameters<typeof AudioContext>) {
        super(...args);
        contexts.add(this);
      }
    };
  };
  if (window.AudioContext) window.AudioContext = track(window.AudioContext)!;
  if (window.webkitAudioContext) window.webkitAudioContext = track(window.webkitAudioContext);

  const wakeAudio = () => {
    for (const ctx of contexts) {
      if (ctx.state !== 'running' && ctx.state !== 'closed') {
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
      }
    }
  };
  for (const type of ['touchend', 'click', 'keydown', 'pointerup']) {
    window.addEventListener(type, wakeAudio, { capture: true, passive: true });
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
  (overlay.firstElementChild!.firstElementChild as HTMLElement).textContent = cfg.title;
  if (autosave) {
    const saved = autosave;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'rpgp-continue';
    btn.style.cssText =
      'display:block;margin:18px auto 0;font:600 16px/1.2 system-ui,-apple-system,sans-serif;padding:12px 22px;' +
      'border-radius:999px;border:2px solid #fff;background:transparent;color:#fff;cursor:pointer';
    btn.textContent = 'Continue from autosave';
    const when = document.createElement('div');
    when.style.cssText = 'font:400 13px/1.3 system-ui,-apple-system,sans-serif;opacity:.75;margin-top:6px';
    when.textContent = `Saved ${autosaveTimeText(saved.savedAt)}`;
    btn.appendChild(when);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      start();
      continueFrom(saved);
    });
    overlay.firstElementChild!.appendChild(btn);
  }
  // Styled by a rule (see "Page behaviour" below), not inline: MV's Graphics.initialize
  // sets every inline z-index in the page to 0, which hid this behind the game.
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
  let resumed = false;
  try {
    resumed = sessionStorage.getItem(autostartKey) === '1';
    sessionStorage.removeItem(autostartKey);
  } catch {
    // no session storage; show the overlay
  }
  if (resumed) {
    // Reloaded by the app a moment after starting (see learn()); don't ask again.
    isStarted = true;
  } else {
    document.addEventListener('keydown', onStartKey, true);
    document.documentElement.appendChild(overlay);
  }

  // ---- Page behaviour for touch screens ----
  // No browser zoom (double-tap or pinch). The page also fills the frame, so this holds on the black bars too.
  blockNativeZoom(document);
  const style = document.createElement('style');
  style.textContent =
    'html{height:100%}body{min-height:100%;margin:0}' +
    'html,body{touch-action:none;overscroll-behavior:none;-webkit-touch-callout:none;' +
    '-webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent}' +
    '#rpgp-start{position:fixed!important;inset:0!important;z-index:2147483647!important;display:flex!important;' +
    'align-items:center;justify-content:center;background:rgba(0,0,0,.82);color:#fff;cursor:pointer;' +
    '-webkit-user-select:none;user-select:none;touch-action:none;visibility:visible!important;opacity:1!important}';
  document.documentElement.appendChild(style);

  // ---- Quitting and errors ----
  window.close = () => toApp({ type: 'exit' });
  window.addEventListener('error', (e) => {
    toApp({ type: 'error', message: e.message, source: e.filename, line: e.lineno });
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason as Error | undefined;
    toApp({ type: 'error', message: String(r?.message ?? r) });
  });

  // ---- Changes to the engine, once its scripts have loaded ----
  // This listener is added before the game's own, so it runs first: after all
  // scripts and plugins have loaded, but before the game boots.
  window.addEventListener('load', () => {
    try {
      patchEngine();
    } catch (e) {
      toApp({ type: 'error', message: `Patch failed: ${(e as Error).message}` });
    }
  });

  function patchEngine() {
    const Graphics = w.Graphics;
    if (Graphics) {
      // Fill the frame on every device, not just phones.
      Graphics._defaultStretchMode = () => true;
      const printError = Graphics.printError;
      if (typeof printError === 'function') {
        Graphics.printError = function (this: unknown, name: string, message: string, ...rest: unknown[]) {
          toApp({ type: 'error', message: `${name}: ${message}` });
          return printError.call(this, name, message, ...rest);
        };
      }
    }
    if (cfg!.engine === 'mv' && w.AudioManager && w.WebAudio) {
      // MV asks phones for .m4a; ask for .ogg wherever the browser can play it
      // (iOS 18.4 and later). The service worker swaps in whichever file exists.
      w.AudioManager.audioFileExt = function () {
        return w.WebAudio.canPlayOgg() ? '.ogg' : '.m4a';
      };
    }
    if (w.SceneManager) {
      w.SceneManager.terminate = () => toApp({ type: 'exit' });
    }
    routeLocalforage();
    startAutosave();
    toApp({ type: 'loaded' });
  }

  // ---- Autosave (src/shared/autosave.ts) ----
  let lastAutosave = 0;
  /** The player pressed something since the last autosave (so there may be something new to save). */
  let playedSince = false;
  for (const type of ['keydown', 'pointerdown', 'touchstart', 'mousedown']) {
    window.addEventListener(type, () => void (playedSince = true), { capture: true, passive: true });
  }

  /** On the map, with no event, message or scene change under way, and saving allowed by the game. */
  function canAutosave(): boolean {
    const SM = w.SceneManager;
    if (!isStarted || !SM || !w.Scene_Map || !w.DataManager || !w.JsonEx || !w.$gameSystem) return false;
    if (!(SM._scene instanceof w.Scene_Map)) return false;
    if (typeof SM.isSceneChanging === 'function' && SM.isSceneChanging()) return false;
    if (w.$gameMap?.isEventRunning?.() || w.$gameMessage?.isBusy?.() || w.$gamePlayer?.isTransferring?.()) return false;
    if (typeof w.$gameSystem.isSaveEnabled === 'function' && !w.$gameSystem.isSaveEnabled()) return false;
    return true;
  }

  /** The game's save contents, made the way its own Save command makes them (so plugins add theirs). */
  function takeAutosave(): { savedAt: number; json: string } | null {
    if (!playedSince || !canAutosave()) return null;
    const sys = w.$gameSystem;
    const count = sys._saveCount;
    try {
      sys.onBeforeSave?.();
    } finally {
      // An autosave isn't one of the player's saves: the game's save count stays as it was.
      sys._saveCount = count;
    }
    const json = w.JsonEx.stringify(w.DataManager.makeSaveContents());
    if (typeof json !== 'string') return null;
    playedSince = false;
    lastAutosave = Date.now();
    return { savedAt: lastAutosave, json };
  }

  let autosaveFailed = false;
  function autosaveNow(): void {
    let made: { savedAt: number; json: string } | null;
    try {
      made = takeAutosave();
    } catch (e) {
      if (!autosaveFailed) toApp({ type: 'error', message: `Autosave failed: ${(e as Error)?.message ?? e}` });
      autosaveFailed = true;
      return;
    }
    if (!made) return;
    const value = makeAutosave(made.json, made.savedAt);
    autosave = value;
    // Written at once, not batched: the app may be stopped any moment after it is hidden.
    applySaveChanges(gameId, [{ area: AUTOSAVE_AREA, key: AUTOSAVE_KEY, entry: { v: value, t: made.savedAt } }]).catch(saveFailed);
  }

  function startAutosave() {
    if (!w.DataManager?.makeSaveContents || !w.JsonEx) return;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') autosaveNow();
    });
    window.addEventListener('pagehide', autosaveNow);
    setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() - lastAutosave >= AUTOSAVE_EVERY_MS) autosaveNow();
    }, 5000);
  }

  /** Loads the autosave once the game has reached its title screen (or wherever it starts), as its Load command would. */
  function continueFrom(saved: Autosave) {
    const began = Date.now();
    const timer = setInterval(() => {
      const SM = w.SceneManager;
      const DM = w.DataManager;
      const ready =
        SM?._scene &&
        !(w.Scene_Boot && SM._scene instanceof w.Scene_Boot) &&
        !(typeof SM.isSceneChanging === 'function' && SM.isSceneChanging()) &&
        (typeof DM?.isDatabaseLoaded !== 'function' || DM.isDatabaseLoaded());
      if (!ready) {
        if (Date.now() - began > 60_000) clearInterval(timer);
        return;
      }
      clearInterval(timer);
      try {
        DM.createGameObjects();
        DM.extractSaveContents(w.JsonEx.parse(saved.json));
        DM.correctDataErrors?.();
        // A newer version of the game: reload the map, as loading a save does.
        try {
          w.Scene_Load?.prototype.reloadMapIfUpdated?.call({});
        } catch {
          // fine
        }
        w.$gameSystem.onAfterLoad();
        SM.goto(w.Scene_Map);
        lastAutosave = Date.now();
      } catch (e) {
        toApp({ type: 'error', message: `Could not continue from autosave: ${(e as Error)?.message ?? e}` });
        // Back to a clean start: the title screen.
        try {
          DM.setupNewGame?.();
          if (w.Scene_Title) SM.goto(w.Scene_Title);
        } catch {
          // fine
        }
      }
    }, 100);
  }

  // ---- MZ saves: localforage -> per-game store ----
  function routeLocalforage() {
    const lf = w.localforage;
    if (!lf || typeof lf.setItem !== 'function') return;
    const data = areas.lf;
    // localforage hands out copies, so later changes to an object don't leak in.
    const copy = (v: unknown) => (v !== null && typeof v === 'object' && typeof structuredClone === 'function' ? structuredClone(v) : v);
    const done = <T>(p: Promise<T>, cb?: (err: unknown, v?: T) => void): Promise<T> => {
      if (typeof cb === 'function') p.then((v) => cb(null, v), (e) => cb(e));
      return p;
    };
    lf.getItem = (k: string, cb?: never) => {
      const cell = data.get(String(k));
      return done(Promise.resolve(cell ? copy(cell.v) : null), cb);
    };
    lf.setItem = (k: string, v: unknown, cb?: never) => {
      const key = String(k);
      const value = v === undefined ? null : v;
      const cell = { v: copy(value), t: Date.now() };
      data.set(key, cell);
      return done(persist('lf', key, cell).then(() => value), cb);
    };
    lf.removeItem = (k: string, cb?: never) => {
      const key = String(k);
      return done(data.delete(key) ? persist('lf', key, null) : Promise.resolve(), cb);
    };
    lf.clear = (cb?: never) => {
      let last: Promise<void> = Promise.resolve();
      for (const key of [...data.keys()]) {
        data.delete(key);
        last = persist('lf', key, null);
      }
      return done(last, cb);
    };
    lf.keys = (cb?: never) => done(Promise.resolve([...data.keys()]), cb);
    lf.length = (cb?: never) => done(Promise.resolve(data.size), cb);
    lf.key = (i: number, cb?: never) => done(Promise.resolve([...data.keys()][i] ?? null), cb);
    lf.iterate = (fn: (v: unknown, k: string, n: number) => unknown, cb?: never) => {
      let n = 1;
      for (const [k, cell] of data) {
        const r = fn(copy(cell.v), k, n++);
        if (r !== undefined) return done(Promise.resolve(r), cb);
      }
      return done(Promise.resolve(undefined), cb);
    };
    lf.ready = (cb?: never) => done(Promise.resolve(), cb);
  }

  function installLocalStorage() {
    const data = areas.ls;
    const text = (cell: SaveCell) => (typeof cell.v === 'string' ? cell.v : String(cell.v));
    const write = (key: string, value: string | null) => {
      if (value === null) {
        if (data.delete(key)) persistQuietly('ls', key, null);
        return;
      }
      const cell = { v: value, t: Date.now() };
      data.set(key, cell);
      persistQuietly('ls', key, cell);
    };
    const api = {
      get length() {
        return data.size;
      },
      key(i: number) {
        let n = 0;
        for (const k of data.keys()) if (n++ === i) return k;
        return null;
      },
      getItem(k: string) {
        const cell = data.get(String(k));
        return cell ? text(cell) : null;
      },
      setItem(k: string, v: string) {
        write(String(k), String(v));
      },
      removeItem(k: string) {
        write(String(k), null);
      },
      clear() {
        for (const key of [...data.keys()]) write(key, null);
      },
    };
    if (typeof Storage !== 'undefined') Object.setPrototypeOf(api, Storage.prototype);
    const storage = new Proxy(api, {
      get(t, p, r) {
        if (typeof p === 'symbol' || p in t) return Reflect.get(t, p, r);
        const cell = data.get(p);
        return cell ? text(cell) : undefined;
      },
      set(t, p, v) {
        if (typeof p === 'symbol') return false;
        t.setItem(p, v);
        return true;
      },
      has(t, p) {
        return p in t || (typeof p === 'string' && data.has(p));
      },
      deleteProperty(t, p) {
        if (typeof p === 'string') t.removeItem(p);
        return true;
      },
      ownKeys() {
        return [...data.keys()];
      },
      getOwnPropertyDescriptor(_t, p) {
        const cell = typeof p === 'string' ? data.get(p) : undefined;
        if (cell) return { value: text(cell), writable: true, enumerable: true, configurable: true };
        return undefined;
      },
    });
    try {
      Object.defineProperty(window, 'localStorage', { configurable: true, enumerable: true, get: () => storage });
    } catch {
      // ignore; checked below
    }
    if (window.localStorage !== (storage as unknown)) {
      toApp({ type: 'error', message: 'Could not give this game its own save storage.' });
    }
  }

  // ---- PC mode ----
  function installPcMode(files: NonNullable<ShimConfig['vfs']>) {
    const pre = new Map<number, FileData>();
    for (const [i, value] of files.pre) {
      const d = fromJsonSafe(value);
      if (typeof d === 'string' || d instanceof Uint8Array) pre.set(i, d);
    }
    const reader = createSyncReader(gameId, files.paths, (i) => pre.has(i));
    const vfs = new GameFs({
      gameId,
      engine: cfg!.engine,
      mzGameId: cfg!.mzGameId,
      paths: files.paths,
      sizes: files.sizes,
      baseTime: cfg!.addedAt ?? Date.now(),
      pre,
      areas,
      persist: persistQuietly,
      syncRead: (i) => reader.read(i),
      readAsync: async (_i, path) => {
        const res = await fetch(`/play/${gameId}/${path.split('/').map(encodeURIComponent).join('/')}`);
        if (!res.ok) throw new FsError('EIO', 'read', path);
        return new Uint8Array(await res.arrayBuffer());
      },
      onSyncMiss: (_i, path) => learn(path),
    });
    installNwjs({
      engine: cfg!.engine,
      title: cfg!.title,
      gameId,
      vfs,
      exit: () => toApp({ type: 'exit' }),
      openUrl: (url) => toApp({ type: 'open-url', url }),
    });
    // Collect file handles for instant reads once the game has loaded its scripts.
    window.addEventListener('load', () => setTimeout(() => void reader.warm(), 1500));
  }

  /**
   * The game needed a file instantly that wasn't sent with it. Remember it so
   * it's sent next time, and if the game has only just started, start it again
   * now (at most 3 times), so it never sees the file as missing.
   */
  function learn(path: string) {
    if (learned.has(path) || reloading) return;
    learned.add(path);
    const key = `sync-reads:${gameId}`;
    const remembered = (async () => {
      const list = (await getMeta<string[]>(key)) ?? [];
      if (!list.includes(path)) {
        list.push(path);
        await putMeta(key, list);
      }
    })().catch(() => {});
    const countKey = `rpgp-reloads:${gameId}`;
    let count = 0;
    try {
      count = Number(sessionStorage.getItem(countKey) ?? 0);
    } catch {
      count = 3;
    }
    if (performance.now() < 30_000 && count < 3) {
      reloading = true;
      try {
        sessionStorage.setItem(countKey, String(count + 1));
        if (isStarted) sessionStorage.setItem(autostartKey, '1');
      } catch {
        // fine
      }
      void remembered.then(() => (pending.size > 0 ? flush() : undefined)).finally(() => location.reload());
    } else {
      toApp({ type: 'error', message: `The game needed ${path} instantly. It will be ready next time the game starts.` });
    }
  }

  // ---- Buttons from the app's touch controls ----
  const KEYS: Record<Button, [string, string, number]> = {
    up: ['ArrowUp', 'ArrowUp', 38],
    down: ['ArrowDown', 'ArrowDown', 40],
    left: ['ArrowLeft', 'ArrowLeft', 37],
    right: ['ArrowRight', 'ArrowRight', 39],
    ok: ['z', 'KeyZ', 90],
    cancel: ['x', 'KeyX', 88],
    menu: ['Escape', 'Escape', 27],
    dash: ['Shift', 'ShiftLeft', 16],
    pageup: ['q', 'KeyQ', 81],
    pagedown: ['w', 'KeyW', 87],
  };
  const fireKey = (key: string, code: string, keyCode: number, down: boolean) => {
    if (!isStarted) start();
    const ev = new KeyboardEvent(down ? 'keydown' : 'keyup', { key, code, bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
    Object.defineProperty(ev, 'which', { get: () => keyCode });
    document.dispatchEvent(ev);
  };
  window.__RPGP_API__ = {
    press(button, down) {
      const k = KEYS[button];
      if (k) fireKey(k[0], k[1], k[2], down);
    },
    key(code, down) {
      const k = KEYBOARD_KEYS.get(code);
      if (k) fireKey(k[0], code, k[1], down);
    },
    started: () => isStarted,
    takeAutosave: () => {
      try {
        return takeAutosave();
      } catch {
        return null;
      }
    },
  };
})();
