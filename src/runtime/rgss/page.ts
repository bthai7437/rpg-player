/**
 * The game page for RPG Maker XP, VX and VX Ace games: /rgss/?game=<id>.
 *
 * It runs mkxp-z (an open-source remake of the RGSS engine, built for the
 * browser) through Nostalgist.js. The engine needs shared memory, which
 * browsers only allow on "cross-origin isolated" pages. The app's offline copy
 * of this page comes with the headers that ask for that (src/runtime/rgss/sw-route.ts);
 * if a browser still doesn't isolate it, the page moves to the PC's copy
 * (server/rgss.mjs, "?pc=1"), which sends the same headers itself.
 *
 * The first start fetches the engine (42.5 MB) and the RTPs the game needs
 * from the PC and keeps them in private storage, and packs the game's files
 * into one archive there. Later starts read all of it from the phone, with no PC.
 * Built to dist/rgss/rgss.js by scripts/build-extras.mjs.
 */
import appCss from '../../app/styles.css?inline';
import { actionSheet, alertDialog, anyModalOpen, toast } from '../../app/dialogs';
import { formatBytes, h, icon, isIOS } from '../../app/dom';
import { controllerDialog, startGamepads } from '../../app/gamepad';
import { createPinchZoom } from '../../app/pinch-zoom';
import { createTouchControls, disposeTouchControls, editTouchControls, followMenuButton, isEditingTouchControls, type TouchLayout } from '../../app/touch-controls';
import { getGame, getManifest, getMeta, putMeta } from '../../shared/db';
import type { GameManifest } from '../../shared/types';
import type { ShimApi } from '../mvmz';
import { hideGamepads } from '../gamepads-off';
import { blockNativeZoom } from '../zoom-guard';
import { gatherGameFiles, PageError } from './files';
import { saveFolderName } from './game-ini';
import { EMFS, OPFS, planMemory } from './plan';
import { SaveSync } from './save-sync';
import { StoreError } from './store';
import { Nostalgist } from './vendor/nostalgist';
import type { EmscriptenModule } from './vendor/nostalgist';

type Button = Parameters<ShimApi['press']>[0];

const RGSS_ENGINES = ['xp', 'vx', 'vxace'];

/** RetroPad buttons as mkxp-z reads them, and the keys they are given here. */
const RETROARCH_KEYS = {
  input_player1_a: 'z', // C: confirm
  input_player1_b: 'x', // B: cancel, menu
  input_player1_x: 'shift', // A: dash
  input_player1_y: 'a', // X
  input_player1_l3: 's', // Y
  input_player1_r3: 'd', // Z
  input_player1_l: 'q', // L: page up
  input_player1_r: 'w', // R: page down
  input_player1_l2: 'ctrl',
  input_player1_r2: 'rshift',
  input_player1_start: 'alt',
  input_menu_toggle: 'nul', // RetroArch's own menu stays closed
};

/** On-screen buttons -> keyboard keys (KeyboardEvent.code). */
const BUTTON_KEYS: Record<Button, string> = {
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  ok: 'KeyZ',
  cancel: 'KeyX',
  menu: 'KeyX',
  dash: 'ShiftLeft',
  pageup: 'KeyQ',
  pagedown: 'KeyW',
};

/** Keys RPG Maker players expect that RetroArch can't take as second keys. */
const EXTRA_KEYS: Record<string, string> = {
  Enter: 'KeyZ',
  NumpadEnter: 'KeyZ',
  Space: 'KeyZ',
  Escape: 'KeyX',
};

/**
 * Keyboard keys an on-screen button the player added can press here: the ones
 * RETROARCH_KEYS gives the engine, and those EXTRA_KEYS stands in for. The
 * engine reads no others.
 */
