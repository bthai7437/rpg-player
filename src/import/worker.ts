/// <reference lib="webworker" />
/**
 * Import worker: unpacks a game archive into the browser's private storage.
 * Runs off the main thread so the page stays responsive, and writes with
 * synchronous file handles, which only workers have and Safari supports best.
 *
 * Zips are read by the app's own reader (zip.ts), which unpacks each file
 * straight into storage. RAR, 7z and other archives go through 7-Zip
 * (sevenzip.ts), and so do zips that use compression the own reader lacks.
 */
import sevenZipWasmUrl from '7z-wasm/7zz.wasm?url';
import { putManifest } from '../shared/db';
import { detectEngine, type Detection } from '../shared/engines';
import { lookupKey, normalizeRelPath } from '../shared/paths';
import { patiently, shardOf } from '../shared/opfs';
import { ENGINE_LABELS, isRgss, PLAYABLE_ENGINES, type Engine } from '../shared/types';
import { pickTitle as pickRm2kTitle, saveFileName as rm2kSaveName } from '../runtime/easyrpg/game-info';
import { pickTitle as pickRgssTitle, rgssSaveFileName } from '../runtime/rgss/game-ini';
import { detectRtp, isRm2kRtp, listRtps, RTP_LABELS, type RtpKind } from '../shared/rtp';
import { makeFilterContext, pcSaveKind, shouldSkip, type PcSaveKind } from './filter';
import { GAME_BACKUP_DIR, isFolderSource, type FolderFile, type FolderSource, type ImportErrorCode, type ImportMessage, type ImportPhase, type ImportRequest, type ImportResult, type PcSave, type SystemInfo } from './protocol';
import { extractArchive, listArchive, SevenZipError, type ArchiveInput, type ExtractTarget, type SevenZipLoader } from './sevenzip';
import { MAX_ENTRIES, sniffArchiveType, ZipError, ZipReader, type ZipEntry } from './zip';

declare const self: DedicatedWorkerGlobalScope;

class ImportError extends Error {
  constructor(
    readonly code: ImportErrorCode,
    message: string,
    readonly engine?: Engine,
  ) {
    super(message);
  }
}

function post(msg: ImportMessage) {
  self.postMessage(msg);
}

/** Files whose contents we also read, to learn the title, version and so on. */
const META_FILES = new Set(['data/system.json', 'js/rpg_core.js', 'js/rmmz_core.js', 'index.html', 'package.json', 'rpg_rt.ini', 'game.ini']);

/** Files read into memory whole (game info, PC saves) must be smaller than these. */
const META_MAX_BYTES = 16 * 1024 * 1024;
const SAVE_MAX_BYTES = 32 * 1024 * 1024;
/** Most PC saves taken from one archive, and their size together (they are held in memory). */
const SAVES_MAX_COUNT = 500;
const SAVES_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
/** The same for the saves and settings in a backup made by the app (also held in memory). */
const BACKUP_MAX_COUNT = 2000;
const BACKUP_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const BACKUP_PREFIX = GAME_BACKUP_DIR.toLowerCase() + '/';

const LANES = 4;
const CHUNK = 1024 * 1024;
/** Copying out of 7-Zip's temporary file waits mostly on opening files, so more at once helps. */
const COPY_LANES = 8;
/** How much of the temporary file is given back at a time as files move out of it. */
const SHRINK_STEP = 32 * 1024 * 1024;

self.onmessage = (e: MessageEvent<ImportRequest>) => {
  if (e.data?.type !== 'start') return;
  run(e.data).catch((err: unknown) => {
    if (err instanceof ImportError) {
      post({ type: 'error', code: err.code, message: err.message, engine: err.engine });
    } else if (err instanceof ZipError) {
      post({ type: 'error', code: err.code, message: err.message });
    } else if (err instanceof SevenZipError) {
      post({ type: 'error', code: err.code, message: archiveErrorText(err) });
    } else if ((err as DOMException)?.name === 'QuotaExceededError') {
      post({ type: 'error', code: 'storage-full', message: 'Not enough storage space on this device.' });
    } else {
      post({ type: 'error', code: 'failed', message: String((err as Error)?.message ?? err), detail: String((err as Error)?.stack ?? '') });
    }
  });
};

function archiveErrorText(err: SevenZipError): string {
  switch (err.code) {
    case 'encrypted':
      return 'This archive is password-protected. Extract it on a computer with its password, then zip the game folder and add the zip.';
    case 'not-archive':
      return "This file isn't a zip, rar or 7z archive the app can open, or it's damaged.";
    case 'damaged':
      return 'This archive is damaged or incomplete. It may not have finished downloading: download it again and add the new copy.';
    default:
      return err.message;
  }
}

