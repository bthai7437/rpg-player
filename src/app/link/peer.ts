/**
 * The direct connection between two linked devices (WebRTC data channel), and
 * what goes over it: requests and answers as JSON, and files as raw chunks.
 *
 * Device A shows a code and makes the offer; device B types the code and
 * answers. Both then show the same 4-digit check number, worked out from the
 * two devices' connection keys: if a third device had got in between, the
 * numbers would differ. The data is encrypted end to end by WebRTC itself.
 */
import { LinkError, open, postOffer, putAnswer, removeRoom, roomFor, seal, takeAnswer, takeOffer } from './signal';

/** What each device tells the other while connecting. */
interface Intro {
  sdp: string;
  name: string;
}

export interface LinkOpts {
  iceServers: RTCIceServer[];
  /** This device's name, shown on the other one ("iPhone", "Windows PC"). */
  name: string;
  signal?: AbortSignal;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function aborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
}

/** Waits until the connection's addresses are all known (or a few seconds pass). */
function gathered(pc: RTCPeerConnection, ms = 4000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    const check = () => {
      if (pc.iceGatheringState === 'complete') done();
    };
    const timer = setTimeout(done, ms);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

const CONNECT_FAILED = "The two devices couldn't reach each other. Put both on the same Wi-Fi and try again.";

/** Resolves once the channel is open; rejects if the connection fails first. */
function opened(pc: RTCPeerConnection, channel: Promise<RTCDataChannel>, signal?: AbortSignal): Promise<RTCDataChannel> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => fail(new LinkError(CONNECT_FAILED)), 40_000);
    const fail = (e: Error) => {
      clearTimeout(timer);
      reject(e);
    };
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') fail(new LinkError(CONNECT_FAILED));
    });
    signal?.addEventListener('abort', () => fail(new DOMException('Cancelled', 'AbortError')));
    void channel.then((dc) => {
      const ok = () => {
        clearTimeout(timer);
        resolve(dc);
      };
      if (dc.readyState === 'open') ok();
      else dc.addEventListener('open', ok, { once: true });
    });
  });
}

function fingerprints(sdp: string): string {
  return [...sdp.matchAll(/^a=fingerprint:(\S+) (\S+)/gm)].map((m) => `${m[1].toLowerCase()} ${m[2].toUpperCase()}`).sort().join(',');
}

/** The 4-digit number both devices show, from the code and both devices' connection keys. */
export async function checkNumber(code: string, offerSdp: string, answerSdp: string): Promise<string> {
  const text = `${code}|${fingerprints(offerSdp)}|${fingerprints(answerSdp)}`;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  const n = ((hash[0] << 24) | (hash[1] << 16) | (hash[2] << 8) | hash[3]) >>> 0;
  return String(n % 10000).padStart(4, '0');
}

function newConnection(iceServers: RTCIceServer[]): RTCPeerConnection {
  return new RTCPeerConnection({ iceServers });
}

/**
 * Device A: makes a code, waits for the other device to type it, connects.
 * `onCode` gets the code to show (it can change once if the first was taken).
 */
export async function hostLink(opts: LinkOpts, makeCode: () => string, onCode: (code: string) => void): Promise<Link> {
  const pc = newConnection(opts.iceServers);
  let room = '';
  try {
    const dc = pc.createDataChannel('rpg-player', { ordered: true });
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    aborted(opts.signal);
    const offerSdp = pc.localDescription!.sdp;
    let code = '';
    for (let tries = 0; ; tries++) {
      code = makeCode();
      room = await roomFor(code);
      if (await postOffer(room, await seal(code, { sdp: offerSdp, name: opts.name } satisfies Intro))) break;
      if (tries >= 4) throw new LinkError('Could not get a free code. Try again.');
    }
    onCode(code);
    let sealed: string | null = null;
    while (!sealed) {
      aborted(opts.signal);
      await sleep(1500);
      aborted(opts.signal);
      sealed = await takeAnswer(room);
    }
    room = '';
    const answer = await open<Intro>(code, sealed);
    await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    const channel = await opened(pc, Promise.resolve(dc), opts.signal);
    return new Link(pc, channel, answer.name, await checkNumber(code, offerSdp, answer.sdp));
  } catch (e) {
    if (room) void removeRoom(room);
    pc.close();
    throw e;
  }
}

