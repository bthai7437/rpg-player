/**
 * What two linked devices do: compare games, copy games, merge saves, copy
 * settings. Either device can start a sync; it then asks the other one for
 * what it needs (see peer.ts for how requests travel).
 */
import { applySaveChanges, deleteMeta, getGame, getMeta, getSaves, listGames, putMeta, replaceSaves, type SaveChange } from '../../shared/db';
import type { Engine, GameRecord } from '../../shared/types';
import { APP_SETTING_KEYS, type SettingsBackup } from '../auto-backup';
import { deleteGame, importGame } from '../importer';
import { applySettingsBackup } from '../restore-all';
import { makeGameBackup } from '../game-backup';
import { safeFileTitle } from '../saves';
import { gameFingerprint } from './fingerprint';
import { checkWire, fromWire, mergeSaves, toWire, type WireSave } from './merge';
import type { Link } from './peer';

/** One game, as the other device sees it. */
export interface GameInfo {
  id: string;
  title: string;
  engine: Engine;
  mzGameId?: number;
  sizeBytes: number;
  fp?: string;
}

/** Progress, shown on the device doing the work. */
export type Status = (text: string, fraction?: number | null) => void;

const info = (g: GameRecord): GameInfo => ({ id: g.id, title: g.title, engine: g.engine, mzGameId: g.mzGameId, sizeBytes: g.sizeBytes, fp: g.fingerprint });

/** Title as compared between devices. */
const titleKey = (g: Pick<GameInfo, 'title' | 'engine'>) => `${g.engine}|${g.title.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()}`;

// ---------------------------------------------------------------------------
// Saves before sync: the copy kept before a sync changes a game's saves

export const BEFORE_SYNC_PREFIX = 'saves-before-sync:';

interface BeforeSync {
  at: number;
  saves: WireSave[];
}

async function keepBeforeSync(gameId: string): Promise<void> {
  const rows = await getSaves(gameId);
  if (rows.length === 0) return;
  const saves = await Promise.all(rows.map(toWire));
  await putMeta(BEFORE_SYNC_PREFIX + gameId, { at: Date.now(), saves } satisfies BeforeSync);
}

/** When the saves kept before the last sync were taken, if there are any. */
export async function beforeSyncTime(gameId: string): Promise<number | null> {
  const b = await getMeta<BeforeSync>(BEFORE_SYNC_PREFIX + gameId).catch(() => undefined);
  return b?.at ?? null;
}

/**
 * Puts back the saves from before the last sync. The saves they replace are
 * kept in their place, so doing it again swaps back.
 */
export async function restoreBeforeSync(gameId: string): Promise<number> {
  const b = await getMeta<BeforeSync>(BEFORE_SYNC_PREFIX + gameId);
  if (!b) return 0;
  const now = await Promise.all((await getSaves(gameId)).map(toWire));
  const rows = checkWire(b.saves).map((w) => ({ area: w.a, key: w.k, value: fromWire(w) }));
  await replaceSaves(gameId, rows);
  if (now.length) await putMeta(BEFORE_SYNC_PREFIX + gameId, { at: Date.now(), saves: now } satisfies BeforeSync);
  else await deleteMeta(BEFORE_SYNC_PREFIX + gameId);
  return rows.length;
}

/** Writes saves from the other device, after keeping a copy of the ones here. */
async function applyWire(gameId: string, list: WireSave[]): Promise<number> {
  if (list.length === 0) return 0;
  await keepBeforeSync(gameId);
  const changes: SaveChange[] = list.map((w) => ({ area: w.a, key: w.k, entry: { v: fromWire(w), t: w.t } }));
  await applySaveChanges(gameId, changes);
  return changes.length;
}

// ---------------------------------------------------------------------------
// Settings

