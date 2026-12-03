/**
 * Reads zip archives straight from a File without loading the whole thing into
 * memory: only the index at the end is read up front, then each file is read
 * and unpacked on its own, in pieces. That keeps big games from crashing
 * Safari, which has tight memory limits on iPhone.
 *
 * Supports: stored and deflated files, ZIP64 (archives over 4 GB), UTF-8,
 * Shift-JIS and DOS names, and archives with data in front (self-extractors).
 */
import { Inflate, inflateSync } from 'fflate';
import { crc32 } from './crc32';
import { chooseNameEncoding, decodeName, decodeUtf8, type NameEncoding } from './filenames';

export type ZipErrorCode =
  | 'not-zip'
  | 'is-rar'
  | 'is-7z'
  | 'damaged'
  | 'encrypted'
  | 'unsupported-method'
  | 'crc';

export class ZipError extends Error {
  constructor(
    message: string,
    readonly code: ZipErrorCode,
  ) {
    super(message);
    this.name = 'ZipError';
  }
}

export interface ZipEntry {
  /** Name as stored (decoded to text, not yet cleaned up). */
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  size: number;
  /** Offset of the local header, already corrected for data in front. */
  offset: number;
  /** Length of the raw name, used to guess where the data starts. */
  nameLength: number;
  isDirectory: boolean;
  encrypted: boolean;
}

const SIG_EOCD = 0x06054b50;
const SIG_Z64_LOCATOR = 0x07064b50;
const SIG_Z64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

/** Files up to this size are read and unpacked in one go. */
const WHOLE_LIMIT = 4 * 1024 * 1024;
/** Unpacked size above which a file is always unpacked in pieces, whatever its packed size. */
const WHOLE_OUT_LIMIT = 32 * 1024 * 1024;
const CHUNK = 1024 * 1024;
/** Packed data is fed to the unpacker in pieces this big, so one piece can't unpack to more than about 64 MB. */
const INFLATE_STEP = 64 * 1024;
/** Deflate can't shrink data more than about 1032 to 1; a file claiming more is damaged or a "zip bomb". */
const MAX_DEFLATE_RATIO = 1032;
/** More files than any real game has; protects the app from archives with millions of tiny entries. */
export const MAX_ENTRIES = 200_000;

const METHOD_NAMES: Record<number, string> = {
  9: 'Deflate64',
  12: 'BZIP2',
  14: 'LZMA',
  93: 'Zstandard',
  95: 'XZ',
  98: 'PPMd',
  99: 'AES encryption',
};

function view(b: Uint8Array): DataView {
  return new DataView(b.buffer, b.byteOffset, b.byteLength);
}

function u64(v: DataView, off: number): number {
  return v.getUint32(off + 4, true) * 0x100000000 + v.getUint32(off, true);
}

async function readBytes(blob: Blob, start: number, end: number): Promise<Uint8Array> {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

export function sniffArchiveType(head: Uint8Array): 'zip' | 'rar' | '7z' | 'unknown' {
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b) return 'zip';
  if (head.length >= 6 && head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21) return 'rar';
  if (head.length >= 6 && head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf) return '7z';
  return 'unknown';
}

export class ZipReader {
  /** Encoding chosen for names that are not marked as UTF-8. */
  nameEncoding: NameEncoding = 'utf-8';

  constructor(private readonly blob: Blob) {}

