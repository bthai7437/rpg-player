/**
 * RAR, 7z and other archives, unpacked by 7-Zip compiled to WebAssembly (the
 * 7z-wasm package: 7-Zip 24.09, GNU LGPL with the unRAR restriction; see
 * public/licenses/7-zip).
 *
 * Memory is the hard part on iPhone, where a game archive can be well over a
 * gigabyte. 7-Zip reads the archive straight from the picked File, a slice at a
 * time. Everything it unpacks goes into one temporary storage file instead of
 * memory: 7-Zip runs from start to end in one go, so the worker can't wait for
 * storage to create a file per game file, but it can append to a file it opened
 * beforehand. The import copies each game file out of
 * that temporary file afterwards, shrinking it as it goes.
 */

/** One file or folder in an archive, from 7-Zip's listing. */
export interface ArchiveItem {
  /** Path as 7-Zip lists it ("/" separators). */
  path: string;
  size: number;
  isDir: boolean;
  encrypted: boolean;
}

export interface ArchiveListing {
  /** Archive format as 7-Zip names it: "Rar5", "Rar", "7z", "zip", "tar"… */
  type: string;
  /** Part of a set split into several files (game.part1.rar, game.7z.001…). */
  multiVolume: boolean;
  items: ArchiveItem[];
}

export type SevenZipErrorCode = 'not-archive' | 'encrypted' | 'damaged' | 'multi-volume' | 'failed';

export class SevenZipError extends Error {
  constructor(
    message: string,
    readonly code: SevenZipErrorCode,
  ) {
    super(message);
    this.name = 'SevenZipError';
  }
}

/** Writes and reads the temporary file (a FileSystemSyncAccessHandle in the browser). */
export interface PackFile {
  /** Returns how many bytes were written. */
  write(data: Uint8Array, at: number): number;
  /** Returns how many bytes were read (fewer past the end). */
  read(into: Uint8Array, at: number): number;
}

/** What to do with one file 7-Zip unpacks. */
export interface ExtractTarget {
  /** Keep its contents in memory too (small files the import reads: system.json, saves…). */
  collect?: boolean;
  /** Only keep it in memory: nothing goes into the temporary file. */
  memoryOnly?: boolean;
}

/** Where one unpacked file ended up. */
export interface Extracted {
  /** Offset in the temporary file, or -1 when it holds no data there. */
  start: number;
  size: number;
  /** Contents, for targets with `collect` or `memoryOnly`. */
  data?: Uint8Array;
}

export interface ExtractResult {
  /** Unpacked files by their key (see `keyOf` in extractArchive), in the order 7-Zip wrote them. */
  files: Map<string, Extracted>;
  /** Length of the temporary file in use. */
  packEnd: number;
  /** Paths 7-Zip reported as damaged (CRC or data errors). */
  damaged: string[];
  /** 7-Zip's exit code: 0 fine, 1 warnings, 2 errors. */
  exitCode: number;
}

/** How the Emscripten module is made; the worker and the tests load the .wasm differently. */
export interface SevenZipLoader {
  /** The compiled 7zz.wasm. */
  wasm(): Promise<WebAssembly.Module>;
  /** The 7z-wasm module factory (its default export). */
  factory(): Promise<(opts: Record<string, unknown>) => Promise<unknown>>;
}

/** How the archive gets into 7-Zip's file system. */
export type ArchiveInput =
  | { kind: 'file'; file: Blob; name: string } // browser worker: read on demand
  | { kind: 'bytes'; data: Uint8Array; name: string }; // tests

// --- Emscripten pieces used here (7z-wasm's own types don't cover them) ---

interface EmNode {
  id: number;
  name: string;
  mode: number;
  parent: EmNode;
  contents?: Record<string, EmNode>;
  node_ops: object;
  stream_ops: object;
  atime: number;
  mtime: number;
  ctime: number;
  out?: OutFile;
}

interface EmStream {
  node: EmNode;
  position: number;
  flags: number;
}

interface EmFS {
  mkdir(path: string): void;
  mount(type: object, opts: object, mountpoint: string): void;
  createNode(parent: EmNode | null, name: string, mode: number, dev: number): EmNode;
  getPath(node: EmNode): string;
  isDir(mode: number): boolean;
  isFile(mode: number): boolean;
  ErrnoError: new (errno: number) => Error;
}

interface EmModule {
  FS: EmFS;
  callMain(args: string[]): number;
}

