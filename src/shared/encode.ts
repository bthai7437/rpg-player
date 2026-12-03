/**
 * Base64 and a JSON-safe form for saved values, so that saves (which may hold
 * bytes) can be written into the script the service worker gives each game.
 */

const CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = new Int16Array(256).fill(-1);
for (let i = 0; i < CHARS.length; i++) LOOKUP[CHARS.charCodeAt(i)] = i;
LOOKUP['-'.charCodeAt(0)] = 62; // base64url
LOOKUP['_'.charCodeAt(0)] = 63;

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += CHARS[n >> 18] + CHARS[(n >> 12) & 63] + CHARS[(n >> 6) & 63] + CHARS[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += CHARS[n >> 18] + CHARS[(n >> 12) & 63] + '==';
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += CHARS[n >> 18] + CHARS[(n >> 12) & 63] + CHARS[(n >> 6) & 63] + '=';
  }
  return out;
}

/** Lenient like Node: skips anything that isn't a base64 character and stops at "=". */
export function base64ToBytes(text: string): Uint8Array {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4) + 3);
  let n = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 61) break; // "="
    const v = c < 256 ? LOOKUP[c] : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (acc >> bits) & 0xff;
    }
  }
  return out.slice(0, n);
}

/** Marks bytes inside JSON. */
export interface BinaryTag {
  $rpgpBin: string;
}

function isBinaryTag(v: unknown): v is BinaryTag {
  return typeof v === 'object' && v !== null && typeof (v as BinaryTag).$rpgpBin === 'string' && Object.keys(v).length === 1;
}

/**
 * Turns a saved value into something JSON can hold. Strings, numbers, plain
 * objects and arrays pass through; bytes (ArrayBuffer, typed arrays, Blob)
 * become { $rpgpBin: base64 }.
 */
export async function toJsonSafe(value: unknown): Promise<unknown> {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof ArrayBuffer) return { $rpgpBin: bytesToBase64(new Uint8Array(value)) };
  if (ArrayBuffer.isView(value)) {
    return { $rpgpBin: bytesToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return { $rpgpBin: bytesToBase64(new Uint8Array(await value.arrayBuffer())) };
  }
  if (Array.isArray(value)) return Promise.all(value.map(toJsonSafe));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = await toJsonSafe(v);
  return out;
}

/** Reverses toJsonSafe; bytes come back as Uint8Array. */
export function fromJsonSafe(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (isBinaryTag(value)) return base64ToBytes(value.$rpgpBin);
  if (Array.isArray(value)) return value.map(fromJsonSafe);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = fromJsonSafe(v);
  return out;
}

/** A file's bytes as text when they are valid UTF-8 (byte-order mark kept), else tagged base64. */
export function fileToJsonSafe(bytes: Uint8Array): string | BinaryTag {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { $rpgpBin: bytesToBase64(bytes) };
  }
}
