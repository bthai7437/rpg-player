/**
 * Google Drive for cloud saves: the small server part, run as a Cloudflare
 * Pages Function (functions/api/gdrive/[[path]].ts), free on Cloudflare's plan.
 *
 * Why a server part at all: Google only gives a lasting sign-in (a refresh
 * token) to a client that has a secret, and a web page can't keep one. This
 * keeps the secret, signs the player in, and passes their requests on to
 * their own Google Drive. It stores nothing of theirs: the player's lasting
 * sign-in is sealed (encrypted with a key only this code has) and kept by
 * the app on the player's device. Saves go to the app's hidden folder in the
 * player's Drive (the "drive.appdata" scope), which no other app can see.
 *
 * The app never talks to Google directly, so its pages keep their strict
 * "connect-src 'self'" (see public/_headers).
 *
 * Signing in, so it also works from an iPhone Home Screen app, where Google's
 * page opens in a separate browser sheet that doesn't share the app's storage:
 *   1. The app makes a random link code, keeps it, and opens /api/gdrive/start?link=…
 *   2. Google sends the player back to /api/gdrive/callback, which puts the
 *      sealed sign-in in KV under a hash of the link code, for 15 minutes.
 *   3. The app asks /api/gdrive/claim with its link code until it gets it.
 *
 * Settings (Cloudflare Pages > rpg-player > Settings):
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET   the OAuth client from Google Cloud
 *   CLOUD_KV                                 a KV namespace binding
 */

export interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface CloudEnv {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  CLOUD_KV?: KvLike;
}

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const SCOPE = 'https://www.googleapis.com/auth/drive.appdata openid email';

/** How long a sign-in may take, and how long its result waits for the app. */
const START_TTL_MS = 15 * 60_000;
const CLAIM_TTL_S = 15 * 60;
/** Biggest file accepted (a game's saves; real ones are well under a megabyte). */
export const MAX_UPLOAD = 25 * 1024 * 1024;

const LINK_RE = /^[A-Za-z0-9_-]{32,128}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

type Fetch = typeof fetch;

export async function handleGdrive(req: Request, env: CloudEnv, doFetch: Fetch = fetch): Promise<Response> {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/api\/gdrive\/?/, '');
  const ready = !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.CLOUD_KV);
  try {
    if (route === 'status' && req.method === 'GET') return json({ ready });
    if (!ready) return json({ error: 'not-set-up' }, 503);
    const ctx = { env: env as Required<CloudEnv>, doFetch, origin: url.origin };
    if (route === 'start' && req.method === 'GET') return await start(ctx, url);
    if (route === 'callback' && req.method === 'GET') return await callback(ctx, url);
    if (req.method !== 'POST') return json({ error: 'not-found' }, 404);
    // Only the app's own pages may call the rest.
    if (!sameOrigin(req, url)) return json({ error: 'forbidden' }, 403);
    if (route === 'claim') return await claim(ctx, req);
    if (route === 'list') return await withDrive(ctx, req, (t) => listFiles(ctx, t));
    if (route === 'get') return await withDrive(ctx, req, (t) => getFile(ctx, t, url));
    if (route === 'put') return await withDrive(ctx, req, (t) => putFile(ctx, t, url, req));
    if (route === 'unlink') return await unlink(ctx, req);
    return json({ error: 'not-found' }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
    return json({ error: 'failed', message: (e as Error)?.message ?? String(e) }, 502);
  }
}

interface Ctx {
  env: Required<CloudEnv>;
  doFetch: Fetch;
  origin: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message = code,
  ) {
    super(message);
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
  });
}

function sameOrigin(req: Request, url: URL): boolean {
  const o = req.headers.get('Origin');
  if (o) return o === url.origin;
  const site = req.headers.get('Sec-Fetch-Site');
  return !site || site === 'same-origin';
}

function redirectUri(ctx: Ctx): string {
  return `${ctx.origin}/api/gdrive/callback`;
}