const ENOENT = 44;
const EINVAL = 28;
const EPERM = 63;
const DIR_MODE = 0o40777;
const FILE_MODE = 0o100666;

interface OutFile {
  key: string | null;
  target?: ExtractTarget;
  start: number;
  size: number;
  mem?: Uint8Array;
}

async function instantiate(loader: SevenZipLoader, lines: string[], errors: string[]): Promise<EmModule> {
  const [wasm, factory] = await Promise.all([loader.wasm(), loader.factory()]);
  const mod = (await factory({
    print: (l: string) => lines.push(l),
    printErr: (l: string) => errors.push(l),
    // 7-Zip asks for a password on the console when it needs one; there is none to give.
    stdin: () => null,
    instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void) {
      void WebAssembly.instantiate(wasm, imports).then((instance) => done(instance, wasm));
      return {};
    },
  })) as EmModule;
  return mod;
}

/**
 * Puts the archive at /in/<name>, read on demand. 7-Zip makes thousands of
 * small reads (two per file header in a RAR), and each read of a File costs
 * about a millisecond in a browser whatever its size, so reads go through a
 * small cache: a few KB around a lone read, a MB ahead once reading is in sequence.
 */
function mountInput(mod: EmModule, input: ArchiveInput): string {
  const FS = mod.FS;
  const name = input.name.replace(/[/\\]/g, '_') || 'archive';
  let size: number;
  let readRange: (start: number, end: number) => Uint8Array;
  let release: (done: Uint8Array) => void = () => {};
  if (input.kind === 'file') {
    // Only workers have FileReaderSync (the import runs in one).
    const reader = new (globalThis as unknown as { FileReaderSync: new () => { readAsArrayBuffer(b: Blob): ArrayBuffer } }).FileReaderSync();
    const file = input.file;
    size = file.size;
    readRange = (start, end) => new Uint8Array(reader.readAsArrayBuffer(file.slice(start, end)));
    // 7-Zip runs in one go, which gives the browser no chance to tidy up, so
    // every MB read would stay in memory until the end (hundreds of MB for a
    // big game). Detaching each read once it's used frees it at once.
    release = (done) => {
      try {
        (done.buffer as ArrayBuffer & { transfer?: (length: number) => ArrayBuffer }).transfer?.(0);
      } catch {
        // Not detachable here: the browser frees it later instead.
      }
    };
  } else {
    const data = input.data;
    size = data.length;
    readRange = (start, end) => data.subarray(start, end);
  }

  let cache: Uint8Array = new Uint8Array(0);
  let cacheStart = 0;
  let lastEnd = -1;
  const attr = (node: EmNode, bytes: number) => ({
    dev: 1,
    ino: node.id,
    mode: node.mode,
    nlink: 1,
    uid: 0,
    gid: 0,
    rdev: 0,
    size: bytes,
    atime: new Date(node.atime),
    mtime: new Date(node.mtime),
    ctime: new Date(node.ctime),
    blksize: 4096,
    blocks: Math.ceil(bytes / 4096),
  });
  const inFs = {
    mount() {
      const root = FS.createNode(null, '/', DIR_MODE, 0);
      const file = FS.createNode(root, name, FILE_MODE, 0);
      for (const node of [root, file]) {
        node.node_ops = inFs.node_ops;
        node.stream_ops = inFs.stream_ops;
        node.atime = node.mtime = node.ctime = Date.now();
      }
      root.contents = { [name]: file };
      return root;
    },
    node_ops: {
      getattr: (node: EmNode) => attr(node, FS.isDir(node.mode) ? 4096 : size),
      setattr() {},
      lookup() {
        throw new FS.ErrnoError(ENOENT);
      },
      readdir: (node: EmNode) => ['.', '..', ...Object.keys(node.contents ?? {})],
    },
    stream_ops: {
      read(_stream: EmStream, buffer: Uint8Array, offset: number, length: number, position: number) {
        if (position >= size || length <= 0) return 0;
        const n = Math.min(length, size - position);
        if (position < cacheStart || position + n > cacheStart + cache.length) {
          const ahead = position === lastEnd || n >= 32768 ? 1 << 20 : 4096;
          release(cache);
          cacheStart = position;
          cache = readRange(position, Math.min(size, position + Math.max(n, ahead)));
        }
        buffer.set(cache.subarray(position - cacheStart, position - cacheStart + n), offset);
        lastEnd = position + n;
        return n;
      },
      llseek(stream: EmStream, offset: number, whence: number) {
        let p = offset;
        if (whence === 1) p += stream.position;
        else if (whence === 2) p += size;
        if (p < 0) throw new FS.ErrnoError(EINVAL);
        return p;
      },
    },
  };
  FS.mkdir('/in');
  FS.mount(inFs, {}, '/in');
  return `/in/${name}`;
}