/** Device B: connects to the device showing `code`. */
export async function joinLink(opts: LinkOpts, code: string): Promise<Link> {
  const sealed = await takeOffer(await roomFor(code));
  if (!sealed) throw new LinkError('No device is showing that code. Check the number, or show a new code on the other device.');
  const offer = await open<Intro>(code, sealed);
  aborted(opts.signal);
  const pc = newConnection(opts.iceServers);
  try {
    const channel = new Promise<RTCDataChannel>((resolve) => {
      pc.addEventListener('datachannel', (e) => resolve(e.channel), { once: true });
    });
    await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await gathered(pc);
    aborted(opts.signal);
    const answerSdp = pc.localDescription!.sdp;
    await putAnswer(await roomFor(code), await seal(code, { sdp: answerSdp, name: opts.name } satisfies Intro));
    const dc = await opened(pc, channel, opts.signal);
    return new Link(pc, dc, offer.name, await checkNumber(code, offer.sdp, answerSdp));
  } catch (e) {
    pc.close();
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Messages

type Handler = (args: any) => Promise<unknown> | unknown;

interface FileSink {
  write(chunk: ArrayBuffer): void;
  /** How much has arrived. */
  received: number;
  done: () => void;
  fail: (e: Error) => void;
}

/** Chunk size for files: small enough for every browser's data channel. */
const CHUNK = 64 * 1024;
/** Sender pauses when this much is sent but not yet confirmed written. */
const WINDOW = 16 * 1024 * 1024;
const ACK_EVERY = 2 * 1024 * 1024;

export class Link {
  private handlers = new Map<string, Handler>();
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private sink: FileSink | null = null;
  private acked = 0;
  private ackWaiters: Array<() => void> = [];
  private closeListeners = new Set<() => void>();
  private messageListeners = new Set<(m: any) => void>();
  closed = false;

  constructor(
    private readonly pc: RTCPeerConnection,
    private readonly dc: RTCDataChannel,
    /** The other device's name. */
    readonly otherName: string,
    /** The 4-digit check number. */
    readonly check: string,
  ) {
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 1024 * 1024;
    dc.onmessage = (e) => this.onMessage(e.data);
    dc.onclose = () => this.shut();
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.shut();
    });
  }

  /** Calls `fn` when the link drops (or is closed). */
  onClose(fn: () => void): () => void {
    this.closeListeners.add(fn);
    return () => void this.closeListeners.delete(fn);
  }

  /** Calls `fn` with each one-way message (see `tell`). */
  onTell(fn: (m: any) => void): () => void {
    this.messageListeners.add(fn);
    return () => void this.messageListeners.delete(fn);
  }

  /** Answers the other device's `request(op)` with `fn`. */
  handle(op: string, fn: Handler): void {
    this.handlers.set(op, fn);
  }

  close(): void {
    try {
      this.dc.close();
    } catch {
      // already closed
    }
    this.pc.close();
    this.shut();
  }

  private shut(): void {
    if (this.closed) return;
    this.closed = true;
    const err = new LinkError('The other device disconnected.');
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.sink?.fail(err);
    this.sink = null;
    for (const w of this.ackWaiters.splice(0)) w();
    for (const fn of [...this.closeListeners]) fn();
  }

  private sendJson(m: unknown): void {
    if (this.closed) throw new LinkError('The other device disconnected.');
    this.dc.send(JSON.stringify(m));
  }

  /** A one-way message (progress text and the like). */
  tell(m: Record<string, unknown>): void {
    if (!this.closed) this.sendJson({ ...m, t: 'tell' });
  }

  /** Asks the other device to do `op`, and returns its answer. */
  request<T = unknown>(op: string, args?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.sendJson({ t: 'req', id, op, args });
      } catch (e) {
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }

  private async onMessage(data: unknown): Promise<void> {
    if (data instanceof ArrayBuffer) {
      const s = this.sink;
      if (!s) return;
      // Count first: `write` may hand the buffer to a worker, which empties it here.
      const before = s.received;
      s.received += data.byteLength;
      s.write(data);
      if (Math.floor(s.received / ACK_EVERY) !== Math.floor(before / ACK_EVERY)) this.sendJson({ t: 'ack', bytes: s.received });
      return;
    }
    let m: any;
    try {
      m = JSON.parse(String(data));
    } catch {
      return;
    }
    if (m.t === 'req') {
      const fn = this.handlers.get(m.op);
      try {
        if (!fn) throw new Error(`The other device doesn't know "${m.op}". Update the app on both devices.`);
        const value = await fn(m.args);
        if (!this.closed) this.sendJson({ t: 'res', id: m.id, ok: true, value });
      } catch (e) {
        if (!this.closed) this.sendJson({ t: 'res', id: m.id, ok: false, error: (e as Error)?.message ?? String(e) });
      }
    } else if (m.t === 'res') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.ok) p.resolve(m.value);
      else p.reject(new Error(m.error));
    } else if (m.t === 'file-end') {
      const s = this.sink;
      this.sink = null;
      s?.done();
    } else if (m.t === 'ack') {
      this.acked = m.bytes;
      for (const w of this.ackWaiters.splice(0)) w();
    } else if (m.t === 'tell') {
      for (const fn of [...this.messageListeners]) fn(m);
    }
  }

  /**
   * Gets ready to take the next file the other device sends: each chunk goes to
   * `write`. Resolves once it has all arrived. Ask for the file after calling this.
   */
  expectFile(write: (chunk: ArrayBuffer) => void): Promise<number> {
    if (this.sink) throw new Error('A file is already on its way.');
    return new Promise<number>((resolve, reject) => {
      const sink: FileSink = {
        write,
        received: 0,
        done: () => resolve(sink.received),
        fail: reject,
      };
      this.sink = sink;
    });
  }

  /** Sends a file (the other device called expectFile first). */
  async sendFile(blob: Blob, onBytes?: (sent: number) => void, cancelled?: () => boolean): Promise<void> {
    const size = Math.min(CHUNK, this.pc.sctp?.maxMessageSize || CHUNK);
    this.acked = 0;
    let sent = 0;
    const reader = blob.stream().getReader();
    try {
      for (;;) {
        if (this.closed) throw new LinkError('The other device disconnected.');
        if (cancelled?.()) throw new DOMException('Cancelled', 'AbortError');
        const r = await reader.read();
        if (r.done) break;
        const piece = r.value;
        for (let at = 0; at < piece.length; at += size) {
          const part = piece.subarray(at, Math.min(piece.length, at + size));
          // Don't run too far ahead of the other device's storage, or of the channel's buffer.
          while (!this.closed && (sent - this.acked > WINDOW || this.dc.bufferedAmount > 8 * 1024 * 1024)) await this.drain();
          if (this.closed) throw new LinkError('The other device disconnected.');
          this.dc.send(part.slice().buffer);
          sent += part.length;
          onBytes?.(sent);
        }
      }
      this.sendJson({ t: 'file-end' });
    } finally {
      reader.releaseLock();
    }
  }

  private drain(): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        this.dc.removeEventListener('bufferedamountlow', finish);
        resolve();
      };
      this.ackWaiters.push(finish);
      this.dc.addEventListener('bufferedamountlow', finish);
      setTimeout(finish, 250);
    });
  }
}

/** A name for this device, shown on the other one. */
export function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/iPhone|iPod/.test(ua)) return 'iPhone';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Linux/.test(ua)) return 'Linux PC';
  return 'other device';
}
