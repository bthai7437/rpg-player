/**
 * Save files: importing saves from a game's PC version, and backing saves up
 * to a zip (and restoring them) so they can move between devices.
 *
 * A backup zip holds every saved value, plus copies laid out like the PC
 * version's save folder (save/file1.rpgsave, or Save01.lsd for 2000/2003, or
 * Save1.rxdata and the like for XP/VX/VX Ace), so
 * it also works on a computer.
 */
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import type { PcSave } from '../import/protocol';
import { saveFileForKey as rm2kFileForKey, saveFileName as rm2kSaveName, saveKey as rm2kSaveKey } from '../runtime/easyrpg/game-info';
import { RGSS_SAVE_EXTENSIONS, rgssFileForKey, rgssSaveFileName, SAVE_KEY_PREFIX } from '../runtime/rgss/game-ini';
import { getSaves, putSave, replaceSaves } from '../shared/db';
import { isRgss, type GameRecord, type SaveArea } from '../shared/types';

const BACKUP_INDEX = 'rpg-player-saves.json';

/** MV: "file3.rpgsave" <-> localStorage key "RPG File3". */
function mvKeyForFile(name: string): string | null {
  const m = /^file(\d+)\.rpgsave$/i.exec(name);
  if (m) return `RPG File${Number(m[1])}`;
  if (/^global\.rpgsave$/i.test(name)) return 'RPG Global';
  if (/^config\.rpgsave$/i.test(name)) return 'RPG Config';
  return null;
}

function mvFileForKey(key: string): string | null {
  const m = /^RPG File(\d+)$/.exec(key);
  if (m) return `file${m[1]}.rpgsave`;
  if (key === 'RPG Global') return 'global.rpgsave';
  if (key === 'RPG Config') return 'config.rpgsave';
  return null;
}

/** MZ: "file3.rmmzsave" <-> localforage key "rmmzsave.<gameId>.file3". */
function mzKeyForFile(name: string, mzGameId: number): string | null {
  const m = /^(file\d+|global|config)\.rmmzsave$/i.exec(name);
  return m ? `rmmzsave.${mzGameId}.${m[1].toLowerCase()}` : null;
}

function mzFileForKey(key: string): string | null {
  const m = /^rmmzsave\.\d+\.(file\d+|global|config)$/.exec(key);
  return m ? `${m[1]}.rmmzsave` : null;
}

/** PC mode: a file the game wrote in its save folder ("/game/save/locale.rpgsave"). */
function fsFileForKey(key: string): string | null {
  const m = /^\/game\/save\/([^/]+)$/i.exec(key);
  return m ? m[1] : null;
}

function pcFileName(area: SaveArea, key: string): string | null {
  if (area === 'ls') return mvFileForKey(key);
  if (area === 'lf') return mzFileForKey(key);
  return fsFileForKey(key);
}

/** Where the PC copy of a saved value goes in a backup zip: save/file1.rpgsave, or Save01.lsd (2000/2003), or Save1.rxdata (XP/VX/VX Ace). */
function pcPath(area: SaveArea, key: string): string | null {
  const atTop = area === 'fs' ? (rm2kFileForKey(key) ?? rgssFileForKey(key)) : null;
  if (atTop) return atTop;
  const name = pcFileName(area, key);
  return name ? `save/${name}` : null;
}

/** 2000/2003 and XP/VX/VX Ace saves are binary; MV and MZ saves are text. */
function saveValue(rec: GameRecord, data: Uint8Array): string | Uint8Array {
  return rec.engine === 'rm2k' || isRgss(rec.engine) ? data.slice() : strFromU8(data);
}

function placeFor(rec: GameRecord, fileName: string): { area: SaveArea; key: string } | null {
  const name = fileName.split('/').pop()!.toLowerCase();
  if (rec.engine === 'mv') {
    const key = mvKeyForFile(name);
    return key ? { area: 'ls', key } : null;
  }
  if (rec.engine === 'mz' && rec.mzGameId !== undefined) {
    const key = mzKeyForFile(name, rec.mzGameId);
    return key ? { area: 'lf', key } : null;
  }
  if (rec.engine === 'rm2k') {
    const file = rm2kSaveName(name);
    return file ? { area: 'fs', key: rm2kSaveKey(file) } : null;
  }
  if (isRgss(rec.engine)) {
    const file = rgssSaveFileName(name);
    return file?.endsWith(RGSS_SAVE_EXTENSIONS[rec.engine]) ? { area: 'fs', key: SAVE_KEY_PREFIX + file } : null;
  }
  return null;
}

