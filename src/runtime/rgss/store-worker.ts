/**
 * Storage worker for the XP/VX/VX Ace game page. Writing big files to private
 * storage (OPFS) needs a worker on iPhone (Safari only writes them through
 * "sync access handles", which exist only in workers). It downloads the engine
 * and RTPs, and packs a game's files into the archive mkxp-z reads.
 * Built to dist/rgss/storage.js by scripts/build-extras.mjs.
 */
import { crc32 } from '../../import/crc32';
import { GameFileReader, patiently } from '../../shared/opfs';
import type { ArchiveFile } from './plan';
import type { StoreRequest, StoreResponse } from './store-protocol';
import { centralDirectory, localHeader, ZIP_MAX_BYTES, type ZipEntry } from './zip-store';

/** Safari 15-16 return promises from these; later browsers don't. Awaiting covers both. */
interface SyncHandle {
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  truncate(size: number): void | Promise<void>;
  getSize(): number | Promise<number>;
  flush(): void | Promise<void>;
  close(): void | Promise<void>;
}

const post = (m: StoreResponse) => (self as unknown as { postMessage(m: StoreResponse): void }).postMessage(m);

class StoreError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
  }
}

async function dirAt(path: string[], create: boolean): Promise<FileSystemDirectoryHandle> {
  let dir = await patiently(() => navigator.storage.getDirectory());
  for (const part of path) {
    const parent = dir;
    dir = await patiently(() => parent.getDirectoryHandle(part, { create }));
  }
  return dir;
}

