/**
 * Merging two devices' saves for one game.
 *
 * Save slot by save slot (each saved value): a slot only one device has is
 * copied to the other; when both have it and it differs, the newer one is kept
 * on both. The older one isn't lost: before a sync changes a device's saves,
 * it keeps a copy of them (see sync.ts, "Saves before sync").
 *
 * MV and MZ also keep a list of the save slots (the "global" save), which the
 * Load screen reads. Taking one device's list whole would hide slots saved only
 * on the other, so the two lists are merged slot by slot too.
 */
import { compressToBase64, decompressFromBase64 } from 'lz-string';
import { strFromU8, strToU8, unzlibSync, zlibSync } from 'fflate';
import type { SaveRow } from '../../shared/db';
import type { Engine, SaveArea } from '../../shared/types';

/** One saved value as sent between devices. */
export interface WireSave {
  a: SaveArea;
  k: string;
  /** Last change time (ms since 1970). */
  t: number;
  /** The value: text (s), bytes in base64 (b), or anything else as JSON (j). */
  s?: string;
  b?: string;
  j?: unknown;
}

const AREAS: readonly SaveArea[] = ['ls', 'lf', 'fs'];

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function toWire(r: SaveRow): Promise<WireSave> {
  const v = r.entry?.v;
  const base = { a: r.area, k: r.key, t: Number(r.entry?.t) || 0 };
  if (typeof v === 'string') return { ...base, s: v };
  if (v instanceof ArrayBuffer) return { ...base, b: toBase64(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { ...base, b: toBase64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  if (typeof Blob !== 'undefined' && v instanceof Blob) return { ...base, b: toBase64(new Uint8Array(await v.arrayBuffer())) };
  return { ...base, j: v ?? null };
}

/** The value as the database keeps it. Bytes come back as an ArrayBuffer, as a restored backup does. */
export function fromWire(w: WireSave): unknown {
  if (typeof w.s === 'string') return w.s;
  if (typeof w.b === 'string') return fromBase64(w.b).buffer;
  return w.j;
}

/** Checks saves that came from the other device. Throws when one is malformed. */
export function checkWire(list: unknown): WireSave[] {
  if (!Array.isArray(list)) throw new Error('The saves from the other device are damaged.');
  for (const w of list as WireSave[]) {
    if (!w || !AREAS.includes(w.a) || typeof w.k !== 'string' || w.k.length > 1000 || typeof w.t !== 'number') {
      throw new Error('The saves from the other device are damaged.');
    }
    if (w.b !== undefined && (typeof w.b !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(w.b))) throw new Error('The saves from the other device are damaged.');
  }
  return list as WireSave[];
}

const same = (x: WireSave, y: WireSave) => x.s === y.s && x.b === y.b && JSON.stringify(x.j) === JSON.stringify(y.j);
const id = (w: Pick<WireSave, 'a' | 'k'>) => `${w.a}\u0000${w.k}`;

// ---------------------------------------------------------------------------
// The MV/MZ list of save slots

interface GlobalStyle {
  /** The list's key, and the key of save slot n, in one save area. */
  global: string;
  slot: (n: number) => string;
  decode(text: string): unknown;
  encode(json: unknown): string;
}

/** MV: LZString base64 of JSON. */
const mvCodec = {
  decode: (text: string) => JSON.parse(decompressFromBase64(text) ?? ''),
  encode: (json: unknown) => compressToBase64(JSON.stringify(json)),
};

/** MZ: zlib (pako) of the JSON, as a "binary string" (one character per byte). */
const mzCodec = {
  decode: (text: string) => {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
    return JSON.parse(strFromU8(unzlibSync(bytes)));
  },
  encode: (json: unknown) => {
    const bytes = zlibSync(strToU8(JSON.stringify(json)), { level: 1 });
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return s;
  },
};

function globalStyles(engine: Engine, mzGameId?: number): Array<GlobalStyle & { area: SaveArea }> {
  if (engine === 'mv') {
    return [
      { area: 'ls', global: 'RPG Global', slot: (n) => `RPG File${n}`, ...mvCodec },
      { area: 'fs', global: '/game/save/global.rpgsave', slot: (n) => `/game/save/file${n}.rpgsave`, ...mvCodec },
    ];
  }
  if (engine === 'mz') {
    const out: Array<GlobalStyle & { area: SaveArea }> = [
      { area: 'fs', global: '/game/save/global.rmmzsave', slot: (n) => `/game/save/file${n}.rmmzsave`, ...mzCodec },
    ];
    if (mzGameId !== undefined) out.push({ area: 'lf', global: `rmmzsave.${mzGameId}.global`, slot: (n) => `rmmzsave.${mzGameId}.file${n}`, ...mzCodec });
    return out;
  }
  return [];
}

/** A saved value as text (files written in PC mode may be kept as UTF-8 bytes). */
function wireText(w: WireSave): string | null {
  if (typeof w.s === 'string') return w.s;
  if (typeof w.b === 'string') return new TextDecoder().decode(fromBase64(w.b));
  return null;
}

/** `w` with new text, kept in the same form (text or bytes). */
function withText(w: WireSave, text: string, t: number): WireSave {
  if (typeof w.b === 'string') return { a: w.a, k: w.k, t, b: toBase64(new TextEncoder().encode(text)) };
  return { a: w.a, k: w.k, t, s: text };
}

/**
 * The merged list of save slots: for each slot, the entry from the device
 * whose save file for that slot was kept. Null when a list can't be read
 * (then the newer list is kept whole, as for any other save).
 */
export function mergeGlobal(style: GlobalStyle, local: WireSave, remote: WireSave, winner: (key: string) => 'local' | 'remote' | null): WireSave | null {
  const lt = wireText(local);
  const rt = wireText(remote);
  if (lt === null || rt === null) return null;
  let lj: unknown;
  let rj: unknown;
  try {
    lj = style.decode(lt);
    rj = style.decode(rt);
  } catch {
    return null;
  }
  if (!Array.isArray(lj) || !Array.isArray(rj)) return null;
  const merged: unknown[] = [];
  const newer = (a: unknown, b: unknown) => (Number((b as { timestamp?: number })?.timestamp) || 0) > (Number((a as { timestamp?: number })?.timestamp) || 0);
  for (let n = 0; n < Math.max(lj.length, rj.length); n++) {
    const a = lj[n] ?? null;
    const b = rj[n] ?? null;
    const w = winner(style.slot(n));
    if (w === 'local') merged[n] = a ?? b;
    else if (w === 'remote') merged[n] = b ?? a;
    else merged[n] = a && b ? (newer(a, b) ? b : a) : (a ?? b);
  }
  const base = local.t >= remote.t ? local : remote;
  return withText(base, style.encode(merged), Math.max(local.t, remote.t));
}

export interface MergeResult {
  /** Values to write on this device. */
  toLocal: WireSave[];
  /** Values to write on the other device. */
  toRemote: WireSave[];
  /** Slots both devices had, with different saves: the older one was replaced. */
  replaced: number;
}

/** What each device needs so both end up with the same saves. Nothing is deleted. */
export function mergeSaves(local: readonly WireSave[], remote: readonly WireSave[], engine: Engine, mzGameId?: number): MergeResult {
  const here = new Map(local.map((w) => [id(w), w]));
  const there = new Map(remote.map((w) => [id(w), w]));
  const out: MergeResult = { toLocal: [], toRemote: [], replaced: 0 };
  const won = new Map<string, 'local' | 'remote'>();
  const globals = new Map(globalStyles(engine, mzGameId).map((g) => [id({ a: g.area, k: g.global }), g]));

  for (const key of new Set([...here.keys(), ...there.keys()])) {
    const l = here.get(key);
    const r = there.get(key);
    if (l && r && same(l, r)) continue;
    if (l && r && globals.has(key)) continue; // below
    if (!r || (l && l.t >= r.t)) {
      won.set(key, 'local');
      out.toRemote.push(l!);
      if (r) out.replaced++;
    } else {
      won.set(key, 'remote');
      out.toLocal.push(r);
      if (l) out.replaced++;
    }
  }

  for (const [key, style] of globals) {
    const l = here.get(key);
    const r = there.get(key);
    if (!l || !r || same(l, r)) continue;
    const merged = mergeGlobal(style, l, r, (k) => won.get(id({ a: style.area, k })) ?? null);
    if (!merged) {
      if (l.t >= r.t) out.toRemote.push(l);
      else out.toLocal.push(r);
      continue;
    }
    if (!same(merged, l)) out.toLocal.push(merged);
    if (!same(merged, r)) out.toRemote.push(merged);
  }
  return out;
}
