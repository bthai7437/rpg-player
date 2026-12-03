/** Makes the library's cover pictures from each game's title screen. */
import type { SystemInfo } from '../import/protocol';
import { GameFileReader } from '../shared/opfs';
import { lookupKey } from '../shared/paths';
import type { GameManifest } from '../shared/types';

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

export async function makeCover(
  gameId: string,
  manifest: GameManifest,
  system: SystemInfo,
): Promise<{ blob: Blob; fit: 'cover' | 'contain' } | undefined> {
  const index = new Map<string, number>();
  manifest.paths.forEach((p, i) => index.set(lookupKey(p), i));
  const reader = new GameFileReader(gameId);

  if (system.title1Name) {
    try {
      const back = await findImage(reader, index, `img/titles1/${system.title1Name}`);
      if (back) {
        const front = system.title2Name ? await findImage(reader, index, `img/titles2/${system.title2Name}`) : null;
        return { blob: await render([back, front], 480), fit: 'cover' };
      }
    } catch {
      // fall through to the icon
    }
  }
  try {
    const iconImg = await findImage(reader, index, 'icon/icon');
    if (iconImg) return { blob: await render([iconImg], 256), fit: 'contain' };
  } catch {
    // no cover then
  }
  return undefined;
}

async function render(layers: Array<Blob | null>, maxWidth: number): Promise<Blob> {
  const bitmaps: ImageBitmap[] = [];
  for (const b of layers) {
    if (!b) continue;
    try {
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
