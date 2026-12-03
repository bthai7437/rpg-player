/**
 * What RPG Player needs from an XP/VX/VX Ace game's Game.ini, and the names
 * mkxp-z derives from it. Plain functions, so the import worker, the game page
 * and the tests can all use them.
 */
import { decodeGameText } from '../easyrpg/game-info';
import { punycodeEncode } from './punycode';

export interface RgssGameIni {
  /** [Game] Title. */
  title?: string;
  /** Run Time Packages the game asks for (RTP for VX/VX Ace, RTP1-RTP3 for XP), in order. */
  rtps: string[];
  /** [Game] Library, e.g. "RGSS104E.dll". */
  library?: string;
  /** [Game] Scripts, e.g. "Data\Scripts.rxdata". */
  scripts?: string;
}

export function parseGameIni(text: string): RgssGameIni {
  let section = '';
  const game = new Map<string, string>();
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    const head = /^\[(.*)\]$/.exec(line);
    if (head) {
      section = head[1].trim().toLowerCase();
      continue;
    }
    if (section !== 'game') continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    if (!game.has(key)) game.set(key, line.slice(eq + 1).trim());
  }
  const rtps: string[] = [];
  for (const k of ['rtp', 'rtp1', 'rtp2', 'rtp3']) {
    const v = game.get(k);
    if (v && !rtps.some((r) => r.toLowerCase() === v.toLowerCase())) rtps.push(v);
  }
  return {
    title: game.get('title') || undefined,
    rtps,
    library: game.get('library') || undefined,
    scripts: game.get('scripts') || undefined,
  };
}

/** Game.ini is in the code page of the PC it was made on, like RPG_RT.ini. */
export function readGameIni(bytes: Uint8Array, hint?: string): RgssGameIni {
  return parseGameIni(decodeGameText(bytes, hint));
}

/**
 * A title for an XP/VX/VX Ace game: Game.ini's Title, else the folder the game
 * sits in inside the archive, else the archive's name.
 */
export function pickTitle(gameIni: Uint8Array | undefined, root: string, fileName: string): string {
  const fromIni = gameIni ? readGameIni(gameIni).title?.trim() : undefined;
  if (fromIni) return fromIni;
  const folder = root.replace(/\/+$/, '').split('/').pop()?.trim();
  if (folder) return folder;
  return fileName.replace(/\.(zip|rar|7z)$/i, '').trim() || 'Game';
}

/**
 * The folder mkxp-z keeps a game's saves in, inside its save directory
 * (mkxp-z/Saves/<this>): the title with characters that folders can't hold
 * swapped out, in Punycode. A game without a title is "mkxp-z".
 */
export function saveFolderName(title: string | undefined): string {
  const t = title || 'mkxp-z';
  const safe = Array.from(t, (ch) => {
    const c = ch.codePointAt(0)!;
    if (c < 32 || '/\\*?|'.includes(ch)) return '_';
    if (ch === '"') return "'";
    if (ch === ':') return ';';
    if (ch === '<') return '(';
    if (ch === '>') return ')';
    return ch;
  }).join('');
  return punycodeEncode(safe);
}

/** The standard RTPs, by the names games use for them. */
export const KNOWN_RTPS: Readonly<Record<string, string>> = {
  standard: 'RPG Maker XP RTP',
  rpgvx: 'RPG Maker VX RTP',
  rpgvxace: 'RPG Maker VX Ace RTP',
};

const RTP_SPELLING: Readonly<Record<string, string>> = { standard: 'Standard', rpgvx: 'RPGVX', rpgvxace: 'RPGVXAce' };

/** The usual spelling of a standard RTP's name ("rpgvxace" -> "RPGVXAce"), so each is kept once. */
export function canonicalRtpName(name: string): string {
  return RTP_SPELLING[name.toLowerCase()] ?? name;
}

/** A friendly name for an RTP ("Standard" -> "RPG Maker XP RTP"). */
export function rtpLabel(name: string): string {
  return KNOWN_RTPS[name.toLowerCase()] ?? `the "${name}" RTP`;
}

/** RTP names a server or folder can safely be asked for. */
export function isSafeRtpName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,63}$/.test(name) && !name.includes('..');
}

/**
 * A save file made by the PC version, at the top of the game folder:
 * Save1.rxdata (XP), Save1.rvdata (VX), Save01.rvdata2 (VX Ace), in any
 * letter case. Returns the name to keep it under ("Save1.rxdata").
 */
export function rgssSaveFileName(relPath: string): string | null {
  const m = /^save(\d{1,3})\.(rxdata|rvdata2?)$/i.exec(relPath);
  return m ? `Save${m[1]}.${m[2].toLowerCase()}` : null;
}

/** The save file extension each engine writes. */
export const RGSS_SAVE_EXTENSIONS: Readonly<Record<'xp' | 'vx' | 'vxace', string>> = { xp: '.rxdata', vx: '.rvdata', vxace: '.rvdata2' };

/**
 * Files in a game's save folder are kept under "/game/" + their path there, as
 * the PC version keeps them next to Game.ini (2000/2003 saves use the same prefix).
 */
export const SAVE_KEY_PREFIX = '/game/';

/** The PC save file a stored key holds ("/game/Save1.rxdata" -> "Save1.rxdata"), if it is one. */
export function rgssFileForKey(key: string): string | null {
  if (!key.startsWith(SAVE_KEY_PREFIX)) return null;
  const name = key.slice(SAVE_KEY_PREFIX.length);
  return rgssSaveFileName(name) === name ? name : null;
}
