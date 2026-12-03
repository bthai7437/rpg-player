// Builds the files that must be plain, single scripts at fixed addresses:
//   dist/runtime/mvmz.js  the shim added to MV/MZ games
//   dist/runtime/easyrpg.js  the page script for 2000/2003 games
//   dist/sw.js            the service worker, with the list of app files to keep offline
// Run after `vite build` (npm run build does both).
import { createHash } from 'node:crypto';
import { open, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'vite';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');

async function buildScript(entry, fileName, define = {}) {
  await build({
    configFile: false,
    root,
    logLevel: 'warn',
    define,
    publicDir: false,
    build: {
      outDir: dist,
      emptyOutDir: false,
      copyPublicDir: false,
      minify: true,
      lib: {
        entry: path.join(root, entry),
        formats: ['iife'],
        name: '__rpgp_' + path.basename(fileName, '.js'),
        fileName: () => fileName,
      },
    },
  });
}

async function walk(dir, base = dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full, base)));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

await buildScript('src/runtime/mvmz.ts', 'runtime/mvmz.js');
// The page script for 2000/2003 games (EasyRPG itself is copied from public/runtime/easyrpg-player).
await buildScript('src/runtime/easyrpg/shim.ts', 'runtime/easyrpg.js');
// The XP/VX/VX Ace game page and its storage worker. They are kept offline (the service worker
// adds the isolation headers); the engine (42.5 MB, rgss/mkxp-z/) is not: the page keeps it in
// private storage after downloading it once.
await buildScript('src/runtime/rgss/page.ts', 'rgss/rgss.js');
await buildScript('src/runtime/rgss/store-worker.ts', 'rgss/storage.js');

// Free static hosts limit file size (Cloudflare Pages: 25 MiB a file), so the engine ships in
// pieces that the game page downloads and joins (src/runtime/rgss/core-files.ts lists them).
const ENGINE = path.join(dist, 'rgss', 'mkxp-z', 'mkxp-z_libretro.wasm');
const PART_BYTES = 20 * 1024 * 1024;
const { size: engineSize } = await stat(ENGINE);
const engine = await open(ENGINE, 'r');
let parts = 0;
try {
  for (let at = 0; at < engineSize; at += PART_BYTES, parts++) {
    const n = Math.min(PART_BYTES, engineSize - at);
    const buf = Buffer.alloc(n);
    await engine.read(buf, 0, n, at);
    const out = await open(path.join(dist, 'rgss', 'mkxp-z', `mkxp-z_libretro.part${parts}.wasm`), 'w');
    await out.write(buf);
    await out.close();
  }
} finally {
  await engine.close();
}
await rm(ENGINE);

const files = (await walk(dist)).filter((f) => f !== 'sw.js' && f !== '_headers' && !f.endsWith('.map') && !f.startsWith('rgss/mkxp-z/')).sort();
const hash = createHash('sha256');
// Each file kept offline, with its checksum: the service worker throws away a copy that changed.
const precache = {};
for (const f of files) {
  const data = await readFile(path.join(dist, f));
  hash.update(f);
  hash.update(data);
  precache['/' + f] = createHash('sha256').update(data).digest('hex');
}
const version = hash.digest('hex').slice(0, 10);

await buildScript('src/sw/sw.ts', 'sw.js', {
  __PRECACHE__: JSON.stringify(precache),
  __VERSION__: JSON.stringify(version),
});

for (const f of await walk(dist)) {
  const { size } = await stat(path.join(dist, f));
  if (size > 25 * 1024 * 1024) throw new Error(`dist/${f} is ${(size / 1048576).toFixed(1)} MB, over the 25 MiB a file that Cloudflare Pages allows.`);
}
console.log(`Engine in ${parts} pieces. Service worker ${version}: ${Object.keys(precache).length} app files kept for offline use.`);
