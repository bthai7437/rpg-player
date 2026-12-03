/**
 * Backing up a whole game: its files, its saves and its settings, as one zip
 * the person keeps outside the app (Files, iCloud Drive, a folder on a PC…).
 *
 * The zip is an ordinary game zip with one extra folder (GAME_BACKUP_DIR), so
 * restoring is just adding it with Add game: the import picks up the saves and
 * settings from that folder (see applyGameBackup).
 *
 *   <Title>/index.html, js/…, data/…      the game's files, as stored
 *   <Title>/_rpg-player-backup/game.json  settings
 *   <Title>/_rpg-player-backup/saves/…    saves, in the format of "Back up saves"
 */
import { GAME_BACKUP_DIR } from '../import/protocol';
import { TEXT_ENCODINGS } from '../runtime/easyrpg/game-info';
import { getManifest, getMeta, putGame, putMeta } from '../shared/db';
import { GameFileReader } from '../shared/opfs';
import type { GameRecord } from '../shared/types';
import { sourceBytes, storedZip, ZipCancelled, type ZipSource } from '../shared/zip-writer';
import { fileStamp, restoreIndexed, safeFileTitle, savesBackupFiles } from './saves';
import { cleanLayout } from './touch-layout';

const INFO_FILE = 'game.json';
const SAVES_DIR = 'saves/';
const SAVES_INDEX = 'rpg-player-saves.json';

interface GameBackupInfo {
  format: 'rpg-player-game';
  version: 1;
  title: string;
  engine: string;
  exportedAt: string;
  settings: {
    nwjs?: false;
    encoding?: string;
    controls?: boolean;
    touchLayout?: unknown;
  };
}

export interface BackupProgress {
  done: number;
  total: number;
}

/** File name of a game's backup, e.g. "My Game backup 2026-12-03 21-40.zip". */
export function backupFileName(rec: GameRecord, stamp = fileStamp()): string {
  return `${safeFileTitle(rec.title)} backup ${stamp}.zip`;
}

