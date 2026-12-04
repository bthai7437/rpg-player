/// <reference lib="webworker" />
/**
 * Service worker. Two jobs:
 *  1. Keep the app itself available offline (the "shell" cache).
 *  2. Act as a file server for games: /play/<gameId>/<path> is answered from the
 *     game's files in private storage, so each game sees a normal web folder.
 */
import { getGame, getManifest, getMeta, getSaves } from '../shared/db';
import { fileToJsonSafe, toJsonSafe } from '../shared/encode';
import { contentType } from '../shared/mime';
import { GameFileReader } from '../shared/opfs';
import { audioAlternative, decodeUrlPath, lookupKey } from '../shared/paths';
import { choosePreload } from '../shared/preload';
import { listRtps, rm2kRtpOrder } from '../shared/rtp';
import type { GameManifest, GameRecord } from '../shared/types';
import { easyRpgRoute } from '../runtime/easyrpg/route';
import { rgssRoute, serveRgssOffline } from '../runtime/rgss/sw-route';
import { injectIntoHead, scriptJson } from './inject';
import { sha256Hex, shellHeaders, unredirected, withGameHeaders } from './shell';

declare const self: ServiceWorkerGlobalScope;
/** The app's files kept offline, with the SHA-256 of each (from scripts/build-extras.mjs). */
declare const __PRECACHE__: Record<string, string>;
declare const __VERSION__: string;

const SHELL_CACHE = `shell-${__VERSION__}`;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // Not cache.addAll: a redirected answer (Cloudflare Pages sends /index.html -> /)
      // has to be stored without its redirect flag, or the app won't open from the copy.
      let next = 0;
      const paths = Object.keys(__PRECACHE__);
      const lane = async () => {
        while (next < paths.length) {
          const path = paths[next++];
          const res = await fetch(new Request(path, { cache: 'reload' }));
          if (!res.ok) throw new Error(`Could not keep ${path} offline (HTTP ${res.status}).`);
          await cache.put(path, await unredirected(res));
        }
      };
      await Promise.all([lane(), lane(), lane(), lane()]);
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith('shell-') && key !== SHELL_CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (data?.type === 'skip-waiting') {
    void self.skipWaiting();
  } else if (data?.type === 'forget-game' && typeof data.gameId === 'string') {
    loaded.delete(data.gameId);
  } else if (data?.type === 'forget-rtps') {
    rtpLayers = null;
  } else if (data?.type === 'version') {
    event.ports[0]?.postMessage({ version: __VERSION__, relay: relayMode });
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' && req.method !== 'HEAD') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Linking devices (src/app/link): always the network, never the offline copy.
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/play/')) {
    event.respondWith(
      serveGame(req, url)
        .catch((e) => textResponse(500, `Error: ${(e as Error)?.message ?? e}`))
        .then(withGameHeaders),
    );
    return;
  }
  // XP, VX and VX Ace games: their page from the offline copy, with the isolation headers
  // their engine needs; the engine and RTPs from the PC (see src/runtime/rgss/sw-route.ts).
  const rgss = rgssRoute(url);
  if (rgss) {
    if (rgss.kind === 'offline') event.respondWith(serveRgssOffline(req, rgss.file, shellFile));
    return;
  }
  event.respondWith(serveShell(req, url));
});

// ---------------------------------------------------------------------------
// App shell

async function serveShell(req: Request, url: URL): Promise<Response> {
  if (req.mode === 'navigate') {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const page = await shellFile('/index.html');
      if (page) return page;
    }
    try {
      return await fetch(req);
    } catch {
      return (await shellFile('/index.html')) ?? textResponse(503, 'Offline');
    }
  }
  if (Object.hasOwn(__PRECACHE__, url.pathname)) return (await shellFile(url.pathname)) ?? fetch(req);
  return fetch(req);
}

/**
 * One of the app's files from the offline copy, checked against the checksum
 * it was built with. Anything on this site (a game, too) can write to the
 * cache, so a changed copy is thrown away and fetched again rather than
 * trusted. Only the contents come from the copy: its headers are made here
 * (shellHeaders), because a stored header can be rewritten without changing
 * the contents. Undefined when there is no good copy and the network is out.
 */
