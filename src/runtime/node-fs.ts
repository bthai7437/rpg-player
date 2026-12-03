/**
 * Node's "fs" module for games written for the desktop runtime, on top of the
 * game's virtual folder (vfs.ts). Synchronous, callback and promise forms.
 */
import { EventEmitter } from './emitter';
import { Buffer, decodeBytes, encodeString } from './node-buffer';
import { FsError, type FileData, type GameFs, type VNode } from './vfs';

type Callback = (err: unknown, value?: unknown) => void;

const constants = Object.freeze({
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
  O_RDONLY: 0,
  O_WRONLY: 1,
  O_RDWR: 2,
  O_CREAT: 64,
  O_EXCL: 128,
  O_TRUNC: 512,
  O_APPEND: 1024,
  S_IFMT: 0o170000,
  S_IFREG: 0o100000,
  S_IFDIR: 0o040000,
  S_IFLNK: 0o120000,
  COPYFILE_EXCL: 1,
  COPYFILE_FICLONE: 2,
  COPYFILE_FICLONE_FORCE: 4,
});

let inode = 1000;

export class Stats {
  dev = 2049;
  ino = inode++;
  mode: number;
  nlink = 1;
  uid = 1000;
  gid = 1000;
  rdev = 0;
  size: number;
  blksize = 4096;
  blocks: number;
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
  atime: Date;
  mtime: Date;
  ctime: Date;
  birthtime: Date;
  private readonly dir: boolean;

  constructor(node: VNode) {
    this.dir = node.kind === 'dir';
    this.mode = this.dir ? 0o040755 : 0o100644;
    this.size = node.size;
    this.blocks = Math.ceil(node.size / 512);
    this.atimeMs = this.mtimeMs = this.ctimeMs = this.birthtimeMs = node.mtimeMs;
    this.atime = new Date(node.mtimeMs);
    this.mtime = new Date(node.mtimeMs);
    this.ctime = new Date(node.mtimeMs);
    this.birthtime = new Date(node.mtimeMs);
  }

  isFile() {
    return !this.dir;
  }
  isDirectory() {
    return this.dir;
  }
  isSymbolicLink() {
    return false;
  }
  isBlockDevice() {
    return false;
  }
  isCharacterDevice() {
    return false;
  }
  isFIFO() {
    return false;
  }
  isSocket() {
    return false;
  }
}

export class Dirent {
  name: string | Buffer;
  parentPath: string;
  path: string;
  private readonly dir: boolean;
  constructor(name: string | Buffer, dir: boolean, parent: string) {
    this.name = name;
    this.dir = dir;
    this.parentPath = parent;
    this.path = parent;
  }
  isFile() {
    return !this.dir;
  }
  isDirectory() {
    return this.dir;
  }
  isSymbolicLink() {
    return false;
  }
  isBlockDevice() {
    return false;
  }
  isCharacterDevice() {
    return false;
  }
  isFIFO() {
    return false;
  }
  isSocket() {
    return false;
  }
}

function typeError(message: string): TypeError {
  const err = new TypeError(message);
  (err as TypeError & { code: string }).code = 'ERR_INVALID_ARG_TYPE';
  return err;
}

function pathArg(p: unknown): string {
  if (typeof p === 'string') return p;
  if (p instanceof Uint8Array) return decodeBytes(p, 'utf8');
  if (typeof URL !== 'undefined' && p instanceof URL) {
    if (p.protocol !== 'file:') throw typeError('The URL must be of scheme file');
    return decodeURIComponent(p.pathname);
  }
  throw typeError(`The "path" argument must be of type string or an instance of Buffer or URL. Received ${p === null ? 'null' : typeof p}`);
}

function isUtf8(enc: string | null | undefined): boolean {
  return !enc || /^utf-?8$/i.test(enc);
}

/** The encoding asked for when reading: null means "give me a Buffer". */
function readEncoding(options: unknown): string | null {
  if (typeof options === 'string') return options === 'buffer' ? null : options;
  if (options && typeof options === 'object') {
    const e = (options as { encoding?: unknown }).encoding;
    return e === undefined || e === null || e === 'buffer' ? null : String(e);
  }
  return null;
}

