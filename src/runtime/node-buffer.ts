/**
 * A small version of Node's Buffer, for games written for the desktop runtime.
 * It covers what RPG Maker plugins use: making buffers from text or bytes,
 * turning them back into text (utf8, base64, hex, latin1…), slicing,
 * concatenating and comparing.
 */
import { base64ToBytes, bytesToBase64 } from '../shared/encode';

export type BufferEncoding =
  | 'utf8'
  | 'utf-8'
  | 'base64'
  | 'base64url'
  | 'hex'
  | 'latin1'
  | 'binary'
  | 'ascii'
  | 'utf16le'
  | 'utf-16le'
  | 'ucs2'
  | 'ucs-2';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

function normEncoding(enc: unknown): string {
  if (enc === undefined || enc === null) return 'utf8';
  const e = String(enc).toLowerCase();
  switch (e) {
    case 'utf8':
    case 'utf-8':
      return 'utf8';
    case 'base64':
    case 'base64url':
    case 'hex':
    case 'latin1':
    case 'ascii':
      return e;
    case 'binary':
      return 'latin1';
    case 'utf16le':
    case 'utf-16le':
    case 'ucs2':
    case 'ucs-2':
      return 'utf16le';
    default: {
      const err = new TypeError(`Unknown encoding: ${String(enc)}`);
      (err as TypeError & { code: string }).code = 'ERR_UNKNOWN_ENCODING';
      throw err;
    }
  }
}

export function encodeString(str: string, encoding?: unknown): Uint8Array {
  switch (normEncoding(encoding)) {
    case 'utf8':
      return encoder.encode(str);
    case 'base64':
    case 'base64url':
      return base64ToBytes(str);
    case 'hex': {
      const clean = str.length % 2 ? str.slice(0, -1) : str;
      const out = new Uint8Array(clean.length / 2);
      let n = 0;
      for (; n < out.length; n++) {
        const v = parseInt(clean.substr(n * 2, 2), 16);
        if (Number.isNaN(v)) break;
        out[n] = v;
      }
      return out.subarray(0, n);
    }
    case 'latin1':
    case 'ascii': {
      const out = new Uint8Array(str.length);
      for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
      return out;
    }
    case 'utf16le': {
      const out = new Uint8Array(str.length * 2);
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        out[i * 2] = c & 0xff;
        out[i * 2 + 1] = c >> 8;
      }
      return out;
    }
  }
  return encoder.encode(str);
}

export function decodeBytes(bytes: Uint8Array, encoding?: unknown): string {
  switch (normEncoding(encoding)) {
    case 'utf8':
      return decoder.decode(bytes);
    case 'base64':
      return bytesToBase64(bytes);
    case 'base64url':
      return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    case 'hex': {
      let s = '';
      for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
      return s;
    }
    case 'latin1':
    case 'ascii': {
      const mask = normEncoding(encoding) === 'ascii' ? 0x7f : 0xff;
      let s = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        const part = bytes.subarray(i, i + 8192);
        s += String.fromCharCode(...(mask === 0xff ? part : part.map((b) => b & mask)));
      }
      return s;
    }
    case 'utf16le': {
      let s = '';
      for (let i = 0; i + 1 < bytes.length; i += 2) s += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
      return s;
    }
  }
  return decoder.decode(bytes);
}

