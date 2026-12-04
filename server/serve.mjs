// The home server: serves the built app (dist/) to phones on the same Wi-Fi.
//
//   node server/serve.mjs          HTTPS on port 443 for phones, plus a plain
//                                  http://<pc>.local/setup page on port 80 that
//                                  hands out the certificate to install.
//   node server/serve.mjs --dev    http://localhost:5173 only, for testing on
//                                  this PC; also serves test-games/ at /__test__/.
//
// Only Node's built-in modules (plus qrcode for the terminal QR code).
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { PERMISSIONS_POLICY, SITE_HEADERS, pipeFile } from './headers.mjs';
import { CERT_DIR, ensureCertificates } from './make-cert.mjs';
import { handleLink, memoryStore } from './link-signal.mjs';
import { isRgssPath, serveRgss } from './rgss.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const dist = path.join(root, 'dist');
const testGames = path.join(root, 'test-games');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? Number(args[i + 1]) : fallback;
};
const DEV = flag('--dev');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.cer': 'application/x-x509-ca-cert',
  '.crt': 'application/x-x509-ca-cert',
};

/** For the "Starting…" page shown under /play/ before the service worker runs. */
const PLAY_WAIT_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

function cacheControl(urlPath) {
  if (urlPath.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  if (urlPath.startsWith('/icons/')) return 'public, max-age=86400';
  return 'no-cache';
}

/** Sends a file, honouring Range requests. */
function sendFile(req, res, file, headers = {}) {
  let st;
  try {
    st = statSync(file);
    if (!st.isFile()) throw new Error('not a file');
  } catch {
    return notFound(res);
  }
  const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  const base = {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    ...SITE_HEADERS,
    'Last-Modified': st.mtime.toUTCString(),
    ...headers,
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(0, st.size - Number(range[2]));
    let end = range[1] ? (range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1) : st.size - 1;
    if (start > end || start >= st.size) {
      res.writeHead(416, { ...base, 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return pipeFile(createReadStream(file, { start, end }), res);
  }
  res.writeHead(200, { ...base, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  pipeFile(createReadStream(file), res);
}

function notFound(res, text = 'Not found') {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SITE_HEADERS });
  res.end(text);
}

/** Resolves a URL path inside a folder, refusing anything that escapes it. */
function inside(folder, urlPath) {
  const file = path.normalize(path.join(folder, urlPath));
  return file.startsWith(folder + path.sep) || file === folder ? file : null;
}

/** Prints a line in the server window when a phone (or any other device) connects, at most once a minute each. */
const lastSeen = new Map();
function noteVisitor(req) {
  if (DEV) return;
  const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  if (!ip || ip === '127.0.0.1' || ip === '::1') return;
  const now = Date.now();
  if (now - (lastSeen.get(ip) ?? 0) < 60_000) return;
  lastSeen.set(ip, now);
  const path = (req.url ?? '/').split('?')[0];
  console.log(`  ${new Date().toLocaleTimeString()}  A device at ${ip} connected (${path}).`);
}

/**
 * The app's address as the visitor reached the server: by number if they typed
 * the PC's number (its name doesn't work on every network), else by name.
 */
function appUrlFor(req, appUrl, ips, httpsPort) {
  const host = (req.headers.host ?? '').replace(/:\d+$/, '');
  if (ips.includes(host) && host !== '127.0.0.1') return `https://${host}${httpsPort === 443 ? '' : `:${httpsPort}`}/`;
  return appUrl;
}

/**
 * True when the request names this server the way a visitor would. A web page
 * elsewhere can point its own name at this PC ("DNS rebinding") to read what
 * the server sends; such requests carry that page's name, and are refused.
 */
function knownHost(req, hosts) {
  if (!hosts) return true;
  const host = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  return hosts.has(host);
}

/** Linking devices (src/app/link): the introduction, kept in memory. See link-signal.mjs. */
const linkRooms = memoryStore();

async function serveLink(req, res) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) {
      res.writeHead(413, SITE_HEADERS);
      return res.end();
    }
    chunks.push(c);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const request = new Request(new URL(req.url, 'http://localhost'), { method: req.method, body: hasBody ? Buffer.concat(chunks) : undefined });
  const r = await handleLink(request, linkRooms);
  res.writeHead(r.status, { ...SITE_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(Buffer.from(await r.arrayBuffer()));
}

function appHandler(appUrl, ips = [], httpsPort = 443, hosts = null) {
  return (req, res) => {
    if (!knownHost(req, hosts)) {
      res.writeHead(421, { 'Content-Type': 'text/plain; charset=utf-8', ...SITE_HEADERS });
      return res.end('This server does not answer to that name.');
    }
    noteVisitor(req);
    if (req.url.startsWith('/api/link/')) return void serveLink(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, SITE_HEADERS);
      return res.end();
    }
    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    } catch {
      return notFound(res);
    }
    if (DEV && urlPath.startsWith('/__test__/')) {
      const file = inside(testGames, urlPath.slice('/__test__/'.length));
      return file ? sendFile(req, res, file, { 'Cache-Control': 'no-store' }) : notFound(res);
    }
    if (urlPath === '/setup' || urlPath === '/setup/') return setupPage(res, appUrlFor(req, appUrl, ips, httpsPort));
    if (urlPath === '/rpg-player-root.cer') {
      return sendFile(req, res, path.join(CERT_DIR, 'rpg-player-root.cer'), {
        'Content-Disposition': 'attachment; filename="rpg-player-root.cer"',
        'Cache-Control': 'no-store',
      });
    }
    if (urlPath.startsWith('/play/')) {
      // Game files come from the service worker. Getting here means it isn't running yet.
      // Its one inline script needs 'unsafe-inline'; everything else stays as strict as the rest of the site.
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        ...SITE_HEADERS,
        'Content-Security-Policy': PLAY_WAIT_CSP,
      });
      return res.end('<!doctype html><meta name=viewport content="width=device-width"><body style="background:#000;color:#ccc;font:16px system-ui;padding:24px">Starting… <script>navigator.serviceWorker&&navigator.serviceWorker.ready.then(function(){setTimeout(function(){location.reload()},300)})</script>');
    }
    // XP, VX and VX Ace games: their page, engine and RTPs (see rgss.mjs).
    if (isRgssPath(urlPath)) return void serveRgss(req, res, urlPath, { root, dist, sendFile, notFound });
    if (urlPath === '/') urlPath = '/index.html';
    if (!existsSync(path.join(dist, 'index.html'))) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('The app has not been built yet. Run "npm run build" on the PC.');
    }
    const file = inside(dist, urlPath);
    if (!file || !existsSync(file)) return notFound(res);
    sendFile(req, res, file, { 'Cache-Control': cacheControl(urlPath) });
  };
}

