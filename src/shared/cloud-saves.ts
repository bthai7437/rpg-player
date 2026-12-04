/**
 * The file a game's saves are kept in, in the cloud (see app/cloud-sync.ts),
 * and merging it with the saves on this device.
 *
 * One file per game, gzipped JSON, holding every saved value with the time it
 * was last changed. Merging goes value by value (save slot by save slot): the
 * newer one wins, so saving in slot 1 on a phone and slot 2 on a computer
 * keeps both. Nothing is deleted by a merge.
 */
import { gunzipSync, gzipSync, strFromU8, strToU8 } from 'fflate';
import type { SaveChange, SaveRow } from './db';
import type { GameRecord, SaveArea } from './types';

export const CLOUD_SAVES_FORMAT = 'rpg-player-cloud-saves';

export interface CloudEntry {
  a: SaveArea;
  k: string;
  /** Last change time (ms since 1970). */
  t: number;
  /** The value: text (s), bytes in base64 (b), or anything else as JSON (j). */
  s?: string;
  b?: string;
  j?: unknown;
}

export interface CloudSavesDoc {
  format: typeof CLOUD_SAVES_FORMAT;
  version: 1;
  game: { title: string; engine: string; mzGameId?: number };
  entries: CloudEntry[];
}

const AREAS: readonly SaveArea[] = ['ls', 'lf', 'fs'];
/** Biggest file accepted when unpacked. Real ones are well under a megabyte. */
const MAX_UNPACKED = 64 * 1024 * 1024;

/** Which game a cloud file is for, the same on every device: engine, MZ game id and title. */
export function cloudGameKey(g: Pick<GameRecord, 'engine' | 'title' | 'mzGameId'>): string {
  const title = g.title.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
  return `${g.engine}|${g.mzGameId ?? ''}|${title}`;
}

/** The cloud file name for a game: a hash of its key, so any title is safe. */
export async function cloudSavesName(g: Pick<GameRecord, 'engine' | 'title' | 'mzGameId'>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', strToU8(cloudGameKey(g))));
  return `saves-${Array.from(hash.subarray(0, 12), (b) => b.toString(16).padStart(2, '0')).join('')}.json.gz`;
}

export const CLOUD_SETTINGS_NAME = 'settings.json';

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function encodeValue(v: unknown): Promise<Pick<CloudEntry, 's' | 'b' | 'j'>> {
  if (typeof v === 'string') return { s: v };
  if (v instanceof ArrayBuffer) return { b: toBase64(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { b: toBase64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (typeof Blob !== 'undefined' && v instanceof Blob) return { b: toBase64(new Uint8Array(await v.arrayBuffer())) };
  return { j: v ?? null };
}

/** A value as the database keeps it. Bytes come back as an ArrayBuffer, as a restored backup does. */
function decodeValue(e: CloudEntry): unknown {
  if (typeof e.s === 'string') return e.s;
  if (typeof e.b === 'string') return fromBase64(e.b).buffer;
  return e.j;
}

/** This device's saves for a game, as a cloud file. */
export async function makeCloudSaves(g: GameRecord, rows: readonly SaveRow[]): Promise<Uint8Array> {
  const doc: CloudSavesDoc = {
    format: CLOUD_SAVES_FORMAT,
    version: 1,
    game: { title: g.title, engine: g.engine, mzGameId: g.mzGameId },
    entries: [],
  };
  for (const r of rows) doc.entries.push({ a: r.area, k: r.key, t: Number(r.entry?.t) || 0, ...(await encodeValue(r.entry?.v)) });
  return gzipSync(strToU8(JSON.stringify(doc)), { level: 6 });
}

export class CloudFileError extends Error {}

/** Reads a cloud file, checking every entry. Throws CloudFileError when it is damaged or for another game. */
export function readCloudSaves(data: Uint8Array, g: GameRecord): CloudEntry[] {
  let doc: CloudSavesDoc;
  try {
    // The gzip trailer says how big it unpacks to: a small file that unpacks to gigabytes is refused first.
    if (cloudFileTooBig(data)) throw new Error('too big');
    const raw = gunzipSync(data);
    if (raw.length > MAX_UNPACKED) throw new Error('too big');
    doc = JSON.parse(strFromU8(raw)) as CloudSavesDoc;
  } catch {
    throw new CloudFileError('The saves in the cloud are damaged.');
  }
  if (!doc || doc.format !== CLOUD_SAVES_FORMAT || !Array.isArray(doc.entries)) throw new CloudFileError('The saves in the cloud are damaged.');
  if (doc.game?.engine !== g.engine) throw new CloudFileError('The saves in the cloud are for another game.');
  const out: CloudEntry[] = [];
  for (const e of doc.entries) {
    if (!e || !AREAS.includes(e.a) || typeof e.k !== 'string' || e.k.length > 1000 || typeof e.t !== 'number') {
      throw new CloudFileError('The saves in the cloud are damaged.');
    }
    if (e.b !== undefined && (typeof e.b !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(e.b))) throw new CloudFileError('The saves in the cloud are damaged.');
    out.push(e);
  }
  return out;
}

/** The size a gzip file says it unpacks to (its last 4 bytes; modulo 4 GB). */
export function gzipSize(data: Uint8Array): number {
  if (data.length < 18) return 0;
  const n = data.length;
  return (data[n - 4] | (data[n - 3] << 8) | (data[n - 2] << 16) | (data[n - 1] << 24)) >>> 0;
}

/** True when a gzip file says it unpacks to more than is accepted. */
export function cloudFileTooBig(data: Uint8Array): boolean {
  return gzipSize(data) > MAX_UNPACKED;
}

/**
 * The changes that bring this device's saves up to date with the cloud's:
 * each value the cloud has that is missing here, or newer there.
 */
export function mergeChanges(local: readonly SaveRow[], remote: readonly CloudEntry[]): SaveChange[] {
  const here = new Map<string, number>();
  for (const r of local) here.set(`${r.area}\u0000${r.key}`, Number(r.entry?.t) || 0);
  const changes: SaveChange[] = [];
  for (const e of remote) {
    const t = here.get(`${e.a}\u0000${e.k}`);
    if (t !== undefined && t >= e.t) continue;
    changes.push({ area: e.a, key: e.k, entry: { v: decodeValue(e), t: e.t } });
  }
  return changes;
}
