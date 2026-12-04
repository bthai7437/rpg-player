// Cloud saves: the server part (src/cloud/gdrive-server.ts) and the cloud file and merge (src/shared/cloud-saves.ts).
import { gzipSync, strToU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { emailOf, handleGdrive, seal, unseal, type CloudEnv, type KvLike } from '../src/cloud/gdrive-server';
import { cloudGameKey, cloudSavesName, CloudFileError, makeCloudSaves, mergeChanges, readCloudSaves } from '../src/shared/cloud-saves';
import type { SaveRow } from '../src/shared/db';
import type { GameRecord } from '../src/shared/types';

const ORIGIN = 'https://rpg-player.pages.dev';

function memoryKv(): KvLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get: async (k) => data.get(k) ?? null,
    put: async (k, v) => void data.set(k, v),
    delete: async (k) => void data.delete(k),
  };
}

interface Seen {
  url: string;
  method: string;
  body: string;
  auth: string | null;
}

/** A stand-in for Google: answers the token, revoke and Drive requests. */
function fakeGoogle(opts: { refreshFails?: boolean } = {}) {
  const seen: Seen[] = [];
  const doFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const body = init.body instanceof URLSearchParams ? init.body.toString() : init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init.body ?? '');
    const auth = new Headers(init.headers).get('Authorization');
    seen.push({ url, method: init.method ?? 'GET', body, auth });
    const ok = (v: unknown) => new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const p = new URLSearchParams(body);
      if (p.get('grant_type') === 'authorization_code') {
        const idToken = `x.${btoa(JSON.stringify({ email: 'player@example.com' })).replace(/=+$/, '')}.y`;
        return ok({ refresh_token: 'refresh-1', access_token: 'access-0', id_token: idToken, scope: 'openid https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/userinfo.email' });
      }
      if (opts.refreshFails) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      return ok({ access_token: `access-${seen.length}`, expires_in: 3599 });
    }
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) return ok({});
    if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) return ok({ files: [{ id: 'f1', name: 'settings.json', appProperties: { fp: 'abc' } }] });
    if (url.startsWith('https://www.googleapis.com/drive/v3/files/f1?alt=media')) return new Response('hello');
    if (url.startsWith('https://www.googleapis.com/upload/drive/v3/files')) return ok({ id: 'new', name: 'x' });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { seen, doFetch };
}

function env(kv = memoryKv()): CloudEnv & { CLOUD_KV: ReturnType<typeof memoryKv> } {
  return { GOOGLE_CLIENT_ID: 'client-id', GOOGLE_CLIENT_SECRET: 'client-secret', CLOUD_KV: kv };
}

const post = (path: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}) =>
  new Request(`${ORIGIN}${path}`, { method: 'POST', headers: { Origin: ORIGIN, ...init.headers }, body: init.body });

const LINK = 'L'.repeat(43);

/** Signs in through start, callback and claim; returns the sealed sign-in. */
async function signIn(e: ReturnType<typeof env>, doFetch: typeof fetch): Promise<string> {
  const start = await handleGdrive(new Request(`${ORIGIN}/api/gdrive/start?link=${LINK}`), e, doFetch);
  const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
  await handleGdrive(new Request(`${ORIGIN}/api/gdrive/callback?code=abc&state=${state}`), e, doFetch);
  const claim = (await (await handleGdrive(post('/api/gdrive/claim', { body: JSON.stringify({ link: LINK }) }), e, doFetch)).json()) as { token: string };
  return claim.token;
}

