// RPG Maker XP, VX and VX Ace support for the home server (the game page is
// src/runtime/rgss/page.ts).
//
//   /rgss/...                 the game page and the mkxp-z engine, from dist/rgss/, sent with
//                             the cross-origin isolation headers the engine needs. The app's
//                             offline copy of the page sends the same headers itself; this copy
//                             is for a browser that won't isolate that one (the page asks for it
//                             with ?pc=1), and the engine comes from here the first time.
//   /rgss-rtp/<Name>.mkxpz    an RTP installed on this PC (Standard, RPGVX, RPGVXAce), packed
//                             into one uncompressed archive the first time it is asked for.
//
// RTPs never ship with the app. They come from this PC's RPG Maker or RTP installs, or from a
// folder named "rtp" next to the app: rtp/<Name>/ (the RTP's folders) or rtp/<Name>.mkxpz.
// Only Node's built-in modules.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { SITE_HEADERS, pipeFile } from './headers.mjs';

const ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};
const NO_CACHE = { ...ISOLATION, 'Cache-Control': 'no-cache' };
const TYPES = { '.wasm': 'application/wasm', '.js': 'text/javascript; charset=utf-8' };
// Next to the app, not in the shared temp folder: on a PC with several users,
// another user could otherwise leave files there for this server to send.
const cacheDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.cache', 'rgss');

/** Paths this module answers. */
export function isRgssPath(urlPath) {
  return urlPath === '/rgss' || urlPath.startsWith('/rgss/') || urlPath.startsWith('/rgss-rtp/');
}

export async function serveRgss(req, res, urlPath, { root, dist, sendFile, notFound }) {
  try {
    if (urlPath === '/rgss') {
      const query = (req.url ?? '').includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
      res.writeHead(301, { Location: `/rgss/${query}`, ...SITE_HEADERS, ...ISOLATION });
      return res.end();
    }
    if (urlPath.startsWith('/rgss-rtp/')) return await serveRtp(req, res, urlPath.slice('/rgss-rtp/'.length), { root, sendFile });
    const folder = path.join(dist, 'rgss');
    const file = inside(folder, urlPath.slice('/rgss/'.length) || 'index.html');
    if (!file || !existsSync(file) || !statSync(file).isFile()) return notFound(res);
    if (file.endsWith('index.html')) void warmUp(path.join(folder, 'mkxp-z'));
    if (path.dirname(file) === path.join(folder, 'mkxp-z') && TYPES[path.extname(file)] && !req.headers.range && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
      return await sendGzipped(req, res, file);
    }
    sendFile(req, res, file, NO_CACHE);
  } catch (e) {
    console.error(`  ${new Date().toLocaleTimeString()}  ${urlPath}: ${e?.message ?? e}`);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...SITE_HEADERS });
      res.end(String(e?.message ?? e));
    } else res.destroy();
  }
}

function inside(folder, rel) {
  const file = path.normalize(path.join(folder, rel));
  return file.startsWith(folder + path.sep) ? file : null;
}

// ---- the engine, gzipped (42.5 MB -> about 17 MB over Wi-Fi) ----

const building = new Map();

/** Gzips the engine's pieces ahead of time, so the first download doesn't wait for it. */
async function warmUp(folder) {
  try {
    for (const name of await readdir(folder)) {
      if (name.endsWith('.wasm')) await gzipped(path.join(folder, name));
    }
  } catch {
    // not built yet
  }
}

/** A gzipped copy of a file, made once and kept in the temp folder. */
async function gzipped(file) {
  const st = statSync(file);
  const out = path.join(cacheDir, `${path.basename(file)}-${st.size}-${Math.round(st.mtimeMs)}.gz`);
  if (existsSync(out)) return out;
  let p = building.get(out);
  if (!p) {
    p = (async () => {
      await mkdir(cacheDir, { recursive: true });
      const part = `${out}.${process.pid}.part`;
      await pipeline(createReadStream(file), zlib.createGzip({ level: 6 }), createWriteStream(part));
      await rename(part, out);
      return out;
    })().finally(() => building.delete(out));
    building.set(out, p);
  }
  return p;
}

