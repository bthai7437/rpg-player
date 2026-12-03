/**
 * The files a PC-style game sees through Node's "fs" module.
 *
 * The game's own folder appears at /game (the folder with index.html). It is
 * made of three layers, looked up in this order:
 *   1. Save files (save/file1.rpgsave, save/file1.rmmzsave…). These are kept in
 *      the same places the browser version of the engine uses, so saves are the
 *      same whichever way a game runs, and backups keep working.
 *   2. Files the game wrote or deleted (save area "fs", keyed by full path).
 *   3. The game's files as imported (read-only).
 * Everything outside /game (for example a plugin writing to
 * process.env.APPDATA) lives only in layer 2.
 *
 * Letter case is ignored, as on Windows, where these games are made.
 * Metadata calls are instant; file contents are instant for saves, written
 * files and files sent with the game, and otherwise come from private storage.
 */
import { lookupKey } from '../shared/paths';
import type { SaveArea } from '../shared/types';

export type FileData = string | Uint8Array;

export interface SaveCell {
  v: unknown;
  t: number;
}

export type AreaMap = Map<string, SaveCell>;

export interface VfsOptions {
  gameId: string;
  engine: 'mv' | 'mz';
  /** MZ's own game id, used in its save keys. */
  mzGameId?: number;
  paths: readonly string[];
  sizes: readonly number[];
  /** Modification time reported for the game's own files. */
  baseTime: number;
  /** File contents sent with the game, by manifest index. */
  pre: Map<number, FileData>;
  /** The game's saved values, shared with the localStorage and localforage stand-ins. */
  areas: Record<SaveArea, AreaMap>;
  /** Stores a change (null = delete). Called in order; the caller may batch them. */
  persist(area: SaveArea, key: string, cell: SaveCell | null): void;
  /** Reads a game file right now if possible. */
  syncRead?(index: number, path: string): Uint8Array | null;
  readAsync(index: number, path: string): Promise<Uint8Array>;
  /** A game file was needed right now but wasn't available. */
  onSyncMiss?(index: number, path: string): void;
  now?(): number;
}

export interface VNode {
  kind: 'file' | 'dir';
  size: number;
  mtimeMs: number;
}

export const GAME_ROOT = '/game';
export const HOME = '/home/player';
const SYSTEM_DIRS: Record<string, string[]> = {
  '/': ['game', 'home', 'tmp'],
  '/home': ['player'],
  [HOME]: ['.config', '.local'],
  [`${HOME}/.config`]: [],
  [`${HOME}/.local`]: ['share'],
  [`${HOME}/.local/share`]: [],
  '/tmp': [],
};

const ERRORS: Record<string, [number, string]> = {
  ENOENT: [-2, 'no such file or directory'],
  EEXIST: [-17, 'file already exists'],
  ENOTDIR: [-20, 'not a directory'],
  EISDIR: [-21, 'illegal operation on a directory'],
  ENOTEMPTY: [-39, 'directory not empty'],
  EIO: [-5, 'i/o error'],
  EPERM: [-1, 'operation not permitted'],
  EBADF: [-9, 'bad file descriptor'],
  EINVAL: [-22, 'invalid argument'],
};

/** An error shaped like Node's file errors (err.code === 'ENOENT' …). */
export class FsError extends Error {
  code: string;
  errno: number;
  syscall: string;
  path?: string;
  dest?: string;
  constructor(code: string, syscall: string, path?: string, dest?: string) {
    const [errno, text] = ERRORS[code] ?? [-1, code.toLowerCase()];
    super(`${code}: ${text}, ${syscall}${path !== undefined ? ` '${path}'` : ''}${dest !== undefined ? ` -> '${dest}'` : ''}`);
    this.name = 'Error';
    this.code = code;
    this.errno = errno;
    this.syscall = syscall;
    if (path !== undefined) this.path = path;
    if (dest !== undefined) this.dest = dest;
  }
}

const DIR_VALUE = Object.freeze({ dir: true });
const DELETED_VALUE = Object.freeze({ deleted: true });

function isDirValue(v: unknown): boolean {
  return typeof v === 'object' && v !== null && (v as { dir?: unknown }).dir === true;
}

function isDeletedValue(v: unknown): boolean {
  return typeof v === 'object' && v !== null && (v as { deleted?: unknown }).deleted === true;
}