describe('cloud server', () => {
  it('seals for one purpose only', async () => {
    const s = await seal('secret', 'token', { r: 'x' });
    expect(await unseal('secret', 'token', s)).toEqual({ r: 'x' });
    expect(await unseal('secret', 'access', s)).toBeNull();
    expect(await unseal('other', 'token', s)).toBeNull();
    expect(await unseal('secret', 'token', `${s.slice(0, -2)}AA`)).toBeNull();
  });

  it('says whether it is set up', async () => {
    const { doFetch } = fakeGoogle();
    expect(await (await handleGdrive(new Request(`${ORIGIN}/api/gdrive/status`), {}, doFetch)).json()).toEqual({ ready: false });
    expect(await (await handleGdrive(new Request(`${ORIGIN}/api/gdrive/status`), env(), doFetch)).json()).toEqual({ ready: true });
    expect((await handleGdrive(post('/api/gdrive/list'), {}, doFetch)).status).toBe(503);
  });

  it('sends the player to Google with the hidden-folder permission only', async () => {
    const { doFetch } = fakeGoogle();
    const res = await handleGdrive(new Request(`${ORIGIN}/api/gdrive/start?link=${LINK}`), env(), doFetch);
    expect(res.status).toBe(302);
    const to = new URL(res.headers.get('Location')!);
    expect(to.origin).toBe('https://accounts.google.com');
    expect(to.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.appdata openid email');
    expect(to.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/gdrive/callback`);
    expect(to.searchParams.get('access_type')).toBe('offline');
    expect(to.searchParams.get('code_challenge_method')).toBe('S256');
    // The link code is sealed in the state, not readable.
    expect(to.searchParams.get('state')).not.toContain(LINK);
    expect((await handleGdrive(new Request(`${ORIGIN}/api/gdrive/start?link=short`), env(), doFetch)).status).toBe(400);
  });

  it('hands the finished sign-in to the app once, by its link code', async () => {
    const { doFetch, seen } = fakeGoogle();
    const e = env();
    const token = await signIn(e, doFetch);
    expect(typeof token).toBe('string');
    expect(token).not.toContain('refresh-1');
    const exchange = seen.find((s) => s.body.includes('authorization_code'))!;
    expect(exchange.body).toContain('client_secret=client-secret');
    expect(exchange.body).toContain('code_verifier=');
    // Claimed once only.
    expect(e.CLOUD_KV.data.size).toBe(0);
    const again = await handleGdrive(post('/api/gdrive/claim', { body: JSON.stringify({ link: LINK }) }), e, doFetch);
    expect(await again.json()).toEqual({ waiting: true });
  });

  it('tells the app when the player said no', async () => {
    const { doFetch } = fakeGoogle();
    const e = env();
    const start = await handleGdrive(new Request(`${ORIGIN}/api/gdrive/start?link=${LINK}`), e, doFetch);
    const state = new URL(start.headers.get('Location')!).searchParams.get('state')!;
    const page = await handleGdrive(new Request(`${ORIGIN}/api/gdrive/callback?error=access_denied&state=${state}`), e, doFetch);
    expect(await page.text()).toContain('Not linked');
    const claim = await handleGdrive(post('/api/gdrive/claim', { body: JSON.stringify({ link: LINK }) }), e, doFetch);
    expect(await claim.json()).toEqual({ error: 'cancelled' });
  });

  it('refuses a made-up state', async () => {
    const { doFetch } = fakeGoogle();
    const e = env();
    const res = await handleGdrive(new Request(`${ORIGIN}/api/gdrive/callback?code=abc&state=${await seal('other', 'state', { l: LINK, v: 'v', x: Date.now() + 1e6 })}`), e, doFetch);
    expect(res.status).toBe(400);
    expect(e.CLOUD_KV.data.size).toBe(0);
  });

  it('reaches Drive with the sealed sign-in, and reuses the short-lived access', async () => {
    const { doFetch, seen } = fakeGoogle();
    const e = env();
    const token = await signIn(e, doFetch);
    const first = await handleGdrive(post('/api/gdrive/list', { headers: { 'X-Cloud-Token': token } }), e, doFetch);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { files: unknown[] }).files).toHaveLength(1);
    const access = first.headers.get('X-Cloud-Access')!;
    expect(access).toBeTruthy();
    const refreshes = () => seen.filter((s) => s.body.includes('grant_type=refresh_token')).length;
    expect(refreshes()).toBe(1);
    const list = seen.find((s) => s.url.includes('/drive/v3/files?'))!;
    expect(list.url).toContain('spaces=appDataFolder');
    expect(list.auth).toMatch(/^Bearer access-/);

    const second = await handleGdrive(post('/api/gdrive/get?id=f1', { headers: { 'X-Cloud-Token': token, 'X-Cloud-Access': access } }), e, doFetch);
    expect(await second.text()).toBe('hello');
    expect(refreshes()).toBe(1);
  });

  it('puts files in the hidden folder', async () => {
    const { doFetch, seen } = fakeGoogle();
    const e = env();
    const token = await signIn(e, doFetch);
    const res = await handleGdrive(post(`/api/gdrive/put?name=settings.json&props=${encodeURIComponent('{"fp":"abc"}')}`, { headers: { 'X-Cloud-Token': token }, body: '{"a":1}' }), e, doFetch);
    expect(res.status).toBe(200);
    const up = seen.find((s) => s.url.includes('/upload/'))!;
    expect(up.method).toBe('POST');
    expect(up.body).toContain('"parents":["appDataFolder"]');
    expect(up.body).toContain('"appProperties":{"fp":"abc"}');
    expect(up.body).toContain('{"a":1}');
    // Replacing one.
    await handleGdrive(post(`/api/gdrive/put?name=settings.json&id=f1&props=%7B%7D`, { headers: { 'X-Cloud-Token': token }, body: 'x' }), e, doFetch);
    const patch = seen.filter((s) => s.url.includes('/upload/')).pop()!;
    expect(patch.method).toBe('PATCH');
    expect(patch.url).toContain('/files/f1?');
    expect(patch.body).not.toContain('parents');
    // Bad names and ids are refused before reaching Google.
    expect((await handleGdrive(post('/api/gdrive/put?name=../x', { headers: { 'X-Cloud-Token': token }, body: 'x' }), e, doFetch)).status).toBe(400);
    expect((await handleGdrive(post('/api/gdrive/get?id=a/b', { headers: { 'X-Cloud-Token': token } }), e, doFetch)).status).toBe(400);
  });

  it('refuses requests without a sign-in, or from another site', async () => {
    const { doFetch } = fakeGoogle();
    const e = env();
    expect((await handleGdrive(post('/api/gdrive/list'), e, doFetch)).status).toBe(401);
    expect((await handleGdrive(post('/api/gdrive/list', { headers: { 'X-Cloud-Token': 'nonsense' } }), e, doFetch)).status).toBe(401);
    const token = await signIn(e, doFetch);
    const other = new Request(`${ORIGIN}/api/gdrive/list`, { method: 'POST', headers: { Origin: 'https://evil.example', 'X-Cloud-Token': token } });
    expect((await handleGdrive(other, e, doFetch)).status).toBe(403);
  });

  it('reports a sign-in Google no longer accepts', async () => {
    const google = fakeGoogle({ refreshFails: true });
    const e = env();
    const token = await signIn(e, google.doFetch);
    const res = await handleGdrive(post('/api/gdrive/list', { headers: { 'X-Cloud-Token': token } }), e, google.doFetch);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe('signed-out');
  });

  it('reads the email from the id token', () => {
    expect(emailOf(`a.${btoa(JSON.stringify({ email: 'a@b.c' }))}.c`)).toBe('a@b.c');
    expect(emailOf('nonsense')).toBeUndefined();
    expect(emailOf(undefined)).toBeUndefined();
  });
});

const game = (over: Partial<GameRecord> = {}): GameRecord => ({
  id: 'g1',
  title: 'My Game',
  engine: 'mv',
  addedAt: 0,
  sizeBytes: 0,
  fileCount: 0,
  entry: 'index.html',
  ...over,
});

const row = (key: string, v: unknown, t: number, area: SaveRow['area'] = 'ls'): SaveRow => ({ area, key, entry: { v, t } });

describe('cloud saves file', () => {
  it('names a game the same on every device', async () => {
    expect(cloudGameKey(game({ id: 'a' }))).toBe(cloudGameKey(game({ id: 'b', title: '  my  GAME ' })));
    expect(await cloudSavesName(game())).toBe(await cloudSavesName(game({ id: 'other' })));
    expect(await cloudSavesName(game())).not.toBe(await cloudSavesName(game({ engine: 'mz' })));
    expect(await cloudSavesName(game())).toMatch(/^saves-[0-9a-f]{24}\.json\.gz$/);
  });

  it('keeps text, bytes and other values', async () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    const rows = [row('RPG File1', 'text save', 5), row('/game/Save1.rxdata', bytes.buffer, 6, 'fs'), row('rmmzsave.1.config', { a: 1 }, 7, 'lf')];
    const back = readCloudSaves(await makeCloudSaves(game(), rows), game());
    const changes = mergeChanges([], back);
    expect(changes.map((c) => c.key)).toEqual(['RPG File1', '/game/Save1.rxdata', 'rmmzsave.1.config']);
    expect(changes[0].entry).toEqual({ v: 'text save', t: 5 });
    expect(new Uint8Array(changes[1].entry!.v as ArrayBuffer)).toEqual(bytes);
    expect(changes[2].entry).toEqual({ v: { a: 1 }, t: 7 });
  });

  it('merges save slot by save slot, the newer one winning', async () => {
    const here = [row('RPG File1', 'phone slot 1', 100), row('RPG File2', 'phone slot 2', 300)];
    const cloud = readCloudSaves(await makeCloudSaves(game(), [row('RPG File1', 'pc slot 1', 200), row('RPG File2', 'pc slot 2', 250), row('RPG File3', 'pc slot 3', 10)]), game());
    const changes = mergeChanges(here, cloud);
    expect(changes.map((c) => [c.key, c.entry?.v])).toEqual([
      ['RPG File1', 'pc slot 1'],
      ['RPG File3', 'pc slot 3'],
    ]);
  });

  it('refuses a damaged file, or one for another kind of game', async () => {
    expect(() => readCloudSaves(new Uint8Array([1, 2, 3]), game())).toThrow(CloudFileError);
    expect(() => readCloudSaves(gzipSync(strToU8('{"format":"nope"}')), game())).toThrow(CloudFileError);
    const mz = await makeCloudSaves(game({ engine: 'mz' }), [row('k', 'v', 1, 'lf')]);
    expect(() => readCloudSaves(mz, game())).toThrow('another game');
    const bad = gzipSync(strToU8(JSON.stringify({ format: 'rpg-player-cloud-saves', version: 1, game: { engine: 'mv' }, entries: [{ a: 'xx', k: 'k', t: 1 }] })));
    expect(() => readCloudSaves(bad, game())).toThrow(CloudFileError);
  });
});
