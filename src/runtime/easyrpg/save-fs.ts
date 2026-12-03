/**
 * The save folder EasyRPG writes to, kept in the app's own save store.
 *
 * EasyRPG's web player mounts a file system of our choice ("saveFs") at its
 * save folder and calls syncfs() on it: once at start to fill it, and again
 * after every save. Ours is an in-memory folder that is filled from the saves
 * sent with the page and, on every sync, writes changed files back to the app
 * (area "fs", key "/game/<name>", the bytes of the file), the same place a PC
 * copy of the game keeps them: Save01.lsd next to RPG_RT.ldb.
 */
import { fromJsonSafe } from '../../shared/encode';
import { SAVE_KEY_PREFIX } from './game-info';

export { SAVE_KEY_PREFIX };

/** The parts of Emscripten's FS object used here. */
export interface EmFs {
  readdir(path: string): string[];
  stat(path: string): { mode: number };
  isDir(mode: number): boolean;
  isFile(mode: number): boolean;
  readFile(path: string): Uint8Array;
  writeFile(path: string, data: Uint8Array): void;
  mkdir(path: string): void;
  analyzePath(path: string): { exists: boolean };
  filesystems: { MEMFS: { mount(mount: EmMount): unknown } };
}

export interface EmMount {
  mountpoint: string;
}

type Callback = (err: unknown) => void;

/** Files of the save folder, by path inside it ("Save01.lsd"). */
export type SaveFiles = Map<string, Uint8Array>;

/** The save files among the saved values sent with the page ([area, key, value, time] rows). */
export function saveFilesFromBoot(rows: ReadonlyArray<readonly [string, string, unknown, number?]>): SaveFiles {
  const files: SaveFiles = new Map();
  for (const [area, key, raw] of rows) {
    if (area !== 'fs' || !key.startsWith(SAVE_KEY_PREFIX)) continue;
    const rel = key.slice(SAVE_KEY_PREFIX.length);
    if (!isSafeRelPath(rel)) continue;
    const value = fromJsonSafe(raw);
    if (value instanceof Uint8Array) files.set(rel, value);
    else if (value instanceof ArrayBuffer) files.set(rel, new Uint8Array(value));
    else if (typeof value === 'string') files.set(rel, new TextEncoder().encode(value));
  }
  return files;
}

function isSafeRelPath(rel: string): boolean {
  if (rel === '') return false;
  return rel.split('/').every((p) => p !== '' && p !== '.' && p !== '..');
}

function isRealEntry(name: string): boolean {
  return name !== '.' && name !== '..';
}

/** Every file under `root`, by path relative to it. */
export function readTree(fs: EmFs, root: string): SaveFiles {
  const files: SaveFiles = new Map();
  const walk = (dir: string, prefix: string) => {
    for (const name of fs.readdir(dir).filter(isRealEntry)) {
      const path = `${dir}/${name}`;
      const mode = fs.stat(path).mode;
      if (fs.isDir(mode)) walk(path, `${prefix}${name}/`);
      else if (fs.isFile(mode)) files.set(prefix + name, fs.readFile(path));
    }
  };
  walk(root, '');
  return files;
}

/** Writes `files` under `root`, making folders as needed. */
export function writeTree(fs: EmFs, root: string, files: SaveFiles): void {
  for (const [rel, data] of files) {
    const parts = rel.split('/');
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      dir = `${dir}/${part}`;
      if (!fs.analyzePath(dir).exists) fs.mkdir(dir);
    }
    fs.writeFile(`${root}/${rel}`, data);
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export interface SaveDiff {
  /** New or changed files. */
  changed: Array<[string, Uint8Array]>;
  /** Files that are gone. */
  removed: string[];
}

export function diffSaveFiles(before: SaveFiles, after: SaveFiles): SaveDiff {
  const changed: Array<[string, Uint8Array]> = [];
  const removed: string[] = [];
  for (const [rel, data] of after) {
    const old = before.get(rel);
    if (!old || !sameBytes(old, data)) changed.push([rel, data]);
  }
  for (const rel of before.keys()) if (!after.has(rel)) removed.push(rel);
  return { changed, removed };
}

export interface SaveFsOptions {
  /** Emscripten's FS; only asked for once the player is running. */
  getFs(): EmFs;
  /** The save files to start with (from the page's start-up data). Kept up to date. */
  files: SaveFiles;
  /** Stores changes; the promise settles once they are written. */
  store(diff: SaveDiff): Promise<void>;
}

export interface SaveFs {
  /** The file system type handed to EasyRPG as Module.saveFs. */
  type: {
    mount(mount: EmMount): unknown;
    syncfs(mount: EmMount, populate: boolean, callback: Callback): void;
  };
  /** Stores whatever changed in the folder since the last sync (for leaving the page). */
  flush(): Promise<void>;
}

export function createSaveFs(opts: SaveFsOptions): SaveFs {
  const { files } = opts;
  let mountpoint: string | null = null;
  let queue: Promise<void> = Promise.resolve();

  const flush = (): Promise<void> => {
    if (mountpoint === null) return queue;
    const root = mountpoint;
    // One sync at a time, in order, so an older state never lands after a newer one.
    const run = async () => {
      const now = readTree(opts.getFs(), root);
      const diff = diffSaveFiles(files, now);
      if (diff.changed.length === 0 && diff.removed.length === 0) return;
      await opts.store(diff);
      for (const [rel, data] of diff.changed) files.set(rel, data);
      for (const rel of diff.removed) files.delete(rel);
    };
    queue = queue.then(run, run);
    return queue;
  };

  return {
    type: {
      mount(mount) {
        return opts.getFs().filesystems.MEMFS.mount(mount);
      },
      syncfs(mount, populate, callback) {
        mountpoint = mount.mountpoint;
        if (populate) {
          try {
            writeTree(opts.getFs(), mount.mountpoint, files);
            callback(null);
          } catch (e) {
            callback(e);
          }
          return;
        }
        flush().then(
          () => callback(null),
          (e: unknown) => callback(e),
        );
      },
    },
    flush,
  };
}
