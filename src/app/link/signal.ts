/**
 * Finding the other device: the code, and the two messages swapped through
 * /api/link (see server/link-signal.mjs). The messages are encrypted with a key
 * made from the code, so the server never sees what's in them.
 */

const API = '/api/link';
const enc = new TextEncoder();
const dec = new TextDecoder();

/** A new 6-digit code, e.g. "482913". */
export function newCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return String(n).padStart(6, '0');
}

/** "482913" -> "482 913". */
export function showCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

/** What the person typed, as a code: digits only. Null when it isn't 6 digits. */
export function readCode(typed: string): string | null {
  const digits = typed.replace(/\D/g, '');
  return digits.length === 6 ? digits : null;
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The room the code stands for on the server: a hash, so the code itself never leaves the device. */
export async function roomFor(code: string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', enc.encode(`rpg-player-link-room:${code}`)));
}

async function keyFor(code: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('rpg-player-link-key'), iterations: 100_000, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

function toB64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromB64(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export async function seal(code: string, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await keyFor(code), enc.encode(JSON.stringify(value)));
  return `${toB64(iv)}.${toB64(new Uint8Array(data))}`;
}

export class LinkError extends Error {}

export async function open<T>(code: string, sealed: string): Promise<T> {
  const [iv, data] = sealed.split('.');
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, await keyFor(code), fromB64(data));
    return JSON.parse(dec.decode(plain)) as T;
  } catch {
    throw new LinkError("The other device's message couldn't be read. Try a new code.");
  }
}

async function call(method: string, path: string, body?: unknown): Promise<Response> {
  let r: Response;
  try {
    r = await fetch(`${API}/${path}`, {
      method,
      cache: 'no-store',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new LinkError('No internet connection. Linking needs the internet for a moment to find the other device.');
  }
  if (r.status === 503) throw new LinkError("Linking devices isn't set up on this site yet.");
  return r;
}

export interface IceInfo {
  ready: boolean;
  iceServers: RTCIceServer[];
}

/** Whether the site can link devices, and the STUN/TURN servers to use. */
export async function iceInfo(): Promise<IceInfo> {
  const r = await call('GET', 'ice');
  if (!r.ok) return { ready: false, iceServers: [] };
  try {
    const data = (await r.json()) as IceInfo;
    return { ready: !!data.ready, iceServers: Array.isArray(data.iceServers) ? data.iceServers : [] };
  } catch {
    // An older home server, or a page instead of the answer.
    return { ready: false, iceServers: [] };
  }
}

/** Device A: leaves its offer. False when the code is in use (pick another). */
export async function postOffer(room: string, sealed: string): Promise<boolean> {
  const r = await call('POST', room, { data: sealed });
  if (r.status === 409) return false;
  if (!r.ok) throw new LinkError(`The link server answered ${r.status}.`);
  return true;
}

/** Device B: picks up the offer. Null when there is no such code (or it was used). */
export async function takeOffer(room: string): Promise<string | null> {
  const r = await call('GET', `${room}/offer`);
  if (r.status === 404) return null;
  if (!r.ok) throw new LinkError(`The link server answered ${r.status}.`);
  return ((await r.json()) as { data: string }).data;
}

export async function putAnswer(room: string, sealed: string): Promise<void> {
  const r = await call('PUT', `${room}/answer`, { data: sealed });
  if (r.status === 404) throw new LinkError('That code has expired. Show a new code on the other device.');
  if (!r.ok) throw new LinkError(`The link server answered ${r.status}.`);
}

/** Device A: the answer once it's there, null while waiting. Throws when the code has expired. */
export async function takeAnswer(room: string): Promise<string | null> {
  const r = await call('GET', `${room}/answer`);
  if (r.status === 204) return null;
  if (r.status === 404) throw new LinkError('The code expired. Show a new one.');
  if (!r.ok) throw new LinkError(`The link server answered ${r.status}.`);
  return ((await r.json()) as { data: string }).data;
}

export async function removeRoom(room: string): Promise<void> {
  await call('DELETE', room).catch(() => undefined);
}