async function sendGzipped(req, res, file) {
  const gz = await gzipped(file);
  const st = statSync(gz);
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file)],
    'Content-Encoding': 'gzip',
    'Content-Length': st.size,
    Vary: 'Accept-Encoding',
    ...SITE_HEADERS,
    ...NO_CACHE,
  });
  if (req.method === 'HEAD') return res.end();
  pipeFile(createReadStream(gz), res);
}

// ---- RTPs ----

const RTP_NAME = /^([A-Za-z0-9][A-Za-z0-9 _.-]{0,63})\.mkxpz$/;
const REGISTRY_KEYS = ['RGSS', 'RGSS2', 'RGSS3'].flatMap((v) => [
  `HKLM\\SOFTWARE\\WOW6432Node\\Enterbrain\\${v}\\RTP`,
  `HKLM\\SOFTWARE\\Enterbrain\\${v}\\RTP`,
]);
const DEFAULT_FOLDERS = {
  standard: ['RGSS', 'Standard'],
  rpgvx: ['RGSS2', 'RPGVX'],
  rpgvxace: ['RGSS3', 'RPGVXAce'],
};

/** `name` is already decoded (serve.mjs decodes the path). */
async function serveRtp(req, res, name, { root, sendFile }) {
  const m = RTP_NAME.exec(name);
  if (!m || m[1].includes('..')) return rtpMissing(res, 'That is not an RTP name.');
  const source = await findRtp(m[1], root);
  if (!source) return rtpMissing(res, `The "${m[1]}" RTP is not installed on this PC.`);
  const file = source.file ?? (await packRtp(m[1], source.folder));
  sendFile(req, res, file, { ...ISOLATION, 'Cache-Control': 'no-store' });
}

function rtpMissing(res, text) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SITE_HEADERS, ...ISOLATION });
  res.end(text);
}

/** Where this PC keeps an RTP: { file } for a ready archive, { folder } for an installed one. */
async function findRtp(name, root) {
  const lower = name.toLowerCase();
  const own = path.join(root, 'rtp');
  try {
    for (const entry of await readdir(own, { withFileTypes: true })) {
      const n = entry.name.toLowerCase();
      if (entry.isFile() && (n === `${lower}.mkxpz` || n === `${lower}.zip`)) return { file: path.join(own, entry.name) };
      if (entry.isDirectory() && n === lower) return { folder: path.join(own, entry.name) };
    }
  } catch {
    // no rtp folder
  }
  for (const [valueName, folder] of await registryRtps()) {
    if (valueName.toLowerCase() === lower && isFolder(folder)) return { folder };
  }
  const known = DEFAULT_FOLDERS[lower];
  if (known) {
    for (const base of [process.env['CommonProgramFiles(x86)'], process.env.CommonProgramFiles]) {
      const folder = base && path.join(base, 'Enterbrain', ...known);
      if (folder && isFolder(folder)) return { folder };
    }
  }
  return null;
}

function isFolder(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

let registryCache = { at: 0, list: [] };

/** RTPs the RPG Maker installers recorded in the Windows registry: [name, folder]. */
async function registryRtps() {
  if (process.platform !== 'win32') return [];
  if (Date.now() - registryCache.at < 60_000) return registryCache.list;
  const list = [];
  for (const key of REGISTRY_KEYS) {
    const out = await new Promise((resolve) => execFile('reg', ['query', key], { windowsHide: true }, (err, stdout) => resolve(err ? '' : stdout)));
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s+(.+?)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/.exec(line);
      if (m) list.push([m[1], m[2].replace(/%([^%]+)%/g, (all, v) => process.env[v] ?? all)]);
    }
  }
  registryCache = { at: Date.now(), list };
  return list;
}

/** Files inside the RTP's folders (Audio, Graphics, Fonts); its own top-level files are the installer's. */
async function rtpFiles(folder, rel = '') {
  const out = [];
  for (const entry of await readdir(path.join(folder, rel), { withFileTypes: true })) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await rtpFiles(folder, childRel)));
    else if (entry.isFile() && rel) out.push(childRel);
  }
  return out;
}

const packing = new Map();

