// Draws the app icon (a golden crystal on a dark purple glow) and writes PNGs
// to public/icons. No image tools needed: a tiny renderer and PNG writer.
// Run with: npm run icons
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const outDir = path.resolve(import.meta.dirname, '..', 'public', 'icons');

/** Point-in-polygon (even-odd). */
function inside(poly, x, y) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

const hex = (s) => [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

// Design on a 512 grid.
const gem = { top: [256, 74], right: [364, 206], bottom: [256, 446], left: [148, 206] };
const crownY = 206;
const facets = [
  { poly: [gem.top, [256, crownY], gem.left], color: hex('#ffe6a0') },
  { poly: [gem.top, gem.right, [256, crownY]], color: hex('#f5bd4f') },
  { poly: [gem.left, [256, crownY], gem.bottom], color: hex('#e9a334') },
  { poly: [[256, crownY], gem.right, gem.bottom], color: hex('#b7701c') },
];
const outline = [gem.top, gem.right, gem.bottom, gem.left];

/** Colour of one point in design space (0..512), or null if transparent. */
function sample(x, y, { rounded }) {
  // Rounded square mask for "any" icons; full bleed for maskable/Apple icons.
  if (rounded) {
    const r = 112;
    const cx = Math.min(Math.max(x, r), 512 - r);
    const cy = Math.min(Math.max(y, r), 512 - r);
    if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) return null;
  }
  // Background: purple glow fading to near black.
  const d = Math.hypot(x - 256, y - 250) / 330;
  let col = mix(hex('#4a2f78'), hex('#110d18'), Math.min(1, d));
  // Soft halo behind the crystal.
  const halo = Math.max(0, 1 - Math.hypot(x - 256, y - 250) / 210);
  col = mix(col, hex('#f2b13c'), halo * halo * 0.22);
  // Crystal facets with a thin light edge.
  for (const f of facets) {
    if (inside(f.poly, x, y)) {
      col = f.color;
      break;
    }
  }
  // Sparkle: a four-pointed star at the upper left of the crystal.
  const sx = x - 206;
  const sy = y - 156;
  const star = Math.abs(sx) * Math.abs(sy) < 60 && Math.abs(sx) + Math.abs(sy) < 46;
  if (star && inside(outline, x, y)) col = [255, 255, 255];
  return col;
}

function render(size, opts) {
  const ss = 4; // 4x4 samples per pixel for smooth edges
  const px = new Uint8Array(size * size * 4);
  const scale = 512 / size;
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < ss; j++) {
        for (let i = 0; i < ss; i++) {
          const c = sample((pxl + (i + 0.5) / ss) * scale, (py + (j + 0.5) / ss) * scale, opts);
          if (c) {
            r += c[0];
            g += c[1];
            b += c[2];
            a += 1;
          }
        }
      }
      const o = (py * size + pxl) * 4;
      const n = ss * ss;
      px[o] = a ? Math.round(r / a) : 0;
      px[o + 1] = a ? Math.round(g / a) : 0;
      px[o + 2] = a ? Math.round(b / a) : 0;
      px[o + 3] = Math.round((a / n) * 255);
    }
  }
  return png(size, size, px);
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

await mkdir(outDir, { recursive: true });
const jobs = [
  ['icon-192.png', 192, { rounded: true }],
  ['icon-512.png', 512, { rounded: true }],
  ['icon-maskable-512.png', 512, { rounded: false }],
  ['apple-touch-icon.png', 180, { rounded: false }],
];
for (const [name, size, opts] of jobs) {
  await writeFile(path.join(outDir, name), render(size, opts));
  console.log(`wrote public/icons/${name}`);
}
