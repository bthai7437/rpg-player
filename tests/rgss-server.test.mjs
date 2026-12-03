// The PC server's part of XP/VX/VX Ace support (server/rgss.mjs): the game page and the
// engine with cross-origin isolation headers, and RTPs packed from a folder on the PC.
// Also checks that the engine files match what the game page expects
// (src/runtime/rgss/core-files.ts). Plain JavaScript, like the server.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { unzipSync } from 'fflate';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isRgssPath, serveRgss } from '../server/rgss.mjs';
import { CORE_FILES } from '../src/runtime/rgss/core-files';

const ENGINE_JS = 'console.log("not really the engine");\n'.repeat(200);
const RTP = 'RpgpTestRtp';
const cacheDir = path.join(os.tmpdir(), 'rpg-player-rgss');
let root;
let server;
let port;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'rpgp-rgss-test-'));
  const dist = path.join(root, 'dist');
  await mkdir(path.join(dist, 'rgss', 'mkxp-z'), { recursive: true });
  await writeFile(path.join(dist, 'rgss', 'index.html'), '<!doctype html><title>Game</title>');
  // No .wasm on purpose: the page must still load when the engine is missing.
  await writeFile(path.join(dist, 'rgss', 'mkxp-z', 'mkxp-z_libretro.js'), ENGINE_JS);
  await writeFile(path.join(root, 'secret.txt'), 'not for the phone');
  const rtp = path.join(root, 'rtp', RTP);
  await mkdir(path.join(rtp, 'Graphics', 'Titles'), { recursive: true });
  await mkdir(path.join(rtp, 'Audio', 'BGM'), { recursive: true });
  await writeFile(path.join(rtp, 'Graphics', 'Titles', 'Title.png'), Buffer.from([137, 80, 78, 71, 13, 10]));
  await writeFile(path.join(rtp, 'Audio', 'BGM', 'Thème.ogg'), 'OggS');
  await writeFile(path.join(rtp, 'Game.ico'), 'the installer leaves this');
  await writeFile(path.join(root, 'rtp', 'RpgpReady.mkxpz'), 'an archive made earlier');

  // Like serve.mjs: decode the path, then hand /rgss paths over.
  const sendFile = (req, res, file, headers = {}) => {
    const data = readFileSync(file);
    res.writeHead(200, { ...headers, 'Content-Length': data.length });
    res.end(req.method === 'HEAD' ? undefined : data);
  };
  const notFound = (res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  };
  server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (!isRgssPath(urlPath)) return notFound(res);
    void serveRgss(req, res, urlPath, { root, dist, sendFile, notFound });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
  // What the server keeps in its temp folder for these test files.
  for (const name of await readdir(cacheDir).catch(() => [])) {
    if (name.startsWith(`${RTP}-`) || name.startsWith(`${RTP.toLowerCase()}-`) || name.startsWith(`mkxp-z_libretro.js-${Buffer.byteLength(ENGINE_JS)}-`)) {
      await rm(path.join(cacheDir, name), { force: true });
    }
  }
});

/** A request as the phone sends it, without unpacking gzip, so the test sees what was sent. */
function get(urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end();
  });
}

function expectIsolated(res) {
  expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
  expect(res.headers['cross-origin-embedder-policy']).toBe('require-corp');
  expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
}

describe('the game page', () => {
  it('answers its own paths only', () => {
    expect(isRgssPath('/rgss')).toBe(true);
    expect(isRgssPath('/rgss/')).toBe(true);
    expect(isRgssPath('/rgss/rgss.js')).toBe(true);
    expect(isRgssPath('/rgss-rtp/Standard.mkxpz')).toBe(true);
    expect(isRgssPath('/rgssx')).toBe(false);
    expect(isRgssPath('/play/abc/rgss/')).toBe(false);
  });

  it('is sent with the isolation headers the engine needs, and not kept in caches', async () => {
    const res = await get('/rgss/?game=abc');
    expect(res.status).toBe(200);
    expect(res.body.toString()).toContain('<title>Game</title>');
    expectIsolated(res);
    expect(res.headers['cache-control']).toBe('no-cache');
  });

  it('adds the missing slash and keeps the game', async () => {
    const res = await get('/rgss?game=abc');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('/rgss/?game=abc');
  });

  it('sends nothing from outside its folder', async () => {
    expect((await get('/rgss/..%2fsecret.txt')).status).toBe(404);
    expect((await get('/rgss/..%5c..%5csecret.txt')).status).toBe(404);
    expect((await get('/rgss/nothing.js')).status).toBe(404);
  });

  it('sends the engine gzipped when the browser accepts it', async () => {
    const zipped = await get('/rgss/mkxp-z/mkxp-z_libretro.js', { 'Accept-Encoding': 'gzip, deflate, br' });
    expect(zipped.status).toBe(200);
    expect(zipped.headers['content-encoding']).toBe('gzip');
    expect(zipped.headers['content-type']).toMatch(/^text\/javascript/);
    expectIsolated(zipped);
    expect(zlib.gunzipSync(zipped.body).toString()).toBe(ENGINE_JS);
    expect(zipped.body.length).toBeLessThan(ENGINE_JS.length / 4);

    const plain = await get('/rgss/mkxp-z/mkxp-z_libretro.js');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body.toString()).toBe(ENGINE_JS);
  });
});

describe('RTPs from the PC', () => {
  it('packs an RTP folder into one uncompressed archive, without the installer files', async () => {
    const res = await get(`/rgss-rtp/${RTP}.mkxpz`);
    expect(res.status).toBe(200);
    expectIsolated(res);
    expect(res.headers['cache-control']).toBe('no-store');
    const files = unzipSync(new Uint8Array(res.body));
    expect(Object.keys(files).sort()).toEqual(['Audio/BGM/Thème.ogg', 'Graphics/Titles/Title.png']);
    expect([...files['Graphics/Titles/Title.png']]).toEqual([137, 80, 78, 71, 13, 10]);
    // Stored, not compressed: headers and names around the files as they are.
    const stored = Object.entries(files).reduce((n, [name, data]) => n + 30 + 46 + 2 * Buffer.byteLength(name) + data.length, 22);
    expect(res.body.length).toBe(stored);

    // Packed once, then reused; any letter case finds it.
    const again = await get(`/rgss-rtp/${RTP.toLowerCase()}.mkxpz`);
    expect(again.status).toBe(200);
    expect(Buffer.compare(again.body, res.body)).toBe(0);
  });

  it('sends a ready archive as it is', async () => {
    const res = await get('/rgss-rtp/RpgpReady.mkxpz');
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe('an archive made earlier');
  });

  it('says when an RTP is not on the PC, and refuses odd names', async () => {
    const missing = await get('/rgss-rtp/RpgpNoSuchRtp.mkxpz');
    expect(missing.status).toBe(404);
    expect(missing.body.toString()).toContain('is not installed on this PC');
    expectIsolated(missing);
    const odd = await get('/rgss-rtp/..%2f..%2fsecret.mkxpz');
    expect(odd.status).toBe(404);
    expect(odd.body.toString()).toBe('That is not an RTP name.');
    expect((await get('/rgss-rtp/Standard.zip')).status).toBe(404);
  });
});

describe('the engine files', () => {
  it('match the sizes and checksums the game page checks', () => {
    for (const f of Object.values(CORE_FILES)) {
      const file = path.join('public', 'rgss', 'mkxp-z', f.name);
      expect(statSync(file).size).toBe(f.size);
      expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(f.sha256);
    }
  });
});
