/**
 * Builds small zip files byte by byte for tests, including the unusual kinds
 * real games come in: Shift-JIS names, self-extractors, ZIP64 and so on.
 */
import { deflateSync } from 'fflate';
import { crc32 } from '../src/import/crc32';

export interface BuildEntry {
  /** A string is stored as UTF-8 bytes. */
  name: string | Uint8Array;
  data?: Uint8Array;
  /** 0 = stored, 8 = deflate (default), anything else is written as-is. */
  method?: number;
  flags?: number;
  /** Adds an Info-ZIP Unicode Path extra field with this name. */
  unicodePath?: string;
  /** Writes a wrong CRC. */
  badCrc?: boolean;
  /** Writes sizes and offset as 0xFFFFFFFF with a ZIP64 extra field. */
  zip64?: boolean;
  directory?: boolean;
}

export interface BuildOptions {
  /** Bytes placed before the zip (like a self-extractor) without fixing the offsets. */
  prefix?: Uint8Array;
  /** Writes a ZIP64 end record and locator. */
  zip64End?: boolean;
}

const utf8 = new TextEncoder();

class Writer {
  parts: Uint8Array[] = [];
  length = 0;
  push(b: Uint8Array) {
    this.parts.push(b);
    this.length += b.length;
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(this.length);
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
}

function le(size: number, fields: Array<[number, 2 | 4 | 8]>): Uint8Array {
  const b = new Uint8Array(size);
  const v = new DataView(b.buffer);
  let o = 0;
  for (const [value, n] of fields) {
    if (n === 2) v.setUint16(o, value, true);
    else if (n === 4) v.setUint32(o, value >>> 0, true);
    else {
      v.setUint32(o, value % 0x100000000, true);
      v.setUint32(o + 4, Math.floor(value / 0x100000000), true);
    }
    o += n;
  }
  return b;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const w = new Writer();
  for (const p of parts) w.push(p);
  return w.bytes();
}

export function buildZip(entries: BuildEntry[], opts: BuildOptions = {}): Uint8Array {
  const body = new Writer();
  const central = new Writer();

  for (const e of entries) {
    const name = typeof e.name === 'string' ? utf8.encode(e.name) : e.name;
    const data = e.data ?? new Uint8Array(0);
    const method = e.method ?? (e.directory ? 0 : 8);
    const packed = method === 8 ? deflateSync(data, { level: 6 }) : data;
    const crc = e.badCrc ? (crc32(data) ^ 0xdeadbeef) >>> 0 : crc32(data);
    const flags = e.flags ?? 0;
    const offset = body.length;

    let extra: Uint8Array = new Uint8Array(0);
    if (e.unicodePath !== undefined) {
      const u = utf8.encode(e.unicodePath);
      extra = concat(extra, le(4, [[0x7075, 2], [5 + u.length, 2]]), new Uint8Array([1]), le(4, [[crc32(name), 4]]), u);
    }

    // Local header (sizes always real here; readers use the central directory).
    body.push(
      concat(
        le(30, [
          [0x04034b50, 4], [20, 2], [flags, 2], [method, 2], [0, 2], [0, 2],
          [crc, 4], [packed.length, 4], [data.length, 4], [name.length, 2], [extra.length, 2],
        ]),
        name,
        extra,
        packed,
      ),
    );

    let cExtra: Uint8Array = extra;
    let cSize = packed.length;
    let uSize = data.length;
    let cOffset = offset;
    if (e.zip64) {
      cExtra = concat(le(4, [[0x0001, 2], [24, 2]]), le(24, [[data.length, 8], [packed.length, 8], [offset, 8]]), extra);
      cSize = 0xffffffff;
      uSize = 0xffffffff;
      cOffset = 0xffffffff;
    }
    central.push(
      concat(
        le(46, [
          [0x02014b50, 4], [20, 2], [20, 2], [flags, 2], [method, 2], [0, 2], [0, 2],
          [crc, 4], [cSize, 4], [uSize, 4], [name.length, 2], [cExtra.length, 2], [0, 2],
          [0, 2], [0, 2], [e.directory ? 0x10 : 0, 4], [cOffset, 4],
        ]),
        name,
        cExtra,
      ),
    );
  }

  const cdOffset = body.length;
  const cd = central.bytes();
  const out = new Writer();
  if (opts.prefix) out.push(opts.prefix);
  out.push(body.bytes());
  out.push(cd);

  if (opts.zip64End) {
    const recOffset = cdOffset + cd.length; // relative to the zip start
    out.push(
      le(56, [
        [0x06064b50, 4], [44, 8], [45, 2], [45, 2], [0, 4], [0, 4],
        [entries.length, 8], [entries.length, 8], [cd.length, 8], [cdOffset, 8],
      ]),
    );
    // Like the central directory offset, this is left relative to the zip start.
    out.push(le(20, [[0x07064b50, 4], [0, 4], [recOffset, 8], [1, 4]]));
    out.push(le(22, [[0x06054b50, 4], [0, 2], [0, 2], [0xffff, 2], [0xffff, 2], [0xffffffff, 4], [0xffffffff, 4], [0, 2]]));
  } else {
    out.push(
      le(22, [[0x06054b50, 4], [0, 2], [0, 2], [entries.length, 2], [entries.length, 2], [cd.length, 4], [cdOffset, 4], [0, 2]]),
    );
  }
  return out.bytes();
}

/** Deterministic bytes that don't compress (so deflated size stays large). */
export function noise(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

export function blobOf(bytes: Uint8Array): Blob {
  return new Blob([bytes as Uint8Array<ArrayBuffer>]);
}
