import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { crc32 } from '../src/import/crc32';
import { decodeName } from '../src/import/filenames';
import { ZipError, ZipReader, type ZipEntry } from '../src/import/zip';
import { blobOf, buildZip, noise } from './zip-builder';

async function readAll(reader: ZipReader, entry: ZipEntry): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for await (const chunk of reader.read(entry)) parts.push(chunk);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function open(bytes: Uint8Array) {
  const reader = new ZipReader(blobOf(bytes));
  const entries = await reader.readEntries();
  const byName = new Map(entries.map((e) => [e.name, e]));
  return { reader, entries, byName };
}

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ZipError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('crc32', () => {
  it('matches the standard check value', () => {
    expect(crc32(strToU8('123456789'))).toBe(0xcbf43926);
  });
  it('can be computed in pieces', () => {
    const data = noise(1000);
    expect(crc32(data.subarray(400), crc32(data.subarray(0, 400)))).toBe(crc32(data));
  });
});

describe('ZipReader', () => {
  it('reads a zip made by a normal tool', async () => {
    const zip = zipSync({
      'Game/www/index.html': strToU8('<html><head></head></html>'),
      'Game/www/data/System.json': strToU8('{"gameTitle":"Test"}'),
      'Game/www/img/stored.png': [noise(300), { level: 0 }],
    });
    const { reader, entries, byName } = await open(zip);
    expect(entries.map((e) => e.name).sort()).toEqual([
      'Game/www/data/System.json',
      'Game/www/img/stored.png',
      'Game/www/index.html',
    ]);
    expect(new TextDecoder().decode(await readAll(reader, byName.get('Game/www/data/System.json')!))).toBe(
      '{"gameTitle":"Test"}',
    );
    expect(await readAll(reader, byName.get('Game/www/img/stored.png')!)).toEqual(noise(300));
  });

  it('streams big deflated and stored files in pieces', async () => {
    const big = noise(5 * 1024 * 1024 + 123, 7);
    const zip = buildZip([
      { name: 'big-deflated.bin', data: big, method: 8 },
      { name: 'big-stored.bin', data: big, method: 0 },
    ]);
    const { reader, byName } = await open(zip);
    const deflated = byName.get('big-deflated.bin')!;
    expect(deflated.compressedSize).toBeGreaterThan(4 * 1024 * 1024);
    let pieces = 0;
    for await (const _ of reader.read(deflated)) pieces++;
    expect(pieces).toBeGreaterThan(1);
    expect(await readAll(reader, deflated)).toEqual(big);
    expect(await readAll(reader, byName.get('big-stored.bin')!)).toEqual(big);
  });

  it('reads empty files and marks folders', async () => {
    const zip = buildZip([
      { name: 'save/', directory: true },
      { name: 'empty.txt', data: new Uint8Array(0) },
    ]);
    const { reader, byName } = await open(zip);
    expect(byName.get('save/')!.isDirectory).toBe(true);
    expect(byName.get('empty.txt')!.isDirectory).toBe(false);
    expect((await readAll(reader, byName.get('empty.txt')!)).length).toBe(0);
  });

  it('decodes Japanese (Shift-JIS) names written by Japanese Windows', async () => {
    // "img/pictures/タイトル.png" and "audio/se/ソ.ogg" in Shift-JIS; ソ ends in 0x5C ("\").
    const title = new Uint8Array([...strToU8('img/pictures/'), 0x83, 0x5e, 0x83, 0x43, 0x83, 0x67, 0x83, 0x8b, ...strToU8('.png')]);
    const so = new Uint8Array([...strToU8('audio/se/'), 0x83, 0x5c, ...strToU8('.ogg')]);
    const zip = buildZip([
      { name: title, data: strToU8('png') },
      { name: so, data: strToU8('ogg') },
      { name: 'index.html', data: strToU8('x') },
    ]);
    const { reader, entries } = await open(zip);
    expect(reader.nameEncoding).toBe('shift_jis');
    expect(entries.map((e) => e.name)).toEqual(['img/pictures/タイトル.png', 'audio/se/ソ.ogg', 'index.html']);
  });

  it('uses UTF-8 when the archive says so', async () => {
    const zip = buildZip([{ name: 'img/faces/勇者.png', flags: 0x800, data: strToU8('x') }]);
    const { entries } = await open(zip);
    expect(entries[0].name).toBe('img/faces/勇者.png');
  });

  it('falls back to the DOS code page for old Western names', async () => {
    // "café.png" written by an old Windows tool: é is 0x82 in code page 437.
    const zip = buildZip([{ name: new Uint8Array([...strToU8('caf'), 0x82, ...strToU8('.png')]), data: strToU8('x') }]);
    const { reader, entries } = await open(zip);
    expect(reader.nameEncoding).toBe('cp437');
    expect(entries[0].name).toBe('café.png');
  });

  it('prefers the Info-ZIP Unicode name when present', async () => {
    const zip = buildZip([{ name: new Uint8Array([0x3f, 0x3f, 0x2e, 0x70, 0x6e, 0x67]), unicodePath: '地図.png', data: strToU8('x') }]);
    const { entries } = await open(zip);
    expect(entries[0].name).toBe('地図.png');
  });

  it('reads self-extracting archives (data in front of the zip)', async () => {
    const zip = buildZip(
      [
        { name: 'a.txt', data: strToU8('hello') },
        { name: 'b.bin', data: noise(5000) },
      ],
      { prefix: noise(4096, 3) },
    );
    const { reader, byName } = await open(zip);
    expect(new TextDecoder().decode(await readAll(reader, byName.get('a.txt')!))).toBe('hello');
    expect(await readAll(reader, byName.get('b.bin')!)).toEqual(noise(5000));
  });

  it('reads ZIP64 archives', async () => {
    const zip = buildZip(
      [
        { name: 'a.txt', data: strToU8('zip64'), zip64: true },
        { name: 'b.txt', data: strToU8('second') },
      ],
      { zip64End: true },
    );
    const { reader, byName } = await open(zip);
    const a = byName.get('a.txt')!;
    expect(a.size).toBe(5);
    expect(new TextDecoder().decode(await readAll(reader, a))).toBe('zip64');
    expect(new TextDecoder().decode(await readAll(reader, byName.get('b.txt')!))).toBe('second');
  });

  it('reads ZIP64 self-extractors whose offsets were not adjusted', async () => {
    const zip = buildZip([{ name: 'a.txt', data: strToU8('sfx64'), zip64: true }], { zip64End: true, prefix: noise(777, 9) });
    const { reader, entries } = await open(zip);
    expect(new TextDecoder().decode(await readAll(reader, entries[0]))).toBe('sfx64');
  });

  it('detects damaged files by their checksum', async () => {
    const small = buildZip([{ name: 'a.txt', data: strToU8('hello'), badCrc: true }]);
    const s = await open(small);
    expect(await errorCode(readAll(s.reader, s.entries[0]))).toBe('crc');

    const big = buildZip([{ name: 'big.bin', data: noise(5 * 1024 * 1024), badCrc: true }]);
    const b = await open(big);
    expect(await errorCode(readAll(b.reader, b.entries[0]))).toBe('crc');
  });

  it('explains password-protected and unusual compression', async () => {
    const zip = buildZip([
      { name: 'secret.txt', data: strToU8('x'), flags: 1, method: 0 },
      { name: 'lzma.bin', data: strToU8('x'), method: 14 },
    ]);
    const { reader, byName } = await open(zip);
    expect(byName.get('secret.txt')!.encrypted).toBe(true);
    expect(await errorCode(readAll(reader, byName.get('secret.txt')!))).toBe('encrypted');
    expect(await errorCode(readAll(reader, byName.get('lzma.bin')!))).toBe('unsupported-method');
  });

  it('recognizes files that are not zips', async () => {
    const rar = new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00, ...noise(100)]);
    const sevenZ = new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04, ...noise(100)]);
    expect(await errorCode(new ZipReader(blobOf(rar)).readEntries())).toBe('is-rar');
    expect(await errorCode(new ZipReader(blobOf(sevenZ)).readEntries())).toBe('is-7z');
    expect(await errorCode(new ZipReader(blobOf(noise(500))).readEntries())).toBe('not-zip');
    expect(await errorCode(new ZipReader(blobOf(new Uint8Array(0))).readEntries())).toBe('not-zip');
  });

  it('reports a cut-off download as damaged', async () => {
    const zip = buildZip([{ name: 'big.bin', data: noise(200_000), method: 0 }]);
    // Keep the index but drop part of the file data, as a broken copy might.
    const cut = new Uint8Array([...zip.subarray(0, 1000), ...zip.subarray(zip.length - 120)]);
    const code = await errorCode(new ZipReader(blobOf(cut)).readEntries().then(async (entries) => {
      const r = new ZipReader(blobOf(cut));
      await r.readEntries();
      return readAll(r, entries[0]);
    }));
    expect(['damaged', 'crc']).toContain(code);
  });
});

describe('file name decoding', () => {
  it('maps every DOS code page byte to one character', () => {
    for (let b = 0x80; b <= 0xff; b++) expect(decodeName(new Uint8Array([b]), 'cp437')).toHaveLength(1);
    expect(decodeName(new Uint8Array([0x80]), 'cp437')).toBe('Ç');
    expect(decodeName(new Uint8Array([0xe1]), 'cp437')).toBe('ß');
    expect(decodeName(new Uint8Array([0xff]), 'cp437')).toBe(' ');
  });
});