function setupPage(res, appUrl) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...SITE_HEADERS });
  res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Set up RPG Player</title>
<style>
body{margin:0;background:#0f1115;color:#eef0f4;font:17px/1.5 -apple-system,system-ui,sans-serif;padding:20px 18px 48px}
h1{font-size:26px;margin:4px 0 6px}p{color:#aab2c0}ol{padding-left:22px}li{margin:0 0 18px}
a.btn{display:inline-block;background:#e8b24a;color:#1b1406;font-weight:700;padding:12px 20px;border-radius:12px;text-decoration:none;margin-top:6px}
code{background:#232731;padding:2px 6px;border-radius:6px;font-size:15px}.box{background:#1a1d24;border-radius:14px;padding:16px 18px;margin:16px 0}
</style></head><body>
<h1>Set up RPG Player</h1>
<p>Do this once on your iPhone. The phone and this PC need to be on the same Wi-Fi.</p>
<ol>
<li><b>Download the certificate.</b><br><a class="btn" href="/rpg-player-root.cer">Download certificate</a><br>Safari says the website is trying to download a configuration profile: tap <b>Allow</b>, then <b>Close</b>.</li>
<li><b>Install it.</b> Open <b>Settings</b>. Near the top, tap <b>Profile Downloaded</b> (or go to General → VPN &amp; Device Management). Tap <b>Install</b>, enter your passcode, tap <b>Install</b> again, then <b>Done</b>.</li>
<li><b>Trust it.</b> In Settings, go to <b>General → About → Certificate Trust Settings</b>. Turn on <b>RPG Player Home Root</b> and tap <b>Continue</b>.</li>
<li><b>Open the app.</b> In Safari, go to<br><a class="btn" href="${appUrl}">${appUrl.replace(/\/$/, '')}</a></li>
<li><b>Add it to your Home Screen.</b> Tap the <b>Share</b> button, then <b>Add to Home Screen</b>, then <b>Add</b>. Open RPG Player from the new icon from now on.</li>
</ol>
<div class="box"><b>Why a certificate?</b><p>iPhones only let web apps work offline and store games on secure (https) sites. This certificate makes your PC's address secure. It was made on your PC and can only vouch for home-network addresses, so it can't be used to impersonate real websites.</p></div>
</body></html>`);
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

async function listenWithFallback(server, ports, host) {
  for (const port of ports) {
    try {
      return await listen(server, port, host);
    } catch (e) {
      if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e;
      console.warn(`Port ${port} is busy; trying another.`);
    }
  }
  throw new Error(`None of the ports ${ports.join(', ')} are free.`);
}

/**
 * Says so when the app's source is newer than the built copy this server sends
 * (after an update, "npm run build" has to run again; the start file only
 * builds when there is no built copy at all).
 */
function warnIfBuildIsOld() {
  try {
    const built = statSync(path.join(dist, 'index.html')).mtimeMs;
    const newest = (folder) => {
      let t = 0;
      for (const e of readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, e.name);
        t = Math.max(t, e.isDirectory() ? newest(full) : statSync(full).mtimeMs);
      }
      return t;
    };
    const source = Math.max(newest(path.join(root, 'src')), newest(path.join(root, 'public')), statSync(path.join(root, 'index.html')).mtimeMs);
    if (source > built) {
      console.warn('');
      console.warn('  Note: the app was changed after it was last built, so this server is sending the older copy.');
      console.warn('  To update it, close this window, run "npm run build" in this folder, and start the server again.');
    }
  } catch {
    // not built yet, or no source here: nothing to compare
  }
}
warnIfBuildIsOld();

if (DEV) {
  const port = option('--port', 5173);
  const server = http.createServer(appHandler(`http://localhost:${port}/`, [], 443, new Set(['localhost', '127.0.0.1', '[::1]'])));
  await listen(server, port, '127.0.0.1');
  console.log(`RPG Player (test mode) at http://localhost:${port}/  (test games at /__test__/)`);
} else {
  const { names } = ensureCertificates();
  const host = names.dns[0];
  const credentials = { key: readFileSync(path.join(CERT_DIR, 'server.key')), cert: readFileSync(path.join(CERT_DIR, 'server.crt')) };

  const secure = https.createServer(credentials, appHandler(''));
  const httpsPort = await listenWithFallback(secure, [option('--port', 443), 8443], '0.0.0.0');
  const appUrl = `https://${host}${httpsPort === 443 ? '' : `:${httpsPort}`}/`;
  // Fix the setup page's link now that the port is known.
  secure.removeAllListeners('request');
  // Only the names and numbers the certificate covers: a browser accepts no others anyway.
  const hosts = new Set([...names.dns, ...names.ips, 'localhost', '127.0.0.1', '[::1]'].map((n) => n.toLowerCase()));
  secure.on('request', appHandler(appUrl, names.ips, httpsPort, hosts));

  const plain = http.createServer((req, res) => {
    noteVisitor(req);
    let urlPath;
    try {
      urlPath = new URL(req.url, 'http://x').pathname;
    } catch {
      return notFound(res);
    }
    if (urlPath === '/setup' || urlPath === '/setup/' || urlPath === '/rpg-player-root.cer') return appHandler(appUrl, names.ips, httpsPort)(req, res);
    const target = `https://${(req.headers.host ?? host).replace(/:\d+$/, '')}${httpsPort === 443 ? '' : `:${httpsPort}`}${req.url}`;
    res.writeHead(302, { Location: target });
    res.end();
  });
  const httpPort = await listenWithFallback(plain, [option('--http-port', 80), 8081], '0.0.0.0');
  const setupUrl = `http://${host}${httpPort === 80 ? '' : `:${httpPort}`}/setup`;
  const qr = await QRCode.toString(setupUrl, { type: 'terminal', small: true });

  const lanIps = names.ips.filter((ip) => ip !== '127.0.0.1');
  const ipUrls = lanIps.flatMap((ip) => [`http://${ip}${httpPort === 80 ? '' : `:${httpPort}`}/setup`, `https://${ip}${httpsPort === 443 ? '' : `:${httpsPort}`}/`]);
  console.log('');
  console.log('  RPG Player is running.');
  console.log('');
  console.log(`  First time on an iPhone: point the Camera at this code, or open ${setupUrl} in Safari.`);
  console.log(qr);
  console.log(`  App address:  ${appUrl}`);
  if (ipUrls.length) console.log(`  If the phone can't open those, use this PC's number instead: ${ipUrls.join('  and  ')}`);
  console.log('');
  console.log('  Keep this window open while you set up or update the app. Close it to stop the server.');
  console.log('  (Once installed, the app and your games work on the phone without this PC.)');
}
