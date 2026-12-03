/**
 * Automatic backup of the app's games and saves, outside the app.
 *
 * Folder mode (Chrome and Edge, where a web app can write into a folder): the
 * person links a folder once. Each game is copied there once, as
 * "<Title>.zip" (the same zip as "Back up game"), and its saves as
 * "<Title> saves.zip", which is replaced whenever the saves change. File names
 * never change, so the folder doesn't fill up with dated copies, and a big
 * game is only written again if its zip goes missing from the folder.
 *
 * Elsewhere (iPhone, Safari, Firefox) nothing can be written without a tap, so
 * the library shows a reminder (weekly unless the person picks daily or
 * monthly). One tap makes the same files for
 * whatever is new or changed and opens the share sheet (Save to Files).
 */
import { deleteMeta, getMeta, getSaves, listGames, putMeta } from '../shared/db';
import type { GameRecord } from '../shared/types';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { confirmDialog, progressDialog, toast } from './dialogs';
import { formatBytes, isIOS } from './dom';
import { canPickFolder, makeGameBackup, pickBackupFolder, writeToFolder } from './game-backup';
import { currentPath } from './router';
import { safeFileTitle, savesBackupFiles } from './saves';

const DIR_KEY = 'auto-backup:dir';
const FOLDER_STATE_KEY = 'auto-backup:folder';
const SHARE_STATE_KEY = 'auto-backup:share';
const REMIND_KEY = 'auto-backup:remind';

const DAY_MS = 24 * 60 * 60_000;
/** Reminder choices, in days (0: off). Weekly unless the person picks another. */
export const REMIND_CHOICES: ReadonlyArray<[number, string]> = [
  [1, 'Every day'],
  [7, 'Every week'],
  [30, 'Every month'],
  [0, 'Never'],
];
const REMIND_DEFAULT_DAYS = 7;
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
    const games = await listGames();
    prune(state, games);
    let written = 0;
    const copied: string[] = [];
    try {
      for (const g of games) {
        const st = nameFor(state, g);
        const zipName = `${st.name}.zip`;
        if (opts.games !== false && (!st.game || !(await fileExists(dir, zipName)))) {
          // The game zip holds its saves too, so the saves are up to date after it.
          const fp = await savesFingerprint(g.id);
          await writeToFolder(dir, await makeGameBackup(g, { fileName: zipName }));
          st.game = true;
          st.saves = fp;
          written++;
          copied.push(g.title);
        } else if (st.game) {
          const fp = await savesFingerprint(g.id);
          if (fp !== (st.saves ?? '') && fp !== '') {
            const file = await savesZip(g, st.name);
            if (file) {
              await writeToFolder(dir, file);
              written++;
            }
            st.saves = fp;
          }
        }
        if (written) state.lastAt = Date.now();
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
    if (copied.length) toast(copied.length === 1 ? `Copied ${copied[0]} to "${dir.name}".` : `Copied ${copied.length} games to "${dir.name}".`);
    else if (opts.report) toast(written ? `Backup updated in "${dir.name}".` : 'Everything is already backed up.');
    return written;
  });
  return result ?? null;
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** Backs up to the linked folder after a short pause, so several triggers make one run. */
export function autoBackupSoon(delay = 3000): void {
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

/** Days between reminders, 0 for none. */
export async function reminderDays(): Promise<number> {
  const v = await getMeta<unknown>(REMIND_KEY).catch(() => undefined);
  return typeof v === 'number' && REMIND_CHOICES.some(([d]) => d === v) ? v : REMIND_DEFAULT_DAYS;
}

export async function setReminderDays(days: number): Promise<void> {
  await putMeta(REMIND_KEY, days);
  changed();
}

interface Pending {
  games: GameRecord[];
  saves: GameRecord[];
}

/** What isn't backed up yet: games never backed up, and games whose saves changed since. */
async function pendingChanges(state: State, games: GameRecord[]): Promise<Pending> {
  const out: Pending = { games: [], saves: [] };
  for (const g of games) {
    const st = state.games[g.id];
    if (!st?.game) out.games.push(g);
    else {
      const fp = await savesFingerprint(g.id);
      if (fp !== '' && fp !== (st.saves ?? '')) out.saves.push(g);
    }
  }
  return out;
}

export interface ReminderInfo {
  /** When something was last backed up, if ever. */
  lastAt?: number;
  pending: Pending;
}

/** Whether to show the backup reminder now, and what it is about. Null when it isn't due. */
export async function reminderDue(now = Date.now()): Promise<ReminderInfo | null> {
  if (canPickFolder()) return null;
  const days = await reminderDays();
  if (days === 0) return null;
  const games = await listGames();
  if (games.length === 0) return null;
  const state = await readState(SHARE_STATE_KEY);
  if (state.quietSince === undefined) {
    // Starts counting from the first time the app has games.
    state.quietSince = now;
    await putMeta(SHARE_STATE_KEY, state);
    return null;
  }
  if (now - Math.max(state.quietSince, state.lastAt ?? 0) < days * DAY_MS) return null;
  prune(state, games);
  const pending = await pendingChanges(state, games);
  if (pending.games.length === 0 && pending.saves.length === 0) return null;
  return { lastAt: state.lastAt, pending };
}

/** "Later" on the reminder: quiet until the next one is due. */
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
    const games = await listGames();
    const state = await readState(SHARE_STATE_KEY);
    prune(state, games);
    const pending = await pendingChanges(state, games);
    const todo = [...pending.games, ...pending.saves];
    if (todo.length === 0) {
      toast('Everything is already backed up.');
      state.lastAt = Date.now();
      await putMeta(SHARE_STATE_KEY, state);
      changed();
      return;
    }

    let stop = false;
    const dlg = progressDialog('Backing up', () => (stop = true));
    const files: File[] = [];
    const after: Array<() => void> = [];
    try {
      for (const [i, g] of todo.entries()) {
        if (stop) throw new Error('cancelled');
        const st = nameFor(state, g);
        const fp = await savesFingerprint(g.id);
        const label = todo.length === 1 ? g.title : `${i + 1} of ${todo.length}: ${g.title}`;
        if (!st.game) {
          files.push(
            await makeGameBackup(g, {
              fileName: `${st.name}.zip`,
              cancelled: () => stop,
              onProgress: (p) => dlg.update(label, p.total ? p.done / p.total : null, `${formatBytes(p.done)} of ${formatBytes(p.total)}`),
            }),
          );
          after.push(() => {
            st.game = true;
            st.saves = fp;
          });
        } else {
          dlg.update(label, null);
          const f = await savesZip(g, st.name);
          if (f) files.push(f);
          after.push(() => (st.saves = fp));
        }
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
    for (const fn of after) fn();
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

/** "3 days ago", "today", for "Last backup". */
export function agoText(at: number | undefined, now = Date.now()): string {
  if (!at) return 'never';
  const mins = Math.round((now - at) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}
