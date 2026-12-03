/**
 * Writes a zip without compression, as a Blob made of the files themselves.
 *
 * The files are never copied into memory: the Blob only points at them (game
 * files in browser storage are on disk), so a 1 GB game backs up on an iPhone
 * without running out of memory. Each file is read once, in pieces, to work out
 * its checksum. Game files are mostly pictures and sounds that are already
 * compressed, so compressing again would gain little and cost a lot of time.
 *
 * Uses ZIP64 only when needed (files or archives over 4 GB, or over 65,535 files).
 */
import { crc32 } from '../import/crc32';

export interface ZipSource {
  /** Path inside the zip, "/" separators. */
  name: string;
  data: Blob | Uint8Array;
}

const CHUNK = 4 * 1024 * 1024;
const MAX32 = 0xffffffff;
const utf8 = new TextEncoder();

export class ZipCancelled extends Error {
  constructor() {
    super('Cancelled');
  }
}

async function checksum(data: Blob | Uint8Array, onBytes: (n: number) => void, cancelled: () => boolean): Promise<number> {
  if (data instanceof Uint8Array) {
    onBytes(data.length);
    return crc32(data);
  }
  let crc = 0;
  for (let o = 0; o < data.size; o += CHUNK) {
    if (cancelled()) throw new ZipCancelled();
    const part = new Uint8Array(await data.slice(o, Math.min(o + CHUNK, data.size)).arrayBuffer());
    crc = crc32(part, crc);
    onBytes(part.length);
  }
  return crc;
}

class Bytes {
  private readonly buf: Uint8Array;
  private readonly v: DataView;
  private o = 0;
  constructor(size: number) {
    this.buf = new Uint8Array(size);
    this.v = new DataView(this.buf.buffer);
  }
  u16(n: number) {
    this.v.setUint16(this.o, n, true);
    this.o += 2;
    return this;
  }
  u32(n: number) {
    this.v.setUint32(this.o, n >>> 0, true);
    this.o += 4;
    return this;
  }
  u64(n: number) {
    this.v.setUint32(this.o, n % 0x100000000, true);
    this.v.setUint32(this.o + 4, Math.floor(n / 0x100000000), true);
    this.o += 8;
    return this;
  }
  raw(b: Uint8Array) {
    this.buf.set(b, this.o);
    this.o += b.length;
    return this;
  }
  done(): Uint8Array<ArrayBuffer> {
    return this.buf as Uint8Array<ArrayBuffer>;
  }
}

function dosDateTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

export interface ZipOptions {
  /** Called as files are read, with the number of bytes. */
  onBytes?: (n: number) => void;
  /** Checked between pieces; when it returns true, the zip is abandoned with ZipCancelled. */
  cancelled?: () => boolean;
  /** Time stamp for every file. Defaults to now. */
  date?: Date;
}

/** Total bytes of file data in `sources`, for progress. */
export function sourceBytes(sources: readonly ZipSource[]): number {
  return sources.reduce((n, s) => n + (s.data instanceof Uint8Array ? s.data.length : s.data.size), 0);
}

export async function storedZip(sources: readonly ZipSource[], opts: ZipOptions = {}): Promise<Blob> {
  const onBytes = opts.onBytes ?? (() => {});
  const cancelled = opts.cancelled ?? (() => false);
  const { time, date } = dosDateTime(opts.date ?? new Date());
  const parts: BlobPart[] = [];
  const central: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;

  for (const s of sources) {
    const name = utf8.encode(s.name);
    const size = s.data instanceof Uint8Array ? s.data.length : s.data.size;
    const crc = await checksum(s.data, onBytes, cancelled);
    const bigSize = size >= MAX32;
    const bigOffset = offset >= MAX32;
    const version = bigSize || bigOffset ? 45 : 20;

    // Local header. Sizes over 4 GB go in a ZIP64 extra field.
    const localExtra = bigSize ? 20 : 0;
    const local = new Bytes(30 + name.length + localExtra)
      .u32(0x04034b50)
      .u16(version)
      .u16(0x0800) // names are UTF-8
      .u16(0) // stored
      .u16(time)
      .u16(date)
      .u32(crc)
      .u32(bigSize ? MAX32 : size)
      .u32(bigSize ? MAX32 : size)
      .u16(name.length)
      .u16(localExtra)
      .raw(name);
    if (bigSize) local.u16(0x0001).u16(16).u64(size).u64(size);
    const localBytes = local.done();
    parts.push(localBytes, s.data instanceof Uint8Array ? (s.data as Uint8Array<ArrayBuffer>) : s.data);

    // Central directory entry: ZIP64 fields in the order the format sets.
    const extraLen = bigSize || bigOffset ? 4 + (bigSize ? 16 : 0) + (bigOffset ? 8 : 0) : 0;
    const entry = new Bytes(46 + name.length + extraLen)
      .u32(0x02014b50)
      .u16((3 << 8) | version) // made on Unix, so permissions below are read
      .u16(version)
      .u16(0x0800)
      .u16(0)
      .u16(time)
      .u16(date)
      .u32(crc)
      .u32(bigSize ? MAX32 : size)
      .u32(bigSize ? MAX32 : size)
      .u16(name.length)
      .u16(extraLen)
      .u16(0) // comment
      .u16(0) // disk
      .u16(0) // internal attributes
      .u32((0o100644 << 16) >>> 0) // a plain file, rw-r--r--
      .u32(bigOffset ? MAX32 : offset)
      .raw(name);
    if (extraLen) {
      entry.u16(0x0001).u16(extraLen - 4);
      if (bigSize) entry.u64(size).u64(size);
      if (bigOffset) entry.u64(offset);
    }
    central.push(entry.done());
    offset += localBytes.length + size;
  }

  const cdOffset = offset;
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  parts.push(...central);
  const count = sources.length;
  const zip64 = count >= 0xffff || cdOffset >= MAX32 || cdSize >= MAX32;
  if (zip64) {
    const end64Offset = cdOffset + cdSize;
    parts.push(
      new Bytes(56)
        .u32(0x06064b50)
        .u64(44)
        .u16(45)
        .u16(45)
        .u32(0)
        .u32(0)
        .u64(count)
        .u64(count)
        .u64(cdSize)
        .u64(cdOffset)
        .done(),
      new Bytes(20).u32(0x07064b50).u32(0).u64(end64Offset).u32(1).done(),
    );
  }
  parts.push(
    new Bytes(22)
      .u32(0x06054b50)
      .u16(0)
      .u16(0)
      .u16(zip64 ? 0xffff : count)
      .u16(zip64 ? 0xffff : count)
      .u32(zip64 ? MAX32 : cdSize)
      .u32(zip64 ? MAX32 : cdOffset)
      .u16(0)
      .done(),
  );
  return new Blob(parts, { type: 'application/zip' });
}