async function settingsText(): Promise<string> {
  const settings: SettingsBackup['settings'] = {};
  for (const k of APP_SETTING_KEYS) {
    const v = await getMeta<unknown>(k).catch(() => undefined);
    if (v !== undefined) settings[k] = v;
  }
  return JSON.stringify({ format: 'rpg-player-settings', version: 1, settings } satisfies SettingsBackup);
}

// ---------------------------------------------------------------------------
// Receiving a game

let writerSeq = 0;

/** Writes the incoming file through write-worker.ts; returns the stored File. */
function fileWriter() {
  const worker = new Worker(new URL('./write-worker.ts', import.meta.url), { type: 'module', name: 'link-write' });
  const name = `game-${Date.now().toString(36)}-${++writerSeq}.zip`;
  let failure: Error | null = null;
  let closed: ((size: number) => void) | null = null;
  worker.onmessage = (e) => {
    const m = e.data as { type: string; message?: string; size?: number };
    if (m.type === 'error') failure = new Error(m.message);
    if (m.type === 'closed') closed?.(m.size ?? 0);
    if (m.type === 'error') closed?.(-1);
  };
  worker.postMessage({ type: 'open', name });
  return {
    write(chunk: ArrayBuffer) {
      worker.postMessage({ type: 'write', data: chunk }, [chunk]);
    },
    get failure() {
      return failure;
    },
    async finish(): Promise<File> {
      const size = await new Promise<number>((resolve) => {
        closed = resolve;
        worker.postMessage({ type: 'close' });
      });
      worker.terminate();
      if (failure || size < 0) throw failure ?? new Error('The game could not be stored.');
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('link-in');
      return (await dir.getFileHandle(name)).getFile();
    },
    async remove(): Promise<void> {
      worker.terminate();
      try {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('link-in');
        await dir.removeEntry(name);
      } catch {
        // gone already
      }
    },
  };
}

/** Removes copies left over from games that stopped arriving halfway. */
export async function sweepIncoming(): Promise<void> {
  try {
    await (await navigator.storage.getDirectory()).removeEntry('link-in', { recursive: true });
  } catch {
    // nothing there, or in use
  }
}

export interface Received {
  game: GameRecord;
  notes: string[];
}

/**
 * Copies a game from the other device: it arrives, is added as with Add game,
 * then its fingerprint is checked against the original's. A copy that doesn't
 * match is removed and sent again, once.
 */
export async function receiveGame(link: Link, remote: GameInfo, status: Status): Promise<Received> {
  status(`Checking "${remote.title}" on the ${link.otherName}…`, null);
  const fp = await link.request<string>('game-fp', { id: remote.id });
  for (let attempt = 1; ; attempt++) {
    const writer = fileWriter();
    try {
      let got = 0;
      const total = Math.max(1, remote.sizeBytes);
      const arriving = link.expectFile((chunk) => {
        got += chunk.byteLength;
        writer.write(chunk);
        status(`Copying "${remote.title}"…`, Math.min(1, got / total));
      });
      const sent = link.request('send-game', { id: remote.id });
      await Promise.all([arriving, sent]);
      const file = await writer.finish();
      const named = new File([file], `${safeFileTitle(remote.title)}.zip`, { type: 'application/zip' });
      status(`Adding "${remote.title}"…`, null);
      const outcome = await importGame(named, (p) => {
        if (p.phase === 'copying' && p.total > 0) status(`Adding "${remote.title}"…`, p.done / p.total);
      }).done;
      status(`Checking the copy of "${remote.title}"…`, null);
      const mine = await gameFingerprint(outcome.game.id);
      if (mine === fp) return { game: (await getGame(outcome.game.id)) ?? outcome.game, notes: outcome.result.warnings };
      await deleteGame(outcome.game.id);
      if (attempt >= 2) throw new Error(`The copy of "${remote.title}" didn't match the original, so it was removed. Try again.`);
    } finally {
      await writer.remove();
    }
  }
}

// ---------------------------------------------------------------------------
// What each device answers