  async readEntries(): Promise<ZipEntry[]> {
    const blob = this.blob;
    const size = blob.size;
    const tailLen = Math.min(size, 22 + 0xffff);
    const tailStart = size - tailLen;
    const tail = await readBytes(blob, tailStart, size);
    const tv = view(tail);

    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tv.getUint32(i, true) === SIG_EOCD && i + 22 + tv.getUint16(i + 20, true) <= tail.length) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) {
      const kind = sniffArchiveType(await readBytes(blob, 0, 8));
      if (kind === 'rar') throw new ZipError('This is a RAR archive, not a zip.', 'is-rar');
      if (kind === '7z') throw new ZipError('This is a 7z archive, not a zip.', 'is-7z');
      throw new ZipError("This file isn't a zip archive, or it's damaged or incomplete.", 'not-zip');
    }

    let count = tv.getUint16(eocd + 10, true);
    let cdSize = tv.getUint32(eocd + 12, true);
    let cdOffset = tv.getUint32(eocd + 16, true);
    const eocdAbs = tailStart + eocd;
    let cdEnd = eocdAbs;

    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locAbs = eocdAbs - 20;
      if (locAbs >= 0) {
        const lv = view(await readBytes(blob, locAbs, eocdAbs));
        if (lv.getUint32(0, true) === SIG_Z64_LOCATOR) {
          const isRecord = (b: DataView) => b.byteLength >= 56 && b.getUint32(0, true) === SIG_Z64_EOCD;
          let recAbs = u64(lv, 8);
          let rv = view(await readBytes(blob, recAbs, recAbs + 56));
          if (!isRecord(rv) && locAbs >= 56) {
            // Self-extractors may leave this offset relative to the zip part;
            // the record normally sits right before the locator.
            recAbs = locAbs - 56;
            rv = view(await readBytes(blob, recAbs, locAbs));
          }
          if (!isRecord(rv)) throw new ZipError('The zip is damaged (bad ZIP64 record).', 'damaged');
          count = u64(rv, 32);
          cdSize = u64(rv, 40);
          cdOffset = u64(rv, 48);
          cdEnd = recAbs;
        }
      }
    }

    // Self-extracting archives sometimes keep offsets relative to the zip part.
    const realCdStart = cdEnd - cdSize;
    const shift = realCdStart >= 0 && realCdStart !== cdOffset ? realCdStart - cdOffset : 0;
    if (cdOffset + shift < 0 || cdOffset + shift + cdSize > size) {
      throw new ZipError('The zip is damaged or incomplete (its index points outside the file).', 'damaged');
    }
    const cd = await readBytes(blob, cdOffset + shift, cdOffset + shift + cdSize);
    const v = view(cd);

    interface Raw {
      raw: Uint8Array;
      utf8: boolean;
      unicode?: string;
      entry: Omit<ZipEntry, 'name' | 'isDirectory'>;
      extAttr: number;
    }
    if (count > MAX_ENTRIES) {
      throw new ZipError(`This zip has ${count.toLocaleString()} files in it, more than any game; it can't be added.`, 'damaged');
    }
    const raws: Raw[] = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || v.getUint32(p, true) !== SIG_CENTRAL) {
        throw new ZipError('The zip is damaged (bad file index).', 'damaged');
      }
      const flags = v.getUint16(p + 8, true);
      const method = v.getUint16(p + 10, true);
      const crc = v.getUint32(p + 16, true);
      let compressedSize = v.getUint32(p + 20, true);
      let uncompressedSize = v.getUint32(p + 24, true);
      const nameLen = v.getUint16(p + 28, true);
      const extraLen = v.getUint16(p + 30, true);
      const commentLen = v.getUint16(p + 32, true);
      const extAttr = v.getUint32(p + 38, true);
      let offset = v.getUint32(p + 42, true);
      const raw = cd.subarray(p + 46, p + 46 + nameLen);
      let unicode: string | undefined;

      let e = p + 46 + nameLen;
      const extraEnd = Math.min(e + extraLen, cd.length);
      while (e + 4 <= extraEnd) {
        const id = v.getUint16(e, true);
        const len = v.getUint16(e + 2, true);
        const d = e + 4;
        const dEnd = Math.min(d + len, extraEnd);
        if (id === 0x0001) {
          let q = d;
          if (uncompressedSize === 0xffffffff && q + 8 <= dEnd) (uncompressedSize = u64(v, q)), (q += 8);
          if (compressedSize === 0xffffffff && q + 8 <= dEnd) (compressedSize = u64(v, q)), (q += 8);
          if (offset === 0xffffffff && q + 8 <= dEnd) offset = u64(v, q);
        } else if (id === 0x7075 && len >= 5 && cd[d] === 1) {
          if (v.getUint32(d + 1, true) === crc32(raw)) unicode = decodeUtf8(cd.subarray(d + 5, dEnd));
        }
        e = d + len;
      }
      p = p + 46 + nameLen + extraLen + commentLen;

      raws.push({
        raw,
        utf8: (flags & 0x800) !== 0,
        unicode,
        extAttr,
        entry: {
          method,
          flags,
          crc32: crc,
          compressedSize,
          size: uncompressedSize,
          offset: offset + shift,
          nameLength: nameLen,
          encrypted: (flags & 1) !== 0,
        },
      });
    }

    this.nameEncoding = chooseNameEncoding(raws.filter((r) => !r.utf8 && !r.unicode).map((r) => r.raw));
    return raws.map((r) => {
      const name = r.unicode ?? (r.utf8 ? decodeUtf8(r.raw) : decodeName(r.raw, this.nameEncoding));
      const isDirectory =
        name.endsWith('/') || name.endsWith('\\') || ((r.extAttr & 0x10) !== 0 && r.entry.size === 0);
      return { ...r.entry, name, isDirectory };
    });
  }

  /**
   * Unpacks one file, yielding its contents in pieces. Checks the CRC at the end
   * and throws ZipError("crc") if the data is damaged.
   */
  async *read(entry: ZipEntry): AsyncGenerator<Uint8Array> {
    if (entry.encrypted) throw new ZipError(`"${entry.name}" is password-protected.`, 'encrypted');
    if (entry.method !== 0 && entry.method !== 8) {
      const what = METHOD_NAMES[entry.method] ?? `method ${entry.method}`;
      throw new ZipError(
        `"${entry.name}" uses ${what} compression, which this app can't unpack. Re-zip the game with normal (Deflate) compression.`,
        'unsupported-method',
      );
    }

    const blob = this.blob;
    // Read the local header and, for small files, the data in the same read.
    const guess = 30 + entry.nameLength + 256;
    if (entry.method === 8 && entry.size > entry.compressedSize * MAX_DEFLATE_RATIO + 1024) {
      throw new ZipError(`"${entry.name}" is damaged inside the zip (its size doesn't add up).`, 'damaged');
    }
    if (entry.method === 0 && entry.size !== entry.compressedSize) {
      throw new ZipError(`"${entry.name}" is damaged inside the zip (its size doesn't add up).`, 'damaged');
    }
    const small = entry.compressedSize <= WHOLE_LIMIT && entry.size <= WHOLE_OUT_LIMIT;
    let head = await readBytes(blob, entry.offset, entry.offset + guess + (small ? entry.compressedSize : 0));
    const hv = view(head);
    if (head.length < 30 || hv.getUint32(0, true) !== SIG_LOCAL) {
      throw new ZipError(`The zip is damaged near "${entry.name}".`, 'damaged');
    }
    const dataStart = 30 + hv.getUint16(26, true) + hv.getUint16(28, true);
    const absStart = entry.offset + dataStart;
    const absEnd = absStart + entry.compressedSize;
    if (absEnd > blob.size) throw new ZipError(`The zip is incomplete ("${entry.name}" is cut off).`, 'damaged');

    let crc = 0;
    let produced = 0;
    const out = (chunk: Uint8Array) => {
      crc = crc32(chunk, crc);
      produced += chunk.length;
      return chunk;
    };

    if (small) {
      if (dataStart + entry.compressedSize > head.length) {
        head = await readBytes(blob, absStart, absEnd);
      } else {
        head = head.subarray(dataStart, dataStart + entry.compressedSize);
      }
      if (entry.method === 0) {
        yield out(head);
      } else if (entry.size > 0 || entry.compressedSize > 0) {
        let data: Uint8Array;
        try {
          data = inflateSync(head, { out: new Uint8Array(entry.size) });
        } catch {
          throw new ZipError(`"${entry.name}" is damaged inside the zip.`, 'damaged');
        }
        yield out(data);
      }
    } else if (entry.method === 0) {
      for (let o = absStart; o < absEnd; o += CHUNK) {
        yield out(await readBytes(blob, o, Math.min(absEnd, o + CHUNK)));
      }
    } else {
      const ready: Uint8Array[] = [];
      let unpacked = 0;
      const inflater = new Inflate((chunk) => {
        if (!chunk.length) return;
        // Stop as soon as the file unpacks to more than it said it would.
        unpacked += chunk.length;
        if (unpacked > entry.size) throw new ZipError(`"${entry.name}" is damaged inside the zip (it unpacks bigger than it says).`, 'damaged');
        ready.push(chunk);
      });
      for (let o = absStart; o < absEnd; o += CHUNK) {
        const end = Math.min(absEnd, o + CHUNK);
        const piece = await readBytes(blob, o, end);
        for (let at = 0; at < piece.length; at += INFLATE_STEP) {
          const step = piece.subarray(at, Math.min(piece.length, at + INFLATE_STEP));
          try {
            inflater.push(step, end >= absEnd && at + INFLATE_STEP >= piece.length);
          } catch (e) {
            if (e instanceof ZipError) throw e;
            throw new ZipError(`"${entry.name}" is damaged inside the zip.`, 'damaged');
          }
          while (ready.length) yield out(ready.shift()!);
        }
      }
    }

    if (produced !== entry.size || crc !== entry.crc32) {
      throw new ZipError(`"${entry.name}" is damaged inside the zip (checksum mismatch).`, 'crc');
    }
  }
}