/** Saves found in an imported PC game's save folder. Returns how many were added. */
export async function importPcSaves(rec: GameRecord, saves: PcSave[]): Promise<number> {
  let n = 0;
  for (const s of saves) {
    if (s.kind !== rec.engine) continue;
    const place = placeFor(rec, s.name);
    if (!place) continue;
    await putSave(rec.id, place.area, place.key, 'bytes' in s ? s.bytes : s.text);
    n++;
  }
  return n;
}

export async function countSaves(gameId: string): Promise<number> {
  return (await getSaves(gameId)).length;
}

interface BackupIndex {
  format: 'rpg-player-saves';
  version: 1;
  game: { id: string; title: string; engine: string; mzGameId?: number };
  exportedAt: string;
  entries: Array<{ area: SaveArea; key: string; file: string; kind: 'text' | 'json' | 'binary' }>;
}

/**
 * The files of a saves backup: the index, each saved value, and (unless
 * `pcCopies` is false) copies laid out like the PC version's save folder.
 * Null when the game has no saves.
 */
export async function savesBackupFiles(rec: GameRecord, pcCopies = true): Promise<Record<string, Uint8Array> | null> {
  const rows = await getSaves(rec.id);
  if (rows.length === 0) return null;
  const files: Record<string, Uint8Array> = {};
  const index: BackupIndex = {
    format: 'rpg-player-saves',
    version: 1,
    game: { id: rec.id, title: rec.title, engine: rec.engine, mzGameId: rec.mzGameId },
    exportedAt: new Date().toISOString(),
    entries: [],
  };
  for (const [i, row] of rows.entries()) {
    const v = row.entry.v;
    let file: string;
    let kind: 'text' | 'json' | 'binary';
    if (typeof v === 'string') {
      file = `data/${i}.txt`;
      kind = 'text';
      files[file] = strToU8(v);
      const pc = pcCopies && pcPath(row.area, row.key);
      if (pc) files[pc] = files[file];
    } else if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
      file = `data/${i}.bin`;
      kind = 'binary';
      files[file] = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      const pc = pcCopies && pcPath(row.area, row.key);
      if (pc) files[pc] = files[file];
    } else if (v instanceof Blob) {
      file = `data/${i}.bin`;
      kind = 'binary';
      files[file] = new Uint8Array(await v.arrayBuffer());
    } else {
      file = `data/${i}.json`;
      kind = 'json';
      files[file] = strToU8(JSON.stringify(v));
    }
    index.entries.push({ area: row.area, key: row.key, file, kind });
  }
  files[BACKUP_INDEX] = strToU8(JSON.stringify(index, null, 2));
  return files;
}

