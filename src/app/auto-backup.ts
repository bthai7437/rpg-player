/**
 * Automatic backup of the app's games and saves, outside the app.
 *
 * What a backup folder holds (names never change, so nothing piles up):
 *   <Title>.zip                 each game, with its saves and settings (as "Back up game"),
 *                               written once
 *   <Title> saves.zip           its saves, replaced when they change
 *   RPG Player settings.json    app-wide settings (touch controls, controller buttons, zoom)
 *   RPG Maker XP RTP.zip …      each RTP added in Settings, written once
 * "Restore from backup" in Settings puts all of it back (restore-all.ts).
 *
 * Folder mode (Chrome and Edge, where a web app can write into a folder): the
 * person links a folder once and it is kept up to date. A big game or RTP is
 * only written again if its zip goes missing from the folder.
 *
 * Elsewhere (iPhone, Safari, Firefox) nothing can be written without a tap, so
 * the library shows "Last backup: …" with a Back up link, and asks (at most
 * weekly, never during play, with "Don't ask again") only when there are new
 * games or saves. Back up makes the same files for whatever is new or changed
 * and opens the share sheet (Save to Files).
 */
import { deleteMeta, getManifest, getMeta, getSaves, listGames, putMeta } from '../shared/db';
import { GameFileReader, opfsRoot } from '../shared/opfs';
import { isRm2kRtp, listRtps, RTP_LABELS, type RtpKind, type RtpRecord } from '../shared/rtp';
import type { GameRecord } from '../shared/types';
import { storedZip } from '../shared/zip-writer';
import { rtpFileName, SETTINGS_FILE } from '../shared/backup-files';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { alertDialog, confirmDialog, progressDialog, toast } from './dialogs';
import { formatBytes, h, isIOS } from './dom';
import { canPickFolder, makeGameBackup, pickBackupFolder, writeToFolder } from './game-backup';
import { currentPath } from './router';
import { rgssRtpPaths } from './rtp';
import { safeFileTitle, savesBackupFiles } from './saves';

const DIR_KEY = 'auto-backup:dir';
const FOLDER_STATE_KEY = 'auto-backup:folder';
const SHARE_STATE_KEY = 'auto-backup:share';
const REMIND_KEY = 'auto-backup:remind';

/** At most how often the app asks to back up (only when there are new games or saves). */
const ASK_EVERY_MS = 7 * 24 * 60 * 60_000;
/** How often the app checks for changed saves while it is open (folder mode), so a save is copied within about a minute. */
const CHECK_EVERY_MS = 60_000;

/** What has been backed up for one game. */
interface GameState {
  /** File name without ".zip", fixed the first time the game is backed up. */
  name: string;
  /** The game's zip has been written. */
  game?: boolean;
  /** Fingerprint of the saves last backed up ("" for none). */
  saves?: string;
}

interface State {
  games: Record<string, GameState>;
  /** Fingerprint of the app settings last backed up. */
  settings?: string;
  /** RTPs backed up: when each was added to the app. */
  rtps?: Partial<Record<RtpKind, number>>;
  /** Last time anything was backed up. */
  lastAt?: number;
  /** Share mode: when the reminder was last closed, or when tracking started. */
  quietSince?: number;
  /** Folder mode: the last error, shown in Settings. */
  error?: string;
}

type Perm = 'granted' | 'prompt' | 'denied';
type DirHandle = FileSystemDirectoryHandle & {
  queryPermission(o: { mode: 'readwrite' }): Promise<Perm>;
  requestPermission(o: { mode: 'readwrite' }): Promise<Perm>;
};

const listeners = new Set<() => void>();
/** Calls `fn` whenever the backup status changes. Returns a function that stops it. */
export function onAutoBackupChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function changed() {
  for (const fn of listeners) fn();
}

async function readState(key: string): Promise<State> {
  const s = await getMeta<State>(key).catch(() => undefined);
  return s && typeof s === 'object' && s.games ? s : { games: {} };
}