/**
 * Lets the other device ask this one for things. `status` shows progress on
 * this device while the other one drives.
 */
export function serveLink(link: Link, status: Status): void {
  link.handle('inventory', async () => (await listGames()).map(info));
  link.handle('game-fp', async ({ id }: { id: string }) => {
    const g = await getGame(id);
    if (!g) throw new Error('That game is no longer on this device.');
    let done = 0;
    return gameFingerprint(id, (n) => {
      done += n;
      status(`Checking "${g.title}"…`, Math.min(1, done / Math.max(1, g.sizeBytes)));
    });
  });
  link.handle('send-game', async ({ id }: { id: string }) => {
    const g = await getGame(id);
    if (!g) throw new Error('That game is no longer on this device.');
    status(`Getting "${g.title}" ready…`, null);
    const file = await makeGameBackup(g, { onProgress: (p) => status(`Getting "${g.title}" ready…`, p.total ? p.done / p.total : null) });
    await link.sendFile(file, (n) => status(`Sending "${g.title}" to the ${link.otherName}…`, n / Math.max(1, file.size)));
    return { size: file.size };
  });
  link.handle('pull-game', async (remote: GameInfo) => {
    const r = await receiveGame(link, remote, status);
    return { id: r.game.id, notes: r.notes };
  });
  link.handle('saves', async ({ id }: { id: string }) => Promise.all((await getSaves(id)).map(toWire)));
  link.handle('apply-saves', async ({ id, saves }: { id: string; saves: unknown }) => {
    if (!(await getGame(id))) throw new Error('That game is no longer on this device.');
    return applyWire(id, checkWire(saves));
  });
  link.handle('settings', () => settingsText());
  link.handle('apply-settings', async ({ text }: { text: string }) => {
    if (typeof text !== 'string' || !(await applySettingsBackup(text))) throw new Error('The settings from the other device are damaged.');
    return true;
  });
}

// ---------------------------------------------------------------------------
// Comparing the two devices

export interface Plan {
  /** The same game on both (same fingerprint): their saves can be merged. */
  both: Array<{ local: GameInfo; remote: GameInfo }>;
  /** Same title, but the files differ (another version, or a mod). */
  differ: Array<{ local: GameInfo; remote: GameInfo }>;
  /** Only on this device. */
  onlyHere: GameInfo[];
  /** Only on the other device. */
  onlyThere: GameInfo[];
}

/** Compares the games on both devices, working out fingerprints where titles match. */
export async function makePlan(link: Link, status: Status): Promise<Plan> {
  status('Comparing games…', null);
  const here = (await listGames()).map(info);
  const there = await link.request<GameInfo[]>('inventory');
  const plan: Plan = { both: [], differ: [], onlyHere: [], onlyThere: [] };
  const used = new Set<string>();

  const fpHere = async (g: GameInfo) => {
    if (!g.fp) {
      let done = 0;
      g.fp = await gameFingerprint(g.id, (n) => {
        done += n;
        status(`Checking "${g.title}"…`, Math.min(1, done / Math.max(1, g.sizeBytes)));
      });
    }
    return g.fp;
  };
  const fpThere = async (g: GameInfo) => {
    if (!g.fp) {
      status(`Checking "${g.title}" on the ${link.otherName}…`, null);
      g.fp = await link.request<string>('game-fp', { id: g.id });
    }
    return g.fp;
  };

  // Fingerprints already known on both sides match straight away.
  const byFp = new Map<string, GameInfo>();
  for (const r of there) if (r.fp) byFp.set(r.fp, r);
  const matched = new Set<string>();
  for (const l of here) {
    const r = l.fp ? byFp.get(l.fp) : undefined;
    if (r && !used.has(r.id)) {
      plan.both.push({ local: l, remote: r });
      used.add(r.id);
      matched.add(l.id);
    }
  }
  // Then games with the same title: compare their fingerprints.
  for (const l of here) {
    if (matched.has(l.id)) continue;
    const candidates = there.filter((r) => !used.has(r.id) && titleKey(r) === titleKey(l));
    if (candidates.length === 0) {
      plan.onlyHere.push(l);
      continue;
    }
    const fp = await fpHere(l);
    let found: GameInfo | undefined;
    for (const r of candidates) {
      if ((await fpThere(r)) === fp) {
        found = r;
        break;
      }
    }
    if (found) plan.both.push({ local: l, remote: found });
    else plan.differ.push({ local: l, remote: candidates[0] });
    used.add((found ?? candidates[0]).id);
  }
  plan.onlyThere = there.filter((r) => !used.has(r.id));
  return plan;
}

