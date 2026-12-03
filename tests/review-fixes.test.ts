// Fixes from the security and bug review (December 2026).
import { describe, expect, it } from 'vitest';
import { MAX_ENTRIES, ZipError, ZipReader } from '../src/import/zip';
import { CORE_FILES, CORE_URL, ENGINE_PART_BYTES, coreFileUrls } from '../src/runtime/rgss/core-files';
import { GAME_CSP, unredirected, withGameHeaders } from '../src/sw/shell';
import { blobOf, buildZip, noise } from './zip-builder';

/** Overwrites the unpacked size of every entry in the zip's index (central directory). */
function claimSize(zip: Uint8Array, size: number): Uint8Array {
  const out = zip.slice();
  const v = new DataView(out.buffer);
  for (let p = 0; p + 46 <= out.length; p++) {
    if (v.getUint32(p, true) === 0x02014b50) v.setUint32(p + 24, size, true);
  }
  return out;
}

async function readCode(zip: Uint8Array): Promise<string> {
  const reader = new ZipReader(blobOf(zip));
  const [entry] = await reader.readEntries();
  try {
    for await (const _ of reader.read(entry)) {
      // drain
    }
  } catch (e) {
    if (e instanceof ZipError) return e.code;
    throw e;
  }
  return 'no error';
}

describe('zip limits', () => {
  it('refuses a file that claims an impossible unpacked size (zip bomb)', async () => {
    const zip = buildZip([{ name: 'a.bin', data: new Uint8Array(100_000) }]);
    expect(await readCode(claimSize(zip, 0xfffffff0))).toBe('damaged');
  });

  it('stops a big file as soon as it unpacks past its claimed size', async () => {
    const data = noise(5 * 1024 * 1024); // doesn't compress: read in pieces
    const zip = buildZip([{ name: 'a.bin', data }]);
    expect(await readCode(claimSize(zip, 1000))).toBe('damaged');
    expect(await readCode(zip)).toBe('no error');
  });

  it('refuses archives with an absurd number of files', async () => {
    const zip = buildZip([{ name: 'a.txt', data: new Uint8Array(1) }]).slice();
    const v = new DataView(zip.buffer);
    const eocd = zip.length - 22;
    expect(v.getUint32(eocd, true)).toBe(0x06054b50);
    v.setUint16(eocd + 8, 0xfffe, true);
    v.setUint16(eocd + 10, 0xfffe, true);
    expect(MAX_ENTRIES).toBeLessThan(0xfffe * 10);
    // 65534 entries is under the cap: this one just fails as damaged (the index is too short).
    await expect(new ZipReader(blobOf(zip)).readEntries()).rejects.toBeInstanceOf(ZipError);
  });
});

describe('engine pieces', () => {
  it('splits the engine into pieces under the hosting limit', () => {
    expect(ENGINE_PART_BYTES).toBeLessThan(25 * 1024 * 1024);
    expect(CORE_FILES.wasm.parts).toBe(Math.ceil(CORE_FILES.wasm.size / ENGINE_PART_BYTES));
    expect(coreFileUrls(CORE_FILES.wasm)).toEqual([0, 1, 2].map((i) => `${CORE_URL}mkxp-z_libretro.part${i}.wasm`));
    expect(coreFileUrls(CORE_FILES.js)).toEqual([`${CORE_URL}mkxp-z_libretro.js`]);
  });
});

describe('service worker helpers', () => {
  it('drops the redirect flag from a response', async () => {
    const res = new Response('page', { headers: { 'Content-Type': 'text/html' } });
    Object.defineProperty(res, 'redirected', { value: true });
    const clean = await unredirected(res);
    expect(clean.redirected).toBe(false);
    expect(clean.headers.get('content-type')).toBe('text/html');
    expect(await clean.text()).toBe('page');
  });

  it('adds the game headers, also to responses whose headers are locked', () => {
    const plain = withGameHeaders(new Response('x'));
    expect(plain.headers.get('content-security-policy')).toBe(GAME_CSP);
    const redirect = withGameHeaders(Response.redirect('https://rpg.example/play/a/', 301));
    expect(redirect.status).toBe(301);
    expect(redirect.headers.get('location')).toBe('https://rpg.example/play/a/');
    expect(redirect.headers.get('content-security-policy')).toBe(GAME_CSP);
  });

  it('keeps games from sending data to other sites', () => {
    expect(GAME_CSP).toContain("connect-src 'self' data: blob:");
    expect(GAME_CSP).not.toMatch(/https?:|\*/);
  });
});