async function openForWriting(path: string[]): Promise<SyncHandle> {
  const dir = await dirAt(path.slice(0, -1), true);
  const fh = await patiently(() => dir.getFileHandle(path[path.length - 1], { create: true }));
  const h = await patiently(
    () => (fh as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle(),
    (late) => void late.close(),
  );
  await h.truncate(0);
  return h;
}

async function removePath(path: string[]): Promise<void> {
  try {
    const dir = await dirAt(path.slice(0, -1), false);
    await dir.removeEntry(path[path.length - 1], { recursive: true });
  } catch (e) {
    if ((e as DOMException)?.name !== 'NotFoundError') throw e;
  }
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Progress messages at most every 100 ms. */
function progress(id: number, total: number) {
  let last = 0;
  return (done: number, force = false) => {
    const now = Date.now();
    if (!force && now - last < 100) return;
    last = now;
    post({ id, type: 'progress', done, total });
  };
}

async function fetchOk(url: string): Promise<Response & { body: ReadableStream<Uint8Array> }> {
  let res: Response;
  try {
    res = await fetch(url, { cache: 'no-store' });
  } catch {
    // Status 0: nothing answered (no internet, or the PC isn't running).
    throw new StoreError('The server did not answer.', 0);
  }
  if (!res.ok || !res.body) throw new StoreError(`The server answered ${res.status} for ${url}.`, res.status);
  return res as Response & { body: ReadableStream<Uint8Array> };
}

const ZIP_STARTS = [
  [0x50, 0x4b, 0x03, 0x04],
  [0x50, 0x4b, 0x05, 0x06],
];

async function download(req: Extract<StoreRequest, { op: 'download' }>): Promise<number> {
  const urls = req.urls?.length ? req.urls : [req.url];
  let res = await fetchOk(urls[0]);
  if (req.expect === 'zip' && /^text\/html\b/i.test(res.headers.get('Content-Type') ?? '')) {
    // A host that answers a missing file with its home page: the file isn't there.
    throw new StoreError(`${urls[0]} isn't on the server.`, 404);
  }
  const total = req.size ?? (Number(res.headers.get('Content-Length')) || 0);
  const report = progress(req.id, total);
  // Keep a copy for the checksum only when there is one to check.
  const copy = req.sha256 && req.size ? new Uint8Array(req.size) : null;
  const h = await openForWriting(req.path);
  let pos = 0;
  let ok = false;
  try {
    for (let i = 0; i < urls.length; i++) {
      if (i > 0) res = await fetchOk(urls[i]);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (pos === 0 && req.expect === 'zip' && !ZIP_STARTS.some((sig) => sig.every((b, j) => value[j] === b))) {
          throw new StoreError(`${urls[0]} isn't a zip archive.`, 404);
        }
        h.write(value, { at: pos });
        if (copy) {
          if (pos + value.length > copy.length) throw new StoreError('The download is bigger than expected.');
          copy.set(value, pos);
        }
        pos += value.length;
        report(pos);
      }
    }
    await h.flush();
    ok = true;
  } finally {
    await h.close();
    if (!ok) await removePath(req.path).catch(() => {});
  }
  report(pos, true);
  if (req.size !== undefined && pos !== req.size) {
    await removePath(req.path);
    throw new StoreError(`The download stopped early (${pos} of ${req.size} bytes). Try again.`);
  }
  if (req.sha256 && copy) {
    const sum = hex(await crypto.subtle.digest('SHA-256', copy));
    if (sum !== req.sha256) {
      await removePath(req.path);
      throw new StoreError('The downloaded engine file is damaged (its checksum is wrong). Try again.');
    }
  }
  return pos;
}

const CHUNK = 4 * 1024 * 1024;

/** Packs the game's stored files into one uncompressed zip, in a single pass over each file. */
async function buildGame(req: Extract<StoreRequest, { op: 'build-game' }>): Promise<number> {
  const files: ArchiveFile[] = req.files;
  const total = files.reduce((s, f) => s + f.size, 0);
  const report = progress(req.id, total);
  const reader = new GameFileReader(req.gameId);
  await removePath(req.infoPath);
  const h = await openForWriting(req.path);
  const entries: ZipEntry[] = [];
  let pos = 0;
  let done = 0;
  try {
    for (const f of files) {
      const file = await reader.read(f.index);
      const header = localHeader(f.name, file.size, 0);
      const dataStart = pos + header.length;
      if (dataStart + file.size > ZIP_MAX_BYTES) throw new StoreError('The game is too big to pack (over 4 GB).');
      let crc = 0;
      for (let at = 0; at < file.size; at += CHUNK) {
        const chunk = new Uint8Array(await file.slice(at, Math.min(file.size, at + CHUNK)).arrayBuffer());
        crc = crc32(chunk, crc);
        h.write(chunk, { at: dataStart + at });
        done += chunk.length;
        report(done);
      }
      h.write(localHeader(f.name, file.size, crc), { at: pos });
      entries.push({ name: f.name, size: file.size, crc, offset: pos });
      pos = dataStart + file.size;
    }
    const cd = centralDirectory(entries, pos);
    h.write(cd, { at: pos });
    pos += cd.length;
    await h.flush();
  } finally {
    await h.close();
  }
  // The note says the archive is complete; without it, the page builds it again.
  await writeText(req.infoPath, JSON.stringify({ ...req.info, size: pos }));
  report(done, true);
  return pos;
}

async function writeText(path: string[], text: string): Promise<number> {
  const bytes = new TextEncoder().encode(text);
  const h = await openForWriting(path);
  try {
    h.write(bytes, { at: 0 });
    await h.flush();
  } finally {
    await h.close();
  }
  return bytes.length;
}

self.onmessage = async (e: MessageEvent<StoreRequest>) => {
  const req = e.data;
  try {
    let size = 0;
    if (req.op === 'download') size = await download(req);
    else if (req.op === 'build-game') size = await buildGame(req);
    else if (req.op === 'write') size = await writeText(req.path, req.text);
    else if (req.op === 'remove') await removePath(req.path);
    post({ id: req.id, type: 'done', size });
  } catch (err) {
    const name = (err as DOMException)?.name;
    const quota = name === 'QuotaExceededError';
    const message = quota
      ? 'There is not enough storage space on this device.'
      : (err as Error)?.message || String(err);
    post({ id: req.id, type: 'error', message, status: (err as StoreError)?.status, quota });
  }
};
