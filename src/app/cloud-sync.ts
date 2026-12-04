/**
 * Cloud saves: keeps each game's saves, and the app settings, in the
 * player's own Google Drive, so they follow them to other devices. Games
 * themselves are not copied (they are big; Backups covers them).
 *
 * Optional, off until the player links Google Drive in Settings. The files go
 * in the app's hidden folder in their Drive. The app talks to Drive through
 * /api/gdrive (src/cloud/gdrive-server.ts), never to Google directly.
 *
 * When it syncs: on opening the app, before a game starts, on leaving a game,
 * when the app is hidden or shown again, within about a minute of a save,
 * and every few minutes while open. Merging goes save slot by save slot, and
 * the newer one wins (shared/cloud-saves.ts). The game being played isn't
 * changed under it: new saves from the cloud wait until it is closed, or the
 * next time it starts.
 *
 * Built so other services (Dropbox, OneDrive) can be added as another
 * CloudProvider.
 */
import { applySaveChanges, deleteMeta, getMeta, getSaves, listGames, putMeta } from '../shared/db';
import { CLOUD_SETTINGS_NAME, cloudFileTooBig, cloudSavesName, makeCloudSaves, mergeChanges, readCloudSaves } from '../shared/cloud-saves';
import type { GameRecord } from '../shared/types';
import { savesFingerprint, settingsSnapshot } from './auto-backup';
import { toast } from './dialogs';
import { applySettingsBackup } from './restore-all';
import { currentPath } from './router';

const LINK_KEY = 'cloud:link';
const PENDING_KEY = 'cloud:pending';
const STATE_KEY = 'cloud:state';

/** How often to look for saves made on other devices while the app is open. */
const PULL_EVERY_MS = 5 * 60_000;
/** How often to look for new saves on this device. */
const CHECK_EVERY_MS = 60_000;
/** How long a sign-in may take. */
const LINK_WAIT_MS = 15 * 60_000;

export interface RemoteFile {
  id: string;
  name: string;
  modifiedTime?: string;
  appProperties?: Record<string, string>;
}

export interface CloudProvider {
  id: 'gdrive';
  label: string;
  list(): Promise<RemoteFile[]>;
  get(id: string): Promise<Uint8Array>;
  /** Creates the file, or replaces it when `id` is given. */
  put(name: string, data: Uint8Array | string, props: Record<string, string>, id?: string): Promise<RemoteFile>;
}

export interface CloudLink {
  provider: 'gdrive';
  /** The sealed sign-in (only the app's server can open it). */
  token: string;
  /** The last short-lived access the server gave, sealed. */
  access?: string;
  email?: string;
  linkedAt: number;
  /** Google stopped accepting the sign-in: the player has to link again. */
  signedOut?: boolean;
}

interface Pending {
  provider: 'gdrive';
  link: string;
  at: number;
}

interface SyncState {
  /** Per cloud file: fingerprints of this device's saves and of the cloud's, when they last matched. */
  games: Record<string, { local?: string; remote?: string }>;
  settings?: { local?: string; remote?: string };
  lastAt?: number;
  lastPullAt?: number;
  error?: string;
}

export class CloudError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------------------
// Status

const listeners = new Set<() => void>();
/** Calls `fn` whenever the cloud status changes. Returns a function that stops it. */
export function onCloudChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function changed() {
  for (const fn of listeners) fn();
}

let available: Promise<boolean> | null = null;
/** Whether this copy of the app has cloud saves set up (the live site does; a home server doesn't). */
export function cloudAvailable(): Promise<boolean> {
  available ??= fetch('/api/gdrive/status', { cache: 'no-store' })
    .then(async (r) => r.ok && (r.headers.get('Content-Type') ?? '').includes('json') && ((await r.json()) as { ready?: boolean }).ready === true)
    .catch(() => {
      available = null; // offline: ask again later
      return false;
    });
  return available;
}

export interface CloudStatus {
  link: CloudLink | null;
  /** A sign-in was started and the app is waiting for it. */
  pending: boolean;
  lastAt?: number;
  error?: string;
}

