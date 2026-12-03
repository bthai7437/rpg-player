import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { ZipReader, type ZipEntry } from '../src/import/zip';
import { sourceBytes, storedZip, ZipCancelled } from '../src/shared/zip-writer';
import { noise } from './zip-builder';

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

describe('storedZip', () => {
  it('makes a zip that the app and fflate both read back', async () => {
    const big = noise(5 * 1024 * 1024 + 123, 7);
    const sources = [
      { name: 'Game/index.html', data: new TextEncoder().encode('<title>Hi</title>') },
      { name: 'Game/img/大きい.png', data: new Blob([big as Uint8Array<ArrayBuffer>]) },
      { name: 'Game/empty.txt', data: new Uint8Array(0) },
    ];
    let seen = 0;
    const blob = await storedZip(sources, { onBytes: (n) => (seen += n) });
    expect(seen).toBe(sourceBytes(sources));

    const reader = new ZipReader(new File([blob], 'b.zip'));
    const entries = await reader.readEntries();
    expect(entries.map((e) => e.name)).toEqual(['Game/index.html', 'Game/img/大きい.png', 'Game/empty.txt']);
    expect(entries.every((e) => e.method === 0)).toBe(true);
    expect(strFromU8(await readAll(reader, entries[0]))).toBe('<title>Hi</title>');
    expect(await readAll(reader, entries[1])).toEqual(big);
    expect((await readAll(reader, entries[2])).length).toBe(0);

    const un = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(un['Game/img/大きい.png']).toEqual(big);
  });

  it('switches to ZIP64 above 65,534 files', async () => {
    const sources = Array.from({ length: 70_000 }, (_, i) => ({ name: `g/${i}`, data: new Uint8Array([i & 255]) }));
    const blob = await storedZip(sources);
    const reader = new ZipReader(new File([blob], 'b.zip'));
    const entries = await reader.readEntries();
    expect(entries.length).toBe(70_000);
    expect(await readAll(reader, entries[69_999])).toEqual(new Uint8Array([69_999 & 255]));
  });

  it('stops when cancelled', async () => {
    const sources = [{ name: 'a', data: new Blob([noise(10 * 1024 * 1024, 1) as Uint8Array<ArrayBuffer>]) }];
    await expect(storedZip(sources, { cancelled: () => true })).rejects.toBeInstanceOf(ZipCancelled);
  });
});