/** The RTP's folders as one uncompressed zip (what mkxp-z reads fastest), made once and kept in the temp folder. */
async function packRtp(name, folder) {
  const files = (await rtpFiles(folder)).sort();
  const stats = await Promise.all(files.map((f) => stat(path.join(folder, f))));
  const sig = createHash('sha1');
  sig.update(folder);
  files.forEach((f, i) => sig.update(`\0${f}\0${stats[i].size}\0${Math.round(stats[i].mtimeMs)}`));
  const out = path.join(cacheDir, `${name}-${sig.digest('hex').slice(0, 12)}.mkxpz`);
  if (existsSync(out)) return out;
  let p = packing.get(out);
  if (!p) {
    p = (async () => {
      await mkdir(cacheDir, { recursive: true });
      for (const old of await readdir(cacheDir)) {
        if (old.startsWith(`${name}-`) && old.endsWith('.mkxpz') && path.join(cacheDir, old) !== out) await rm(path.join(cacheDir, old), { force: true });
      }
      const started = Date.now();
      console.log(`  ${new Date().toLocaleTimeString()}  Packing the ${name} RTP for the phone (${files.length} files)…`);
      const part = `${out}.${process.pid}.part`;
      await writeStoredZip(part, folder, files);
      await rename(part, out);
      console.log(`  ${new Date().toLocaleTimeString()}  ${name} RTP ready (${(statSync(out).size / 1048576).toFixed(1)} MB, ${((Date.now() - started) / 1000).toFixed(1)} s).`);
      return out;
    })().finally(() => packing.delete(out));
    packing.set(out, p);
  }
  return p;
}

const DOS_DATE = ((2000 - 1980) << 9) | (1 << 5) | 1; // 1 January 2000, like the game archives

/** An uncompressed zip with UTF-8 names (same layout as src/runtime/rgss/zip-store.ts). */
async function writeStoredZip(target, folder, files) {
  if (files.length > 0xffff) throw new Error(`Too many files for one archive (${files.length}).`);
  const fh = await open(target, 'w');
  const central = [];
  let pos = 0;
  try {
    for (const rel of files) {
      const data = await readFile(path.join(folder, rel));
      const name = Buffer.from(rel, 'utf8');
      const crc = zlib.crc32(data);
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(10, 4);
      header.writeUInt16LE(0x0800, 6);
      header.writeUInt16LE(0, 8);
      header.writeUInt16LE(0, 10);
      header.writeUInt16LE(DOS_DATE, 12);
      header.writeUInt32LE(crc, 14);
      header.writeUInt32LE(data.length, 18);
      header.writeUInt32LE(data.length, 22);
      header.writeUInt16LE(name.length, 26);
      header.writeUInt16LE(0, 28);
      if (pos + 30 + name.length + data.length > 0xffffffff) throw new Error('The RTP is too big for one archive (over 4 GB).');
      await fh.write(Buffer.concat([header, name]), 0, 30 + name.length, pos);
      await fh.write(data, 0, data.length, pos + 30 + name.length);
      central.push({ name, crc, size: data.length, offset: pos });
      pos += 30 + name.length + data.length;
    }
    const parts = [];
    let cdSize = 0;
    for (const e of central) {
      const b = Buffer.alloc(46);
      b.writeUInt32LE(0x02014b50, 0);
      b.writeUInt16LE(20, 4);
      b.writeUInt16LE(10, 6);
      b.writeUInt16LE(0x0800, 8);
      b.writeUInt16LE(0, 10);
      b.writeUInt16LE(0, 12);
      b.writeUInt16LE(DOS_DATE, 14);
      b.writeUInt32LE(e.crc, 16);
      b.writeUInt32LE(e.size, 20);
      b.writeUInt32LE(e.size, 24);
      b.writeUInt16LE(e.name.length, 28);
      b.writeUInt32LE(e.offset, 42);
      parts.push(b, e.name);
      cdSize += 46 + e.name.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(pos, 16);
    parts.push(end);
    const tail = Buffer.concat(parts);
    await fh.write(tail, 0, tail.length, pos);
  } finally {
    await fh.close();
  }
}