// ---------------------------------------------------------------------------
// Sealing: AES-GCM with a key made from the client secret.

const enc = new TextEncoder();
const dec = new TextDecoder();
const keys = new Map<string, Promise<CryptoKey>>();

function sealKey(secret: string): Promise<CryptoKey> {
  let k = keys.get(secret);
  if (!k) {
    k = (async () => {
      const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('rpg-player cloud'), info: enc.encode('seal v1') },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    })();
    keys.set(secret, k);
  }
  return k;
}

export function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Seals `data` for one purpose ("state", "token", "access"), so one can't be used as another. */
export async function seal(secret: string, purpose: string, data: object): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(purpose) }, await sealKey(secret), enc.encode(JSON.stringify(data))),
  );
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return b64url(out);
}

export async function unseal<T>(secret: string, purpose: string, text: string | null | undefined): Promise<T | null> {
  if (!text || text.length > 8192 || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  try {
    const raw = fromB64url(text);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: enc.encode(purpose) }, await sealKey(secret), raw.subarray(12));
    return JSON.parse(dec.decode(pt)) as T;
  } catch {
    return null;
  }
}

async function sha256(text: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))));
}

// ---------------------------------------------------------------------------
// Signing in

interface StateData {
  l: string; // link code
  v: string; // PKCE verifier
  x: number; // expires at
}

interface TokenData {
  r: string; // refresh token
}

interface AccessData {
  a: string; // access token
  x: number; // expires at
  h: string; // which sign-in it belongs to
}