// ---------------------------------------------------------------------------
// A sync, started on this device

export interface Choices {
  saves: boolean;
  /** Copy this device's settings to the other one. */
  settings: boolean;
  /** Games to copy from the other device. */
  copyHere: GameInfo[];
  /** Games to copy to the other device. */
  copyThere: GameInfo[];
  /** Games whose files differ, whose saves should be merged anyway. */
  mixAnyway: Array<{ local: GameInfo; remote: GameInfo }>;
}

export interface Summary {
  lines: string[];
  notes: string[];
}

async function mergePair(link: Link, local: GameInfo, remote: GameInfo): Promise<{ here: number; there: number; replaced: number }> {
  const [mine, theirs] = await Promise.all([Promise.all((await getSaves(local.id)).map(toWire)), link.request<unknown>('saves', { id: remote.id })]);
  const m = mergeSaves(mine, checkWire(theirs), local.engine, local.mzGameId);
  const here = await applyWire(local.id, m.toLocal);
  const there = m.toRemote.length ? await link.request<number>('apply-saves', { id: remote.id, saves: m.toRemote }) : 0;
  return { here, there, replaced: m.replaced };
}

export async function runSync(link: Link, plan: Plan, c: Choices, status: Status): Promise<Summary> {
  const s: Summary = { lines: [], notes: [] };
  const other = link.otherName;
  if (c.settings) {
    status('Copying settings…', null);
    await link.request('apply-settings', { text: await settingsText() });
    s.lines.push(`Settings copied to the ${other}.`);
  }
  const pairs = [...plan.both];
  let copied = 0;
  for (const g of c.copyHere) {
    const r = await receiveGame(link, g, status);
    s.notes.push(...r.notes.map((n) => `${r.game.title}: ${n}`));
    pairs.push({ local: info(r.game), remote: g });
    copied++;
  }
  if (copied) s.lines.push(`${copied} game${copied === 1 ? '' : 's'} copied to this device.`);
  let sent = 0;
  for (const g of c.copyThere) {
    const r = await link.request<{ id: string; notes: string[] }>('pull-game', g);
    pairs.push({ local: g, remote: { ...g, id: r.id } });
    sent++;
  }
  if (sent) s.lines.push(`${sent} game${sent === 1 ? '' : 's'} copied to the ${other}.`);

  if (c.saves) {
    let here = 0;
    let there = 0;
    let replaced = 0;
    const all = [...pairs, ...c.mixAnyway];
    for (const [i, p] of all.entries()) {
      status(`Syncing saves: ${p.local.title}`, i / Math.max(1, all.length));
      const r = await mergePair(link, p.local, p.remote);
      here += r.here;
      there += r.there;
      replaced += r.replaced;
    }
    if (here === 0 && there === 0) s.lines.push('Saves were already the same on both devices.');
    else {
      s.lines.push(`Saves: ${here} updated here, ${there} on the ${other}.`);
      if (replaced) s.lines.push(`${replaced} older save${replaced === 1 ? ' was' : 's were'} replaced by newer one${replaced === 1 ? '' : 's'}. To get an older one back, open the game's menu and tap "Saves before sync".`);
    }
  }
  return s;
}
