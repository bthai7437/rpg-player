import { compressToBase64, decompressFromBase64 } from 'lz-string';
import { strFromU8, strToU8, unzlibSync, zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { handleLink, memoryStore } from '../server/link-signal.mjs';
import { fingerprintFiles } from '../src/app/link/fingerprint';
import { checkWire, mergeSaves, type WireSave } from '../src/app/link/merge';
import { checkNumber } from '../src/app/link/peer';
import { open, readCode, roomFor, seal, showCode } from '../src/app/link/signal';

const mv = (json: unknown) => compressToBase64(JSON.stringify(json));
const unMv = (text: string) => JSON.parse(decompressFromBase64(text)!);
const binStr = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join('');
const mz = (json: unknown) => binStr(zlibSync(strToU8(JSON.stringify(json))));
const unMz = (text: string) => JSON.parse(strFromU8(unzlibSync(Uint8Array.from(text, (c) => c.charCodeAt(0)))));

describe('merging saves', () => {
  it('copies missing slots both ways and keeps the newer of two', () => {
    const local: WireSave[] = [
      { a: 'fs', k: 'Save1.rxdata', t: 100, b: 'AAAA' },
      { a: 'fs', k: 'Save2.rxdata', t: 300, b: 'BBBB' },
    ];
    const remote: WireSave[] = [
      { a: 'fs', k: 'Save2.rxdata', t: 200, b: 'CCCC' },
      { a: 'fs', k: 'Save3.rxdata', t: 50, b: 'DDDD' },
    ];
    const m = mergeSaves(local, remote, 'xp');
    expect(m.toLocal.map((w) => w.k)).toEqual(['Save3.rxdata']);
    expect(m.toRemote.map((w) => `${w.k}=${w.b}`).sort()).toEqual(['Save1.rxdata=AAAA', 'Save2.rxdata=BBBB']);
    expect(m.replaced).toBe(1);
  });

  it('leaves equal saves alone even when their times differ', () => {
    const m = mergeSaves([{ a: 'ls', k: 'RPG File1', t: 1, s: 'x' }], [{ a: 'ls', k: 'RPG File1', t: 9, s: 'x' }], 'mv');
    expect(m.toLocal).toEqual([]);
    expect(m.toRemote).toEqual([]);
    expect(m.replaced).toBe(0);
  });

  it('merges the MV slot list so slots saved on either device stay visible', () => {
    const lg = [null, { title: 'A', timestamp: 10 }, null, { title: 'PC slot 3', timestamp: 30 }];
    const rg = [null, { title: 'Phone slot 1', timestamp: 50 }];
    const local: WireSave[] = [
      { a: 'ls', k: 'RPG Global', t: 30, s: mv(lg) },
      { a: 'ls', k: 'RPG File1', t: 10, s: 'old1' },
      { a: 'ls', k: 'RPG File3', t: 30, s: 'pc3' },
    ];
    const remote: WireSave[] = [
      { a: 'ls', k: 'RPG Global', t: 50, s: mv(rg) },
      { a: 'ls', k: 'RPG File1', t: 50, s: 'new1' },
    ];
    const m = mergeSaves(local, remote, 'mv');
    const gl = m.toLocal.find((w) => w.k === 'RPG Global')!;
    const gr = m.toRemote.find((w) => w.k === 'RPG Global')!;
    expect(gl.s).toBe(gr.s);
    const merged = unMv(gl.s!);
    expect(merged[1].title).toBe('Phone slot 1');
    expect(merged[3].title).toBe('PC slot 3');
    expect(m.toLocal.find((w) => w.k === 'RPG File1')?.s).toBe('new1');
    expect(m.toRemote.find((w) => w.k === 'RPG File3')?.s).toBe('pc3');
  });

  it('merges the MZ slot list (zlib binary string), in the localforage area', () => {
    const local: WireSave[] = [
      { a: 'lf', k: 'rmmzsave.7.global', t: 10, s: mz([{ title: 'auto', timestamp: 1 }, { title: 'PC 1', timestamp: 10 }]) },
      { a: 'lf', k: 'rmmzsave.7.file1', t: 10, s: 'pc1' },
    ];
    const remote: WireSave[] = [
      { a: 'lf', k: 'rmmzsave.7.global', t: 20, s: mz([null, null, { title: 'Phone 2', timestamp: 20 }]) },
      { a: 'lf', k: 'rmmzsave.7.file2', t: 20, s: 'ph2' },
    ];
    const m = mergeSaves(local, remote, 'mz', 7);
    const g = unMz(m.toLocal.find((w) => w.k === 'rmmzsave.7.global')!.s!);
    expect(g.map((e: { title: string } | null) => e?.title ?? null)).toEqual(['auto', 'PC 1', 'Phone 2']);
  });

  it('falls back to the newer list when one cannot be read', () => {
    const m = mergeSaves([{ a: 'ls', k: 'RPG Global', t: 1, s: 'garbage' }], [{ a: 'ls', k: 'RPG Global', t: 2, s: mv([null]) }], 'mv');
    expect(m.toLocal).toHaveLength(1);
    expect(m.toRemote).toHaveLength(0);
  });

  it('refuses malformed saves', () => {
    expect(() => checkWire([{ a: 'xx', k: 'a', t: 1 }])).toThrow();
    expect(() => checkWire([{ a: 'fs', k: 'a', t: 1, b: 'not base64!' }])).toThrow();
    expect(checkWire([{ a: 'fs', k: 'a', t: 1, b: 'QUJD' }])).toHaveLength(1);
  });
});

describe('fingerprints', () => {
  it('depends on every byte and path, not on order', async () => {
    const files = { 'a.txt': 'hello', 'data/b.json': '{"x":1}' };
    const fp = (paths: string[], content: Record<string, string>) =>
      fingerprintFiles({ paths }, async (i) => new Blob([content[paths[i]]]));
    const one = await fp(['a.txt', 'data/b.json'], files);
    expect(await fp(['data/b.json', 'a.txt'], files)).toBe(one);
    expect(await fp(['a.txt', 'data/b.json'], { ...files, 'a.txt': 'hellp' })).not.toBe(one);
    expect(one).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('codes', () => {
  it('reads what people type', () => {
    expect(readCode('482 913')).toBe('482913');
    expect(readCode('48291')).toBeNull();
    expect(showCode('482913')).toBe('482 913');
  });

  it('encrypts the messages with the code', async () => {
    const sealed = await seal('123456', { sdp: 'v=0', name: 'iPhone' });
    expect(sealed).not.toContain('iPhone');
    expect(await open('123456', sealed)).toEqual({ sdp: 'v=0', name: 'iPhone' });
    await expect(open('654321', sealed)).rejects.toThrow();
    expect(await roomFor('123456')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives both devices the same check number', async () => {
    const offer = 'v=0\r\na=fingerprint:sha-256 AA:BB\r\n';
    const answer = 'v=0\r\na=fingerprint:sha-256 CC:DD\r\n';
    const n = await checkNumber('123456', offer, answer);
    expect(n).toMatch(/^\d{4}$/);
    expect(await checkNumber('123456', offer, 'v=0\r\na=fingerprint:sha-256 EE:FF\r\n')).not.toBe(n);
  });
});

describe('the introduction server', () => {
  const room = 'a'.repeat(64);
  const req = (method: string, path: string, body?: unknown) =>
    new Request(`http://x/api/link/${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) });

  it('passes one offer and one answer, then forgets the room', async () => {
    const store = memoryStore();
    expect((await handleLink(req('POST', room, { data: 'offer' }), store)).status).toBe(201);
    expect((await handleLink(req('POST', room, { data: 'again' }), store)).status).toBe(409);
    expect((await handleLink(req('GET', `${room}/answer`), store)).status).toBe(204);
    const offer = await handleLink(req('GET', `${room}/offer`), store);
    expect(await offer.json()).toEqual({ data: 'offer' });
    // Only one device can pick up the offer.
    expect((await handleLink(req('GET', `${room}/offer`), store)).status).toBe(404);
    expect((await handleLink(req('PUT', `${room}/answer`, { data: 'answer' }), store)).status).toBe(200);
    expect((await handleLink(req('PUT', `${room}/answer`, { data: 'other' }), store)).status).toBe(404);
    const answer = await handleLink(req('GET', `${room}/answer`), store);
    expect(await answer.json()).toEqual({ data: 'answer' });
    expect((await handleLink(req('GET', `${room}/answer`), store)).status).toBe(404);
  });

  it('expires rooms and refuses bad requests', async () => {
    const store = memoryStore();
    await handleLink(req('POST', room, { data: 'offer' }), store, {}, 0);
    expect((await handleLink(req('GET', `${room}/offer`), store, {}, 11 * 60 * 1000)).status).toBe(404);
    expect((await handleLink(req('POST', 'short', { data: 'x' }), store)).status).toBe(404);
    expect((await handleLink(req('POST', room.replace(/a/g, 'b'), { data: 'x'.repeat(20000) }), store)).status).toBe(400);
  });

  it('says when the site has no database for it', async () => {
    const ice = await handleLink(req('GET', 'ice'), null);
    expect(await ice.json()).toEqual({ ready: false, iceServers: [] });
    expect((await handleLink(req('POST', room, { data: 'x' }), null)).status).toBe(503);
    const ready = await (await handleLink(req('GET', 'ice'), memoryStore())).json();
    expect(ready.ready).toBe(true);
    expect(ready.iceServers[0].urls[0]).toContain('stun.cloudflare.com');
  });
});