/** Gives each game a file name, kept from then on. Games with the same title get "(2)", "(3)"… */
function nameFor(state: State, g: GameRecord): GameState {
  const known = state.games[g.id];
  if (known) return known;
  const used = new Set(Object.values(state.games).map((s) => s.name.toLowerCase()));
  const base = safeFileTitle(g.title);
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()) || used.has(`${name} saves`.toLowerCase()); n++) name = `${base} (${n})`;
  return (state.games[g.id] = { name });
}

/** Forgets games that were deleted from the app. Their files stay in the folder. */
function prune(state: State, games: GameRecord[]) {
  const ids = new Set(games.map((g) => g.id));
  for (const id of Object.keys(state.games)) if (!ids.has(id)) delete state.games[id];
}

/** A short fingerprint of a game's saves, to tell whether they changed. "" when it has none. */
export async function savesFingerprint(gameId: string): Promise<string> {
  const rows = await getSaves(gameId);
  if (rows.length === 0) return '';
  const parts: Uint8Array[] = [];
  for (const r of rows) {
    parts.push(strToU8(`\u0000${r.area}\u0000${r.key}\u0000`));
    const v = r.entry.v;
    if (typeof v === 'string') parts.push(strToU8(v));
    else if (v instanceof ArrayBuffer) parts.push(new Uint8Array(v));
    else if (ArrayBuffer.isView(v)) parts.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    else if (v instanceof Blob) parts.push(new Uint8Array(await v.arrayBuffer()));
    else parts.push(strToU8(JSON.stringify(v) ?? ''));
  }
  return fingerprint(parts);
}

