/**
 * File names inside zips have no reliable encoding. Modern tools write UTF-8,
 * but Japanese Windows tools write Shift-JIS (code page 932) and Western ones
 * write the old DOS code page 437. Getting this wrong makes a game's images and
 * sounds go missing, so the whole archive is checked before picking one.
 */

export type NameEncoding = 'utf-8' | 'shift_jis' | 'gbk' | 'cp437';

const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅ' +
  'ÉæÆôöòûùÿÖÜ¢£¥₧ƒ' +
  'áíóúñÑªº¿⌐¬½¼¡«»' +
  '░▒▓│┤╡╢╖╕╣║╗╝╜╛┐' +
  '└┴┬├─┼╞╟╚╔╩╦╠═╬╧' +
  '╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩' +
  '≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

function decoder(label: string, fatal: boolean): TextDecoder | null {
  try {
    return new TextDecoder(label, { fatal });
  } catch {
    return null; // this browser lacks the encoding
  }
}

const strict: Partial<Record<NameEncoding, TextDecoder | null>> = {};
function strictDecoder(enc: Exclude<NameEncoding, 'cp437'>): TextDecoder | null {
  if (!(enc in strict)) strict[enc] = decoder(enc, true);
  return strict[enc] ?? null;
}

const lenientUtf8 = new TextDecoder('utf-8');

export function isAscii(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) if (bytes[i] >= 0x80) return false;
  return true;
}

function decodeCp437(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    s += b < 0x80 ? String.fromCharCode(b) : CP437_HIGH[b - 0x80];
  }
  return s;
}

/**
 * Picks one encoding for all names that are not marked as UTF-8.
 * Tries UTF-8, then Shift-JIS, then GBK; anything else is code page 437.
 */
export function chooseNameEncoding(legacyNames: readonly Uint8Array[]): NameEncoding {
  const needs = legacyNames.filter((n) => !isAscii(n));
  if (needs.length === 0) return 'utf-8';
  for (const enc of ['utf-8', 'shift_jis', 'gbk'] as const) {
    const d = strictDecoder(enc);
    if (!d) continue;
    try {
      for (const n of needs) d.decode(n);
      return enc;
    } catch {
      // not this one
    }
  }
  return 'cp437';
}

export function decodeName(bytes: Uint8Array, encoding: NameEncoding): string {
  if (isAscii(bytes)) return lenientUtf8.decode(bytes);
  if (encoding === 'cp437') return decodeCp437(bytes);
  if (encoding === 'utf-8') return lenientUtf8.decode(bytes);
  const lenient = decoder(encoding, false);
  return lenient ? lenient.decode(bytes) : decodeCp437(bytes);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return lenientUtf8.decode(bytes);
}