const TOUCH_KEYS = ['KeyZ', 'KeyX', 'ShiftLeft', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyW', 'ControlLeft', 'AltLeft', 'Enter', 'Space', 'Escape'];

const PAGE_CSS = `
.rgss-overlay { z-index: 8; background: #000; padding: 24px calc(var(--safe-right) + 24px) 24px calc(var(--safe-left) + 24px); text-align: center; }
.rgss-overlay .progress-bar { width: min(300px, 72vw); }
.rgss-overlay .rgss-title { color: var(--text); font-size: 20px; font-weight: 750; }
.rgss-overlay .dialog-buttons { justify-content: center; flex-wrap: wrap; }
.rgss-overlay.tap { cursor: pointer; background: rgba(0, 0, 0, 0.82); }
.rgss-overlay[hidden] { display: none; }
.rgss-canvas { outline: none; }
.rgss-error { max-width: min(560px, 90vw); max-height: 40vh; overflow: auto; white-space: pre-wrap; text-align: left; }
.rgss-play { width: 84px; height: 84px; border-radius: 50%; border: 0; display: inline-flex; align-items: center; justify-content: center; background: var(--accent); color: var(--accent-ink); }
.rgss-canvas { touch-action: none; -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
`;

// ---- capture the engine's audio, so a tap can wake it (iPhone starts audio paused) ----
const audioContexts: AudioContext[] = [];
(() => {
  const w = window as unknown as Record<string, typeof AudioContext | undefined>;
  const Native = w.AudioContext ?? w.webkitAudioContext;
  if (!Native) return;
  class CapturedAudioContext extends Native {
    constructor(options?: AudioContextOptions) {
      super(options);
      audioContexts.push(this);
    }
  }
  w.AudioContext = CapturedAudioContext;
  w.webkitAudioContext = CapturedAudioContext;
})();
function resumeAudio() {
  for (const c of audioContexts) if (c.state === 'suspended') void c.resume().catch(() => {});
}
for (const type of ['pointerdown', 'touchend', 'keydown', 'click']) {
  window.addEventListener(type, resumeAudio, { capture: true, passive: true });
}

// ---- game controllers: read by this page (src/app/gamepad.ts), not by RetroArch ----
const readGamepads = hideGamepads(window);

// ---- page state ----
const params = new URLSearchParams(location.search);
const gameId = params.get('game') ?? '';
const memoryMode = params.get('mem') === 'all' ? 'all' : params.get('mem') === 'none' ? 'none' : 'auto';
const RETRY_KEY = `rgss-retry:${gameId}`;
const BOOT_TIMEOUT_MS = 90_000;

const t0 = performance.now();
const timings: Record<string, number> = {};
const mark = (name: string) => {
  timings[name] = Math.round(performance.now() - t0);
};
const problems: string[] = [];
const logTail: string[] = [];

let nostalgist: Nostalgist | null = null;
let saves: SaveSync | null = null;
let rubyStarted = false;
let wakeLock: WakeLockSentinel | null = null;
let controls: HTMLElement | null = null;
let touchLayout: TouchLayout | null = null;
/** The touch controls were hidden because a controller connected; they come back when it goes. */
let padHidControls = false;
let leaving = false;

document.head.append(h('style', null, appCss + PAGE_CSS));
document.body.classList.add('playing');
const canvas = h('canvas', { class: 'game-frame rgss-canvas', id: 'canvas' });
const statusTitle = h('p', { class: 'rgss-title' });
const statusText = h('p', null, 'Loading…');
const fill = h('div', { class: 'progress-fill' });
const bar = h('div', { class: 'progress-bar indeterminate' }, fill);
const detail = h('p', { class: 'small' });
const overlay = h('div', { class: 'player-loading rgss-overlay' }, statusTitle, statusText, bar, detail);
const menuBtn = h('button', { class: 'player-menu-btn', 'aria-label': 'Game menu', onClick: () => openMenu() }, icon('menu', 24));
const stage = h('div', { class: 'player' }, canvas, overlay, menuBtn);
document.body.append(stage);

// No browser zoom: a double-tap zoomed the whole page in, and nothing zoomed it back out.
// Pinch zoom, an option in the menu (off at first, shared with the app's player.ts),
// zooms just the game picture. RetroArch reads touches from touch events on the canvas.
blockNativeZoom(document);
const zoom = createPinchZoom(canvas);
zoom.watch(window, (target) => target === canvas);
// Two fingers tapping the game open the game menu, unless a menu or message is already up.
zoom.twoFingerTap = () => {
  if (!anyModalOpen() && !(controls && isEditingTouchControls(controls))) openMenu();
};

(window as unknown as { __rgss: unknown }).__rgss = { timings, problems, logTail, get nostalgist() { return nostalgist; } };

// ---- progress display ----
interface Task {
  label: string;
  done: number;
  total: number;
}
const tasks = new Map<number, Task>();
let nextTask = 1;
let phase = 'Loading…';

function render() {
  const list = [...tasks.values()];
  const total = list.reduce((s, t) => s + t.total, 0);
  const done = list.reduce((s, t) => s + Math.min(t.done, t.total), 0);
  statusText.textContent = list.length ? list.map((t) => t.label).join('\n') : phase;
  statusText.style.whiteSpace = 'pre-line';
  const known = list.length > 0 && total > 0;
  bar.classList.toggle('indeterminate', !known);
  if (known) fill.style.width = `${(done / total) * 100}%`;
  detail.textContent = known ? `${formatBytes(done)} of ${formatBytes(total)}` : '';
}

function setPhase(text: string) {
  phase = text;
  render();
}

function task(label: string, total = 0) {
  const id = nextTask++;
  tasks.set(id, { label, done: 0, total });
  render();
  return {
    update(done: number, newTotal?: number) {
      const t = tasks.get(id);
      if (!t) return;
      t.done = done;
      if (newTotal) t.total = newTotal;
      render();
    },
    end() {
      tasks.delete(id);
      render();
    },
  };
}

function showError(err: unknown) {
  if (leaving) return;
  const e = err instanceof PageError ? err : null;
  const message = e?.message ?? describe(err);
  console.error('[rgss]', err);
  tasks.clear();
  overlay.classList.remove('tap');
  overlay.replaceChildren(
    h('p', { class: 'rgss-title' }, 'The game could not start'),
    h('p', null, message),
    ...(e?.hint ? [h('p', { class: 'small' }, e.hint)] : []),
    h(
      'div',
      { class: 'dialog-buttons' },
      h('button', { class: 'btn secondary', onClick: () => location.reload() }, 'Try again'),
      h('button', { class: 'btn primary', onClick: () => void backToLibrary() }, 'Back to library'),
    ),
  );
  overlay.hidden = false;
}

function describe(err: unknown): string {
  if (err instanceof StoreError && err.quota) return 'There is not enough storage space on this device.';
  if (err instanceof TypeError && /fetch|network|load/i.test(err.message)) {
    return 'Your PC did not answer. Make sure RPG Player is running on the PC and this device is on the same Wi-Fi.';
  }
  return (err as Error)?.message || String(err);
}

// ---- the PC ----

/** Whether RPG Player on the PC answers ("pc" in the query skips the app's offline copy). */
async function pcAnswers(): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    return (await fetch('/rgss/?pc=1', { method: 'HEAD', cache: 'no-store', signal: ctl.signal })).ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Gives the engine's memory back to the browser once the engine has copied a preloaded file. */
function release(data: Uint8Array) {
  const buf = data.buffer as ArrayBuffer & { transfer?: (n: number) => ArrayBuffer };
  try {
    if (buf.transfer) buf.transfer(0);
    else structuredClone(buf, { transfer: [buf] });
  } catch {
    // Already detached, or not transferable: the garbage collector will get it later.
  }
}

// ---- engine ----

function onLog(message: string, level?: string) {
  logTail.push(message);
  if (logTail.length > 300) logTail.splice(0, logTail.length - 300);
  console.log(`[rgss:${level ?? 'log'}] ${message}`);
  if (message.includes('Loading path cache')) mark('pathCacheStart');
  else if (message.includes('Path cache completed')) mark('pathCacheDone');
  const saveDir = /Mounted game save directory from "([^"]*)"/.exec(message);
  if (saveDir && saves && saveDir[1] !== saves.folder) {
    console.info(`[rgss] saves are in ${saveDir[1]}, not ${saves.folder}; moving them`);
    saves.moveTo(saveDir[1]);
  }
  if (!rubyStarted && /RGSS version \d/.test(message)) {
    rubyStarted = true;
    mark('rubyStarted');
    sessionStorage.removeItem(RETRY_KEY);
    console.info('[rgss] timings (ms since page start):', JSON.stringify(timings));
    if (!overlay.classList.contains('tap')) overlay.hidden = true;
  }
  // What the game shows in a message box on the PC ("print" in its scripts), and its script errors.
  const box = /^\[mkxp-z (msgbox|exception)\]\s*([\s\S]*)$/.exec(message);
  if (box) {
    // The engine cuts the last letter off its "File ... not found" boxes.
    const text = box[2].trim().replace(/ not foun$/, ' not found');
    if (box[1] === 'exception') {
      gameError = text || gameError;
      addProblem(`Script error: ${text}`);
    } else if (text) {
      if (text !== lastBox) toast(text.length > 300 ? `${text.slice(0, 300)}…` : text, { timeout: 8000 });
      lastBox = text;
      lastBoxAt = Date.now();
    }
  } else if (level === 'error' && message.includes('mkxp-z') && !LOG_NOISE.test(message) && !message.includes('�')) {
    addProblem(message);
  }
  // The game ended: its "Shutdown" or "Quit" command goes back to the library (not to
  // RetroArch's own menu); a script error is shown first.
  if (rubyStarted && !gameEnded && /Game threw an exception; terminating|Game exited; terminating|No content, starting dummy core/.test(message)) {
    gameEnded = true;
    // A game that can't find a file (often one from an RTP that isn't here) says so in a
    // message box and closes: show that message instead of leaving without a word.
    if (!gameError && lastBox && Date.now() - lastBoxAt < 10_000 && BOX_ERROR.test(lastBox)) gameError = lastBox;
    if (gameError || message.includes('threw an exception')) void showGameError();
    else {
      overlay.classList.remove('tap');
      overlay.replaceChildren(statusTitle, statusText);
      setPhase('Back to the library…');
      overlay.hidden = false;
      void backToLibrary();
    }
  }
}