async function fingerprint(parts: Uint8Array[]): Promise<string> {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    all.set(p, at);
    at += p.length;
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', all));
  return Array.from(hash.subarray(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The saves zip of one game, under a fixed name. Null when it has no saves. */
async function savesZip(g: GameRecord, name: string): Promise<File | null> {
  const files = await savesBackupFiles(g);
  if (!files) return null;
  const zipped = zipSync(files as Zippable, { level: 6 });
  return new File([zipped as Uint8Array<ArrayBuffer>], `${name} saves.zip`, { type: 'application/zip' });
}

// ---------------------------------------------------------------------------
// App settings and RTPs


/** App-wide settings kept in a backup. Per-game settings travel in each game's zip. */
export const APP_SETTING_KEYS = ['touch-layout', 'pinch-zoom', 'gamepad-map'] as const;

export interface SettingsBackup {
  format: 'rpg-player-settings';
  version: 1;
  settings: Partial<Record<(typeof APP_SETTING_KEYS)[number], unknown>>;
}

export async function settingsSnapshot(): Promise<{ text: string; fp: string }> {
  const settings: SettingsBackup['settings'] = {};
  for (const k of APP_SETTING_KEYS) {
    const v = await getMeta<unknown>(k).catch(() => undefined);
    if (v !== undefined) settings[k] = v;
  }
  const fp = Object.keys(settings).length ? await fingerprint([strToU8(JSON.stringify(settings))]) : '';
  const backup: SettingsBackup = { format: 'rpg-player-settings', version: 1, settings };
  return { text: JSON.stringify(backup, null, 2), fp };
}

/** The zip of an RTP, which adding back in Settings (or "Restore from backup") takes as is. */
export async function makeRtpBackup(rec: RtpRecord): Promise<File> {
  const name = rtpFileName(rec.kind);
  if (isRm2kRtp(rec.kind)) {
    const manifest = rec.storeId ? await getManifest(rec.storeId) : undefined;
    if (!rec.storeId || !manifest) throw new Error(`The ${RTP_LABELS[rec.kind]}'s files are missing.`);
    const reader = new GameFileReader(rec.storeId);
    const sources = [];
    for (const [i, p] of manifest.paths.entries()) sources.push({ name: p, data: await reader.read(i) });
    return new File([await storedZip(sources)], name, { type: 'application/zip' });
  }
  // XP/VX/VX Ace RTPs are already kept as a zip (the .mkxpz archive).
  let dir = await opfsRoot();
  const path = rgssRtpPaths(rec.kind).archive;
  for (const part of path.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
  const file = await (await dir.getFileHandle(path[path.length - 1])).getFile();
  return new File([file], name, { type: 'application/zip' });
}

// ---------------------------------------------------------------------------
// What needs backing up

interface Item {
  /** What the progress dialog shows. */
  label: string;
  /** Game zips and RTPs: big, written once. */
  big: boolean;
  game?: GameRecord;
  make(opts: { cancelled?: () => boolean; onProgress?: (done: number, total: number) => void }): Promise<File | null>;
  /** Marks it as backed up in the state, once the file is safely out. */
  done(): void;
}

/**
 * Everything that isn't backed up yet: games never copied (or whose zip went
 * missing, when `exists` can tell), saves that changed, app settings that
 * changed, and RTPs not copied yet.
 */
async function planItems(state: State, opts: { bigItems: boolean; exists?: (name: string) => Promise<boolean> }): Promise<Item[]> {
  const items: Item[] = [];
  const games = await listGames();
  prune(state, games);
  for (const g of games) {
    const st = nameFor(state, g);
    const zipName = `${st.name}.zip`;
    const fp = await savesFingerprint(g.id);
    const missing = !st.game || (opts.exists && !(await opts.exists(zipName)));
    if (missing) {
      if (!opts.bigItems) continue;
      items.push({
        label: g.title,
        big: true,
        game: g,
        make: (o) => makeGameBackup(g, { fileName: zipName, cancelled: o.cancelled, onProgress: o.onProgress && ((p) => o.onProgress!(p.done, p.total)) }),
        // The game zip holds its saves too, so they are up to date after it.
        done: () => {
          st.game = true;
          st.saves = fp;
        },
      });
    } else if (fp !== '' && fp !== (st.saves ?? '')) {
      items.push({ label: `${g.title} (saves)`, big: false, game: g, make: () => savesZip(g, st.name), done: () => (st.saves = fp) });
    }
  }

  const settings = await settingsSnapshot();
  if (settings.fp !== (state.settings ?? '') || (settings.fp && opts.exists && !(await opts.exists(SETTINGS_FILE)))) {
    items.push({
      label: 'App settings',
      big: false,
      make: async () => new File([settings.text], SETTINGS_FILE, { type: 'application/json' }),
      done: () => (state.settings = settings.fp),
    });
  }

  const rtps = await listRtps().catch(() => [] as RtpRecord[]);
  const kept = (state.rtps ??= {});
  for (const k of Object.keys(kept) as RtpKind[]) if (!rtps.some((r) => r.kind === k)) delete kept[k];
  if (opts.bigItems) {
    for (const r of rtps) {
      if (kept[r.kind] === r.addedAt && !(opts.exists && !(await opts.exists(rtpFileName(r.kind))))) continue;
      items.push({ label: RTP_LABELS[r.kind], big: true, make: () => makeRtpBackup(r), done: () => (kept[r.kind] = r.addedAt) });
    }
  }
  return items;
}

/** Runs `fn` unless a backup is already running here or in another tab. */
let running = false;
async function exclusive<T>(fn: () => Promise<T>): Promise<T | undefined> {
  if (running) return undefined;
  running = true;
  try {
    if (navigator.locks?.request) {
      return await navigator.locks.request('rpg-player-auto-backup', { ifAvailable: true }, async (lock) => (lock ? fn() : undefined));
    }
    return await fn();
  } finally {
    running = false;
  }
}

// ---------------------------------------------------------------------------
// Folder mode

export interface FolderStatus {
  /** The linked folder's name, or null when none is linked. */
  folder: string | null;
  /** "prompt": the browser needs the person's OK again before writing (after a restart). */
  permission: Perm | null;
  lastAt?: number;
  error?: string;
}

async function linkedDir(): Promise<DirHandle | null> {
  if (!canPickFolder()) return null;
  return ((await getMeta<DirHandle>(DIR_KEY).catch(() => undefined)) ?? null) as DirHandle | null;
}

export async function folderStatus(): Promise<FolderStatus> {
  const dir = await linkedDir();
  if (!dir) return { folder: null, permission: null };
  const state = await readState(FOLDER_STATE_KEY);
  const permission = await dir.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt' as const);
  return { folder: dir.name, permission, lastAt: state.lastAt, error: state.error };
}

/** Asks for a folder and starts backing up into it. Call it straight from a tap. */
export async function linkFolder(): Promise<boolean> {
  const dir = (await pickBackupFolder()) as DirHandle | null;
  if (!dir) return false;
  await putMeta(DIR_KEY, dir);
  // A different folder starts empty, so everything goes in again.
  await putMeta(FOLDER_STATE_KEY, { games: {} } satisfies State);
  changed();
  void backUpToFolder({ games: true, report: true });
  return true;
}

export async function unlinkFolder(): Promise<void> {
  await deleteMeta(DIR_KEY);
  await deleteMeta(FOLDER_STATE_KEY);
  changed();
}

/** After the browser restarted: asks again for the OK to write into the folder. Call it straight from a tap. */
export async function resumeFolder(): Promise<boolean> {
  const dir = await linkedDir();
  if (!dir) return false;
  const p = await dir.requestPermission({ mode: 'readwrite' }).catch(() => 'denied' as const);
  changed();
  if (p !== 'granted') return false;
  void backUpToFolder({ games: true, report: true });
  return true;
}

async function fileExists(dir: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * Brings the linked folder up to date: writes the zip of each game that isn't
 * there yet, and the saves zip of each game whose saves changed. Game zips are
 * left for later while a game is playing (`games: false`), as reading a whole
 * game could make it stutter.
 *
 * `report` shows a message when done (from "Back up now"). Returns how many
 * files were written, or null when nothing could run.
 */
export async function backUpToFolder(opts: { games?: boolean; report?: boolean } = {}): Promise<number | null> {
  const dir = await linkedDir();
  if (!dir) return null;
  if ((await dir.queryPermission({ mode: 'readwrite' }).catch(() => 'prompt')) !== 'granted') {
    changed();
    return null;
  }
  const result = await exclusive(async () => {
    const state = await readState(FOLDER_STATE_KEY);
    const items = await planItems(state, { bigItems: opts.games !== false, exists: (name) => fileExists(dir, name) });
    let written = 0;
    const copied: string[] = [];
    try {
      for (const item of items) {
        const file = await item.make({});
        if (file) {
          await writeToFolder(dir, file);
          written++;
          if (item.big) copied.push(item.label);
        }
        item.done();
        state.lastAt = Date.now();
        delete state.error;
        await putMeta(FOLDER_STATE_KEY, state);
      }
      if (!items.length) {
        delete state.error;
        await putMeta(FOLDER_STATE_KEY, state);
      }
    } catch (e) {
      const err = e as DOMException;
      state.error =
        err?.name === 'NotFoundError'
          ? `The folder "${dir.name}" can't be found. It may have been moved or deleted. Pick it again.`
          : err?.name === 'QuotaExceededError'
            ? 'The drive with the backup folder is full.'
            : `Something went wrong: ${err?.message ?? String(e)}`;
      await putMeta(FOLDER_STATE_KEY, state);
      changed();
      if (opts.report) toast(`Backup stopped. ${state.error}`, { error: true });
      return written;
    }
    changed();
    if (copied.length) toast(copied.length === 1 ? `Copied ${copied[0]} to "${dir.name}".` : `Copied ${copied.length} items to "${dir.name}".`);
    else if (opts.report) toast(written ? `Backup updated in "${dir.name}".` : 'Everything is already backed up.');
    return written;
  });
  return result ?? null;
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** Backs up to the linked folder after a short pause, so several triggers make one run. */
export function autoBackupSoon(delay = 3000): void {
  // Without a folder there is nothing to write, but the library's "Last backup" line may change.
  if (!canPickFolder()) return changed();
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    const playing = currentPath().startsWith('/play/');
    void backUpToFolder({ games: !playing }).catch((e) => console.warn('Automatic backup failed', e));
  }, delay);
}

/** Starts automatic backup to the linked folder: now, every few minutes, when the app is hidden, and on leaving a game. */
export function startAutoBackup(): void {
  if (!canPickFolder()) return;
  autoBackupSoon(5000);
  setInterval(() => autoBackupSoon(0), CHECK_EVERY_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') autoBackupSoon(0);
  });
  window.addEventListener('hashchange', () => {
    if (!currentPath().startsWith('/play/')) autoBackupSoon(1000);
  });
}

// ---------------------------------------------------------------------------
// Reminder mode (no folder access)

/** Whether the library may ask to back up when there are new games or saves ("Don't ask again" turns it off). */
export async function askToBackUp(): Promise<boolean> {
  return (await getMeta<unknown>(REMIND_KEY).catch(() => undefined)) !== false;
}

export async function setAskToBackUp(on: boolean): Promise<void> {
  await putMeta(REMIND_KEY, on);
  changed();
}

export interface ReminderInfo {
  /** When something was last backed up, if ever. */
  lastAt?: number;
  /** How many games have new files or saves not backed up. */
  count: number;
  /** Whether to ask now: there are new games or saves, and it hasn't asked for a week. */
  ask: boolean;
}

/**
 * Where backups can't be automatic: when the last backup was, and whether to
 * ask now. Null in folder mode, or with no games.
 */
export async function reminderDue(now = Date.now()): Promise<ReminderInfo | null> {
  if (canPickFolder()) return null;
  const games = await listGames();
  if (games.length === 0) return null;
  const state = await readState(SHARE_STATE_KEY);
  if (state.quietSince === undefined) {
    // Starts counting from the first time the app has games.
    state.quietSince = now;
    await putMeta(SHARE_STATE_KEY, state);
  }
  const items = await planItems(state, { bigItems: true });
  const count = items.filter((i) => i.game).length;
  const ask = count > 0 && (await askToBackUp()) && now - Math.max(state.quietSince, state.lastAt ?? 0) >= ASK_EVERY_MS;
  return { lastAt: state.lastAt, count, ask };
}

/** "Later" on the question: asks again in a week at the soonest. */
export async function snoozeReminder(): Promise<void> {
  const state = await readState(SHARE_STATE_KEY);
  state.quietSince = Date.now();
  await putMeta(SHARE_STATE_KEY, state);
  changed();
}

/** After "Back up game" or "Back up all games": those games count as backed up, saves included. */
export async function markGamesBackedUp(games: readonly GameRecord[]): Promise<void> {
  if (canPickFolder()) return;
  const state = await readState(SHARE_STATE_KEY);
  if (state.quietSince === undefined) state.quietSince = Date.now();
  for (const g of games) {
    const st = nameFor(state, g);
    st.game = true;
    st.saves = await savesFingerprint(g.id);
  }
  state.lastAt = Date.now();
  await putMeta(SHARE_STATE_KEY, state);
  changed();
}

/** After "Back up saves" for one game. */
export async function markSavesBackedUp(g: GameRecord): Promise<void> {
  if (canPickFolder()) return;
  const state = await readState(SHARE_STATE_KEY);
  const st = state.games[g.id];
  if (!st?.game) return; // the game itself still needs backing up
  st.saves = await savesFingerprint(g.id);
  await putMeta(SHARE_STATE_KEY, state);
  changed();
}

let sharing = false;

/**
 * "Back up" on the reminder (and "Back up changes" in Settings): makes the zip
 * of each game not backed up yet and the saves zip of each game whose saves
 * changed, then hands them all to the share sheet. File names stay the same
 * each time, so Files offers to replace the old copy.
 */
export async function backUpChanges(): Promise<void> {
  if (sharing) return;
  sharing = true;
  try {
    const state = await readState(SHARE_STATE_KEY);
    const items = await planItems(state, { bigItems: true });
    if (items.length === 0) {
      toast('Everything is already backed up.');
      state.lastAt = Date.now();
      await putMeta(SHARE_STATE_KEY, state);
      changed();
      return;
    }

    let stop = false;
    const dlg = progressDialog('Backing up', () => (stop = true));
    const files: File[] = [];
    try {
      for (const [i, item] of items.entries()) {
        if (stop) throw new Error('cancelled');
        const label = items.length === 1 ? item.label : `${i + 1} of ${items.length}: ${item.label}`;
        dlg.update(label, null);
        const f = await item.make({
          cancelled: () => stop,
          onProgress: (done, total) => dlg.update(label, total ? done / total : null, `${formatBytes(done)} of ${formatBytes(total)}`),
        });
        if (f) files.push(f);
      }
    } catch (e) {
      dlg.close();
      if (stop) return void toast('Backup cancelled.');
      toast(`Couldn't make the backup: ${(e as Error).message}`, { error: true });
      return;
    }
    dlg.close();

    const size = formatBytes(files.reduce((n, f) => n + f.size, 0));
    const what = files.length === 1 ? `"${files[0].name}" (${size})` : `${files.length} files (${size})`;
    // Sharing needs a fresh tap, so ask for one.
    const ok = await confirmDialog(
      'Backup ready',
      isIOS ? `${what}. Tap Save, then "Save to Files" and pick your backup folder. If asked, choose Replace.` : `${what}.`,
      isIOS ? 'Save' : 'Download',
    );
    if (!ok) return;
    if (!(await shareFiles(files))) return;
    for (const item of items) item.done();
    state.lastAt = Date.now();
    await putMeta(SHARE_STATE_KEY, state);
    changed();
  } finally {
    sharing = false;
  }
}

/** Share sheet, or downloads. False when the person closed the share sheet. */
async function shareFiles(files: File[]): Promise<boolean> {
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.canShare?.({ files })) {
    try {
      await navigator.share({ files });
      return true;
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError') return false;
    }
  }
  for (const f of files) {
    const url = URL.createObjectURL(f);
    const a = document.createElement('a');
    a.href = url;
    a.download = f.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10 * 60_000);
    // Browsers drop downloads started too close together.
    await new Promise((r) => setTimeout(r, 400));
  }
  return true;
}

// ---------------------------------------------------------------------------
// Telling people why

const NOTE_SHOWN_KEY = 'backup-note-shown';

/** The highlighted explanation: why backups matter here, and how to make one. */
export function backupWhy(): HTMLElement {
  return h(
    'div',
    { class: 'callout' },
    h('p', null, h('strong', null, 'Your games and saves live only in this app.'), ' Deleting the app, or clearing the browser\'s data, deletes them.'),
    canPickFolder()
      ? h('p', null, 'Turn on Automatic backup in Settings and pick a folder. The app then copies everything there by itself.')
      : h(
          'p',
          null,
          isIOS ? 'iPhone doesn\'t let apps save files by themselves, so back up now and then:' : 'This browser doesn\'t let apps save files by themselves, so back up now and then:',
        ),
    canPickFolder()
      ? ''
      : h(
          'ol',
          null,
          h('li', null, 'Tap Back up in the library.'),
          h('li', null, isIOS ? 'Tap Save, then "Save to Files".' : 'Save the files.'),
          h('li', null, isIOS ? 'Pick a folder in iCloud Drive. Choose Replace if asked.' : 'Keep them in one folder.'),
        ),
    h('p', null, 'To get everything back, use Restore from backup in Settings.'),
  );
}

/** "Why?" next to "Last backup". */
export function showBackupWhy(): Promise<void> {
  return alertDialog('Keep your saves safe', backupWhy());
}

/** Once, after the first game is added, where backups can't be automatic. */
export async function firstGameNote(): Promise<void> {
  if (canPickFolder()) return;
  if (await getMeta<boolean>(NOTE_SHOWN_KEY).catch(() => true)) return;
  await putMeta(NOTE_SHOWN_KEY, true);
  await showBackupWhy();
}