async function run({ file, gameId, rtp }: ImportRequest): Promise<void> {
  const mode: PlanMode = rtp ? 'rtp' : 'game';
  post({ type: 'progress', phase: 'reading', done: 0, total: 1 });
  if (isFolderSource(file)) return importFolder(file, gameId, mode);
  const kind = sniffArchiveType(new Uint8Array(await file.slice(0, 8).arrayBuffer()));
  if (kind !== 'rar' && kind !== '7z') {
    const zip = new ZipReader(file);
    let entries: ZipEntry[] | null = null;
    try {
      entries = await zip.readEntries();
    } catch (e) {
      // Not a zip this reader understands: 7-Zip knows many more formats, and damaged zips.
      if (!(e instanceof ZipError)) throw e;
    }
    if (entries) {
      const items = entries.flatMap((entry) => {
        if (entry.isDirectory) return [];
        const path = normalizeRelPath(entry.name);
        return path ? [{ item: entry, path, size: entry.size, encrypted: entry.encrypted }] : [];
      });
      const plan = planImport(items, 'zip', mode);
      const plain = (e: ZipEntry) => e.method === 0 || e.method === 8;
      if (plan.keep.every((f) => plain(f.item)) && plan.saveFiles.every((f) => plain(f.item))) {
        return importZip(file, gameId, zip, plan);
      }
      // Deflate64, BZIP2, LZMA and the like: 7-Zip unpacks those.
    }
  }
  return importArchive(file, gameId, mode);
}

// --- Deciding what to keep ---

interface PlanItem<T> {
  item: T;
  /** Normalized path inside the archive. */
  path: string;
  size: number;
  encrypted: boolean;
}

interface Planned<T> extends PlanItem<T> {
  /** Path relative to the game's folder. */
  rel: string;
}

interface Plan<T> {
  det: Detection;
  keep: Planned<T>[];
  saveFiles: Array<Planned<T> & { kind: PcSaveKind }>;
  /** Files of GAME_BACKUP_DIR: saves and settings from a backup made by the app. */
  backupFiles: Planned<T>[];
  warnings: string[];
  totalBytes: number;
  /** Set when the archive is an RTP rather than a game. */
  rtp?: RtpKind;
}

/** What the archive should hold: a game, or an RTP for Settings. */
type PlanMode = 'game' | 'rtp';

/** What was picked, as messages name it. */
type SourceWord = 'zip' | 'archive' | 'folder';