/** Engine messages at error level that mean nothing for these games. */
const LOG_NOISE = /fluid_stat is a stub|BGRA8888|32-bit path|HW context|SET_HW_RENDER|\[Playlist\]/;
let gameError = '';
let gameEnded = false;
let lastBox = '';
let lastBoxAt = 0;
/** A message box that reports a problem, rather than one the game shows on purpose. */
const BOX_ERROR = /not found|no such file|error/i;
/** Why some RTP files are missing (from gatherGameFiles), if any are. */
let rtpWarnings: string[] = [];

function addProblem(text: string) {
  if (problems.includes(text)) return;
  problems.push(text);
  if (problems.length > 50) problems.shift();
}

async function showGameError() {
  try {
    await saves?.sync();
  } catch (e) {
    console.error('[rgss] saving failed', e);
  }
  if (leaving) return;
  overlay.classList.remove('tap');
  const missingFile = /not found|no such file/i.test(gameError);
  overlay.replaceChildren(
    h('p', { class: 'rgss-title' }, 'The game stopped'),
    h(
      'p',
      null,
      missingFile && rtpWarnings.length
        ? "It couldn't find a file it needs, which is probably part of RPG Maker's RTP (Run Time Package). RPG Player can't include RTPs, because they're copyrighted, but you can add your own copy in Settings, under RTPs, then restart the game."
        : missingFile
          ? "It couldn't find a file it needs, as it would on a PC."
          : 'It ran into an error in its scripts, as it would on a PC.',
    ),
    ...(gameError ? [h('p', { class: 'small mono rgss-error' }, gameError)] : []),
    h(
      'div',
      { class: 'dialog-buttons' },
      h('button', { class: 'btn secondary', onClick: () => location.reload() }, 'Restart game'),
      h('button', { class: 'btn primary', onClick: () => void backToLibrary() }, 'Back to library'),
    ),
  );
  overlay.hidden = false;
}