function writeEncoding(options: unknown): string {
  if (typeof options === 'string') return options;
  if (options && typeof options === 'object') {
    const e = (options as { encoding?: unknown }).encoding;
    if (typeof e === 'string') return e;
  }
  return 'utf8';
}

function flagOf(options: unknown, fallback: string): string {
  if (options && typeof options === 'object') {
    const f = (options as { flag?: unknown; flags?: unknown }).flag ?? (options as { flags?: unknown }).flags;
    if (typeof f === 'string') return f;
  }
  return fallback;
}

function toData(data: unknown, encoding: string): FileData {
  if (typeof data === 'string') return isUtf8(encoding) ? data : encodeString(data, encoding);
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return String(data);
}

function bytesOf(data: FileData): Uint8Array {
  return typeof data === 'string' ? encodeString(data, 'utf8') : data;
}

function fromData(data: FileData, encoding: string | null): string | Buffer {
  if (encoding) {
    if (typeof data === 'string') return isUtf8(encoding) ? data : decodeBytes(encodeString(data, 'utf8'), encoding);
    return decodeBytes(data, encoding);
  }
  const bytes = bytesOf(data);
  const out = new Buffer(bytes.length);
  out.set(bytes);
  return out;
}

function concatData(a: FileData, b: FileData): FileData {
  if (typeof a === 'string' && typeof b === 'string') return a + b;
  const x = bytesOf(a);
  const y = bytesOf(b);
  const out = new Uint8Array(x.length + y.length);
  out.set(x);
  out.set(y, x.length);
  return out;
}

function lastCallback(args: unknown[]): Callback {
  const cb = args[args.length - 1];
  if (typeof cb !== 'function') throw typeError('The "cb" argument must be of type function.');
  return cb as Callback;
}

/** Runs a synchronous operation and reports to a Node-style callback a moment later. */
function settle(cb: Callback, fn: () => unknown): void {
  let err: unknown = null;
  let value: unknown;
  try {
    value = fn();
  } catch (e) {
    err = e;
  }
  setTimeout(() => (err ? cb(err) : cb(null, value)), 0);
}

function settleAsync(cb: Callback, p: Promise<unknown>): void {
  p.then(
    (v) => cb(null, v),
    (e) => cb(e),
  );
}

interface OpenFile {
  path: string;
  data: Uint8Array;
  pos: number;
  readable: boolean;
  writable: boolean;
  append: boolean;
  dirty: boolean;
}

function flagsFromNumber(n: number): string {
  const acc = n & 3;
  const append = (n & constants.O_APPEND) !== 0;
  const excl = (n & constants.O_EXCL) !== 0 ? 'x' : '';
  if (acc === constants.O_RDONLY) return 'r';
  if (append) return `a${excl}${acc === constants.O_RDWR ? '+' : ''}`;
  if ((n & constants.O_TRUNC) !== 0 || (n & constants.O_CREAT) !== 0) return `w${excl}${acc === constants.O_RDWR ? '+' : ''}`;
  return 'r+';
}