/** Finds the game in an archive's file list and picks its files. `what` names the archive in messages. */
function planImport<T>(files: PlanItem<T>[], what: SourceWord, mode: PlanMode = 'game'): Plan<T> {
  if (mode === 'rtp') return planRtp(files, what);
  const det = detectEngine(files.map((f) => f.path));
  if (det.engine === 'unknown') {
    if (det.hint === 'nested-archive') {
      throw new ImportError('nested-archive', `This ${what} contains another archive (${det.innerArchive}). Unpack it first and add the inner file.`);
    }
    if (det.hint === 'exe-only') {
      throw new ImportError('exe-only', `This ${what} only has .exe files. The game may be packed into a single .exe, which can't be opened here.`);
    }
    throw new ImportError('no-game', `No RPG Maker game was found in this ${what}.`);
  }
  if (!PLAYABLE_ENGINES.includes(det.engine)) {
    throw new ImportError(
      'unsupported-engine',
      `This is an ${ENGINE_LABELS[det.engine]} game. This version of the app plays MV, MZ and 2000/2003 games; support for ${ENGINE_LABELS[det.engine]} is planned.`,
      det.engine,
    );
  }
  // 2000/2003 and XP/VX/VX Ace games have no page of their own: the app has one for them (runtime/easyrpg, runtime/rgss).
  if (!det.entry && (det.engine === 'mv' || det.engine === 'mz')) {
    throw new ImportError('no-entry', 'This MV/MZ game has no index.html, so it cannot start.', det.engine);
  }

  // Pick the game's own files.
  const rootLower = det.root.toLowerCase();
  const inRoot = files.filter((f) => f.path.toLowerCase().startsWith(rootLower)).map((f) => ({ ...f, rel: f.path.slice(det.root.length) }));
  const ctx = makeFilterContext(inRoot.map((f) => f.rel.toLowerCase()));

  const warnings: string[] = [];
  const keep: Planned<T>[] = [];
  const saveFiles: Array<Planned<T> & { kind: PcSaveKind }> = [];
  const seen = new Set<string>();
  let duplicates = 0;
  // PC saves are held in memory on their way in, so there is a limit to how many come along.
  let saveBytes = 0;
  let savesSkipped = 0;
  const backupFiles: Planned<T>[] = [];
  let backupBytes = 0;
  for (const f of inRoot) {
    if (f.rel.toLowerCase().startsWith(BACKUP_PREFIX)) {
      if (backupFiles.length >= BACKUP_MAX_COUNT || backupBytes + f.size > BACKUP_MAX_TOTAL_BYTES) {
        throw new ImportError('damaged', `The saves in this backup are too big to bring in.`);
      }
      backupBytes += f.size;
      backupFiles.push(f);
      continue;
    }
    const kind = pcSaveKind(f.rel);
    if (kind) {
      if (f.size > SAVE_MAX_BYTES) warnings.push(`Skipped the PC save ${f.rel}: it is too big to be a save file.`);
      else if (saveFiles.length >= SAVES_MAX_COUNT || saveBytes + f.size > SAVES_MAX_TOTAL_BYTES) savesSkipped++;
      else {
        saveBytes += f.size;
        saveFiles.push({ ...f, kind });
      }
      continue;
    }
    if (shouldSkip(f.rel, ctx)) continue;
    const key = lookupKey(f.rel);
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    keep.push(f);
  }
  if (savesSkipped > 0) warnings.push(`${savesSkipped} PC saves were left out: the archive holds more saves than can be brought in at once.`);
  if (duplicates > 0) warnings.push(`${duplicates} files had the same name as another file (ignoring letter case) and were skipped.`);
  if (keep.some((f) => f.encrypted)) {
    throw new ImportError(
      'encrypted',
      what !== 'archive'
        ? 'This zip is password-protected. Unzip it on a computer and zip it again without a password.'
        : 'This archive is password-protected. Extract it on a computer with its password, then zip the game folder and add the zip.',
    );
  }
  return { det, keep, saveFiles, backupFiles, warnings, totalBytes: keep.reduce((n, f) => n + f.size, 0) };
}

/** An RTP's files: those in its asset folders, whichever RTP it is. */
function planRtp<T>(files: PlanItem<T>[], what: SourceWord): Plan<T> {
  const found = detectRtp(files.map((f) => f.path));
  if ('error' in found) {
    if (found.error === 'is-game') {
      throw new ImportError('no-game', `This ${what} holds a game, not an RTP. Add games from the library.`);
    }
    if (files.some((f) => f.path.toLowerCase().endsWith('.exe')) && files.length < 20) {
      throw new ImportError(
        'exe-only',
        `This ${what} has the RTP's installer, which only runs on Windows. Install the RTP on a PC, then zip the installed RTP folder and add that zip.`,
      );
    }
    throw new ImportError('no-game', `No RTP was found in this ${what}. Zip the RTP folder itself (the one with "Graphics" and "Audio" folders, or "CharSet" and "Music" folders for 2000/2003) and add that zip.`);
  }
  const warnings: string[] = [];
  const keep: Planned<T>[] = [];
  const seen = new Set<string>();
  for (const { index, rel } of found.keep) {
    const key = lookupKey(rel);
    if (seen.has(key)) continue;
    seen.add(key);
    keep.push({ ...files[index], rel });
  }
  if (keep.some((f) => f.encrypted)) {
    throw new ImportError('encrypted', `This ${what} is password-protected. Unzip it on a computer and zip it again without a password.`);
  }
  const engine: Engine = isRm2kRtp(found.kind) ? 'rm2k' : found.kind === 'Standard' ? 'xp' : found.kind === 'RPGVX' ? 'vx' : 'vxace';
  return { det: { engine, root: found.root }, keep, saveFiles: [], backupFiles: [], warnings, totalBytes: keep.reduce((n, f) => n + f.size, 0), rtp: found.kind };
}

// --- Storage ---

interface GameFolder {
  dir: FileSystemDirectoryHandle;
  shard(index: number): Promise<FileSystemDirectoryHandle>;
}

async function openGameFolder(gameId: string): Promise<GameFolder> {
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch {
    throw new ImportError('no-opfs', "This browser doesn't offer the private storage the app needs.");
  }
  const games = await root.getDirectoryHandle('games', { create: true });
  const dir = await games.getDirectoryHandle(gameId, { create: true });
  const fdir = await dir.getDirectoryHandle('f', { create: true });
  const shards = new Map<string, Promise<FileSystemDirectoryHandle>>();
  return {
    dir,
    shard(i: number) {
      const name = shardOf(i);
      let p = shards.get(name);
      if (!p) {
        p = patiently(() => fdir.getDirectoryHandle(name, { create: true }));
        shards.set(name, p);
      }
      return p;
    },
  };
}