function fireKey(code: string, down: boolean) {
  if (!nostalgist) return;
  const type = down ? 'keydown' : 'keyup';
  const key = code.startsWith('Key') ? code.slice(3).toLowerCase() : code.startsWith('Arrow') ? code : code === 'ShiftLeft' ? 'Shift' : code;
  for (const handler of nostalgist.getEmscripten().JSEvents.eventHandlers) {
    if (handler.eventTypeString !== type) continue;
    try {
      handler.eventListenerFunc({ code, key, target: canvas, repeat: false, preventDefault() {}, stopPropagation() {} });
    } catch {
      // the engine's handler wants a real event for something optional
    }
  }
}

/** The canvas at the screen's real resolution, so text stays sharp on high-density screens. */
function fitCanvas() {
  if (!nostalgist) return;
  // Its size on the page, leaving out pinch zoom (a CSS transform).
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const width = Math.round(canvas.offsetWidth * dpr);
  const height = Math.round(canvas.offsetHeight * dpr);
  if (width < 16 || height < 16) return;
  try {
    nostalgist.resize({ width, height });
  } catch (e) {
    console.warn('[rgss] could not resize the canvas', e);
  }
}

async function boot(): Promise<void> {
  if (!gameId) throw new PageError('No game was chosen.');
  if (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    // This browser didn't isolate the app's offline copy of the page: the PC's copy comes with the server's own headers.
    if (!params.has('pc') && (await pcAnswers())) {
      leaving = true;
      location.replace(`/rgss/?game=${encodeURIComponent(gameId)}&pc=1`);
      return;
    }
    if (params.has('pc')) {
      throw new PageError(
        'This page has to come straight from RPG Player on your PC, with its security settings, and it did not.',
        'Update RPG Player on the PC (run "npm run build" there) and restart its server, then try again.',
      );
    }
    throw new PageError(
      "This device can't start RPG Maker XP, VX and VX Ace games on its own, and RPG Player on your PC did not answer.",
      'Start RPG Player on the PC and keep this device on the same Wi-Fi, then try again.',
    );
  }
  const game = await getGame(gameId);
  if (!game) throw new PageError('This game is not on this device.');
  if (!RGSS_ENGINES.includes(game.engine)) throw new PageError("This isn't an RPG Maker XP, VX or VX Ace game.");
  const manifest: GameManifest | undefined = await getManifest(gameId);
  if (!manifest) throw new PageError("This game's file list is missing.", 'Remove the game and import it again.');
  document.title = game.title;
  statusTitle.textContent = game.title;
  void navigator.storage?.persist?.().catch(() => false);

  const { core, archive, ini, rtps, warnings } = await gatherGameFiles(game, manifest, task);
  rtpWarnings = warnings;
  mark('filesReady');

  // Archives that fit go into the engine's memory: it lists every file in them at start,
  // which is quick from memory and slow from storage.
  setPhase('Loading the game…');
  const rtpBytes = rtps.reduce((s, r) => s + r.file.size, 0);
  const plan = planMemory(archive.size, rtpBytes, memoryMode);
  const preload: Array<{ dir: string; name: string; data: Uint8Array }> = [];
  const reads: Array<Promise<void>> = [];
  const load = (dir: string, name: string, file: File) =>
    reads.push(file.arrayBuffer().then((b) => void preload.push({ dir, name, data: new Uint8Array(b) })));
  if (plan.game) load(EMFS.gameArchive.slice(0, EMFS.gameArchive.lastIndexOf('/')), 'game.mkxpz', archive);
  if (plan.rtps) for (const r of rtps) load(`${EMFS.systemDir}/mkxp-z/RTP`, r.fileName, r.file);
  await Promise.all(reads);
  mark('archivesRead');
  const useStorage = !plan.game || (!plan.rtps && rtps.length > 0);
  const systemDir = plan.rtps || rtps.length === 0 ? EMFS.systemDir : `${EMFS.opfsMount}/${OPFS.systemDir.join('/')}`;
  const gamePath = plan.game ? EMFS.gameArchive : `${EMFS.opfsMount}/${OPFS.gameArchive(game.id).join('/')}`;
  console.info('[rgss] plan', JSON.stringify({ memory: plan, game: archive.size, rtps: rtps.map((r) => [r.name, r.file.size]), gamePath, systemDir }));

  setPhase('Starting the engine…');
  // Folders made before the engine starts come out read-only (WasmFS), so they are opened up afterwards.
  const made = new Set<string>(['']);
  const preRun = (m: EmscriptenModule) => {
    if (useStorage) m.ENV.OPFS_MOUNT = EMFS.opfsMount;
    const mkdirs = (path: string) => {
      const parts = path.split('/').filter(Boolean);
      for (let i = 1; i <= parts.length; i++) {
        const sub = '/' + parts.slice(0, i).join('/');
        if (made.has(sub)) continue;
        m.FS.createPath('/' + parts.slice(0, i - 1).join('/'), parts[i - 1], true, true);
        made.add(sub);
      }
    };
    for (const dir of [`${EMFS.systemDir}/mkxp-z/RTP`, EMFS.saveDir, EMFS.stateDir, '/rgss/game']) mkdirs(dir);
    for (const f of preload) {
      mkdirs(f.dir);
      m.FS.createDataFile(f.dir, f.name, f.data, true, false, true);
    }
  };
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const box = canvas.getBoundingClientRect();
  nostalgist = await Nostalgist.prepare({
    core: { name: 'mkxp-z', js: core.js, wasm: core.wasm },
    element: canvas,
    size: { width: Math.max(16, Math.round(box.width * dpr)), height: Math.max(16, Math.round(box.height * dpr)) },
    respondToGlobalEvents: true,
    cache: false,
    retroarchConfig: {
      savefile_directory: EMFS.saveDir,
      savestate_directory: EMFS.stateDir,
      // Straight into these folders, not a folder per engine, so mkxp-z's save folder is where SaveSync expects it.
      sort_savefiles_enable: false,
      sort_savestates_enable: false,
      system_directory: systemDir,
      log_verbosity: true,
      libretro_log_level: 1,
      frontend_log_level: 1,
      ...RETROARCH_KEYS,
    },
    retroarchCoreConfig: { 'mkxp-z_saveStateSize': '256' },
    emscriptenModule: {
      preRun: [preRun],
      onExit: () => void backToLibrary(),
      onAbort: (what: unknown) => showError(new PageError(`The game engine stopped: ${String(what)}`)),
    },
    onLog: ({ message, level }) => onLog(message, level),
  });
  mark('enginePrepared');
  const fs = nostalgist.getEmscriptenFS();
  for (const dir of made) if (dir) fs.chmod(dir, 0o777);
  for (const f of preload) {
    const st = fs.stat(`${f.dir}/${f.name}`);
    if (st.size === f.data.length) release(f.data);
  }
  preload.length = 0;
  const module = nostalgist.getEmscripten().Module;
  module.arguments = [...(module.arguments ?? []), gamePath];

  saves = new SaveSync(fs, game.id, `${EMFS.saveDir}/mkxp-z/Saves/${saveFolderName(ini.title)}`);
  const savedCount = await saves.fill();
  console.info(`[rgss] ${savedCount} saved file(s) placed in ${saves.folder}`);

  // Audio may only start from a tap, so the game starts from one.
  await waitForTap(game.title);
  mark('tapped');
  overlay.classList.remove('tap');
  overlay.replaceChildren(statusTitle, statusText, bar, detail);
  setPhase('Starting the game…');
  await nostalgist.start();
  mark('started');
  resumeAudio();
  fitCanvas();
  watchBoot();
  setInterval(() => void syncSaves(), 2000);
  const pad = startGamepads(() => gameApi, { read: readGamepads, onConnected: controllerConnected });
  const showControls = (await getMeta<boolean>(`controls:${game.id}`)) ?? true;
  touchLayout = (await getMeta<TouchLayout>(`touch-layout:${game.id}`)) ?? (await getMeta<TouchLayout>('touch-layout')) ?? null;
  if (showControls && pad.connected) padHidControls = true;
  else if (showControls) toggleControls(true);
  // The menu button goes where it was moved to in "Adjust touch controls".
  followMenuButton(menuBtn, () => touchLayout);
  zoom.enabled = (await getMeta<boolean>('pinch-zoom')) ?? false;
  for (const w of warnings) toast(w, { error: true, timeout: 12000 });
}