async function start(ctx: Ctx, url: URL): Promise<Response> {
  const link = url.searchParams.get('link') ?? '';
  if (!LINK_RE.test(link)) return page('Something went wrong', 'Go back to RPG Player and try again.', 400);
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier))));
  const state = await seal(ctx.env.GOOGLE_CLIENT_SECRET, 'state', { l: link, v: verifier, x: Date.now() + START_TTL_MS } satisfies StateData);
  const to = new URL(AUTH_URL);
  to.search = new URLSearchParams({
    client_id: ctx.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(ctx),
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    // Always ask, so Google always sends a lasting sign-in (it only does on consent).
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return new Response(null, { status: 302, headers: { Location: to.toString(), 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

async function callback(ctx: Ctx, url: URL): Promise<Response> {
  const state = await unseal<StateData>(ctx.env.GOOGLE_CLIENT_SECRET, 'state', url.searchParams.get('state'));
  if (!state || typeof state.l !== 'string' || !LINK_RE.test(state.l) || state.x < Date.now()) {
    return page('Sign-in expired', 'Go back to RPG Player and try again.', 400);
  }
  const slot = `link:${await sha256(state.l)}`;
  const code = url.searchParams.get('code');
  if (!code) {
    await ctx.env.CLOUD_KV.put(slot, JSON.stringify({ error: 'cancelled' }), { expirationTtl: CLAIM_TTL_S });
    return page('Not linked', 'Google Drive was not linked. You can close this page.');
  }
  const res = await ctx.doFetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: ctx.env.GOOGLE_CLIENT_ID,
      client_secret: ctx.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(ctx),
      grant_type: 'authorization_code',
      code_verifier: state.v,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { refresh_token?: string; id_token?: string; scope?: string };
  if (!res.ok || !body.refresh_token) {
    await ctx.env.CLOUD_KV.put(slot, JSON.stringify({ error: 'failed' }), { expirationTtl: CLAIM_TTL_S });
    return page('Not linked', 'Google didn\'t finish the sign-in. Go back to RPG Player and try again.', 502);
  }
  if (!String(body.scope ?? '').includes('drive.appdata')) {
    await revoke(ctx, body.refresh_token);
    await ctx.env.CLOUD_KV.put(slot, JSON.stringify({ error: 'no-drive' }), { expirationTtl: CLAIM_TTL_S });
    return page('Not linked', 'RPG Player needs the Google Drive permission to keep your saves. Go back to RPG Player and try again, leaving it ticked.');
  }
  const token = await seal(ctx.env.GOOGLE_CLIENT_SECRET, 'token', { r: body.refresh_token } satisfies TokenData);
  await ctx.env.CLOUD_KV.put(slot, JSON.stringify({ token, email: emailOf(body.id_token) }), { expirationTtl: CLAIM_TTL_S });
  return page('Google Drive linked', 'Go back to RPG Player. On iPhone, tap Done.', 200, true);
}

/** The account's email, from the sign-in Google just sent over https (only shown in Settings). */
export function emailOf(idToken: string | undefined): string | undefined {
  try {
    const payload = JSON.parse(dec.decode(fromB64url(idToken!.split('.')[1]))) as { email?: unknown };
    return typeof payload.email === 'string' ? payload.email.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

async function claim(ctx: Ctx, req: Request): Promise<Response> {
  const { link } = (await req.json().catch(() => ({}))) as { link?: unknown };
  if (typeof link !== 'string' || !LINK_RE.test(link)) return json({ error: 'bad-request' }, 400);
  const slot = `link:${await sha256(link)}`;
  const found = await ctx.env.CLOUD_KV.get(slot);
  if (!found) return json({ waiting: true });
  await ctx.env.CLOUD_KV.delete(slot);
  return json(JSON.parse(found));
}

/** The page the player sees after Google, in the sign-in window. */
function page(title: string, text: string, status = 200, close = false): Response {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(12)));
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:17px/1.5 system-ui,sans-serif;margin:0;padding:48px 24px;text-align:center;background:#14161c;color:#eef0f4}a{color:#7cb7ff}</style></head>
<body><h1>${esc(title)}</h1><p>${esc(text)}</p><p><a href="/#/settings">Open RPG Player</a></p>${close ? `<script nonce="${nonce}">setTimeout(function(){try{window.close()}catch(e){}},800)</script>` : ''}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  });
}

// ---------------------------------------------------------------------------
// Drive requests, with the player's sealed sign-in

/**
 * Runs `fn` with an access token. The app sends its sealed sign-in in
 * X-Cloud-Token, and the last short-lived access token it was given in
 * X-Cloud-Access; a new one comes back in X-Cloud-Access when that ran out.
 */
async function withDrive(ctx: Ctx, req: Request, fn: (access: string) => Promise<Response>): Promise<Response> {
  const secret = ctx.env.GOOGLE_CLIENT_SECRET;
  const token = await unseal<TokenData>(secret, 'token', req.headers.get('X-Cloud-Token'));
  if (!token?.r) return json({ error: 'signed-out' }, 401);
  const h = (await sha256(token.r)).slice(0, 16);
  const cached = await unseal<AccessData>(secret, 'access', req.headers.get('X-Cloud-Access'));
  let access = cached && cached.h === h && cached.x > Date.now() + 60_000 ? cached.a : null;
  let fresh: string | null = null;
  if (!access) {
    access = await refresh(ctx, token.r);
    fresh = await seal(secret, 'access', { a: access, x: Date.now() + 50 * 60_000, h } satisfies AccessData);
  }
  const res = await fn(access);
  if (fresh) res.headers.set('X-Cloud-Access', fresh);
  return res;
}

async function refresh(ctx: Ctx, refreshToken: string): Promise<string> {
  const res = await ctx.doFetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: ctx.env.GOOGLE_CLIENT_ID,
      client_secret: ctx.env.GOOGLE_CLIENT_SECRET,
      grant_type: 'refresh_token',
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (body.error === 'invalid_grant') throw new HttpError(401, 'signed-out', 'Google signed RPG Player out. Link Google Drive again.');
  if (!res.ok || !body.access_token) throw new HttpError(502, 'google', `Google didn't answer (${res.status}).`);
  return body.access_token;
}

async function drive(ctx: Ctx, access: string, url: string, init: RequestInit = {}): Promise<globalThis.Response> {
  const res = await ctx.doFetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${access}` } });
  if (res.status === 401) throw new HttpError(401, 'signed-out', 'Google signed RPG Player out. Link Google Drive again.');
  if (res.status === 403 || res.status === 429) {
    const text = await res.text().catch(() => '');
    if (/storageQuotaExceeded|quotaExceeded/i.test(text)) throw new HttpError(507, 'drive-full', 'Your Google Drive is full.');
    throw new HttpError(503, 'busy', 'Google Drive is busy. The app will try again.');
  }
  if (!res.ok) throw new HttpError(502, 'google', `Google Drive answered ${res.status}.`);
  return res;
}

const FIELDS = 'id,name,modifiedTime,appProperties';

async function listFiles(ctx: Ctx, access: string): Promise<Response> {
  const files: unknown[] = [];
  let pageToken = '';
  for (let i = 0; i < 20; i++) {
    const q = new URLSearchParams({ spaces: 'appDataFolder', pageSize: '1000', fields: `nextPageToken,files(${FIELDS})` });
    if (pageToken) q.set('pageToken', pageToken);
    const body = (await (await drive(ctx, access, `${DRIVE}?${q}`)).json()) as { files?: unknown[]; nextPageToken?: string };
    files.push(...(body.files ?? []));
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return json({ files });
}

async function getFile(ctx: Ctx, access: string, url: URL): Promise<Response> {
  const id = url.searchParams.get('id') ?? '';
  if (!ID_RE.test(id)) throw new HttpError(400, 'bad-request');
  const res = await drive(ctx, access, `${DRIVE}/${id}?alt=media`);
  return new Response(res.body, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

/** Creates a file in the app's hidden folder, or replaces one (?id=), with small text properties (?props=). */
async function putFile(ctx: Ctx, access: string, url: URL, req: Request): Promise<Response> {
  const id = url.searchParams.get('id');
  const name = url.searchParams.get('name') ?? '';
  if ((id !== null && !ID_RE.test(id)) || !NAME_RE.test(name)) throw new HttpError(400, 'bad-request');
  const props: Record<string, string> = {};
  try {
    const p = JSON.parse(url.searchParams.get('props') ?? '{}') as unknown;
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error();
    for (const [k, v] of Object.entries(p)) {
      if (!/^[a-z]{1,10}$/.test(k) || typeof v !== 'string' || v.length > 100) throw new Error();
      props[k] = v;
    }
    if (Object.keys(props).length > 10) throw new Error();
  } catch {
    throw new HttpError(400, 'bad-request');
  }
  const data = new Uint8Array(await req.arrayBuffer());
  if (data.length > MAX_UPLOAD) throw new HttpError(413, 'too-big');
  const meta = id ? { name, appProperties: props } : { name, parents: ['appDataFolder'], appProperties: props };
  const boundary = `rpgp${b64url(crypto.getRandomValues(new Uint8Array(12)))}`;
  const head = enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + data.length + tail.length);
  body.set(head);
  body.set(data, head.length);
  body.set(tail, head.length + data.length);
  const target = id ? `${UPLOAD}/${id}?uploadType=multipart&fields=${FIELDS}` : `${UPLOAD}?uploadType=multipart&fields=${FIELDS}`;
  const res = await drive(ctx, access, target, { method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
  return json(await res.json());
}

async function revoke(ctx: Ctx, token: string): Promise<void> {
  await ctx.doFetch(REVOKE_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }) }).catch(() => {});
}

/** Turning cloud saves off: Google forgets the app's sign-in. Saves already in Drive stay. */
async function unlink(ctx: Ctx, req: Request): Promise<Response> {
  const token = await unseal<TokenData>(ctx.env.GOOGLE_CLIENT_SECRET, 'token', req.headers.get('X-Cloud-Token'));
  if (token?.r) await revoke(ctx, token.r);
  return json({ ok: true });
}