export async function cloudStatus(): Promise<CloudStatus> {
  const link = (await getMeta<CloudLink>(LINK_KEY).catch(() => undefined)) ?? null;
  const pending = await getMeta<Pending>(PENDING_KEY).catch(() => undefined);
  const state = await readState();
  return { link, pending: !!pending && Date.now() - pending.at < LINK_WAIT_MS, lastAt: state.lastAt, error: state.error };
}

async function readState(): Promise<SyncState> {
  const s = await getMeta<SyncState>(STATE_KEY).catch(() => undefined);
  return s && typeof s === 'object' && s.games ? s : { games: {} };
}

// ---------------------------------------------------------------------------
// Google Drive, through /api/gdrive

async function call(link: CloudLink, route: string, init: { query?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
  const q = init.query ? `?${new URLSearchParams(init.query)}` : '';
  const headers: Record<string, string> = { 'X-Cloud-Token': link.token };
  if (link.access) headers['X-Cloud-Access'] = link.access;
  let res: Response;
  try {
    res = await fetch(`/api/gdrive/${route}${q}`, { method: 'POST', headers, body: init.body, cache: 'no-store' });
  } catch {
    throw new CloudError('offline', 'No internet connection. The app will try again.');
  }
  const access = res.headers.get('X-Cloud-Access');
  if (access) {
    link.access = access;
    await putMeta(LINK_KEY, link).catch(() => {});
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    throw new CloudError(body.error ?? 'failed', body.message ?? `Google Drive didn't answer (${res.status}).`);
  }
  return res;
}

function googleDrive(link: CloudLink): CloudProvider {
  return {
    id: 'gdrive',
    label: 'Google Drive',
    list: async () => ((await (await call(link, 'list')).json()) as { files: RemoteFile[] }).files ?? [],
    get: async (id) => new Uint8Array(await (await call(link, 'get', { query: { id } })).arrayBuffer()),
    put: async (name, data, props, id) =>
      (await (
        await call(link, 'put', { query: { name, props: JSON.stringify(props), ...(id ? { id } : {}) }, body: typeof data === 'string' ? data : new Blob([data as Uint8Array<ArrayBuffer>]) })
      ).json()) as RemoteFile,
  };
}

// ---------------------------------------------------------------------------
// Linking

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** "Link Google Drive": opens Google's sign-in. Call it straight from a tap. */
export async function linkGoogleDrive(): Promise<void> {
  const pending: Pending = { provider: 'gdrive', link: randomCode(), at: Date.now() };
  await putMeta(PENDING_KEY, pending);
  changed();
  const url = `/api/gdrive/start?link=${encodeURIComponent(pending.link)}`;
  // A new window keeps the app open (on iPhone, a sheet over it). If that is blocked, go there here;
  // the app picks the sign-in up when it is opened again.
  const w = window.open(url, '_blank');
  if (!w) location.assign(url);
  waitForLink();
}

export async function cancelLink(): Promise<void> {
  await deleteMeta(PENDING_KEY);
  changed();
}

let polling: ReturnType<typeof setTimeout> | null = null;
/** Asks the server for the finished sign-in every few seconds, until it comes or the wait runs out. */
function waitForLink(delay = 2000): void {
  if (polling) clearTimeout(polling);
  polling = setTimeout(async () => {
    polling = null;
    const again = await claimLink().catch(() => true);
    if (again) waitForLink(document.visibilityState === 'visible' ? 2000 : 5000);
  }, delay);
}

/** Checks once for a finished sign-in. True while still waiting. */
async function claimLink(): Promise<boolean> {
  const pending = await getMeta<Pending>(PENDING_KEY).catch(() => undefined);
  if (!pending) return false;
  if (Date.now() - pending.at > LINK_WAIT_MS) {
    await deleteMeta(PENDING_KEY);
    changed();
    return false;
  }
  const res = await fetch('/api/gdrive/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link: pending.link }), cache: 'no-store' });
  if (!res.ok) return true;
  const body = (await res.json()) as { waiting?: boolean; token?: string; email?: string; error?: string };
  if (body.waiting) return true;
  await deleteMeta(PENDING_KEY);
  if (body.token) {
    const link: CloudLink = { provider: 'gdrive', token: body.token, email: body.email, linkedAt: Date.now() };
    await putMeta(LINK_KEY, link);
    // A new link starts fresh: everything is compared with what is in the cloud.
    await putMeta(STATE_KEY, { games: {} } satisfies SyncState);
    changed();
    toast(body.email ? `Google Drive linked (${body.email}). Syncing saves…` : 'Google Drive linked. Syncing saves…');
    void syncNow({ pull: true, report: true });
  } else {
    changed();
    toast(body.error === 'no-drive' ? 'Not linked: RPG Player needs the Google Drive permission to keep your saves.' : 'Google Drive was not linked.', { error: body.error !== 'cancelled' });
  }
  return false;
}

/** "Turn off": stops syncing and signs the app out of Google. Saves already in Drive stay there. */
export async function unlinkCloud(): Promise<void> {
  const link = await getMeta<CloudLink>(LINK_KEY).catch(() => undefined);
  await deleteMeta(LINK_KEY);
  await deleteMeta(STATE_KEY);
  changed();
  if (link) await call(link, 'unlink').catch(() => {});
}

// ---------------------------------------------------------------------------
// Syncing

/** The game being played, if any: its saves aren't changed under it. */
function playingId(): string | null {
  return /^\/play\/([\w-]+)$/.exec(currentPath())?.[1] ?? null;
}

let running: Promise<void> | null = null;
let again: { pull: boolean; report: boolean } | null = null;

/**
 * Brings the cloud and this device up to date. Without `pull`, it only goes
 * online when this device has new saves or settings. `report` shows a message
 * when done (from "Sync now"). `game` also pulls that game's saves even while
 * it is open (just before it starts).
 */
export async function syncNow(opts: { pull?: boolean; report?: boolean; game?: string } = {}): Promise<void> {
  if (running) {
    if (opts.game) {
      // A game is starting: let the run under way finish, then get this game's saves.
      await running.catch(() => {});
      return syncNow(opts);
    }
    again = { pull: !!opts.pull || !!again?.pull, report: !!opts.report || !!again?.report };
    return running;
  }
  running = (async () => {
    try {
      if (navigator.locks?.request) {
        await navigator.locks.request('rpg-player-cloud-sync', () => syncOnce(opts));
      } else {
        await syncOnce(opts);
      }
    } finally {
      running = null;
    }
  })();
  await running;
  if (again) {
    const next = again;
    again = null;
    await syncNow(next);
  }
}

async function syncOnce(opts: { pull?: boolean; report?: boolean; game?: string }): Promise<void> {
  const link = await getMeta<CloudLink>(LINK_KEY).catch(() => undefined);
  if (!link || link.signedOut) return;
  const state = await readState();
  const games = await listGames();
  const playing = opts.game ? null : playingId();

  // Saves and settings as they are here, to see whether anything changed.
  const local = new Map<string, { game: GameRecord; fp: string }>();
  for (const g of games) local.set(await cloudSavesName(g), { game: g, fp: await savesFingerprint(g.id) });
  const settings = await settingsSnapshot();
  const due = Date.now() - (state.lastPullAt ?? 0) >= PULL_EVERY_MS;
  const localChanged = [...local].some(([name, l]) => l.fp !== '' && l.fp !== state.games[name]?.local) || (settings.fp !== '' && settings.fp !== state.settings?.local);
  if (!opts.pull && !due && !localChanged && !opts.game) return;

  const drive = googleDrive(link);
  let pulled = 0;
  let pushed = 0;
  try {
    const files = new Map((await drive.list()).map((f) => [f.name, f]));
    for (const [name, l] of local) {
      if (opts.game && l.game.id !== opts.game) continue;
      const st = (state.games[name] ??= {});
      const remote = files.get(name);
      const remoteFp = remote?.appProperties?.fp ?? '';
      let fp = l.fp;
      if (remote && remoteFp !== (st.remote ?? '')) {
        // Changed in the cloud since this device last looked (or never looked).
        if (remoteFp !== fp) {
          if (l.game.id === playing) continue; // after the game is closed
          const data = await drive.get(remote.id);
          if (cloudFileTooBig(data)) throw new CloudError('too-big', `The saves for ${l.game.title} in the cloud are too big.`);
          const changes = mergeChanges(await getSaves(l.game.id), readCloudSaves(data, l.game));
          if (changes.length) {
            await applySaveChanges(l.game.id, changes);
            pulled++;
          }
          fp = await savesFingerprint(l.game.id);
          // This device had saves the cloud didn't: send the merged set back.
          if (fp !== remoteFp && fp !== '') {
            await drive.put(name, await makeCloudSaves(l.game, await getSaves(l.game.id)), { fp }, remote.id);
            pushed++;
          }
        }
        state.games[name] = { local: fp, remote: fp === '' ? remoteFp : fp };
      } else if (fp !== '' && fp !== (st.local ?? '')) {
        // New saves here.
        if (fp !== remoteFp) {
          await drive.put(name, await makeCloudSaves(l.game, await getSaves(l.game.id)), { fp }, remote?.id);
          pushed++;
        }
        state.games[name] = { local: fp, remote: fp };
      }
      await putMeta(STATE_KEY, state);
    }
    // Forget games no longer on this device (their saves stay in the cloud).
    for (const name of Object.keys(state.games)) if (!local.has(name)) delete state.games[name];

    if (!opts.game) {
      const remote = files.get(CLOUD_SETTINGS_NAME);
      const remoteFp = remote?.appProperties?.fp ?? '';
      const st = (state.settings ??= {});
      const localNew = settings.fp !== '' && settings.fp !== st.local;
      if (remote && remoteFp !== st.remote && remoteFp !== settings.fp && (!localNew || st.local === undefined)) {
        // Changed in the cloud, not here (or first link on this device): use the cloud's.
        const text = new TextDecoder().decode(await drive.get(remote.id));
        if (await applySettingsBackup(text)) pulled++;
        state.settings = { local: (await settingsSnapshot()).fp, remote: remoteFp };
      } else if (localNew && settings.fp !== remoteFp) {
        await drive.put(CLOUD_SETTINGS_NAME, settings.text, { fp: settings.fp }, remote?.id);
        state.settings = { local: settings.fp, remote: settings.fp };
        pushed++;
      } else if (remote || settings.fp) {
        state.settings = { local: settings.fp, remote: remoteFp };
      }
      state.lastPullAt = Date.now();
    }
    state.lastAt = Date.now();
    delete state.error;
    await putMeta(STATE_KEY, state);
    changed();
    if (opts.report) toast(pulled || pushed ? 'Saves synced with Google Drive.' : 'Saves are up to date.');
  } catch (e) {
    const err = e instanceof CloudError ? e : new CloudError('failed', (e as Error)?.message ?? String(e));
    if (err.code === 'signed-out') {
      link.signedOut = true;
      await putMeta(LINK_KEY, link);
    }
    // Being offline is normal on a phone; it isn't shown as a problem.
    if (err.code !== 'offline') state.error = err.message;
    await putMeta(STATE_KEY, state);
    changed();
    if (opts.report) toast(`Couldn't sync: ${err.message}`, { error: true });
  }
}

let timer: ReturnType<typeof setTimeout> | null = null;
/** Syncs after a short pause, so several triggers make one run. */
export function cloudSyncSoon(delay = 3000, pull = false): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void syncNow({ pull }).catch((e) => console.warn('Cloud sync failed', e));
  }, delay);
}

/**
 * Just before a game starts: its newest saves from the cloud, waiting a few
 * seconds at most (the game starts anyway when offline or slow).
 */
export async function pullBeforePlay(gameId: string): Promise<void> {
  const link = await getMeta<CloudLink>(LINK_KEY).catch(() => undefined);
  if (!link || link.signedOut) return;
  await Promise.race([syncNow({ game: gameId }).catch(() => {}), new Promise((r) => setTimeout(r, 6000))]);
}

/** Starts syncing in the background, if Google Drive is linked; and picks up a sign-in that was under way. */
export function startCloudSync(): void {
  void getMeta<Pending>(PENDING_KEY)
    .then((p) => p && waitForLink(500))
    .catch(() => {});
  cloudSyncSoon(4000, true);
  setInterval(() => cloudSyncSoon(0), CHECK_EVERY_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') cloudSyncSoon(0);
    else {
      cloudSyncSoon(1000, true);
      void getMeta<Pending>(PENDING_KEY)
        .then((p) => p && waitForLink(0))
        .catch(() => {});
    }
  });
  window.addEventListener('hashchange', () => {
    if (!playingId()) cloudSyncSoon(1000, true);
  });
}