function waitForTap(title: string): Promise<void> {
  return new Promise((resolve) => {
    overlay.classList.add('tap');
    overlay.replaceChildren(
      h('button', { class: 'rgss-play', 'aria-label': 'Start the game' }, icon('play', 40)),
      h('p', { class: 'rgss-title' }, title),
      h('p', { class: 'small' }, 'Tap to start'),
    );
    overlay.addEventListener(
      'click',
      () => {
        resumeAudio();
        resolve();
      },
      { once: true },
    );
  });
}

/** Some starts stall before the game's scripts run (seen in testing); a reload fixes them. */
function watchBoot() {
  const slow = setTimeout(() => {
    if (rubyStarted || leaving) return;
    detail.replaceChildren(
      'This is taking a while. ',
      h('button', { class: 'btn secondary', style: 'min-height:34px;padding:0 12px', onClick: () => location.reload() }, 'Start again'),
    );
  }, 25_000);
  setTimeout(() => {
    clearTimeout(slow);
    if (rubyStarted || leaving) return;
    if (!sessionStorage.getItem(RETRY_KEY)) {
      sessionStorage.setItem(RETRY_KEY, '1');
      location.reload();
      return;
    }
    sessionStorage.removeItem(RETRY_KEY);
    showError(new PageError('The game did not start.', 'Try again. If it keeps happening, restart the app.'));
  }, BOOT_TIMEOUT_MS);
}