async function shellFile(path: string): Promise<Response | undefined> {
  const want = __PRECACHE__[path];
  if (!want) return undefined;
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(path);
  if (cached) {
    const body = await cached.arrayBuffer();
    if ((await sha256Hex(body)) === want) {
      return new Response(body, { status: 200, headers: shellHeaders(path) });
    }
    console.warn(`[sw] the offline copy of ${path} was changed; fetching it again`);
    await cache.delete(path);
  }
  let res: Response;
  try {
    res = await unredirected(await fetch(new Request(path, { cache: 'reload' })));
  } catch {
    return undefined;
  }
  if (!res.ok) return res;
  const body = await res.arrayBuffer();
  // Keep it only if it's the file this version was built with (the site may have a newer one,
  // which is passed on as the site sent it).
  if ((await sha256Hex(body)) !== want) return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  await cache.put(path, new Response(body, { status: 200, headers: shellHeaders(path) }));
  return new Response(body, { status: 200, headers: shellHeaders(path) });
}

// ---------------------------------------------------------------------------
// Game files

interface LoadedGame {
  record: GameRecord;
  manifest: GameManifest;
  /** lower-case path -> index in the manifest */
  index: Map<string, number>;
  reader: GameFileReader;
  /** Files sent with the game in PC mode, and the learned list they were chosen with. */
  preload?: { learned: string; files: Array<[number, unknown]> };
}

const loaded = new Map<string, Promise<LoadedGame | null>>();

function loadGame(gameId: string): Promise<LoadedGame | null> {
  let p = loaded.get(gameId);
  if (!p) {
    p = (async () => {
      const [record, manifest] = await Promise.all([getGame(gameId), getManifest(gameId)]);
      if (!record || !manifest) return null;
      const index = new Map<string, number>();
      manifest.paths.forEach((path, i) => {
        const key = lookupKey(path);
        if (!index.has(key)) index.set(key, i);
      });
      return { record, manifest, index, reader: new GameFileReader(gameId) };
    })();
    p.then(
      (g) => {
        if (!g) loaded.delete(gameId);
      },
      () => loaded.delete(gameId),
    );
    loaded.set(gameId, p);
  }
  return p;
}

async function serveGame(req: Request, url: URL): Promise<Response> {
  const m = /^\/play\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(url.pathname);
  if (!m) return textResponse(404, 'Not found');
  const [, gameId, rest] = m;
  if (rest === undefined) return Response.redirect(`/play/${gameId}/`, 301);

  const game = await loadGame(gameId);
  if (!game) return textResponse(404, 'This game is not in the library on this device.');
  if (rest === BOOT_SCRIPT) return bootResponse(game);

  let rel = decodeUrlPath(rest.slice(1));
  if (rel === null) return textResponse(400, 'Bad path');
  let rtp: Rm2kRtp | null = null;
  if (game.record.engine === 'rm2k') {
    // 2000/2003: the player page and file index are made here; files come from games/default/,
    // and from the RTPs the player added for anything the game doesn't have itself.
    rtp = await rm2kRtpFor(game);
    const routed = easyRpgRoute(rel, game.record, game.manifest, `/play/${gameId}${BOOT_SCRIPT}`, rtp.paths);
    if (typeof routed !== 'string') return routed;
    rel = routed;
  }
  if (rel === '') rel = game.record.entry;

  let idx = game.index.get(lookupKey(rel));
  if (idx === undefined) {
    const alt = audioAlternative(rel);
    if (alt) idx = game.index.get(lookupKey(alt));
  }
  if (idx === undefined && rtp) {
    const hit = rtp.find(rel);
    if (hit) return fileResponse(req, await readStored(hit.layer.reader, hit.layer.storeId, hit.index), contentType(hit.layer.manifest.paths[hit.index]));
  }
  if (idx === undefined) {
    void reportMissing(gameId, rel);
    return textResponse(404, `Missing file: ${rel}`);
  }

  const path = game.manifest.paths[idx];
  const file = await readGameFile(game, idx);
  if (idx === game.index.get(lookupKey(game.record.entry)) && isDocumentRequest(req)) {
    return entryResponse(game, file);
  }
  return fileResponse(req, file, contentType(path));
}

function isDocumentRequest(req: Request): boolean {
  return req.mode === 'navigate' || req.destination === 'document' || req.destination === 'iframe';
}

/** Start-up data for the game page (settings, saves, file list), made fresh each time. */
const BOOT_SCRIPT = '/__rpgp__/boot.js';