/** Runs 7-Zip once. A fresh copy of the program each time keeps runs independent. */
function run(mod: EmModule, args: string[]): number {
  try {
    return mod.callMain(args);
  } catch (e) {
    // An escaped C++ exception (a bare number) or an abort, e.g. out of memory.
    const text = typeof e === 'number' ? 'internal error' : String((e as Error)?.message ?? e);
    if (/OOM|out of memory|memory access out of bounds|Cannot enlarge memory/i.test(text)) {
      throw new SevenZipError('Not enough memory to unpack this archive on this device.', 'failed');
    }
    throw new SevenZipError(`7-Zip stopped unexpectedly (${text}).`, 'failed');
  }
}

/** Common switches: no prompts (an empty password), UTF-8 names, no progress lines. */
const QUIET = ['-y', '-bd', '-sccUTF-8', '-p'];

function openError(errors: string[], code: number): SevenZipError | null {
  const text = errors.join('\n');
  if (/Can ?not open encrypted archive|Wrong password/i.test(text)) {
    return new SevenZipError('This archive is password-protected.', 'encrypted');
  }
  if (/Can ?not open the file as archive|Can ?not open the file as \[/i.test(text)) {
    return new SevenZipError("This file isn't an archive the app can open, or it's damaged.", 'not-archive');
  }
  if (/Missing volume|Unexpected end of archive|There are data after the end|Headers Error|is not archive/i.test(text) && code >= 2) {
    return new SevenZipError("The archive is damaged or incomplete (it may not have finished downloading).", 'damaged');
  }
  return null;
}

/** Parses `7z l -slt`. Exported for tests. */
export function parseListing(lines: readonly string[]): ArchiveListing {
  // Archive properties come first, then "----------", then one block per item.
  // An archive comment could hold a "----------" line, so look for the one
  // that starts the items.
  let sep = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === '----------' && (i + 1 >= lines.length || lines[i + 1].startsWith('Path = ') || lines[i + 1] === '')) {
      sep = i;
      break;
    }
  }
  const field = (line: string): [string, string] | null => {
    const at = line.indexOf(' = ');
    if (at > 0) return [line.slice(0, at), line.slice(at + 3)];
    return line.endsWith(' =') ? [line.slice(0, -2), ''] : null;
  };
  let type = '';
  let multiVolume = false;
  const head = sep >= 0 ? lines.slice(0, sep) : lines;
  for (const line of head) {
    const f = field(line);
    if (!f) continue;
    if (f[0] === 'Type') type = f[1];
    else if (f[0] === 'Multivolume' && f[1] === '+') multiVolume = true;
    else if (f[0] === 'Volumes' && Number(f[1]) > 1) multiVolume = true;
  }
  const items: ArchiveItem[] = [];
  if (sep < 0) return { type, multiVolume, items };

  let cur: Map<string, string> | null = null;
  const flush = () => {
    if (!cur) return;
    const path = cur.get('Path');
    // NTFS alternate streams ("file:stream") are not extracted outside Windows.
    if (path !== undefined && cur.get('Alternate Stream') !== '+') {
      const attrs = cur.get('Attributes') ?? '';
      const [winAttrs, unixAttrs = ''] = attrs.split(' ');
      const isDir = cur.get('Folder') === '+' || winAttrs.includes('D') || unixAttrs.startsWith('d');
      items.push({ path, size: Number(cur.get('Size')) || 0, isDir, encrypted: cur.get('Encrypted') === '+' });
      if (cur.get('Split Before') === '+' || cur.get('Split After') === '+') multiVolume = true;
    }
    cur = null;
  };
  for (let i = sep + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') {
      flush();
      continue;
    }
    const f = field(line);
    if (!f) continue;
    if (f[0] === 'Path' && cur?.has('Path')) flush();
    (cur ??= new Map()).set(f[0], f[1]);
  }
  flush();
  return { type, multiVolume, items };
}