let lastSaveErrorToast = 0;
async function syncSaves(): Promise<void> {
  if (!saves || !rubyStarted) return;
  try {
    await saves.sync();
  } catch (e) {
    console.error('[rgss] saving failed', e);
    const text = `Saving failed: ${(e as Error)?.message ?? e}`;
    addProblem(text);
    // Shown again (at most every 20 seconds) for as long as it keeps failing: a save that
    // isn't landing must not go unnoticed after one short message. It is tried again every 2 seconds.
    const now = Date.now();
    if (now - lastSaveErrorToast > 20_000) {
      lastSaveErrorToast = now;
      toast(text, { error: true, timeout: 8000 });
    }
  }
}

async function backToLibrary(): Promise<void> {
  if (leaving) return;
  leaving = true;
  try {
    await saves?.sync();
  } catch (e) {
    console.error('[rgss] saving failed', e);
  }
  location.replace('/');
}

// ---- controls and menu ----

/** The game's buttons, for the touch controls and controllers. */
const gameApi = {
  press: (b: Button, down: boolean) => fireKey(BUTTON_KEYS[b], down),
  key: (code: string, down: boolean) => {
    if (TOUCH_KEYS.includes(code)) fireKey(EXTRA_KEYS[code] ?? code, down);
  },
  keys: TOUCH_KEYS,
  started: () => rubyStarted,
} satisfies ShimApi;