export class Buffer extends Uint8Array {
  // The old `new Buffer(…)` form is still found in older plugins.
  constructor(arg?: unknown, encodingOrOffset?: unknown, length?: unknown) {
    if (typeof arg === 'string') {
      const bytes = encodeString(arg, encodingOrOffset);
      super(bytes.length);
      this.set(bytes);
      return;
    }
    if (arg instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && arg instanceof SharedArrayBuffer)) {
      super(arg as ArrayBuffer, (encodingOrOffset as number | undefined) ?? 0, length as number | undefined);
      return;
    }
    if (typeof arg === 'number') {
      super(arg);
      return;
    }
    if (arg === undefined) {
      super(0);
      return;
    }
    super(arg as ArrayLike<number>);
  }

  static from(value: unknown, encodingOrOffset?: unknown, length?: unknown): Buffer {
    if (typeof value === 'string') return new Buffer(value, encodingOrOffset);
    if (value instanceof ArrayBuffer) return new Buffer(value, encodingOrOffset, length);
    if (ArrayBuffer.isView(value)) {
      const src = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const out = new Buffer(src.length);
      out.set(src);
      return out;
    }
    if (value && typeof value === 'object') {
      const o = value as { type?: string; data?: unknown; length?: number };
      if (o.type === 'Buffer' && Array.isArray(o.data)) return new Buffer(o.data);
      if (typeof o.length === 'number' || Symbol.iterator in o) return new Buffer(Array.from(value as ArrayLike<number>));
    }
    throw new TypeError('The first argument must be a string, Buffer, ArrayBuffer, Array, or array-like object.');
  }

  static alloc(size: number, fill?: unknown, encoding?: unknown): Buffer {
    const b = new Buffer(size);
    if (fill !== undefined && fill !== 0) b.fill(fill, 0, size, encoding);
    return b;
  }

  static allocUnsafe(size: number): Buffer {
    return new Buffer(size);
  }

  static allocUnsafeSlow(size: number): Buffer {
    return new Buffer(size);
  }

  static isBuffer(obj: unknown): obj is Buffer {
    return obj instanceof Buffer;
  }

  static isEncoding(enc: unknown): boolean {
    try {
      normEncoding(enc);
      return typeof enc === 'string';
    } catch {
      return false;
    }
  }

  static byteLength(value: unknown, encoding?: unknown): number {
    if (typeof value === 'string') return encodeString(value, encoding).length;
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value.byteLength;
    return 0;
  }

  static concat(list: readonly Uint8Array[], totalLength?: number): Buffer {
    const total = totalLength ?? list.reduce((n, b) => n + b.length, 0);
    const out = new Buffer(total);
    let at = 0;
    for (const b of list) {
      if (at >= total) break;
      const part = b.length > total - at ? b.subarray(0, total - at) : b;
      out.set(part, at);
      at += part.length;
    }
    return out;
  }

  static compare(a: Uint8Array, b: Uint8Array): number {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  }

  // Typed-array methods that make new arrays create Buffers (via Symbol.species),
  // so `subarray` already returns a Buffer. Node's `slice` shares memory too.
  override slice(start?: number, end?: number): Buffer {
    return this.subarray(start, end) as Buffer;
  }

  override toString(encoding?: unknown, start = 0, end = this.length): string {
    const s = Math.max(0, start | 0);
    const e = Math.min(this.length, end | 0);
    return decodeBytes(e > s ? this.subarray(s, e) : new Uint8Array(0), encoding);
  }

  toJSON(): { type: 'Buffer'; data: number[] } {
    return { type: 'Buffer', data: Array.from(this) };
  }

  equals(other: Uint8Array): boolean {
    return Buffer.compare(this, other) === 0;
  }

  compare(other: Uint8Array): number {
    return Buffer.compare(this, other);
  }

  write(str: string, offset?: number | string, length?: number | string, encoding?: string): number {
    let enc: unknown = encoding;
    let off = 0;
    let len: number | undefined;
    if (typeof offset === 'string') enc = offset;
    else {
      off = offset ?? 0;
      if (typeof length === 'string') enc = length;
      else len = length;
    }
    const bytes = encodeString(str, enc);
    const n = Math.min(bytes.length, this.length - off, len ?? Infinity);
    this.set(bytes.subarray(0, n), off);
    return n;
  }

  copy(target: Uint8Array, targetStart = 0, sourceStart = 0, sourceEnd = this.length): number {
    const part = this.subarray(sourceStart, Math.min(sourceEnd, sourceStart + (target.length - targetStart)));
    target.set(part, targetStart);
    return part.length;
  }

  override fill(value: unknown, start?: number, end?: number, encoding?: unknown): this {
    if (typeof value === 'string') {
      const bytes = encodeString(value, encoding);
      const s = start ?? 0;
      const e = end ?? this.length;
      if (bytes.length === 0) return super.fill(0, s, e);
      for (let i = s; i < e; i++) this[i] = bytes[(i - s) % bytes.length];
      return this;
    }
    return super.fill(Number(value) & 0xff, start, end);
  }

  private view(): DataView {
    return new DataView(this.buffer, this.byteOffset, this.byteLength);
  }

  readUInt8(o = 0) { return this.view().getUint8(o); }
  readInt8(o = 0) { return this.view().getInt8(o); }
  readUInt16LE(o = 0) { return this.view().getUint16(o, true); }
  readUInt16BE(o = 0) { return this.view().getUint16(o, false); }
  readInt16LE(o = 0) { return this.view().getInt16(o, true); }
  readInt16BE(o = 0) { return this.view().getInt16(o, false); }
  readUInt32LE(o = 0) { return this.view().getUint32(o, true); }
  readUInt32BE(o = 0) { return this.view().getUint32(o, false); }
  readInt32LE(o = 0) { return this.view().getInt32(o, true); }
  readInt32BE(o = 0) { return this.view().getInt32(o, false); }
  readFloatLE(o = 0) { return this.view().getFloat32(o, true); }
  readFloatBE(o = 0) { return this.view().getFloat32(o, false); }
  readDoubleLE(o = 0) { return this.view().getFloat64(o, true); }
  readDoubleBE(o = 0) { return this.view().getFloat64(o, false); }
  writeUInt8(v: number, o = 0) { this.view().setUint8(o, v); return o + 1; }
  writeInt8(v: number, o = 0) { this.view().setInt8(o, v); return o + 1; }
  writeUInt16LE(v: number, o = 0) { this.view().setUint16(o, v, true); return o + 2; }
  writeUInt16BE(v: number, o = 0) { this.view().setUint16(o, v, false); return o + 2; }
  writeInt16LE(v: number, o = 0) { this.view().setInt16(o, v, true); return o + 2; }
  writeUInt32LE(v: number, o = 0) { this.view().setUint32(o, v, true); return o + 4; }
  writeUInt32BE(v: number, o = 0) { this.view().setUint32(o, v, false); return o + 4; }
  writeInt32LE(v: number, o = 0) { this.view().setInt32(o, v, true); return o + 4; }
  writeFloatLE(v: number, o = 0) { this.view().setFloat32(o, v, true); return o + 4; }
  writeDoubleLE(v: number, o = 0) { this.view().setFloat64(o, v, true); return o + 8; }
}

/** Bytes as a Buffer without copying. */
export function asBuffer(bytes: Uint8Array): Buffer {
  return bytes instanceof Buffer ? bytes : new Buffer(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength);
}