export function createFs(vfs: GameFs) {
  const abs = (p: unknown) => vfs.resolve(pathArg(p));

  // ---- Reading ----

  function statSync(p: unknown, options?: { throwIfNoEntry?: boolean }): Stats | undefined {
    const path = abs(p);
    const node = vfs.stat(path);
    if (!node) {
      if (options?.throwIfNoEntry === false) return undefined;
      throw new FsError('ENOENT', 'stat', path);
    }
    return new Stats(node);
  }

  function existsSync(p: unknown): boolean {
    try {
      return vfs.exists(abs(p));
    } catch {
      return false;
    }
  }

  function readFileSync(file: unknown, options?: unknown): string | Buffer {
    if (typeof file === 'number') {
      const f = getFd(file, 'read');
      return fromData(f.data.slice(), readEncoding(options));
    }
    return fromData(vfs.readSync(abs(file)), readEncoding(options));
  }

  async function readFileAsync(file: unknown, options?: unknown): Promise<string | Buffer> {
    if (typeof file === 'number') return readFileSync(file, options);
    return fromData(await vfs.readAsync(abs(file)), readEncoding(options));
  }

  function readdirSync(p: unknown, options?: unknown): Array<string | Buffer | Dirent> {
    const path = abs(p);
    const names = vfs.readdir(path);
    if (!names) {
      if (vfs.exists(path)) throw new FsError('ENOTDIR', 'scandir', path);
      throw new FsError('ENOENT', 'scandir', path);
    }
    const o = (typeof options === 'object' && options ? options : {}) as { withFileTypes?: boolean; recursive?: boolean; encoding?: unknown };
    const asBuffers = options === 'buffer' || o.encoding === 'buffer';
    const out: Array<string | Buffer | Dirent> = [];
    const walk = (dir: string, prefix: string, list: string[]) => {
      for (const name of list) {
        const full = dir === '/' ? `/${name}` : `${dir}/${name}`;
        const isDir = vfs.stat(full)?.kind === 'dir';
        const shown = prefix + name;
        const value = asBuffers ? Buffer.from(shown) : shown;
        out.push(o.withFileTypes ? new Dirent(asBuffers ? Buffer.from(name) : name, isDir, prefix ? `${path}/${prefix.slice(0, -1)}` : path) : value);
        if (o.recursive && isDir) walk(full, `${shown}/`, vfs.readdir(full) ?? []);
      }
    };
    walk(path, '', names);
    return out;
  }

  function accessSync(p: unknown): void {
    const path = abs(p);
    if (!vfs.exists(path)) throw new FsError('ENOENT', 'access', path);
  }

  function realpathSync(p: unknown): string {
    const path = abs(p);
    if (!vfs.exists(path)) throw new FsError('ENOENT', 'realpath', path);
    return path;
  }
  realpathSync.native = realpathSync;

  // ---- Writing ----

  function writeFileSync(file: unknown, data: unknown, options?: unknown): void {
    const d = toData(data, writeEncoding(options));
    if (typeof file === 'number') {
      writeSync(file, d);
      return;
    }
    const path = abs(file);
    const flag = flagOf(options, 'w');
    const node = vfs.stat(path);
    if (flag.includes('x') && node) throw new FsError('EEXIST', 'open', path);
    if (flag.startsWith('a') && node?.kind === 'file') vfs.write(path, concatData(vfs.readSync(path), d));
    else vfs.write(path, d);
  }

  function appendFileSync(file: unknown, data: unknown, options?: unknown): void {
    const flag = flagOf(options, 'a');
    const opts = typeof options === 'object' && options ? { ...(options as object), flag } : { encoding: writeEncoding(options), flag };
    writeFileSync(file, data, opts);
  }

  function mkdirSync(p: unknown, options?: unknown): string | undefined {
    const recursive = typeof options === 'object' && options !== null && (options as { recursive?: boolean }).recursive === true;
    const first = vfs.mkdir(abs(p), recursive);
    return recursive ? first : undefined;
  }

  function rmdirSync(p: unknown, options?: { recursive?: boolean }): void {
    vfs.rmdir(abs(p), options?.recursive === true);
  }

  function rmSync(p: unknown, options?: { recursive?: boolean; force?: boolean }): void {
    const path = abs(p);
    const node = vfs.stat(path);
    if (!node) {
      if (options?.force) return;
      throw new FsError('ENOENT', 'rm', path);
    }
    if (node.kind === 'dir') {
      if (!options?.recursive) throw new FsError('EISDIR', 'rm', path);
      vfs.rmdir(path, true);
    } else {
      vfs.unlink(path);
    }
  }

  function unlinkSync(p: unknown): void {
    vfs.unlink(abs(p));
  }

  function renameSync(from: unknown, to: unknown): void {
    vfs.rename(abs(from), abs(to));
  }

  function copyFileSync(from: unknown, to: unknown, mode = 0): void {
    const src = abs(from);
    const dest = abs(to);
    if ((mode & constants.COPYFILE_EXCL) !== 0 && vfs.exists(dest)) throw new FsError('EEXIST', 'copyfile', src, dest);
    const node = vfs.stat(src);
    if (!node) throw new FsError('ENOENT', 'copyfile', src, dest);
    if (node.kind === 'dir') throw new FsError('EISDIR', 'copyfile', src, dest);
    vfs.write(dest, vfs.readSync(src, 'copyfile'), 'copyfile');
  }

  async function copyFileAsync(from: unknown, to: unknown, mode = 0): Promise<void> {
    const src = abs(from);
    const dest = abs(to);
    if ((mode & constants.COPYFILE_EXCL) !== 0 && vfs.exists(dest)) throw new FsError('EEXIST', 'copyfile', src, dest);
    const node = vfs.stat(src);
    if (!node) throw new FsError('ENOENT', 'copyfile', src, dest);
    if (node.kind === 'dir') throw new FsError('EISDIR', 'copyfile', src, dest);
    vfs.write(dest, await vfs.readAsync(src, 'copyfile'), 'copyfile');
  }

  function truncateSync(p: unknown, len = 0): void {
    const path = abs(p);
    const bytes = bytesOf(vfs.readSync(path));
    const out = new Uint8Array(len);
    out.set(bytes.subarray(0, len));
    vfs.write(path, out);
  }

  function mkdtempSync(prefix: string): string {
    for (;;) {
      const path = abs(prefix + Math.random().toString(36).slice(2, 8));
      if (!vfs.exists(path)) {
        vfs.mkdir(path, false);
        return path;
      }
    }
  }

  // ---- File descriptors ----

  const open = new Map<number, OpenFile>();
  let nextFd = 20;

  function getFd(fd: number, syscall: string): OpenFile {
    const f = open.get(fd);
    if (!f) throw new FsError('EBADF', syscall);
    return f;
  }

  function flush(f: OpenFile): void {
    if (!f.dirty) return;
    f.dirty = false;
    vfs.write(f.path, f.data.slice(), 'write');
  }

  function openSync(p: unknown, flags: string | number = 'r'): number {
    const path = abs(p);
    const flag = typeof flags === 'number' ? flagsFromNumber(flags) : flags;
    const node = vfs.stat(path);
    if (node?.kind === 'dir' && flag !== 'r') throw new FsError('EISDIR', 'open', path);
    let data: Uint8Array;
    if (flag.startsWith('r')) {
      if (!node) throw new FsError('ENOENT', 'open', path);
      data = node.kind === 'dir' ? new Uint8Array(0) : bytesOf(vfs.readSync(path)).slice();
    } else {
      if (flag.includes('x') && node) throw new FsError('EEXIST', 'open', path);
      if (flag.startsWith('a') && node) data = bytesOf(vfs.readSync(path)).slice();
      else {
        data = new Uint8Array(0);
        vfs.write(path, data);
      }
    }
    const fd = nextFd++;
    open.set(fd, {
      path,
      data,
      pos: 0,
      readable: flag.startsWith('r') || flag.includes('+'),
      writable: !flag.startsWith('r') || flag.includes('+'),
      append: flag.startsWith('a'),
      dirty: false,
    });
    return fd;
  }

  function closeSync(fd: number): void {
    flush(getFd(fd, 'close'));
    open.delete(fd);
  }

  function writeSync(fd: number, data: unknown, a?: unknown, b?: unknown, c?: unknown): number {
    const f = getFd(fd, 'write');
    if (!f.writable) throw new FsError('EBADF', 'write');
    let bytes: Uint8Array;
    let position: unknown;
    if (typeof data === 'string') {
      bytes = encodeString(data, typeof b === 'string' ? b : 'utf8');
      position = a;
    } else {
      const view = bytesOf(toData(data, 'utf8'));
      let offset = 0;
      let length: number | undefined;
      if (a && typeof a === 'object') {
        const o = a as { offset?: number; length?: number; position?: number };
        offset = o.offset ?? 0;
        length = o.length;
        position = o.position;
      } else {
        offset = typeof a === 'number' ? a : 0;
        length = typeof b === 'number' ? b : undefined;
        position = c;
      }
      bytes = view.subarray(offset, length === undefined ? undefined : offset + length);
    }
    const at = f.append ? f.data.length : typeof position === 'number' ? position : f.pos;
    if (at + bytes.length > f.data.length) {
      const grown = new Uint8Array(at + bytes.length);
      grown.set(f.data);
      f.data = grown;
    }
    f.data.set(bytes, at);
    if (typeof position !== 'number' || f.append) f.pos = at + bytes.length;
    f.dirty = true;
    queueMicrotask(() => flush(f));
    return bytes.length;
  }

  function readSync(fd: number, buffer: Uint8Array, a?: unknown, b?: unknown, c?: unknown): number {
    const f = getFd(fd, 'read');
    if (!f.readable) throw new FsError('EBADF', 'read');
    let offset = 0;
    let length = buffer.length;
    let position: unknown = null;
    if (a && typeof a === 'object') {
      const o = a as { offset?: number; length?: number; position?: number };
      offset = o.offset ?? 0;
      length = o.length ?? buffer.length - offset;
      position = o.position;
    } else {
      offset = typeof a === 'number' ? a : 0;
      length = typeof b === 'number' ? b : buffer.length - offset;
      position = c;
    }
    const from = typeof position === 'number' && position >= 0 ? position : f.pos;
    const part = f.data.subarray(from, from + length);
    buffer.set(part, offset);
    if (!(typeof position === 'number' && position >= 0)) f.pos = from + part.length;
    return part.length;
  }

  function fstatSync(fd: number): Stats {
    const f = getFd(fd, 'fstat');
    return new Stats({ kind: 'file', size: f.data.length, mtimeMs: Date.now() });
  }

  function ftruncateSync(fd: number, len = 0): void {
    const f = getFd(fd, 'ftruncate');
    const out = new Uint8Array(len);
    out.set(f.data.subarray(0, len));
    f.data = out;
    f.dirty = true;
    flush(f);
  }

  // ---- Streams (simple: whole file at once) ----

  function createReadStream(p: unknown, options?: unknown) {
    const stream = new EventEmitter() as EventEmitter & { pipe(dest: { write(c: unknown): unknown; end?(): unknown }): unknown; path: string; destroy(): void };
    const path = abs(p);
    stream.path = path;
    let destroyed = false;
    stream.destroy = () => {
      destroyed = true;
    };
    stream.pipe = (dest) => {
      stream.on('data', (chunk) => dest.write(chunk));
      stream.on('end', () => dest.end?.());
      return dest;
    };
    setTimeout(() => {
      vfs.readAsync(path).then(
        (data) => {
          if (destroyed) return;
          stream.emit('open');
          stream.emit('ready');
          stream.emit('data', fromData(data, readEncoding(options)));
          stream.emit('end');
          stream.emit('close');
        },
        (err) => {
          if (stream.listenerCount('error') > 0) stream.emit('error', err);
        },
      );
    }, 0);
    return stream;
  }

  function createWriteStream(p: unknown, options?: unknown) {
    const path = abs(p);
    const flag = flagOf(options, 'w');
    const enc = writeEncoding(options);
    if (!flag.startsWith('a') || !vfs.exists(path)) vfs.write(path, '');
    const stream = new EventEmitter() as EventEmitter & {
      path: string;
      bytesWritten: number;
      write(chunk: unknown, encoding?: unknown, cb?: () => void): boolean;
      end(chunk?: unknown, encoding?: unknown, cb?: () => void): void;
      destroy(): void;
    };
    stream.path = path;
    stream.bytesWritten = 0;
    stream.write = (chunk, encoding, cb) => {
      const callback = typeof encoding === 'function' ? (encoding as () => void) : cb;
      const d = toData(chunk, typeof encoding === 'string' ? encoding : enc);
      vfs.write(path, concatData(vfs.readSync(path), d));
      stream.bytesWritten += bytesOf(d).length;
      if (callback) setTimeout(callback, 0);
      return true;
    };
    stream.end = (chunk, encoding, cb) => {
      const callback = [chunk, encoding, cb].find((x) => typeof x === 'function') as (() => void) | undefined;
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') stream.write(chunk, typeof encoding === 'string' ? encoding : undefined);
      setTimeout(() => {
        stream.emit('finish');
        stream.emit('close');
        callback?.();
      }, 0);
    };
    stream.destroy = () => {};
    setTimeout(() => {
      stream.emit('open');
      stream.emit('ready');
    }, 0);
    return stream;
  }

  const noop = () => {};
  const watcher = () => Object.assign(new EventEmitter(), { close: noop, ref: noop, unref: noop });

  // ---- Callback forms ----

  const fs = {
    constants,
    Stats,
    Dirent,
    F_OK: 0,
    R_OK: 4,
    W_OK: 2,
    X_OK: 1,

    existsSync,
    statSync,
    lstatSync: statSync,
    readFileSync,
    readdirSync,
    accessSync,
    realpathSync,
    writeFileSync,
    appendFileSync,
    mkdirSync,
    mkdtempSync,
    rmdirSync,
    rmSync,
    unlinkSync,
    renameSync,
    copyFileSync,
    truncateSync,
    openSync,
    closeSync,
    writeSync,
    readSync,
    fstatSync,
    ftruncateSync,
    fsyncSync: (fd: number) => flush(getFd(fd, 'fsync')),
    fdatasyncSync: (fd: number) => flush(getFd(fd, 'fdatasync')),
    chmodSync: noop,
    lchmodSync: noop,
    fchmodSync: noop,
    chownSync: noop,
    lchownSync: noop,
    fchownSync: noop,
    utimesSync: noop,
    lutimesSync: noop,
    futimesSync: noop,
    linkSync: copyFileSync,
    symlinkSync: (_target: unknown, p: unknown) => {
      throw new FsError('EPERM', 'symlink', abs(p));
    },
    readlinkSync: (p: unknown) => {
      throw new FsError('EINVAL', 'readlink', abs(p));
    },
    createReadStream,
    createWriteStream,
    watch: watcher,
    watchFile: watcher,
    unwatchFile: noop,

    exists(p: unknown, cb: (exists: boolean) => void) {
      const result = existsSync(p);
      setTimeout(() => cb(result), 0);
    },
    stat(p: unknown, ...rest: unknown[]) {
      const opts = rest.length > 1 ? (rest[0] as { throwIfNoEntry?: boolean }) : undefined;
      settle(lastCallback(rest), () => statSync(p, { ...opts, throwIfNoEntry: true }));
    },
    lstat(p: unknown, ...rest: unknown[]) {
      settle(lastCallback(rest), () => statSync(p));
    },
    fstat(fd: number, ...rest: unknown[]) {
      settle(lastCallback(rest), () => fstatSync(fd));
    },
    access(p: unknown, ...rest: unknown[]) {
      settle(lastCallback(rest), () => accessSync(p));
    },
    realpath(p: unknown, ...rest: unknown[]) {
      settle(lastCallback(rest), () => realpathSync(p));
    },
    readFile(file: unknown, ...rest: unknown[]) {
      const cb = lastCallback(rest);
      const options = rest.length > 1 ? rest[0] : undefined;
      let p: Promise<unknown>;
      try {
        p = readFileAsync(file, options);
      } catch (e) {
        p = Promise.reject(e);
      }
      settleAsync(cb, p);
    },
    readdir(p: unknown, ...rest: unknown[]) {
      const options = rest.length > 1 ? rest[0] : undefined;
      settle(lastCallback(rest), () => readdirSync(p, options));
    },
    writeFile(file: unknown, data: unknown, ...rest: unknown[]) {
      const options = rest.length > 1 ? rest[0] : undefined;
      settle(lastCallback(rest), () => writeFileSync(file, data, options));
    },
    appendFile(file: unknown, data: unknown, ...rest: unknown[]) {
      const options = rest.length > 1 ? rest[0] : undefined;
      settle(lastCallback(rest), () => appendFileSync(file, data, options));
    },
    mkdir(p: unknown, ...rest: unknown[]) {
      const options = rest.length > 1 ? rest[0] : undefined;
      settle(lastCallback(rest), () => mkdirSync(p, options));
    },
    mkdtemp(prefix: string, ...rest: unknown[]) {
      settle(lastCallback(rest), () => mkdtempSync(prefix));
    },
    rmdir(p: unknown, ...rest: unknown[]) {
      const options = rest.length > 1 ? (rest[0] as { recursive?: boolean }) : undefined;
      settle(lastCallback(rest), () => rmdirSync(p, options));
    },
    rm(p: unknown, ...rest: unknown[]) {
      const options = rest.length > 1 ? (rest[0] as { recursive?: boolean; force?: boolean }) : undefined;
      settle(lastCallback(rest), () => rmSync(p, options));
    },
    unlink(p: unknown, cb: Callback) {
      settle(cb, () => unlinkSync(p));
    },
    rename(from: unknown, to: unknown, cb: Callback) {
      settle(cb, () => renameSync(from, to));
    },
    copyFile(from: unknown, to: unknown, ...rest: unknown[]) {
      const mode = rest.length > 1 ? (rest[0] as number) : 0;
      settleAsync(lastCallback(rest), copyFileAsync(from, to, mode));
    },
    truncate(p: unknown, ...rest: unknown[]) {
      const len = rest.length > 1 ? (rest[0] as number) : 0;
      settle(lastCallback(rest), () => truncateSync(p, len));
    },
    open(p: unknown, ...rest: unknown[]) {
      const flags = rest.length > 1 ? (rest[0] as string | number) : 'r';
      settle(lastCallback(rest), () => openSync(p, flags));
    },
    close(fd: number, cb?: Callback) {
      settle(cb ?? noop, () => closeSync(fd));
    },
    write(fd: number, data: unknown, ...rest: unknown[]) {
      const cb = lastCallback(rest) as (err: unknown, n?: unknown, data?: unknown) => void;
      const args = rest.slice(0, -1);
      settle((err, n) => cb(err, n, data), () => writeSync(fd, data, ...args));
    },
    read(fd: number, buffer: Uint8Array, ...rest: unknown[]) {
      const cb = lastCallback(rest) as (err: unknown, n?: unknown, data?: unknown) => void;
      const args = rest.slice(0, -1);
      settle((err, n) => cb(err, n, buffer), () => readSync(fd, buffer, ...args));
    },
    fsync(fd: number, cb: Callback) {
      settle(cb, () => flush(getFd(fd, 'fsync')));
    },
    ftruncate(fd: number, ...rest: unknown[]) {
      const len = rest.length > 1 ? (rest[0] as number) : 0;
      settle(lastCallback(rest), () => ftruncateSync(fd, len));
    },
    chmod: (_p: unknown, _m: unknown, cb: Callback) => settle(cb, noop),
    chown: (_p: unknown, _u: unknown, _g: unknown, cb: Callback) => settle(cb, noop),
    utimes: (_p: unknown, _a: unknown, _m: unknown, cb: Callback) => settle(cb, noop),

    promises: {
      constants,
      readFile: (file: unknown, options?: unknown) => readFileAsync(file, options),
      writeFile: async (file: unknown, data: unknown, options?: unknown) => writeFileSync(file, data, options),
      appendFile: async (file: unknown, data: unknown, options?: unknown) => appendFileSync(file, data, options),
      readdir: async (p: unknown, options?: unknown) => readdirSync(p, options),
      stat: async (p: unknown) => statSync(p),
      lstat: async (p: unknown) => statSync(p),
      access: async (p: unknown) => accessSync(p),
      realpath: async (p: unknown) => realpathSync(p),
      mkdir: async (p: unknown, options?: unknown) => mkdirSync(p, options),
      mkdtemp: async (prefix: string) => mkdtempSync(prefix),
      rmdir: async (p: unknown, options?: { recursive?: boolean }) => rmdirSync(p, options),
      rm: async (p: unknown, options?: { recursive?: boolean; force?: boolean }) => rmSync(p, options),
      unlink: async (p: unknown) => unlinkSync(p),
      rename: async (from: unknown, to: unknown) => renameSync(from, to),
      copyFile: (from: unknown, to: unknown, mode?: number) => copyFileAsync(from, to, mode),
      truncate: async (p: unknown, len?: number) => truncateSync(p, len),
      chmod: async () => {},
      chown: async () => {},
      utimes: async () => {},
    },
  };
  return fs;
}

export type NodeFs = ReturnType<typeof createFs>;