/** The game's index.html with the start-up data and our shim added before the game's own scripts. */
async function entryResponse(game: LoadedGame, file: Blob): Promise<Response> {
  const html = await file.text();
  const snippet = `<script src="/play/${game.record.id}${BOOT_SCRIPT}"></script><script src="/runtime/mvmz.js"></script>`;
  return new Response(injectIntoHead(html, snippet), {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/**
 * window.__RPGP__ for the game page: its settings and every saved value, so
 * they are there instantly, and in PC mode the list of its files plus the
 * contents of the ones it may need instantly (see shared/preload.ts).
 */
async function bootResponse(game: LoadedGame): Promise<Response> {
  // Read the record again: settings such as PC mode may have changed since the game was loaded.
  const rec = (await getGame(game.record.id)) ?? game.record;
  const nwjs = rec.nwjs ?? (rec.engine === 'mv' || rec.engine === 'mz');
  const saves: unknown[] = [];
  for (const row of await getSaves(rec.id)) saves.push([row.area, row.key, await toJsonSafe(row.entry.v), row.entry.t]);
  const cfg: Record<string, unknown> = {
    gameId: rec.id,
    engine: rec.engine,
    title: rec.title,
    mzGameId: rec.mzGameId,
    addedAt: rec.addedAt,
    nwjs,
    saves,
  };
  if (nwjs) {
    cfg.vfs = { paths: game.manifest.paths, sizes: game.manifest.sizes, pre: await preloadFiles(game) };
  }
  return new Response(`window.__RPGP__=${scriptJson(cfg)};\n`, {
    headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function preloadFiles(game: LoadedGame): Promise<Array<[number, unknown]>> {
  const learnedList = (await getMeta<string[]>(`sync-reads:${game.record.id}`)) ?? [];
  const learned = learnedList.join('\n');
  if (game.preload?.learned === learned) return game.preload.files;
  const picks = choosePreload(game.manifest.paths, game.manifest.sizes, learnedList);
  const files: Array<[number, unknown]> = [];
  let next = 0;
  const lane = async () => {
    while (next < picks.length) {
      const i = picks[next++];
      try {
        const blob = await readGameFile(game, i);
        files.push([i, fileToJsonSafe(new Uint8Array(await blob.arrayBuffer()))]);
      } catch {
        // left out; the game page can still read it later
      }
    }
  };
  await Promise.all([lane(), lane(), lane(), lane()]);
  game.preload = { learned, files };
  return files;
}

function fileResponse(req: Request, file: Blob, type: string): Response {
  const size = file.size;
  // X-RPGP-File tells the game page this came from the game's files (see runtime/sync-read.ts).
  const headers = new Headers({ 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', 'X-RPGP-File': '1' });
  const range = req.headers.get('Range');
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] !== '' || m[2] !== '')) {
      let start: number;
      let end: number;
      if (m[1] === '') {
        start = Math.max(0, size - Number(m[2]));
        end = size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
      }
      if (start <= end && start < size) {
        headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
        headers.set('Content-Length', String(end - start + 1));
        return new Response(req.method === 'HEAD' ? null : file.slice(start, end + 1), { status: 206, headers });
      }
      headers.set('Content-Range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
  }
  headers.set('Content-Length', String(size));
  return new Response(req.method === 'HEAD' ? null : file, { status: 200, headers });
}

function textResponse(status: number, text: string): Response {
  return new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

// ---------------------------------------------------------------------------
// Reading from private storage, with a fallback for browsers whose service
// workers can't open it (older Safari): ask the app window to read the file.

let relayMode = false;

function readGameFile(game: LoadedGame, index: number): Promise<Blob> {
  return readStored(game.reader, game.record.id, index);
}

/** A stored file of a game (or of a 2000/2003 RTP, kept the same way). */
async function readStored(reader: GameFileReader, storeId: string, index: number): Promise<Blob> {
  if (!relayMode) {
    try {
      return await reader.read(index);
    } catch (e) {
      const name = (e as DOMException)?.name;
      if (name !== 'NotSupportedError' && name !== 'SecurityError' && name !== 'TypeError' && name !== 'InvalidStateError') throw e;
      // Only a browser that can't open private storage here at all needs the fallback for good;
      // a one-off error (a file busy for a moment) just uses it for this read.
      if (name === 'NotSupportedError' || name === 'SecurityError' || !(await storageWorksHere())) relayMode = true;
    }
  }
  return relayRead(storeId, index);
}

/** Whether private storage (OPFS) can be opened from this service worker at all. */
async function storageWorksHere(): Promise<boolean> {
  try {
    await navigator.storage.getDirectory();
    return true;
  } catch {
    return false;
  }
}

/** The app's own window (it answers file reads); never a game page or the XP/VX/Ace page. */
async function appWindow(): Promise<Client | undefined> {
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return all.find((c) => {
    const p = new URL(c.url).pathname;
    return !p.startsWith('/play/') && p !== '/rgss' && !p.startsWith('/rgss/');
  });
}

async function relayRead(gameId: string, index: number): Promise<Blob> {
  const client = await appWindow();
  if (!client) throw new Error('Open the app to play this game.');
  const channel = new MessageChannel();
  const reply = new Promise<Blob>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out reading a game file')), 20000);
    channel.port1.onmessage = (e) => {
      clearTimeout(timer);
      if (e.data?.file) resolve(e.data.file as Blob);
      else reject(new Error(e.data?.error ?? 'Could not read a game file'));
    };
  });
  client.postMessage({ type: 'opfs-read', gameId, index }, [channel.port2]);
  return reply;
}

// ---------------------------------------------------------------------------
// 2000/2003 RTPs the player added in Settings (see shared/rtp.ts)

interface RtpLayer {
  kind: '2000' | '2003';
  storeId: string;
  manifest: GameManifest;
  index: Map<string, number>;
  reader: GameFileReader;
}

interface Rm2kRtp {
  /** Their files, best RTP first (the same array while nothing changes, so the game's index is kept). */
  paths: readonly string[];
  find(rel: string): { layer: RtpLayer; index: number } | null;
}

let rtpLayers: Promise<RtpLayer[]> | null = null;
const rtpViews = new Map<string, { layers: RtpLayer[]; view: Rm2kRtp }>();

function loadRtpLayers(): Promise<RtpLayer[]> {
  if (!rtpLayers) {
    const p = (async () => {
      const layers: RtpLayer[] = [];
      for (const r of await listRtps()) {
        if ((r.kind !== '2000' && r.kind !== '2003') || !r.storeId) continue;
        const manifest = await getManifest(r.storeId);
        if (!manifest) continue;
        const index = new Map<string, number>();
        manifest.paths.forEach((path, i) => {
          const key = lookupKey(path);
          if (!index.has(key)) index.set(key, i);
        });
        layers.push({ kind: r.kind, storeId: r.storeId, manifest, index, reader: new GameFileReader(r.storeId) });
      }
      return layers;
    })();
    p.catch(() => {
      if (rtpLayers === p) rtpLayers = null;
    });
    rtpLayers = p;
  }
  return rtpLayers;
}

const rtpOrders = new WeakMap<GameManifest, ReturnType<typeof rm2kRtpOrder>>();

async function rm2kRtpFor(game: LoadedGame): Promise<Rm2kRtp> {
  const all = await loadRtpLayers().catch(() => [] as RtpLayer[]);
  // Worked out once per game (it looks through every file name), not on every request.
  let order = rtpOrders.get(game.manifest);
  if (!order) {
    order = rm2kRtpOrder(game.manifest.paths, game.record.easyrpg?.engine);
    rtpOrders.set(game.manifest, order);
  }
  const layers = order.flatMap((k) => all.filter((l) => l.kind === k));
  const key = order.join(',');
  const cached = rtpViews.get(key);
  if (cached && cached.layers.length === layers.length && cached.layers.every((l, i) => l === layers[i])) return cached.view;
  const view: Rm2kRtp = {
    paths: layers.flatMap((l) => l.manifest.paths),
    find(rel) {
      const alt = audioAlternative(rel);
      for (const layer of layers) {
        const i = layer.index.get(lookupKey(rel)) ?? (alt ? layer.index.get(lookupKey(alt)) : undefined);
        if (i !== undefined) return { layer, index: i };
      }
      return null;
    },
  };
  rtpViews.set(key, { layers, view });
  return view;
}

async function reportMissing(gameId: string, path: string): Promise<void> {
  const client = await appWindow();
  client?.postMessage({ type: 'missing-file', gameId, path });
}
