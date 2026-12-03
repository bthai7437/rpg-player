/**
 * The library's cover pictures, made from each game's title screen.
 *
 * Covers are stored as plain bytes (JPEG data in an ArrayBuffer), never as a
 * Blob. Safari keeps a Blob read from IndexedDB as a link to a file on disk.
 * When a record holding that Blob is saved again (the library saves a game's
 * record each time it is played, to note the time), Safari deletes that file,
 * and while the saved Blob is still in memory, the next read of the record
 * gets a Blob that points at the deleted file. So the cover showed as a broken
 * image after leaving a game. Bytes are kept inside the record itself, so
 * saving it again is always safe.
 *
 * Older versions stored Blobs: upgradeCovers() turns those into bytes, and
 * rebuilds any whose picture is already gone.
 */
import type { SystemInfo } from '../import/protocol';
import { getManifest, putGame } from '../shared/db';
import { GameFileReader } from '../shared/opfs';
import { lookupKey } from '../shared/paths';
import type { GameManifest, GameRecord } from '../shared/types';

export interface Cover {
  /** JPEG data. */
  bytes: ArrayBuffer;
  /** "contain" when the cover is only the game's icon rather than a title screen. */
  fit: 'cover' | 'contain';
}

/** The first 16 bytes of every PNG. Encrypted MV/MZ images only scramble these. */
const PNG_HEAD = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);

async function findImage(reader: GameFileReader, index: Map<string, number>, base: string): Promise<Blob | null> {
  for (const ext of ['.png', '.rpgmvp', '.png_']) {
    const i = index.get(lookupKey(base + ext));
    if (i === undefined) continue;
    const blob = await reader.read(i);
    // Encrypted copies are a 16-byte marker, then the PNG with its header scrambled.
    return ext === '.png' ? blob : new Blob([PNG_HEAD, blob.slice(32)], { type: 'image/png' });
  }
  return null;
}