/** File names for backing up several games at once: games with the same title get "(2)", "(3)"… */
export function backupFileNames(games: readonly GameRecord[], stamp = fileStamp()): string[] {
  const used = new Set<string>();
  return games.map((g) => {
    const base = `${safeFileTitle(g.title)} backup ${stamp}`;
    let name = `${base}.zip`;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n}).zip`;
    used.add(name.toLowerCase());
    return name;
  });
}

/**
 * Makes the backup zip of one game. It points at the stored files rather than
 * copying them, so it needs next to no memory or space; reading every file
 * once (for the zip's checksums) is what takes the time.
 */
export async function makeGameBackup(
  rec: GameRecord,
  opts: { onProgress?: (p: BackupProgress) => void; cancelled?: () => boolean; fileName?: string } = {},
): Promise<File> {
  const manifest = await getManifest(rec.id);
  if (!manifest) throw new Error("This game's file list is missing, so it can't be backed up.");
  const folder = safeFileTitle(rec.title);
  const reader = new GameFileReader(rec.id);

  // Look up every stored file, a few at a time.
  const files: File[] = new Array(manifest.paths.length);
  let next = 0;
  const lane = async () => {
    while (next < manifest.paths.length) {
      const i = next++;
      if (opts.cancelled?.()) return;
      files[i] = await reader.read(i);
    }
  };
  await Promise.all(Array.from({ length: 8 }, lane));
  if (opts.cancelled?.()) throw new ZipCancelled();

  const sources: ZipSource[] = manifest.paths.map((p, i) => ({ name: `${folder}/${p}`, data: files[i] }));

  const extra = `${folder}/${GAME_BACKUP_DIR}/`;
  const info: GameBackupInfo = {
    format: 'rpg-player-game',
    version: 1,
    title: rec.title,
    engine: rec.engine,
    exportedAt: new Date().toISOString(),
    settings: {},
  };
  if (rec.nwjs === false) info.settings.nwjs = false;
  if (rec.easyrpg?.encoding) info.settings.encoding = rec.easyrpg.encoding;
  const controls = await getMeta<boolean>(`controls:${rec.id}`).catch(() => undefined);
  if (typeof controls === 'boolean') info.settings.controls = controls;
  const layout = await getMeta<unknown>(`touch-layout:${rec.id}`).catch(() => undefined);
  if (layout) info.settings.touchLayout = layout;
  sources.push({ name: extra + INFO_FILE, data: new TextEncoder().encode(JSON.stringify(info, null, 2)) });

  const saves = await savesBackupFiles(rec, false);
  for (const [path, data] of Object.entries(saves ?? {})) sources.push({ name: extra + SAVES_DIR + path, data });

  const total = sourceBytes(sources);
  let done = 0;
  let last = 0;
  opts.onProgress?.({ done, total });
  const blob = await storedZip(sources, {
    cancelled: opts.cancelled,
    onBytes: (n) => {
      done += n;
      const now = Date.now();
      if (now - last > 100) {
        last = now;
        opts.onProgress?.({ done, total });
      }
    },
  });
  opts.onProgress?.({ done: total, total });
  return new File([blob], opts.fileName ?? backupFileName(rec), { type: 'application/zip' });
}

/**
 * After adding a game from one of its backups: puts back its settings and
 * saves. Returns how many saved items came back, and notes on anything that
 * could not be restored.
 */
export async function applyGameBackup(rec: GameRecord, files: Record<string, Uint8Array>): Promise<{ saves: number; notes: string[] }> {
  const notes: string[] = [];
  const has = (p: string) => Object.hasOwn(files, p);

  if (has(INFO_FILE)) {
    let info: Partial<GameBackupInfo> | null = null;
    try {
      info = JSON.parse(new TextDecoder().decode(files[INFO_FILE])) as Partial<GameBackupInfo>;
    } catch {
      notes.push("The game's settings in this backup are damaged, so the defaults are used.");
    }
    const s = info && typeof info === 'object' && info.format === 'rpg-player-game' && info.settings && typeof info.settings === 'object' ? info.settings : null;
    if (s) {
      let changed = false;
      if (s.nwjs === false && (rec.engine === 'mv' || rec.engine === 'mz')) {
        rec.nwjs = false;
        changed = true;
      }
      if (rec.engine === 'rm2k' && typeof s.encoding === 'string' && TEXT_ENCODINGS.some((e) => e.code === s.encoding)) {
        rec.easyrpg = { ...rec.easyrpg, encoding: s.encoding };
        changed = true;
      }
      if (changed) await putGame(rec);
      if (typeof s.controls === 'boolean') await putMeta(`controls:${rec.id}`, s.controls);
      if (s.touchLayout && typeof s.touchLayout === 'object') await putMeta(`touch-layout:${rec.id}`, cleanLayout(s.touchLayout));
    }
  }

  let saves = 0;
  if (has(SAVES_DIR + SAVES_INDEX)) {
    try {
      saves = await restoreIndexed(rec, files, SAVES_DIR + SAVES_INDEX);
    } catch (e) {
      notes.push(`The saves in this backup could not be restored: ${(e as Error).message}`);
    }
  }
  return { saves, notes };
}

/** Whether this browser can write backups straight into a folder the person picks (Chrome, Edge on computers and Android). */
export function canPickFolder(): boolean {
  return typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
}

/** Asks for a folder to save backups in. Null when the person closes the picker. Call it straight from a tap. */
export async function pickBackupFolder(): Promise<FileSystemDirectoryHandle | null> {
  const pick = (window as unknown as { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker;
  try {
    return await pick.call(window, { id: 'rpg-player-backups', mode: 'readwrite', startIn: 'documents' });
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') return null;
    throw e;
  }
}

/** Writes a file into a picked folder, replacing one with the same name. */
export async function writeToFolder(dir: FileSystemDirectoryHandle, file: File): Promise<void> {
  const fh = await dir.getFileHandle(file.name, { create: true });
  const w = await (fh as FileSystemFileHandle & { createWritable(): Promise<FileSystemWritableFileStream> }).createWritable();
  try {
    await file.stream().pipeTo(w);
  } catch (e) {
    await w.abort().catch(() => {});
    throw e;
  }
}