/** Sends progress at most every 120 ms. */
function reporter(phase: ImportPhase, total: number) {
  let last = 0;
  let done = 0;
  return {
    add(n: number, file?: string) {
      done += n;
      const now = Date.now();
      if (now - last > 120) {
        last = now;
        post({ type: 'progress', phase, done, total, file });
      }
    },
    flush() {
      last = Date.now();
      post({ type: 'progress', phase, done, total });
    },
  };
}

// --- Zips, with the app's own reader ---

async function importZip(file: File, gameId: string, zip: ZipReader, plan: Plan<ZipEntry>): Promise<void> {
  const { keep, saveFiles, warnings, totalBytes } = plan;
  await checkSpace(totalBytes);
  const folder = await openGameFolder(gameId);

  const meta = new Map<string, Uint8Array>();
  const progress = reporter('copying', totalBytes);
  const damaged: string[] = [];

  let next = 0;
  // What each lane is doing, for diagnosing stalls from the debugger.
  const lanes: LaneState[] = [];
  (self as unknown as { __importLanes: LaneState[] }).__importLanes = lanes;
  const lane = async (n: number) => {
    const st: LaneState = (lanes[n] = { index: -1, file: '', stage: 'idle' });
    for (;;) {
      const i = next++;
      if (i >= keep.length) {
        st.stage = 'finished';
        return;
      }
      const f = keep[i];
      st.index = i;
      st.file = f.rel;
      st.stage = 'folder';
      const metaKey = f.rel.toLowerCase();
      const collect = META_FILES.has(metaKey) && f.size <= META_MAX_BYTES ? ([] as Uint8Array[]) : undefined;
      const dir = await folder.shard(i);
      try {
        await writeFile(dir, String(i), zip.read(f.item), (bytes) => progress.add(bytes, f.rel), collect, st);
      } catch (err) {
        if (err instanceof ZipError && (err.code === 'crc' || err.code === 'damaged')) {
          damaged.push(f.rel);
          continue;
        }
        throw err;
      }
      if (collect) meta.set(metaKey, concat(collect));
    }
  };
  await Promise.all(Array.from({ length: Math.min(LANES, keep.length) }, (_, n) => lane(n)));
  progress.flush();

  if (damaged.length) {
    warnings.push(`${damaged.length} files were damaged in the zip and may be missing in the game: ${listSome(damaged)}`);
  }

  // PC saves are small files: text for MV/MZ, binary for 2000/2003.
  const saves: SaveData[] = [];
  for (const s of saveFiles) {
    try {
      const parts: Uint8Array[] = [];
      for await (const c of zip.read(s.item)) parts.push(c);
      saves.push({ kind: s.kind, rel: s.rel, data: concat(parts) });
    } catch {
      warnings.push(`Could not read the PC save ${s.rel}.`);
    }
  }
  const backup = new Map<string, Uint8Array>();
  for (const b of plan.backupFiles) {
    const parts: Uint8Array[] = [];
    for await (const c of zip.read(b.item)) parts.push(c);
    backup.set(b.rel, concat(parts));
  }
  await finishImport(file, gameId, plan, meta, saves, zip.nameEncoding, backup);
}

// --- RAR, 7z and everything else, with 7-Zip ---

/** Loads 7-Zip on first use; the compiled program is reused for each run. */
const sevenZip: SevenZipLoader = (() => {
  let wasm: Promise<WebAssembly.Module> | null = null;
  return {
    wasm() {
      wasm ??= fetch(sevenZipWasmUrl)
        .then((r) => {
          if (!r.ok) throw new Error(`Could not load 7-Zip (HTTP ${r.status}).`);
          return r.arrayBuffer();
        })
        .then((bytes) => WebAssembly.compile(bytes));
      wasm.catch(() => (wasm = null));
      return wasm;
    },
    async factory() {
      return (await import('7z-wasm')).default as unknown as (opts: Record<string, unknown>) => Promise<unknown>;
    },
  };
})();