/** The title screen picture names from an MV/MZ game's data/System.json. */
async function readTitleNames(reader: GameFileReader, index: Map<string, number>): Promise<Pick<SystemInfo, 'title1Name' | 'title2Name'>> {
  const i = index.get(lookupKey('data/System.json'));
  if (i === undefined) return {};
  try {
    const s = JSON.parse((await (await reader.read(i)).text()).replace(/^﻿/, ''));
    return {
      title1Name: typeof s.title1Name === 'string' ? s.title1Name : undefined,
      title2Name: typeof s.title2Name === 'string' ? s.title2Name : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Makes a game's cover from its title screen, else its icon (MV and MZ games).
 * `system` holds the title picture names when the caller has them already;
 * without it they are read from the game's files.
 */
export async function makeCover(
  gameId: string,
  manifest: GameManifest,
  system?: Pick<SystemInfo, 'title1Name' | 'title2Name'>,
): Promise<Cover | undefined> {
  const index = new Map<string, number>();
  manifest.paths.forEach((p, i) => index.set(lookupKey(p), i));
  const reader = new GameFileReader(gameId);
  const names = system ?? (await readTitleNames(reader, index));

  if (names.title1Name) {
    try {
      const back = await findImage(reader, index, `img/titles1/${names.title1Name}`);
      if (back) {
        const front = names.title2Name ? await findImage(reader, index, `img/titles2/${names.title2Name}`) : null;
        return { bytes: await (await render([back, front], 480)).arrayBuffer(), fit: 'cover' };
      }
    } catch {
      // fall through to the icon
    }
  }
  try {
    const iconImg = await findImage(reader, index, 'icon/icon');
    if (iconImg) return { bytes: await (await render([iconImg], 256)).arrayBuffer(), fit: 'contain' };
  } catch {
    // no cover then
  }
  return undefined;
}

/** A picture address for a stored cover. The caller revokes it when done. */
export function coverUrl(cover: ArrayBuffer | Blob): string {
  return URL.createObjectURL(cover instanceof Blob ? cover : new Blob([cover], { type: 'image/jpeg' }));
}

/** Makes a game's cover again from its files. */
export async function rebuildCover(game: GameRecord): Promise<Cover | undefined> {
  const manifest = await getManifest(game.id);
  return manifest ? makeCover(game.id, manifest) : undefined;
}

export interface UpgradeCoverDeps {
  save(game: GameRecord): Promise<void>;
  rebuild(game: GameRecord): Promise<Cover | undefined>;
}

/**
 * Turns covers that older versions stored as Blobs into bytes, changing the
 * records in place and saving them. A cover whose picture Safari already lost
 * is made again from the game's files, or removed if that fails (the card then
 * shows the game's first letter). Returns how many records changed.
 */
export async function upgradeCovers(
  games: GameRecord[],
  deps: UpgradeCoverDeps = { save: putGame, rebuild: rebuildCover },
): Promise<number> {
  let changed = 0;
  for (const game of games) {
    if (!(game.cover instanceof Blob)) continue;
    const bytes = await readBytes(game.cover);
    if (bytes) {
      game.cover = bytes;
    } else {
      const fresh = await deps.rebuild(game).catch(() => undefined);
      if (fresh) {
        game.cover = fresh.bytes;
        game.coverFit = fresh.fit;
      } else {
        delete game.cover;
        delete game.coverFit;
      }
    }
    changed++;
    await deps.save(game).catch((e) => console.warn(`Could not save the cover of ${game.title}`, e));
  }
  return changed;
}

/** A Blob's data, or null when it can't be read (Safari lost its file) or is empty. */
async function readBytes(blob: Blob): Promise<ArrayBuffer | null> {
  try {
    const bytes = await blob.arrayBuffer();
    return bytes.byteLength > 0 ? bytes : null;
  } catch {
    return null;
  }
}

/** Most pixels a cover picture may have (title screens are under one megapixel; this is 4096 x 4096). */
export const COVER_MAX_PIXELS = 4096 * 4096;

/**
 * The size a PNG says it has, from its first bytes, or null when they aren't a
 * PNG's. Read before decoding: a file of a few kilobytes can claim a size that
 * takes gigabytes of memory to decode, which closes the app.
 */
export function pngSize(head: Uint8Array): { width: number; height: number } | null {
  const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (head.length < 24 || !SIG.every((b, i) => head[i] === b)) return null;
  const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
  return { width: v.getUint32(16), height: v.getUint32(20) };
}

/**
 * Whether a picture may be decoded for a cover: a PNG (title screens and icons
 * always are) of a sane size. Anything else is refused unread, since only a
 * PNG's size can be checked here before decoding: a huge JPEG or WebP named
 * ".png" would otherwise slip past the size limit.
 */
export async function safeForCover(blob: Blob): Promise<boolean> {
  const size = pngSize(new Uint8Array(await blob.slice(0, 24).arrayBuffer()));
  return !!size && size.width > 0 && size.height > 0 && size.width * size.height <= COVER_MAX_PIXELS;
}

async function render(layers: Array<Blob | null>, maxWidth: number): Promise<Blob> {
  const bitmaps: ImageBitmap[] = [];
  for (const b of layers) {
    if (!b) continue;
    try {
      if (!(await safeForCover(b))) throw new Error("The picture can't be used for a cover.");
      bitmaps.push(await createImageBitmap(b));
    } catch (e) {
      if (bitmaps.length === 0) throw e; // the background must decode
    }
  }
  const base = bitmaps[0];
  const scale = Math.min(1, maxWidth / base.width);
  const w = Math.max(1, Math.round(base.width * scale));
  const hgt = Math.max(1, Math.round(base.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = hgt;
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  for (const bmp of bitmaps) {
    // Title overlays are drawn centred at their own size, like the game does.
    const bw = bmp.width * scale;
    const bh = bmp.height * scale;
    ctx.drawImage(bmp, (w - bw) / 2, (hgt - bh) / 2, bw, bh);
    bmp.close();
  }
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not make a cover image'))), 'image/jpeg', 0.85),
  );
}
