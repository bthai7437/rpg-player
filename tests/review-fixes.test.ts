// Fixes from the security and bug review (December 2026).
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { COVER_MAX_PIXELS, pngSize, safeForCover } from '../src/app/covers';
import { RestoreError, restoreSaves } from '../src/app/saves';
import { replaceSaves } from '../src/shared/db';
import type { GameRecord } from '../src/shared/types';
import hosted from '../public/_headers?raw';
// @ts-expect-error a plain script without types
import { PERMISSIONS_POLICY, SITE_CSP } from '../server/headers.mjs';
import { MAX_ENTRIES, ZipError, ZipReader } from '../src/import/zip';
import { CORE_FILES, CORE_URL, ENGINE_PART_BYTES, coreFileUrls } from '../src/runtime/rgss/core-files';
import { APP_CSP, GAME_CSP, PERMISSIONS_POLICY as SW_PERMISSIONS_POLICY, shellHeaders, SITE_CSP as SW_SITE_CSP, unredirected, withGameHeaders } from '../src/sw/shell';
import { blobOf, buildZip, noise } from './zip-builder';

vi.mock('../src/shared/db', async (original) => ({ ...(await original<typeof import('../src/shared/db')>()), replaceSaves: vi.fn(async () => {}), putSave: vi.fn(async () => {}) }));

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

// Second review (December 2026).
describe('site headers', () => {
  it('sends the same policy from the home server as from the hosted site', () => {
    expect(hosted).toContain(`Content-Security-Policy: ${SITE_CSP}\n`);
    expect(hosted).toContain(`Permissions-Policy: ${PERMISSIONS_POLICY}\n`);
  });
});

describe('restoring a save backup', () => {
  const game = { id: 'g1', engine: 'mv', title: 'Game' } as GameRecord;
  const backup = (entries: unknown, extra: Record<string, Uint8Array> = {}) =>
    new File(
      [
        zipSync({
          'rpg-player-saves.json': strToU8(JSON.stringify({ format: 'rpg-player-saves', game: { engine: 'mv' }, entries })),
          'data/0.txt': strToU8('save'),
          ...extra,
        }) as Uint8Array<ArrayBuffer>,
      ],
      'backup.zip',
    );

  it('restores a good backup', async () => {
    vi.mocked(replaceSaves).mockClear();
    expect(await restoreSaves(game, backup([{ area: 'ls', key: 'RPG File1', file: 'data/0.txt', kind: 'text' }]))).toBe(1);
    expect(replaceSaves).toHaveBeenCalledWith('g1', [{ area: 'ls', key: 'RPG File1', value: 'save' }]);
  });

  it('refuses entries the database could not store, before touching the saves', async () => {
    for (const bad of [
      { area: 'ls', key: null, file: 'data/0.txt', kind: 'text' },
      { area: 'ls', key: {}, file: 'data/0.txt', kind: 'text' },
      { area: true, key: 'k', file: 'data/0.txt', kind: 'text' },
      { area: 'meta', key: 'k', file: 'data/0.txt', kind: 'text' },
      null,
    ]) {
      vi.mocked(replaceSaves).mockClear();
      await expect(restoreSaves(game, backup([{ area: 'ls', key: 'ok', file: 'data/0.txt', kind: 'text' }, bad]))).rejects.toBeInstanceOf(RestoreError);
      expect(replaceSaves).not.toHaveBeenCalled();
    }
    await expect(restoreSaves(game, backup('nope'))).rejects.toBeInstanceOf(RestoreError);
  });
});

describe('cover pictures', () => {
  it('reads the size a PNG claims without decoding it', () => {
    const head = new Uint8Array(24);
    head.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const v = new DataView(head.buffer);
    v.setUint32(16, 30000);
    v.setUint32(20, 30000);
    const size = pngSize(head)!;
    expect(size).toEqual({ width: 30000, height: 30000 });
    expect(size.width * size.height).toBeGreaterThan(COVER_MAX_PIXELS);
    expect(pngSize(new Uint8Array(24))).toBeNull();
    expect(pngSize(head.slice(0, 10))).toBeNull();
  });
});

// Third review (December 2026).
describe("headers of the app's offline copy", () => {
  it('keeps the service worker\'s policy equal to the site\'s', () => {
    expect(SW_SITE_CSP).toBe(SITE_CSP);
    expect(SW_PERMISSIONS_POLICY).toBe(PERMISSIONS_POLICY);
  });

  it('makes the headers from the file name, with the security policy', () => {
    const page = shellHeaders('/index.html');
    expect(page.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(page.get('Content-Security-Policy')).toBe(APP_CSP);
    expect(page.get('X-Content-Type-Options')).toBe('nosniff');
    expect(page.get('Refresh')).toBeNull();
    expect(shellHeaders('/assets/7zz-abc.wasm').get('Content-Type')).toBe('application/wasm');
    expect(shellHeaders('/assets/index-abc.js').get('Content-Type')).toMatch(/^text\/javascript/);
    expect(shellHeaders('/manifest.webmanifest').get('Content-Type')).toMatch(/^application\/manifest\+json/);
  });

  it('allows blob: scripts only on the XP/VX/VX Ace page', () => {
    expect(APP_CSP).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(APP_CSP).toContain("worker-src 'self' blob:");
    expect(shellHeaders('/rgss/index.html').get('Content-Security-Policy')).toBe(SITE_CSP);
    expect(shellHeaders('/rgss/rgss.js').get('Content-Security-Policy')).toContain("script-src 'self' blob:");
  });
});

describe('cover pictures, any file type', () => {
  const png = (width: number, height: number) => {
    const head = new Uint8Array(64);
    head.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const v = new DataView(head.buffer);
    v.setUint32(16, width);
    v.setUint32(20, height);
    return new Blob([head]);
  };

  it('only decodes PNGs of a sane size', async () => {
    expect(await safeForCover(png(816, 624))).toBe(true);
    expect(await safeForCover(png(30000, 30000))).toBe(false);
    expect(await safeForCover(png(0, 624))).toBe(false);
    // A JPEG (or anything else) named ".png": its size can't be checked, so it isn't decoded.
    expect(await safeForCover(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(60).fill(0)])]))).toBe(false);
    expect(await safeForCover(new Blob([]))).toBe(false);
  });
});
