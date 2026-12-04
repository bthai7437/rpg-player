/**
 * A game's fingerprint: a short code worked out from all its stored files. Two
 * copies of a game have the same fingerprint only if every file is the same,
 * so it tells whether a copy arrived whole and whether two devices have the
 * same version of a game.
 *
 * Files are read in pieces, so even a huge archive never has to fit in memory.
 * The result is kept in the game's record (games don't change once added).
 */
import { getGame, getManifest, putGame } from '../../shared/db';
import { GameFileReader } from '../../shared/opfs';
import type { GameManifest } from '../../shared/types';

const PIECE = 8 * 1024 * 1024;
const enc = new TextEncoder();

function hex(bytes: ArrayBuffer, n = 32): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, n);
}

/** The fingerprint of a set of files. `read(i)` gives the file at manifest position i. */
export async function fingerprintFiles(manifest: Pick<GameManifest, 'paths'>, read: (i: number) => Promise<Blob>, onBytes?: (n: number) => void): Promise<string> {
  // By path, so the order files were added in doesn't matter.
  const order = manifest.paths.map((p, i) => ({ p: p.normalize('NFC'), i })).sort((a, b) => (a.p < b.p ? -1 : a.p > b.p ? 1 : 0));
  const lines: string[] = [];
  for (const { p, i } of order) {
    const file = await read(i);
    const pieces: string[] = [];
    let at = 0;
    do {
      const bytes = await file.slice(at, Math.min(file.size, at + PIECE)).arrayBuffer();
      pieces.push(hex(await crypto.subtle.digest('SHA-256', bytes), 64));
      onBytes?.(bytes.byteLength);
      at += PIECE;
    } while (at < file.size);
    lines.push(`${p}\u0000${file.size}\u0000${pieces.join(',')}`);
  }
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(lines.join('\n'))));
}

/** A game's fingerprint, worked out once and then kept. */
export async function gameFingerprint(gameId: string, onBytes?: (n: number) => void): Promise<string> {
  const rec = await getGame(gameId);
  if (!rec) throw new Error('That game is no longer in the app.');
  if (rec.fingerprint) return rec.fingerprint;
  const manifest = await getManifest(gameId);
  if (!manifest) throw new Error("This game's file list is missing.");
  const reader = new GameFileReader(gameId);
  const fp = await fingerprintFiles(manifest, (i) => reader.read(i), onBytes);
  const fresh = await getGame(gameId);
  if (fresh) {
    fresh.fingerprint = fp;
    await putGame(fresh);
  }
  return fp;
}