/** Local time as the person's clock shows it, for file names: "2026-12-03 21-40". */
export function fileStamp(d = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}-${two(d.getMinutes())}`;
}

/** A game's title made safe for a file or folder name. */
export function safeFileTitle(title: string): string {
  return title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+|\.+$/g, '').slice(0, 60).trim() || 'Game';
}

export async function exportSaves(rec: GameRecord): Promise<File | null> {
  const files = await savesBackupFiles(rec);
  if (!files) return null;
  const zipped = zipSync(files as Zippable, { level: 6 });
  return new File([zipped as Uint8Array<ArrayBuffer>], `${safeFileTitle(rec.title)} saves ${fileStamp()}.zip`, { type: 'application/zip' });
}

export class RestoreError extends Error {}

/** Biggest backup (packed, and unpacked) that restoring accepts. Real ones are a few megabytes. */
const RESTORE_MAX_BYTES = 512 * 1024 * 1024;
const SAVE_AREAS: readonly SaveArea[] = ['ls', 'lf', 'fs'];

/**
 * Restores saves from a backup zip made by this app (replacing the game's
 * saves), or from PC save files (*.rpgsave / *.rmmzsave / SaveNN.lsd / SaveN.rxdata,
 * .rvdata, .rvdata2), which are added.
 * Returns how many saved values were written.
 */
export async function restoreSaves(rec: GameRecord, file: File): Promise<number> {
  if (file.size > RESTORE_MAX_BYTES) throw new RestoreError('This file is too big to be a save backup.');
  let files: Record<string, Uint8Array>;
  let unpacked = 0;
  let tooBig = false;
  try {
    files = unzipSync(new Uint8Array(await file.arrayBuffer()), {
      // Stops a small zip that unpacks to gigabytes from using up the device's memory.
      filter: (f) => {
        unpacked += f.originalSize;
        if (unpacked > RESTORE_MAX_BYTES) tooBig = true;
        return !tooBig;
      },
    });
  } catch {
    if (tooBig) throw new RestoreError('This backup is too big to restore.');
    // A single PC save file instead of a zip.
    const place = placeFor(rec, file.name);
    if (!place) throw new RestoreError("This isn't a save backup or a save file for this game.");
    await putSave(rec.id, place.area, place.key, saveValue(rec, new Uint8Array(await file.arrayBuffer())));
    return 1;
  }

  if (tooBig) throw new RestoreError('This backup is too big to restore.');

  const indexEntry = Object.keys(files).find((p) => p.split('/').pop() === BACKUP_INDEX);
  if (indexEntry) return restoreIndexed(rec, files, indexEntry);

  let n = 0;
  for (const [path, data] of Object.entries(files)) {
    const place = placeFor(rec, path);
    if (!place) continue;
    await putSave(rec.id, place.area, place.key, saveValue(rec, data));
    n++;
  }
  if (n === 0) throw new RestoreError('No saves for this game were found in that zip.');
  return n;
}

/**
 * Replaces a game's saves with those in a backup made by this app. `indexPath`
 * is where its index is in `files`; the other paths are relative to it. Every
 * entry is checked first, so a damaged backup leaves the saves as they were.
 */
export async function restoreIndexed(rec: GameRecord, files: Record<string, Uint8Array>, indexPath: string): Promise<number> {
  const prefix = indexPath.slice(0, indexPath.length - BACKUP_INDEX.length);
  let index: BackupIndex;
  try {
    index = JSON.parse(strFromU8(files[indexPath])) as BackupIndex;
  } catch {
    throw new RestoreError('This backup is damaged, so nothing was changed.');
  }
  if (!index || typeof index !== 'object' || !index.game || (index.entries !== undefined && !Array.isArray(index.entries))) {
    throw new RestoreError('This backup is damaged, so nothing was changed.');
  }
  if (index.format !== 'rpg-player-saves') throw new RestoreError('This backup was made by a different app.');
  if (index.game.engine !== rec.engine) {
    throw new RestoreError(`This backup is for an ${index.game.engine.toUpperCase()} game, not this one.`);
  }
  // Read and check every entry first, then swap them in all at once, so a damaged
  // backup (or a full device) leaves the game's current saves as they were.
  const rows: Array<{ area: SaveArea; key: string; value: unknown }> = [];
  for (const e of index.entries ?? []) {
    // Anything else can't be a place a save lives, and the database would refuse it mid-restore.
    if (!e || typeof e.key !== 'string' || typeof e.file !== 'string' || !SAVE_AREAS.includes(e.area)) {
      throw new RestoreError('This backup is damaged, so nothing was changed.');
    }
    const data = Object.hasOwn(files, prefix + e.file) ? files[prefix + e.file] : undefined;
    if (!data) continue;
    let value: unknown;
    try {
      value = e.kind === 'text' ? strFromU8(data) : e.kind === 'json' ? JSON.parse(strFromU8(data)) : data.slice().buffer;
    } catch {
      throw new RestoreError('This backup is damaged, so nothing was changed.');
    }
    rows.push({ area: e.area, key: e.key, value });
  }
  if (rows.length === 0) throw new RestoreError('This backup has no saves in it, so nothing was changed.');
  await replaceSaves(rec.id, rows);
  return rows.length;
}

/** Opens the share sheet (iPhone: Save to Files, AirDrop…) or downloads the file. */
export async function shareOrDownload(file: File): Promise<void> {
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: file.name });
      return;
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
