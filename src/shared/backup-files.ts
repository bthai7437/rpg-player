/** Names of the files in a backup folder (see app/auto-backup.ts), and telling them apart. */
import { RTP_LABELS, type RtpKind } from './rtp';

/** File names in a backup folder for the app's own things. */
export const SETTINGS_FILE = 'RPG Player settings.json';
export const rtpFileName = (kind: RtpKind): string => `${RTP_LABELS[kind]}.zip`;

const GAME_FILE = /\.(zip|rar|7z)$/i;
/** "<Title> saves.zip", or a dated one from "Back up saves" ("<Title> saves 2026-12-03 21-40.zip"). */
const SAVES_FILE = /^(.*) saves(?: \d{4}-\d\d-\d\d \d\d-\d\d)?(?: \d+| \(\d+\))?\.zip$/i;
/** A dated "Back up game" zip: "<Title> backup 2026-12-03 21-40.zip". */
const DATED_GAME = /^(.*) backup \d{4}-\d\d-\d\d \d\d-\d\d(?: \(\d+\))?\.(?:zip)$/i;

export interface Sorted {
  settings: File[];
  rtps: Array<{ file: File; kind: RtpKind }>;
  games: Array<{ file: File; base: string }>;
  saves: Array<{ file: File; base: string }>;
}

/** Sorts a backup folder's files by what they are, from their names. */
export function sortBackupFiles(files: readonly File[]): Sorted {
  const out: Sorted = { settings: [], rtps: [], games: [], saves: [] };
  const kinds = Object.keys(RTP_LABELS) as RtpKind[];
  for (const file of files) {
    const name = file.name;
    if (name === SETTINGS_FILE || /^RPG Player settings.*\.json$/i.test(name)) {
      out.settings.push(file);
      continue;
    }
    if (!GAME_FILE.test(name)) continue;
    const kind = kinds.find((k) => name.toLowerCase().startsWith(rtpFileName(k).replace(/\.zip$/, '').toLowerCase()));
    if (kind) {
      out.rtps.push({ file, kind });
      continue;
    }
    const saves = SAVES_FILE.exec(name);
    if (saves) {
      out.saves.push({ file, base: saves[1].toLowerCase() });
      continue;
    }
    const dated = DATED_GAME.exec(name);
    out.games.push({ file, base: (dated ? dated[1] : name.replace(GAME_FILE, '')).toLowerCase() });
  }
  return out;
}

/** "3 days ago", "today", for "Last backup". */
export function agoText(at: number | undefined, now = Date.now()): string {
  if (!at) return 'never';
  const mins = Math.round((now - at) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}
