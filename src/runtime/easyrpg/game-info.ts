/**
 * What the importer needs to know about an RPG Maker 2000/2003 game: its
 * title, its save files and the few engine files to keep. Plain functions, so
 * the import worker, the app and the tests can all use them.
 */

/**
 * DLLs that 2000/2003 games ship next to RPG_RT.exe. The app leaves .dll files
 * out, but EasyRPG looks for these names to tell which engine version and
 * patches (Maniacs, DynRPG and others) a game uses.
 */
export const MARKER_DLLS: ReadonlySet<string> = new Set(['harmony.dll', 'ultimate_rt_eb.dll', 'dynloader.dll', 'accord.dll']);

/** True for a marker DLL at the top of the game folder. */
export function isMarkerDll(relPath: string): boolean {
  return MARKER_DLLS.has(relPath.toLowerCase());
}

/**
 * A save file made by the PC version: "Save01.lsd" at the top of the game
 * folder, in any letter case. Returns the name EasyRPG uses ("Save01.lsd").
 */
export function saveFileName(relPath: string): string | null {
  const m = /^save(\d{1,3})\.lsd$/i.exec(relPath);
  return m ? `Save${m[1]}.lsd` : null;
}

/**
 * Files in EasyRPG's save folder are kept in the save store (area "fs") under
 * "/game/" + their path in the folder: "/game/Save01.lsd", where a PC copy
 * of the game keeps them (next to RPG_RT.ldb).
 */
export const SAVE_KEY_PREFIX = '/game/';

/** The save store key for a save file ("Save01.lsd" -> "/game/Save01.lsd"). */
export function saveKey(fileName: string): string {
  return SAVE_KEY_PREFIX + fileName;
}

/** The save file a stored key holds ("/game/Save01.lsd" -> "Save01.lsd"), if it is one. */
export function saveFileForKey(key: string): string | null {
  if (!key.startsWith(SAVE_KEY_PREFIX)) return null;
  const name = key.slice(SAVE_KEY_PREFIX.length);
  return saveFileName(name) ? name : null;
}

function tryDecode(label: string, bytes: Uint8Array): string | null {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes);
  } catch {
    return null; // not valid in this encoding, or the browser lacks it
  }
}

/**
 * Text written by an old Windows game. RPG_RT.ini has no marked encoding: it
 * is in the code page of the PC it was made on. `hint` is the encoding the
 * zip's file names turned out to use, which usually matches.
 */
export function decodeGameText(bytes: Uint8Array, hint?: string): string {
  const text = (() => {
    if (hint === 'shift_jis' || hint === 'gbk') {
      const t = tryDecode(hint, bytes);
      if (t !== null) return t;
    }
    const utf8 = tryDecode('utf-8', bytes);
    if (utf8 !== null) return utf8;
    // Japanese text nearly always has kana; Western text read as Shift-JIS
    // turns into stray kanji or private-use characters instead.
    const sjis = tryDecode('shift_jis', bytes);
    if (sjis !== null && /[぀-ヿ｡-ﾟ]/.test(sjis) && !/[-]/.test(sjis)) return sjis;
    return new TextDecoder('windows-1252').decode(bytes);
  })();
  return text.replace(/^﻿/, '');
}

/** The game's title from RPG_RT.ini ("[RPG_RT]" section, "GameTitle="), if set. */
export function titleFromIni(bytes: Uint8Array | undefined, hint?: string): string | undefined {
  if (!bytes) return undefined;
  let section = '';
  for (const raw of decodeGameText(bytes, hint).split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    const head = /^\[(.*)\]$/.exec(line);
    if (head) {
      section = head[1].trim().toLowerCase();
      continue;
    }
    if (section !== 'rpg_rt') continue;
    const m = /^GameTitle\s*=(.*)$/i.exec(line);
    const title = m?.[1].trim();
    if (title) return title;
  }
  return undefined;
}

/**
 * A title for a 2000/2003 game: RPG_RT.ini's GameTitle, else the folder the
 * game sits in inside the zip, else the zip's name.
 */
export function pickTitle(ini: Uint8Array | undefined, root: string, fileName: string, hint?: string): string {
  const fromIni = titleFromIni(ini, hint);
  if (fromIni) return fromIni;
  const folder = root.replace(/\/+$/, '').split('/').pop()?.trim();
  if (folder) return folder;
  return fileName.replace(/\.(zip|rar|7z)$/i, '').trim() || 'Game';
}

/**
 * Text encodings a player can pick for a 2000/2003 game. EasyRPG detects the
 * encoding itself; these are for games whose text still comes out garbled.
 * Codes are Windows code pages, which EasyRPG's --encoding option takes.
 */
export const TEXT_ENCODINGS: ReadonlyArray<{ code: string; label: string }> = [
  { code: '932', label: 'Japanese' },
  { code: '936', label: 'Chinese (Simplified)' },
  { code: '950', label: 'Chinese (Traditional)' },
  { code: '949', label: 'Korean' },
  { code: '1252', label: 'English and Western European' },
  { code: '1250', label: 'Central European' },
  { code: '1251', label: 'Cyrillic' },
];

/** How the app names a game's text encoding setting. */
export function encodingLabel(code: string | undefined): string {
  if (!code) return 'Automatic';
  return TEXT_ENCODINGS.find((e) => e.code === code)?.label ?? `Code page ${code}`;
}
