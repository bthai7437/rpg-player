/**
 * The engine's two files, as kept in public/rgss/mkxp-z (see SOURCE.txt
 * there). The game page checks downloads against these; tests/rgss.test.ts
 * checks that they match the files.
 */
export const CORE_FILES = {
  js: {
    name: 'mkxp-z_libretro.js',
    size: 258192,
    sha256: '32cc06deabe4a37426245142067379e262e9efcc3289be918e42ceb3759138a1',
  },
  wasm: {
    name: 'mkxp-z_libretro.wasm',
    size: 42540998,
    sha256: '613ebf7efb8c18241b45b37efeb0ec62df7b5c9ad999335fb46754eaed0ced0c',
    /** Shipped in this many pieces (scripts/build-extras.mjs), each at most ENGINE_PART_BYTES. */
    parts: 3,
  },
} as const;

/** Size of each engine piece. Free static hosts cap file size (Cloudflare Pages: 25 MiB). */
export const ENGINE_PART_BYTES = 20 * 1024 * 1024;

/** The addresses to download a core file from, joined in order. */
export function coreFileUrls(f: { name: string; parts?: number }): string[] {
  if (!f.parts) return [CORE_URL + f.name];
  const base = f.name.replace(/\.wasm$/, '');
  return Array.from({ length: f.parts }, (_, i) => `${CORE_URL}${base}.part${i}.wasm`);
}

/** Folder for this engine version in private storage; a new engine goes to a new folder. */
export const CORE_VERSION = CORE_FILES.wasm.sha256.slice(0, 16);

/** Where the site (or RPG Player on the PC) serves the engine files. */
export const CORE_URL = '/rgss/mkxp-z/';