/** Lists an archive's contents. */
export async function listArchive(loader: SevenZipLoader, input: ArchiveInput): Promise<ArchiveListing> {
  const lines: string[] = [];
  const errors: string[] = [];
  const mod = await instantiate(loader, lines, errors);
  const path = mountInput(mod, input);
  const code = run(mod, ['l', '-slt', ...QUIET, path]);
  const err = openError(errors, code);
  if (err) throw err;
  const listing = parseListing(lines);
  if (code >= 2 && listing.items.length === 0) {
    throw new SevenZipError(`7-Zip couldn't read this archive: ${errors.filter(Boolean).join(' ') || `error ${code}`}`, 'failed');
  }
  return listing;
}

export interface ExtractOptions {
  /** Which unpacked files to keep, by key; files without a target are dropped. */
  targets: Map<string, ExtractTarget>;
  /** Turns the path 7-Zip writes ("a/b.png", relative to the output folder) into a target key, or null. */
  keyOf(path: string): string | null;
  /** The temporary file everything kept is appended to. */
  pack: PackFile;
  /** Called as bytes are unpacked (all files, kept or not). */
  onBytes?(n: number): void;
}

/** Unpacks the whole archive in one run, sending kept files into `pack`. */
export async function extractArchive(loader: SevenZipLoader, input: ArchiveInput, opts: ExtractOptions): Promise<ExtractResult> {
  const lines: string[] = [];
  const errors: string[] = [];
  const mod = await instantiate(loader, lines, errors);
  const FS = mod.FS;
  const path = mountInput(mod, input);

  const files = new Map<string, Extracted>();
  const outs: OutFile[] = [];
  const claimed = new Set<string>();
  let end = 0;
  let tail: OutFile | null = null;

  const writeAll = (data: Uint8Array, at: number) => {
    let done = 0;
    while (done < data.length) {
      const n = opts.pack.write(data.subarray(done), at + done);
      if (!(n > 0)) throw new FS.ErrnoError(5); // EIO: storage refused the write
      done += n;
    }
  };
  // Moves a file's data to the end of the temporary file, so it can grow there.
  // 7-Zip writes one file at a time, so this is only a safety net.
  const relocate = (f: OutFile) => {
    const buf = new Uint8Array(Math.min(f.size, 1 << 20) || 1);
    for (let o = 0; o < f.size; o += buf.length) {
      const n = Math.min(buf.length, f.size - o);
      const got = opts.pack.read(buf.subarray(0, n), f.start + o);
      if (got < n) buf.fill(0, got, n);
      writeAll(buf.subarray(0, n), end + o);
    }
    f.start = end;
    tail = f;
    end = f.start + f.size;
  };
  const inPack = (f: OutFile) => !!f.target && !f.target.memoryOnly;
  const grow = (f: OutFile, size: number) => {
    if (inPack(f)) {
      if (f.start < 0) {
        f.start = end;
        tail = f;
      } else if (tail !== f && size > f.size) {
        relocate(f);
      }
      if (tail === f) end = Math.max(end, f.start + size);
    }
    if (f.mem && size > f.mem.length) {
      const bigger = new Uint8Array(Math.max(size, f.mem.length * 2));
      bigger.set(f.mem.subarray(0, f.size));
      f.mem = bigger;
    }
  };

  const outFs = {
    mount() {
      return outFs.createNode(null, '/', DIR_MODE, 0);
    },
    createNode(parent: EmNode | null, name: string, mode: number, dev: number, link = false): EmNode {
      const node = FS.createNode(parent, name, mode, dev);
      node.node_ops = outFs.node_ops;
      node.stream_ops = outFs.stream_ops;
      node.atime = node.mtime = node.ctime = Date.now();
      if (FS.isDir(mode)) {
        node.contents = {};
      } else {
        // Every non-folder (including links 7-Zip may try to make) is a plain file here.
        const rel = parent ? FS.getPath(node).replace(/^\/out\//, '') : '';
        const key = FS.isFile(mode) && !link ? opts.keyOf(rel) : null;
        const target = key !== null && !claimed.has(key) ? opts.targets.get(key) : undefined;
        const out: OutFile = { key: target ? key : null, target, start: -1, size: 0 };
        if (target && key !== null) {
          claimed.add(key);
          if (target.collect || target.memoryOnly) out.mem = new Uint8Array(0);
        }
        node.out = out;
        outs.push(out);
      }
      if (parent?.contents) parent.contents[name] = node;
      return node;
    },
    node_ops: {
      getattr(node: EmNode) {
        const size = FS.isDir(node.mode) ? 4096 : (node.out?.size ?? 0);
        return {
          dev: 1,
          ino: node.id,
          mode: node.mode,
          nlink: 1,
          uid: 0,
          gid: 0,
          rdev: 0,
          size,
          atime: new Date(node.atime),
          mtime: new Date(node.mtime),
          ctime: new Date(node.ctime),
          blksize: 4096,
          blocks: Math.ceil(size / 4096),
        };
      },
      setattr(node: EmNode, attr: { size?: number; atime?: number; mtime?: number; ctime?: number }) {
        // Permission changes are ignored: archives from Linux tools can set
        // modes that would lock 7-Zip out of its own folders.
        if (attr.atime != null) node.atime = attr.atime;
        if (attr.mtime != null) node.mtime = attr.mtime;
        if (attr.ctime != null) node.ctime = attr.ctime;
        const f = node.out;
        if (attr.size !== undefined && f) {
          if (attr.size > f.size) grow(f, attr.size);
          f.size = attr.size;
          if (tail === f) end = f.start + f.size;
        }
      },
      lookup() {
        throw new FS.ErrnoError(ENOENT);
      },
      mknod(parent: EmNode, name: string, mode: number, dev: number) {
        return outFs.createNode(parent, name, mode, dev);
      },
      rename() {
        throw new FS.ErrnoError(EPERM);
      },
      unlink(parent: EmNode, name: string) {
        if (parent.contents) delete parent.contents[name];
      },
      rmdir(parent: EmNode, name: string) {
        if (parent.contents) delete parent.contents[name];
      },
      readdir(node: EmNode) {
        return ['.', '..', ...Object.keys(node.contents ?? {})];
      },
      symlink(parent: EmNode, name: string) {
        // Links are never followed: they become empty files that nothing keeps.
        return outFs.createNode(parent, name, FILE_MODE, 0, true);
      },
      readlink() {
        throw new FS.ErrnoError(EINVAL);
      },
    },
    stream_ops: {
      read(stream: EmStream, buffer: Uint8Array, offset: number, length: number, position: number) {
        const f = stream.node.out;
        if (!f || position >= f.size) return 0;
        const n = Math.min(length, f.size - position);
        const into = buffer.subarray(offset, offset + n);
        if (f.mem) into.set(f.mem.subarray(position, position + n));
        else if (inPack(f) && f.start >= 0) into.fill(0, opts.pack.read(into, f.start + position));
        else into.fill(0);
        return n;
      },
      write(stream: EmStream, buffer: Uint8Array, offset: number, length: number, position: number) {
        const f = stream.node.out;
        if (!f || length === 0) return length;
        const data = buffer.subarray(offset, offset + length);
        const size = Math.max(f.size, position + length);
        grow(f, size);
        if (inPack(f)) writeAll(data, f.start + position);
        if (f.mem) f.mem.set(data, position);
        f.size = size;
        opts.onBytes?.(length);
        return length;
      },
      llseek(stream: EmStream, offset: number, whence: number) {
        let p = offset;
        if (whence === 1) p += stream.position;
        else if (whence === 2) p += stream.node.out?.size ?? 0;
        if (p < 0) throw new FS.ErrnoError(EINVAL);
        return p;
      },
    },
  };

  FS.mkdir('/out');
  FS.mount(outFs, {}, '/out');
  const code = run(mod, ['x', path, '-o/out', '-aoa', '-bb0', ...QUIET]);

  for (const f of outs) {
    if (!f.target || f.key === null) continue;
    files.set(f.key, {
      start: inPack(f) ? f.start : -1,
      size: f.size,
      data: f.mem ? f.mem.slice(0, f.size) : undefined,
    });
  }
  const damaged: string[] = [];
  for (const line of errors) {
    const m = /^ERROR: (?:CRC Failed|Data Error|Unavailable data|Unexpected end of data|Unsupported Method|Wrong password|There are some data after the end of the payload data)[^:]* : (.+)$/.exec(line);
    if (m) damaged.push(m[1]);
  }
  if (code >= 2 && files.size === 0) {
    throw openError(errors, code) ?? new SevenZipError(`7-Zip couldn't unpack this archive: ${errors.filter(Boolean).join(' ') || `error ${code}`}`, 'failed');
  }
  return { files, packEnd: end, damaged, exitCode: code };
}
