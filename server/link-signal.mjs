// Linking two devices (src/app/link): the introduction at /api/link.
//
// Two devices running the app connect to each other directly (WebRTC). To find
// each other they swap one short message each, through here:
//
//   POST /api/link/<room>         device A leaves its offer
//   GET  /api/link/<room>/offer   device B picks it up (once)
//   PUT  /api/link/<room>/answer  device B leaves its answer
//   GET  /api/link/<room>/answer  device A picks it up (once); 204 until it is there
//   DELETE /api/link/<room>       device A gives up
//   GET  /api/link/ice            how to reach each other: STUN (and TURN, when set up)
//
// <room> is a hash of the code shown on device A, and the messages are
// encrypted with that code on the device, so this server can't read them.
// Each room is removed as soon as A has the answer, and after 10 minutes at
// the latest. Nothing else is kept. Games and saves never pass through here.
//
// Used by the Cloudflare Pages Function (functions/api/link) with a D1
// database, and by the home server (server/serve.mjs) with memory.

/** How long a room lasts (ms). */
export const ROOM_TTL_MS = 10 * 60 * 1000;
/** Biggest offer or answer accepted (characters). Real ones are 1-3 KB. */
const MAX_MESSAGE = 16 * 1024;
const ROOM = /^[0-9a-f]{64}$/;

/** Cloudflare's STUN server: free, no key. Only tells each device its own public address. */
const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:443'] }];

/**
 * @typedef {object} RoomStore
 * @property {(room: string, offer: string, expires: number, now: number) => Promise<boolean>} create  false when the room is taken
 * @property {(room: string, now: number) => Promise<string | null>} takeOffer  null when missing, expired or already taken
 * @property {(room: string, answer: string, now: number) => Promise<boolean>} putAnswer
 * @property {(room: string, now: number) => Promise<string | null | undefined>} takeAnswer  undefined when the room is gone, null while waiting
 * @property {(room: string) => Promise<void>} remove
 */

/** Rooms in memory, for the home server and tests. */
export function memoryStore() {
  /** @type {Map<string, { offer: string, answer: string | null, taken: boolean, expires: number }>} */
  const rooms = new Map();
  const sweep = (now) => {
    for (const [k, r] of rooms) if (r.expires <= now) rooms.delete(k);
  };
  /** @type {RoomStore} */
  const store = {
    async create(room, offer, expires, now) {
      sweep(now);
      if (rooms.has(room)) return false;
      if (rooms.size > 1000) return false;
      rooms.set(room, { offer, answer: null, taken: false, expires });
      return true;
    },
    async takeOffer(room, now) {
      const r = rooms.get(room);
      if (!r || r.taken || r.expires <= now) return null;
      r.taken = true;
      return r.offer;
    },
    async putAnswer(room, answer, now) {
      const r = rooms.get(room);
      if (!r || !r.taken || r.answer !== null || r.expires <= now) return false;
      r.answer = answer;
      return true;
    },
    async takeAnswer(room, now) {
      const r = rooms.get(room);
      if (!r || r.expires <= now) return undefined;
      if (r.answer === null) return null;
      rooms.delete(room);
      return r.answer;
    },
    async remove(room) {
      rooms.delete(room);
    },
  };
  return store;
}

let tableReady = false;

/**
 * Rooms in a Cloudflare D1 database. D1 answers from one place, so device A
 * sees B's answer the moment it is written (Workers KV could take a minute).
 * @param {any} db the D1 binding
 * @returns {RoomStore}
 */