async function importArchive(file: File, gameId: string, mode: PlanMode): Promise<void> {
  const input: ArchiveInput = { kind: 'file', file, name: file.name };
  const listing = await listArchive(sevenZip, input);
  if (listing.multiVolume) {
    throw new ImportError(
      'multi-volume',
      'This archive is split into several files (like .part1.rar and .part2.rar). The app opens single-file archives only for now. On a computer, extract it, then zip the game folder and add the zip.',
    );
  }
  if (listing.items.length > MAX_ENTRIES) {
    throw new ImportError('damaged', `This archive has ${listing.items.length.toLocaleString()} files in it, more than any game; it can't be added.`);
  }
  const items = listing.items.flatMap((item) => {
    if (item.isDir) return [];
    const path = normalizeRelPath(item.path);
    return path ? [{ item, path, size: item.size, encrypted: item.encrypted }] : [];
  });
  const plan = planImport(items, 'archive', mode);
  const { keep, saveFiles, warnings, totalBytes } = plan;

  // Everything kept passes through the temporary file, which shrinks as files
  // move out, so the peak is the game plus its largest file.
  const largest = keep.reduce((n, f) => Math.max(n, f.size), 0);
  await checkSpace(totalBytes + largest);
  const folder = await openGameFolder(gameId);

  const targets = new Map<string, ExtractTarget>();
  for (const f of keep) targets.set(lookupKey(f.path), { collect: META_FILES.has(f.rel.toLowerCase()) && f.size <= META_MAX_BYTES });
  for (const s of saveFiles) targets.set(lookupKey(s.path), { memoryOnly: true });
  for (const b of plan.backupFiles) targets.set(lookupKey(b.path), { memoryOnly: true });

  const packHandle = await openPackFile(folder.dir);
  let removePack = true;
  try {
    const unpackTotal = items.reduce((n, f) => n + f.size, 0);
    const unpacking = reporter('unpacking', unpackTotal);
    post({ type: 'progress', phase: 'unpacking', done: 0, total: unpackTotal });
    const out = await extractArchive(sevenZip, input, {
      targets,
      keyOf: (p) => {
        const path = normalizeRelPath(p);
        return path === null ? null : lookupKey(path);
      },
      pack: {
        write: (data, at) => packHandle.write(data, { at }),
        read: (into, at) => packHandle.read(into, { at }),
      },
      onBytes: (n) => unpacking.add(n),
    });
    unpacking.flush();

    const damaged = new Set(out.damaged.map((p) => lookupKey(normalizeRelPath(p) ?? p)));
    const bad: string[] = [];
    const placed = keep.map((f) => {
      const got = out.files.get(lookupKey(f.path));
      if (!got || damaged.has(lookupKey(f.path)) || got.size !== f.size) bad.push(f.rel);
      return got;
    });
    if (bad.length) warnings.push(`${bad.length} files were damaged in the archive and may be missing in the game: ${listSome(bad)}`);

    // Copy each file out of the temporary file, last first, cutting it down as we go.
    const meta = new Map<string, Uint8Array>();
    keep.forEach((f, i) => {
      const data = placed[i]?.data;
      if (data) meta.set(f.rel.toLowerCase(), data);
    });
    const copying = reporter('copying', totalBytes);
    post({ type: 'progress', phase: 'copying', done: 0, total: totalBytes });
    const order = keep.map((_, i) => i).sort((a, b) => (placed[b]?.start ?? -1) - (placed[a]?.start ?? -1));
    const finished = new Array<boolean>(order.length).fill(false);
    let cut = 0;
    let next = 0;
    let packLength = out.packEnd;
    const lane = async () => {
      const buf = new Uint8Array(CHUNK);
      for (;;) {
        const j = next++;
        if (j >= order.length) return;
        const i = order[j];
        const got = placed[i];
        const dir = await folder.shard(i);
        const fh = await patiently(() => dir.getFileHandle(String(i), { create: true }));
        const h = await patiently(
          () => fh.createSyncAccessHandle(),
          (late) => late.close(),
        );
        try {
          const start = got?.start ?? -1;
          const size = start >= 0 ? got!.size : 0;
          for (let o = 0; o < size; o += CHUNK) {
            const n = Math.min(CHUNK, size - o);
            const part = buf.subarray(0, n);
            const read = packHandle.read(part, { at: start + o });
            if (read < n) part.fill(0, Math.max(0, read));
            let w = 0;
            while (w < n) {
              const m = h.write(part.subarray(w), { at: o + w });
              if (m <= 0) throw new Error('Could not write to storage');
              w += m;
            }
            copying.add(n, keep[i].rel);
          }
        } finally {
          h.close();
        }
        finished[j] = true;
        // Everything from the first copied-out file onwards is no longer needed:
        // give it back to the device every few MB.
        while (cut < order.length && finished[cut]) cut++;
        const free = cut > 0 ? (placed[order[cut - 1]]?.start ?? -1) : -1;
        if (free >= 0 && packLength - free >= SHRINK_STEP) {
          packHandle.truncate(free);
          packLength = free;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(COPY_LANES, order.length) }, () => lane()));
    copying.flush();

    const saves: SaveData[] = [];
    for (const s of saveFiles) {
      const data = out.files.get(lookupKey(s.path))?.data;
      if (data) saves.push({ kind: s.kind, rel: s.rel, data });
      else warnings.push(`Could not read the PC save ${s.rel}.`);
    }
    const backup = new Map<string, Uint8Array>();
    for (const b of plan.backupFiles) {
      const data = out.files.get(lookupKey(b.path))?.data;
      if (!data) throw new ImportError('damaged', 'The saves in this backup are damaged.');
      backup.set(b.rel, data);
    }
    packHandle.close();
    removePack = false;
    await folder.dir.removeEntry(PACK_NAME).catch(() => {});
    await finishImport(file, gameId, plan, meta, saves, 'utf-8', backup);
  } finally {
    if (removePack) {
      try {
        packHandle.close();
      } catch {
        // already closed
      }
    }
  }
}