/** With a controller in use the touch controls only get in the way: they hide until it goes (as in player.ts). */
function controllerConnected(on: boolean) {
  // Not while the player is adjusting them: hiding them would throw the changes away.
  if (on && controls && isEditingTouchControls(controls)) return;
  if (on && controls) {
    toggleControls(false);
    padHidControls = true;
    toast('Controller connected. The touch controls are hidden while it is connected.');
  } else if (!on && padHidControls) {
    padHidControls = false;
    toggleControls(true);
    toast('Controller disconnected. The touch controls are back.');
  }
}

function toggleControls(on: boolean) {
  if (on && !controls) {
    controls = createTouchControls(() => gameApi, {
      layout: touchLayout,
      menuButton: menuBtn,
      onSave: (layout) => {
        // Kept for this game, and as the starting point for games not adjusted yet (as in player.ts).
        touchLayout = layout;
        void putMeta(`touch-layout:${gameId}`, layout);
        void putMeta('touch-layout', layout);
      },
    });
    stage.appendChild(controls);
  } else if (!on && controls) {
    disposeTouchControls(controls);
    controls.remove();
    controls = null;
  }
}

function showProblems() {
  void alertDialog(
    'Problems in this game',
    h('ul', { class: 'notes mono' }, ...problems.slice(-30).map((t) => h('li', null, t))),
  );
}