export function d1Store(db) {
  const ready = async () => {
    if (tableReady) return;
    await db.prepare('CREATE TABLE IF NOT EXISTS link_rooms (room TEXT PRIMARY KEY, offer TEXT NOT NULL, answer TEXT, taken INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL)').run();
    tableReady = true;
  };
  return {
    async create(room, offer, expires, now) {
      await ready();
      await db.prepare('DELETE FROM link_rooms WHERE expires <= ?').bind(now).run();
      const r = await db.prepare('INSERT INTO link_rooms (room, offer, expires) VALUES (?, ?, ?) ON CONFLICT (room) DO NOTHING').bind(room, offer, expires).run();
      return (r.meta?.changes ?? 0) === 1;
    },
    async takeOffer(room, now) {
      await ready();
      const row = await db.prepare('UPDATE link_rooms SET taken = 1 WHERE room = ? AND taken = 0 AND expires > ? RETURNING offer').bind(room, now).first();
      return row ? String(row.offer) : null;
    },
    async putAnswer(room, answer, now) {
      await ready();
      const r = await db.prepare('UPDATE link_rooms SET answer = ? WHERE room = ? AND taken = 1 AND answer IS NULL AND expires > ?').bind(answer, room, now).run();
      return (r.meta?.changes ?? 0) === 1;
    },
    async takeAnswer(room, now) {
      await ready();
      const row = await db.prepare('DELETE FROM link_rooms WHERE room = ? AND answer IS NOT NULL RETURNING answer').bind(room).first();
      if (row) return String(row.answer);
      const waiting = await db.prepare('SELECT 1 AS ok FROM link_rooms WHERE room = ? AND expires > ?').bind(room, now).first();
      return waiting ? null : undefined;
    },
    async remove(room) {
      await ready();
      await db.prepare('DELETE FROM link_rooms WHERE room = ?').bind(room).run();
    },
  };
}

function json(status, body) {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/**
 * Short-lived TURN logins from Cloudflare Realtime, when TURN_KEY_ID and
 * TURN_KEY_API_TOKEN are set. TURN passes the (encrypted) data along when the
 * two devices can't reach each other directly.
 */
async function turnServers(env) {
  if (!env?.TURN_KEY_ID || !env?.TURN_KEY_API_TOKEN) return [];
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl: 4 * 3600 }),
    });
    if (!r.ok) return [];
    const data = await r.json();
    const list = Array.isArray(data?.iceServers) ? data.iceServers : data?.iceServers ? [data.iceServers] : [];
    // Only the TURN entries: STUN is already in the list.
    return list.filter((s) => s && s.username && s.credential);
  } catch {
    return [];
  }
}

async function readMessage(request) {
  const text = await request.text();
  if (text.length > MAX_MESSAGE) return null;
  try {
    const body = JSON.parse(text);
    return typeof body?.data === 'string' && body.data.length > 0 && body.data.length <= MAX_MESSAGE ? body.data : null;
  } catch {
    return null;
  }
}

/**
 * Answers one /api/link request.
 * @param {Request} request
 * @param {RoomStore | null} store null when the site has no database for it (not set up)
 * @param {Record<string, string>} [env] TURN_KEY_ID and TURN_KEY_API_TOKEN, if any
 * @param {number} [now]
 * @returns {Promise<Response>}
 */
export async function handleLink(request, store, env = {}, now = Date.now()) {
  const url = new URL(request.url);
  const parts = url.pathname.replace(/^\/api\/link\/?/, '').split('/').filter(Boolean);
  const method = request.method;

  if (parts.length === 1 && parts[0] === 'ice' && method === 'GET') {
    if (!store) return json(200, { ready: false, iceServers: [] });
    return json(200, { ready: true, iceServers: [...STUN, ...(await turnServers(env))] });
  }
  if (!store) return json(503, { error: 'Linking devices is not set up on this site.' });

  const room = parts[0];
  if (!room || !ROOM.test(room)) return json(404, { error: 'Not found' });
  const part = parts[1];

  try {
    if (parts.length === 1 && method === 'POST') {
      const data = await readMessage(request);
      if (!data) return json(400, { error: 'Bad request' });
      return (await store.create(room, data, now + ROOM_TTL_MS, now)) ? json(201, { ok: true }) : json(409, { error: 'Taken' });
    }
    if (parts.length === 1 && method === 'DELETE') {
      await store.remove(room);
      return json(200, { ok: true });
    }
    if (parts.length === 2 && part === 'offer' && method === 'GET') {
      const offer = await store.takeOffer(room, now);
      return offer === null ? json(404, { error: 'No such code' }) : json(200, { data: offer });
    }
    if (parts.length === 2 && part === 'answer' && method === 'PUT') {
      const data = await readMessage(request);
      if (!data) return json(400, { error: 'Bad request' });
      return (await store.putAnswer(room, data, now)) ? json(200, { ok: true }) : json(404, { error: 'No such code' });
    }
    if (parts.length === 2 && part === 'answer' && method === 'GET') {
      const answer = await store.takeAnswer(room, now);
      if (answer === undefined) return json(404, { error: 'Expired' });
      return answer === null ? json(204) : json(200, { data: answer });
    }
  } catch (e) {
    return json(500, { error: String(e?.message ?? e) });
  }
  return json(405, { error: 'Not allowed' });
}