/** Bytes a string takes as UTF-8. */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

function dataSize(v: unknown): number {
  if (typeof v === 'string') return utf8Length(v);
  if (v instanceof Uint8Array) return v.byteLength;
  if (v instanceof ArrayBuffer) return v.byteLength;
  return 0;
}

/** A stored value as file contents. */
function asFileData(v: unknown): FileData {
  if (typeof v === 'string' || v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  return v === undefined || v === null ? '' : JSON.stringify(v);
}

function parentOf(abs: string): string {
  const slash = abs.lastIndexOf('/');
  return slash <= 0 ? '/' : abs.slice(0, slash);
}

function joinAbs(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`;
}

type Loc =
  | { kind: 'save'; area: 'ls' | 'lf'; key: string; rel: string }
  | { kind: 'game'; rel: string }
  | { kind: 'other' };

export class GameFs {
  private readonly o: VfsOptions;
  private readonly files = new Map<string, number>();
  private readonly dirs = new Map<string, Map<string, string>>();
  /** lower-case path -> key in areas.fs */
  private readonly fsKeys = new Map<string, string>();
  private readonly hasWww: boolean;
  private readonly now: () => number;

  constructor(options: VfsOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
    this.dirs.set('', new Map());
    options.paths.forEach((p, i) => {
      const lower = lookupKey(p);
      if (this.files.has(lower)) return;
      this.files.set(lower, i);
      const parts = p.split('/');
      let dir = '';
      for (let k = 0; k < parts.length; k++) {
        const name = parts[k];
        const children = this.dirs.get(dir)!;
        if (!children.has(name.toLowerCase())) children.set(name.toLowerCase(), name);
        if (k === parts.length - 1) break;
        dir = dir === '' ? name.toLowerCase() : `${dir}/${name.toLowerCase()}`;
        if (!this.dirs.has(dir)) this.dirs.set(dir, new Map());
      }
    });
    for (const key of options.areas.fs.keys()) this.fsKeys.set(key.toLowerCase(), key);
    this.hasWww = this.dirs.has('www') || this.files.has('www');
  }

  // ---------------------------------------------------------------------------
  // Paths

  /**
   * Turns whatever the game passed into a clean absolute path. Accepts
   * backslashes, file:// addresses, the game's own web address (older MV builds
   * derive the save folder from it) and paths relative to the game folder.
   */
  resolve(raw: string): string {
    let p = raw.replace(/\\/g, '/');
    if (/^file:\/\//i.test(p)) {
      p = p.slice(7);
      try {
        p = decodeURIComponent(p);
      } catch {
        // keep as written
      }
    }
    const play = `/play/${this.o.gameId}`;
    if (p === play || p.startsWith(`${play}/`)) p = GAME_ROOT + p.slice(play.length);
    if (!p.startsWith('/')) p = `${GAME_ROOT}/${p}`;
    const out: string[] = [];
    for (const seg of p.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') out.pop();
      else out.push(seg);
    }
    let abs = '/' + out.join('/');
    // The PC layout has the game in www/; ours is the www folder itself.
    if (!this.hasWww) {
      const lower = abs.toLowerCase();
      if (lower === `${GAME_ROOT}/www`) abs = GAME_ROOT;
      else if (lower.startsWith(`${GAME_ROOT}/www/`)) abs = GAME_ROOT + abs.slice(GAME_ROOT.length + 4);
    }
    return abs;
  }

  private locate(abs: string): Loc {
    const lower = abs.toLowerCase();
    if (lower === GAME_ROOT) return { kind: 'game', rel: '' };
    if (!lower.startsWith(`${GAME_ROOT}/`)) return { kind: 'other' };
    const rel = abs.slice(GAME_ROOT.length + 1);
    const save = this.saveKey(rel);
    return save ? { kind: 'save', ...save, rel } : { kind: 'game', rel };
  }

  /** Where a file in the save folder is kept, if it is one of the engine's own save files. */
  private saveKey(rel: string): { area: 'ls' | 'lf'; key: string } | null {
    const m = /^save\/([^/]+)$/i.exec(rel);
    if (!m) return null;
    const name = m[1];
    if (this.o.engine === 'mv') {
      let base = name.toLowerCase();
      let suffix = '';
      if (base.endsWith('.bak')) {
        base = base.slice(0, -4);
        suffix = 'bak';
      }
      const f = /^file(\d+)\.rpgsave$/.exec(base);
      let key: string | null = null;
      if (f) key = `RPG File${Number(f[1])}`;
      else if (base === 'global.rpgsave') key = 'RPG Global';
      else if (base === 'config.rpgsave') key = 'RPG Config';
      return key ? { area: 'ls', key: key + suffix } : null;
    }
    if (this.o.engine === 'mz' && this.o.mzGameId !== undefined) {
      const f = /^(.+)\.rmmzsave$/i.exec(name);
      if (f) return { area: 'lf', key: `rmmzsave.${this.o.mzGameId}.${f[1]}` };
    }
    return null;
  }

  /** File names in the save folder that stand for saved values. */
  private saveFileNames(): string[] {
    const names: string[] = [];
    if (this.o.engine === 'mv') {
      for (const key of this.o.areas.ls.keys()) {
        const m = /^RPG (File(\d+)|Global|Config)(bak)?$/.exec(key);
        if (!m) continue;
        const base = m[2] !== undefined ? `file${m[2]}` : m[1].toLowerCase();
        names.push(`${base}.rpgsave${m[3] ? '.bak' : ''}`);
      }
    } else if (this.o.mzGameId !== undefined) {
      const prefix = `rmmzsave.${this.o.mzGameId}.`;
      for (const key of this.o.areas.lf.keys()) {
        if (key.startsWith(prefix) && key.length > prefix.length) names.push(`${key.slice(prefix.length)}.rmmzsave`);
      }
    }
    return names;
  }

  // ---------------------------------------------------------------------------
  // Layers

  private overlay(abs: string): { key: string; cell: SaveCell; kind: 'file' | 'dir' | 'deleted' } | null {
    const key = this.fsKeys.get(abs.toLowerCase());
    if (key === undefined) return null;
    const cell = this.o.areas.fs.get(key);
    if (!cell) return null;
    const kind = isDeletedValue(cell.v) ? 'deleted' : isDirValue(cell.v) ? 'dir' : 'file';
    return { key, cell, kind };
  }

  private setCell(area: SaveArea, key: string, v: unknown): void {
    const cell: SaveCell = { v, t: this.now() };
    this.o.areas[area].set(key, cell);
    this.o.persist(area, key, cell);
  }

  private deleteCell(area: SaveArea, key: string): void {
    if (this.o.areas[area].delete(key)) this.o.persist(area, key, null);
  }

  private setOverlay(abs: string, v: unknown): void {
    const lower = abs.toLowerCase();
    const key = this.fsKeys.get(lower) ?? abs;
    this.fsKeys.set(lower, key);
    this.setCell('fs', key, v);
  }

  /** Removes a written file or folder; leaves a marker if it hides one of the game's own. */
  private removeOverlay(abs: string, hidesGameEntry: boolean): void {
    if (hidesGameEntry) {
      this.setOverlay(abs, DELETED_VALUE);
      return;
    }
    const lower = abs.toLowerCase();
    const key = this.fsKeys.get(lower);
    if (key === undefined) return;
    this.fsKeys.delete(lower);
    this.deleteCell('fs', key);
  }

  private gameIndex(abs: string): number | undefined {
    const loc = this.locate(abs);
    return loc.kind === 'game' ? this.files.get(lookupKey(loc.rel)) : undefined;
  }

  private isGameDir(abs: string): boolean {
    const loc = this.locate(abs);
    return loc.kind === 'game' && this.dirs.has(lookupKey(loc.rel));
  }

  /** True if something that wasn't deleted was written somewhere below this folder. */
  private hasOverlayBelow(abs: string): boolean {
    const prefix = abs === '/' ? '/' : `${abs.toLowerCase()}/`;
    for (const [lower, key] of this.fsKeys) {
      if (lower.startsWith(prefix) && !isDeletedValue(this.o.areas.fs.get(key)?.v)) return true;
    }
    return false;
  }

  // ---------------------------------------------------------------------------
  // Reading

  stat(abs: string): VNode | null {
    const loc = this.locate(abs);
    if (loc.kind === 'save') {
      const cell = this.o.areas[loc.area].get(loc.key);
      return cell ? { kind: 'file', size: dataSize(cell.v), mtimeMs: cell.t } : null;
    }
    const o = this.overlay(abs);
    if (o) {
      if (o.kind === 'deleted') return null;
      return { kind: o.kind, size: o.kind === 'file' ? dataSize(o.cell.v) : 0, mtimeMs: o.cell.t };
    }
    const dir: VNode = { kind: 'dir', size: 0, mtimeMs: this.o.baseTime };
    if (loc.kind === 'game') {
      const lower = lookupKey(loc.rel);
      const i = this.files.get(lower);
      if (i !== undefined) return { kind: 'file', size: this.o.sizes[i], mtimeMs: this.o.baseTime };
      if (this.dirs.has(lower)) return dir;
      if (lower === 'save' && this.saveFileNames().length > 0) return dir;
    } else if (abs in SYSTEM_DIRS) {
      return dir;
    }
    return this.hasOverlayBelow(abs) ? dir : null;
  }

  exists(abs: string): boolean {
    return this.stat(abs) !== null;
  }

  /** Names in a folder, or null if it isn't a folder. */
  readdir(abs: string): string[] | null {
    const node = this.stat(abs);
    if (!node || node.kind !== 'dir') return null;
    const names = new Map<string, string>();
    const loc = this.locate(abs);
    if (loc.kind === 'game') {
      const lower = lookupKey(loc.rel);
      for (const [k, name] of this.dirs.get(lower) ?? []) names.set(k, name);
      if (lower === 'save') {
        // Save files come from the save store only (a copy shipped in the zip doesn't count).
        for (const [k, name] of [...names]) if (this.saveKey(`save/${name}`)) names.delete(k);
        for (const name of this.saveFileNames()) names.set(name.toLowerCase(), name);
      }
    }
    for (const name of SYSTEM_DIRS[abs] ?? []) names.set(name, name);
    const prefix = abs === '/' ? '/' : `${abs}/`;
    const lowerPrefix = prefix.toLowerCase();
    const removed = new Set<string>();
    for (const [lowerKey, key] of this.fsKeys) {
      if (!lowerKey.startsWith(lowerPrefix)) continue;
      const rest = key.slice(prefix.length);
      const slash = rest.indexOf('/');
      const name = slash === -1 ? rest : rest.slice(0, slash);
      if (name === '') continue;
      const deleted = isDeletedValue(this.o.areas.fs.get(key)?.v);
      if (slash === -1 && deleted) removed.add(name.toLowerCase());
      else if (!deleted && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    for (const k of removed) names.delete(k);
    return [...names.values()].sort();
  }

  readSync(abs: string, syscall = 'open'): FileData {
    const found = this.readStored(abs, syscall);
    if (typeof found !== 'number') return found;
    const path = this.o.paths[found];
    const bytes = this.o.syncRead?.(found, path) ?? null;
    if (bytes) {
      if (bytes.byteLength <= 1024 * 1024) this.o.pre.set(found, bytes);
      return bytes;
    }
    this.o.onSyncMiss?.(found, path);
    throw new FsError('EIO', 'read', abs);
  }

  async readAsync(abs: string, syscall = 'open'): Promise<FileData> {
    const found = this.readStored(abs, syscall);
    if (typeof found !== 'number') return found;
    return this.o.readAsync(found, this.o.paths[found]);
  }

  /** Contents that are at hand, or the manifest index of a game file still to be read. */
  private readStored(abs: string, syscall: string): FileData | number {
    const loc = this.locate(abs);
    if (loc.kind === 'save') {
      const cell = this.o.areas[loc.area].get(loc.key);
      if (!cell) throw new FsError('ENOENT', syscall, abs);
      return asFileData(cell.v);
    }
    const o = this.overlay(abs);
    if (o) {
      if (o.kind === 'deleted') throw new FsError('ENOENT', syscall, abs);
      if (o.kind === 'dir') throw new FsError('EISDIR', 'read');
      return asFileData(o.cell.v);
    }
    const i = this.gameIndex(abs);
    if (i === undefined) {
      if (this.stat(abs)) throw new FsError('EISDIR', 'read');
      throw new FsError('ENOENT', syscall, abs);
    }
    return this.o.pre.get(i) ?? i;
  }

  // ---------------------------------------------------------------------------
  // Writing

  write(abs: string, data: FileData, syscall = 'open'): void {
    const node = this.stat(abs);
    if (node?.kind === 'dir') throw new FsError('EISDIR', syscall, abs);
    if (!node) this.checkParent(abs, syscall);
    const loc = this.locate(abs);
    if (loc.kind === 'save') {
      // The engine's saves are text; keep them as text.
      this.setCell(loc.area, loc.key, typeof data === 'string' ? data : new TextDecoder().decode(data));
      return;
    }
    this.setOverlay(abs, typeof data === 'string' ? data : data.slice());
  }

  private checkParent(abs: string, syscall: string): void {
    const parent = this.stat(parentOf(abs));
    if (!parent) throw new FsError('ENOENT', syscall, abs);
    if (parent.kind !== 'dir') throw new FsError('ENOTDIR', syscall, abs);
  }

  /** Returns the first folder created (like Node's recursive mkdir), or undefined. */
  mkdir(abs: string, recursive = false): string | undefined {
    const node = this.stat(abs);
    if (node) {
      if (node.kind === 'dir' && recursive) return undefined;
      throw new FsError('EEXIST', 'mkdir', abs);
    }
    const parentPath = parentOf(abs);
    const parent = this.stat(parentPath);
    let first: string | undefined;
    if (!parent) {
      if (!recursive) throw new FsError('ENOENT', 'mkdir', abs);
      first = this.mkdir(parentPath, true);
    } else if (parent.kind !== 'dir') {
      throw new FsError('ENOTDIR', 'mkdir', abs);
    }
    this.setOverlay(abs, DIR_VALUE);
    return first ?? abs;
  }

  unlink(abs: string): void {
    const node = this.stat(abs);
    if (!node) throw new FsError('ENOENT', 'unlink', abs);
    if (node.kind === 'dir') throw new FsError('EISDIR', 'unlink', abs);
    const loc = this.locate(abs);
    if (loc.kind === 'save') {
      this.deleteCell(loc.area, loc.key);
      return;
    }
    this.removeOverlay(abs, this.gameIndex(abs) !== undefined);
  }

  rmdir(abs: string, recursive = false): void {
    const node = this.stat(abs);
    if (!node) throw new FsError('ENOENT', 'rmdir', abs);
    if (node.kind !== 'dir') throw new FsError('ENOTDIR', 'rmdir', abs);
    if (abs.toLowerCase() === GAME_ROOT || abs in SYSTEM_DIRS) throw new FsError('EPERM', 'rmdir', abs);
    const children = this.readdir(abs) ?? [];
    if (children.length > 0 && !recursive) throw new FsError('ENOTEMPTY', 'rmdir', abs);
    for (const name of children) {
      const child = joinAbs(abs, name);
      if (this.stat(child)?.kind === 'dir') this.rmdir(child, true);
      else this.unlink(child);
    }
    this.removeOverlay(abs, this.isGameDir(abs));
  }

  rename(from: string, to: string): void {
    const node = this.stat(from);
    if (!node) throw new FsError('ENOENT', 'rename', from, to);
    if (from.toLowerCase() === to.toLowerCase()) return;
    const target = this.stat(to);
    if (node.kind === 'file') {
      if (target?.kind === 'dir') throw new FsError('EISDIR', 'rename', from, to);
      const data = this.readSync(from, 'rename');
      if (!target) this.checkParent(to, 'rename');
      this.write(to, data, 'rename');
      this.unlink(from);
      return;
    }
    if (`${to.toLowerCase()}/`.startsWith(`${from.toLowerCase()}/`)) throw new FsError('EINVAL', 'rename', from, to);
    if (target) {
      if (target.kind !== 'dir') throw new FsError('ENOTDIR', 'rename', from, to);
      if ((this.readdir(to) ?? []).length > 0) throw new FsError('ENOTEMPTY', 'rename', from, to);
    } else {
      this.checkParent(to, 'rename');
      this.setOverlay(to, DIR_VALUE);
    }
    for (const name of this.readdir(from) ?? []) this.rename(joinAbs(from, name), joinAbs(to, name));
    this.rmdir(from, false);
  }
}