function openMenu() {
  const title = document.title;
  const actions = [
    { label: 'Back to library', icon: 'back', onClick: () => void backToLibrary() },
    {
      label: controls ? 'Hide touch controls' : 'Show touch controls',
      icon: 'gamepad',
      onClick: () => {
        padHidControls = false;
        toggleControls(!controls);
        void putMeta(`controls:${gameId}`, !!controls);
      },
    },
    {
      label: 'Adjust touch controls',
      icon: 'move',
      onClick: () => {
        if (!controls) {
          padHidControls = false;
          toggleControls(true);
          void putMeta(`controls:${gameId}`, true);
        }
        if (controls) editTouchControls(controls);
      },
    },
    {
      label: zoom.enabled ? 'Turn off pinch zoom' : 'Turn on pinch zoom',
      icon: 'zoom',
      onClick: () => {
        zoom.enabled = !zoom.enabled;
        void putMeta('pinch-zoom', zoom.enabled);
        toast(zoom.enabled ? 'Pinch zoom is on: spread two fingers on the game to zoom in, pinch them to zoom out.' : 'Pinch zoom is off.');
      },
    },
    { label: 'Controller buttons', icon: 'gamepad', onClick: () => void controllerDialog(TOUCH_KEYS, readGamepads) },
    ...(zoom.zoomed ? [{ label: 'Zoom back out', icon: 'zoom', onClick: () => zoom.reset() }] : []),
    {
      label: 'Restart game',
      icon: 'reload',
      onClick: () => {
        void (async () => {
          await syncSaves();
          location.reload();
        })();
      },
    },
  ];
  if (!isIOS && document.fullscreenEnabled) {
    actions.push({
      label: document.fullscreenElement ? 'Exit full screen' : 'Full screen',
      icon: 'expand',
      onClick: () => {
        if (document.fullscreenElement) void document.exitFullscreen();
        else void stage.requestFullscreen().catch(() => {});
      },
    });
  }
  if (problems.length) actions.push({ label: `Problems (${problems.length})`, icon: 'info', onClick: showProblems });
  actionSheet(title, actions);
}

// Enter, Space and Escape, as on the PC.
for (const type of ['keydown', 'keyup'] as const) {
  window.addEventListener(
    type,
    (e) => {
      const code = EXTRA_KEYS[e.code];
      if (!code || !nostalgist || (e.target instanceof HTMLElement && e.target.closest('button, input, textarea, select'))) return;
      if (type === 'keydown' && e.repeat) return;
      e.preventDefault();
      fireKey(code, type === 'keydown');
    },
    true,
  );
}

window.addEventListener('resize', () => requestAnimationFrame(fitCanvas));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') void syncSaves();
  else void lockScreen();
});
window.addEventListener('pagehide', () => void syncSaves());

async function lockScreen() {
  try {
    if (document.visibilityState === 'visible' && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => {
        wakeLock = null;
      });
    }
  } catch {
    // not allowed right now; fine
  }
}

void lockScreen();
boot().catch(showError);
