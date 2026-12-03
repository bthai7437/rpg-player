/**
 * Writing "stored" (uncompressed) zip archives: mkxp-z reads games and RTPs
 * from .mkxpz files, which are zips, and reads stored ones much faster than
 * compressed ones. The caller writes, for each file, localHeader() and then the
 * file's bytes, and finally centralDirectory(). No zip64: under 4 GB and 65,535 files.
 */

export interface ZipEntry {
  /** Path inside the archive, "/" separated. */
  name: string;
  size: number;
  crc: number;
  /** Where the entry's local header starts. */
  offset: number;
}

export const ZIP_MAX_BYTES = 0xffffffff;
export const ZIP_MAX_ENTRIES = 0xffff;

const encoder = new TextEncoder();
const DOS_TIME = 0; // 00:00
const DOS_DATE = ((2000 - 1980) << 9) | (1 << 5) | 1; // 1 January 2000
const UTF8_NAMES = 0x0800;

/** The size of a local header for this name. */
export function localHeaderSize(name: string): number {
  return 30 + encoder.encode(name).length;
}

export function localHeader(name: string, size: number, crc: number): Uint8Array {
  const n = encoder.encode(name);
  const b = new Uint8Array(30 + n.length);
  const v = new DataView(b.buffer);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, 10, true); // version needed: 1.0 (stored)
  v.setUint16(6, UTF8_NAMES, true);
  v.setUint16(8, 0, true); // method: stored
  v.setUint16(10, DOS_TIME, true);
  v.setUint16(12, DOS_DATE, true);
  v.setUint32(14, crc >>> 0, true);
  v.setUint32(18, size, true);
  v.setUint32(22, size, true);
  v.setUint16(26, n.length, true);
  v.setUint16(28, 0, true);
  b.set(n, 30);
  return b;
}

/** The central directory and end record, for entries written from offset 0 up to `cdOffset`. */
export function centralDirectory(entries: readonly ZipEntry[], cdOffset: number): Uint8Array {
  if (entries.length > ZIP_MAX_ENTRIES) throw new Error(`Too many files for one archive (${entries.length}).`);
  const names = entries.map((e) => encoder.encode(e.name));
  const cdSize = names.reduce((sum, n) => sum + 46 + n.length, 0);
  if (cdOffset + cdSize > ZIP_MAX_BYTES) throw new Error('The game is too big for one archive (over 4 GB).');
  const b = new Uint8Array(cdSize + 22);
  const v = new DataView(b.buffer);
  let p = 0;
  entries.forEach((e, i) => {
    const n = names[i];
    v.setUint32(p, 0x02014b50, true);
    v.setUint16(p + 4, 20, true); // made by: zip 2.0, MS-DOS
    v.setUint16(p + 6, 10, true);
    v.setUint16(p + 8, UTF8_NAMES, true);
    v.setUint16(p + 10, 0, true);
    v.setUint16(p + 12, DOS_TIME, true);
    v.setUint16(p + 14, DOS_DATE, true);
    v.setUint32(p + 16, e.crc >>> 0, true);
    v.setUint32(p + 20, e.size, true);
    v.setUint32(p + 24, e.size, true);
    v.setUint16(p + 28, n.length, true);
    v.setUint16(p + 30, 0, true); // extra
    v.setUint16(p + 32, 0, true); // comment
    v.setUint16(p + 34, 0, true); // disk
    v.setUint16(p + 36, 0, true); // internal attributes
    v.setUint32(p + 38, 0, true); // external attributes
    v.setUint32(p + 42, e.offset, true);
    b.set(n, p + 46);
    p += 46 + n.length;
  });
  v.setUint32(p, 0x06054b50, true);
  v.setUint16(p + 4, 0, true);
  v.setUint16(p + 6, 0, true);
  v.setUint16(p + 8, entries.length, true);
  v.setUint16(p + 10, entries.length, true);
  v.setUint32(p + 12, cdSize, true);
  v.setUint32(p + 16, cdOffset, true);
  v.setUint16(p + 20, 0, true);
  return b;
}