const PACK_NAME = 'unpacking.tmp';

async function openPackFile(dir: FileSystemDirectoryHandle): Promise<FileSystemSyncAccessHandle> {
  const fh = await patiently(() => dir.getFileHandle(PACK_NAME, { create: true }));
  if (!('createSyncAccessHandle' in fh)) {
    throw new ImportError('failed', "This browser can't unpack .rar or .7z files. Update it, or add the game as a .zip.");
  }
  const h = await patiently(
    () => fh.createSyncAccessHandle(),
    (late) => late.close(),
  );
  h.truncate(0);
  return h;
}

// --- Unzipped folders ---

/** Reads a folder's file list: the one given, or by walking the folder. Reports how many files it has found. */
async function listFolder(src: FolderSource): Promise<FolderFile[]> {
  const tooMany = () =>
    new ImportError('damaged', `This folder has more than ${MAX_ENTRIES.toLocaleString()} files in it, more than any game. Pick the game's own folder.`);
  if (src.files) {
    if (src.files.length > MAX_ENTRIES) throw tooMany();
    return src.files;
  }
  if (!src.dir) return [];
  const out: FolderFile[] = [];
  const found = reporter('reading', 0);
  const walk = async (dir: FileSystemDirectoryHandle, prefix: string): Promise<void> => {
    const entries = (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values();
    for await (const handle of entries) {
      const path = prefix + handle.name;
      if (handle.kind === 'directory') {
        await walk(handle as FileSystemDirectoryHandle, path + '/');
      } else {
        if (out.length >= MAX_ENTRIES) throw tooMany();
        out.push({ path, file: await (handle as FileSystemFileHandle).getFile() });
        found.add(1);
      }
    }
  };
  await walk(src.dir, src.name + '/');
  found.flush();
  return out;
}

/** A file in the folder that can no longer be read: moved, deleted or changed after it was picked. */
class UnreadableFile extends Error {}

/** The contents of a picked file, a piece at a time. Read errors become UnreadableFile (Chrome reports them as a "network error"). */
async function* fileChunks(file: File): AsyncGenerator<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = file.stream().getReader();
  } catch (e) {
    throw new UnreadableFile(String(e));
  }
  try {
    for (;;) {
      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await reader.read();
      } catch (e) {
        throw new UnreadableFile(String(e));
      }
      if (part.done) return;
      yield part.value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function importFolder(src: FolderSource, gameId: string, mode: PlanMode): Promise<void> {
  const listed = await listFolder(src);
  const items = listed.flatMap((f) => {
    const path = normalizeRelPath(f.path);
    return path ? [{ item: f.file, path, size: f.file.size, encrypted: false }] : [];
  });
  const plan = planImport(items, 'folder', mode);
  const { keep, saveFiles, warnings, totalBytes } = plan;
  await checkSpace(totalBytes);
  const folder = await openGameFolder(gameId);

  const meta = new Map<string, Uint8Array>();
  const progress = reporter('copying', totalBytes);
  post({ type: 'progress', phase: 'copying', done: 0, total: totalBytes });
  const missing: string[] = [];
  let next = 0;
  const lane = async () => {
    const st: LaneState = { index: -1, file: '', stage: 'idle' };
    for (;;) {
      const i = next++;
      if (i >= keep.length) return;
      const f = keep[i];
      st.index = i;
      st.file = f.rel;
      const metaKey = f.rel.toLowerCase();
      const collect = META_FILES.has(metaKey) && f.size <= META_MAX_BYTES ? ([] as Uint8Array[]) : undefined;
      const dir = await folder.shard(i);
      try {
        await writeFile(dir, String(i), fileChunks(f.item), (bytes) => progress.add(bytes, f.rel), collect, st);
      } catch (err) {
        if (err instanceof UnreadableFile) {
          missing.push(f.rel);
          continue;
        }
        throw err;
      }
      if (collect) meta.set(metaKey, concat(collect));
    }
  };
  await Promise.all(Array.from({ length: Math.min(LANES, keep.length) }, () => lane()));
  progress.flush();
  if (missing.length) {
    warnings.push(`${missing.length === 1 ? '1 file' : `${missing.length} files`} could not be read from the folder and may be missing in the game: ${listSome(missing)}`);
  }

  const saves: SaveData[] = [];
  for (const s of saveFiles) {
    try {
      saves.push({ kind: s.kind, rel: s.rel, data: new Uint8Array(await s.item.arrayBuffer()) });
    } catch {
      warnings.push(`Could not read the PC save ${s.rel}.`);
    }
  }
  const backup = new Map<string, Uint8Array>();
  for (const b of plan.backupFiles) {
    try {
      backup.set(b.rel, new Uint8Array(await b.item.arrayBuffer()));
    } catch {
      throw new ImportError('damaged', 'The saves in this backup could not be read.');
    }
  }
  await finishImport(src, gameId, plan, meta, saves, 'utf-8', backup);
}

// --- The end of both ---

interface SaveData {
  kind: PcSaveKind;
  rel: string;
  data: Uint8Array;
}

async function finishImport<T>(
  file: { name: string },
  gameId: string,
  plan: Plan<T>,
  meta: Map<string, Uint8Array>,
  saves: SaveData[],
  nameEncoding: string,
  backup: Map<string, Uint8Array> = new Map(),
): Promise<void> {
  const { det, keep, warnings, totalBytes } = plan;
  post({ type: 'progress', phase: 'finishing', done: totalBytes, total: totalBytes });
  await putManifest({ id: gameId, paths: keep.map((k) => k.rel), sizes: keep.map((k) => k.size) });

  // PC saves are small files: text for MV/MZ, binary for 2000/2003 and XP/VX/VX Ace.
  const pcSaves: PcSave[] = saves.flatMap((s): PcSave[] => {
    if (s.kind === 'rm2k') return [{ kind: 'rm2k', name: rm2kSaveName(s.rel) ?? s.rel, bytes: s.data.slice() }];
    if (s.kind === 'rgss') return isRgss(det.engine) ? [{ kind: det.engine, name: rgssSaveFileName(s.rel) ?? s.rel, bytes: s.data.slice() }] : [];
    return [{ kind: s.kind, name: s.rel.slice(5).toLowerCase(), text: new TextDecoder().decode(s.data) }];
  });

  // A 2000/2003 game that relies on the RTP ("FullPackageFlag" off), when none was added.
  if (!plan.rtp && det.engine === 'rm2k' && !/^\s*FullPackageFlag\s*=\s*1/im.test(new TextDecoder('latin1').decode(meta.get('rpg_rt.ini') ?? new Uint8Array()))) {
    const rtps = await listRtps().catch(() => []);
    if (!rtps.some((r) => isRm2kRtp(r.kind))) {
      warnings.push('This game may use pictures and sounds from the RPG Maker 2000/2003 RTP. If some are missing, add your own copy of the RTP in Settings, under RTPs.');
    }
  }

  const system = parseSystem(meta.get('data/system.json'));
  const result: ImportResult = {
    engine: det.engine,
    engineVersion: readVersion(meta.get(det.engine === 'mz' ? 'js/rmmz_core.js' : 'js/rpg_core.js')),
    title: plan.rtp
      ? RTP_LABELS[plan.rtp]
      : det.engine === 'rm2k'
        ? pickRm2kTitle(meta.get('rpg_rt.ini'), det.root, file.name, nameEncoding)
        : isRgss(det.engine)
          ? pickRgssTitle(meta.get('game.ini'), det.root, file.name)
          : pickTitle(system, meta.get('index.html'), meta.get('package.json'), file.name),
    entry: det.entry ?? '',
    fileCount: keep.length,
    sizeBytes: totalBytes,
    system,
    pcSaves,
    warnings,
    nameEncoding,
    rtp: plan.rtp,
    backup: backup.size ? Object.fromEntries([...backup].map(([rel, data]) => [rel.slice(BACKUP_PREFIX.length), data])) : undefined,
  };
  post({ type: 'done', result });
}

function listSome(names: string[]): string {
  return `${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}`;
}

async function checkSpace(needed: number): Promise<void> {
  try {
    const est = await navigator.storage.estimate();
    if (est.quota && est.usage !== undefined && est.quota - est.usage < needed * 1.02) {
      const mb = (n: number) => Math.round(n / 1048576);
      throw new ImportError(
        'storage-full',
        `This game needs about ${mb(needed)} MB, but only ${mb(est.quota - est.usage)} MB of space is available to the app.`,
      );
    }
  } catch (e) {
    if (e instanceof ImportError) throw e;
    // estimate() missing or failing is not fatal
  }
}

interface LaneState {
  index: number;
  file: string;
  stage: string;
}

async function writeFile(
  dir: FileSystemDirectoryHandle,
  name: string,
  chunks: AsyncGenerator<Uint8Array>,
  onBytes: (n: number) => void,
  collect: Uint8Array[] | undefined,
  st: LaneState,
): Promise<void> {
  st.stage = 'create file';
  const fh = await patiently(() => dir.getFileHandle(name, { create: true }));
  if ('createSyncAccessHandle' in fh) {
    st.stage = 'open file';
    const h = await patiently(
      () => fh.createSyncAccessHandle(),
      (late) => late.close(),
    );
    try {
      h.truncate(0);
      let at = 0;
      st.stage = 'read zip';
      for await (const c of chunks) {
        st.stage = 'write';
        let w = 0;
        while (w < c.length) {
          const n = h.write(c.subarray(w), { at: at + w });
          if (n <= 0) throw new Error('Could not write to storage');
          w += n;
        }
        at += c.length;
        collect?.push(c);
        onBytes(c.length);
        st.stage = 'read zip';
      }
      st.stage = 'flush';
      h.flush();
    } catch (e) {
      try {
        h.truncate(0);
      } catch {
        // ignore
      }
      throw e;
    } finally {
      h.close();
    }
    return;
  }
  // Fallback for browsers without sync handles (they have createWritable instead).
  st.stage = 'open file';
  const writable = fh as FileSystemFileHandle & { createWritable(): Promise<FileSystemWritableFileStream> };
  const w = await patiently(
    () => writable.createWritable(),
    (late) => void late.abort().catch(() => {}),
  );
  try {
    for await (const c of chunks) {
      await w.write(c as Uint8Array<ArrayBuffer>);
      collect?.push(c);
      onBytes(c.length);
    }
    await w.close();
  } catch (e) {
    await w.abort().catch(() => {});
    throw e;
  }
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function text(bytes?: Uint8Array): string {
  if (!bytes) return '';
  return new TextDecoder().decode(bytes).replace(/^﻿/, '');
}

function parseSystem(bytes?: Uint8Array): SystemInfo {
  if (!bytes) return {};
  try {
    const s = JSON.parse(text(bytes));
    return {
      gameTitle: typeof s.gameTitle === 'string' ? s.gameTitle : undefined,
      title1Name: typeof s.title1Name === 'string' ? s.title1Name : undefined,
      title2Name: typeof s.title2Name === 'string' ? s.title2Name : undefined,
      hasEncryptedImages: !!s.hasEncryptedImages,
      hasEncryptedAudio: !!s.hasEncryptedAudio,
      encryptionKey: typeof s.encryptionKey === 'string' ? s.encryptionKey : undefined,
      mzGameId: typeof s.advanced?.gameId === 'number' ? s.advanced.gameId : undefined,
    };
  } catch {
    return {};
  }
}

function readVersion(bytes?: Uint8Array): string | undefined {
  const m = /RPGMAKER_VERSION\s*=\s*["']([\d.]+)["']/.exec(text(bytes?.subarray(0, 65536)));
  return m?.[1];
}

function pickTitle(system: SystemInfo, indexHtml?: Uint8Array, packageJson?: Uint8Array, fileName?: string): string {
  if (system.gameTitle?.trim()) return system.gameTitle.trim();
  const t = /<title>([^<]*)<\/title>/i.exec(text(indexHtml))?.[1]?.trim();
  if (t) return t;
  try {
    const name = JSON.parse(text(packageJson)).name;
    if (typeof name === 'string' && name.trim()) return name.trim();
  } catch {
    // ignore
  }
  return (fileName ?? 'Game').replace(/\.(zip|rar|7z)$/i, '');
}
