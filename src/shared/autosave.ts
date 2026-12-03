/**
 * Autosave: when the player leaves the app (or every few minutes), the game is
 * saved to a slot of its own, apart from the game's own save slots, so it never
 * overwrites them. The next start offers "Continue from autosave".
 *
 * iOS often closes Home Screen apps that are in the background, which would
 * lose everything since the last save; this is what it's for.
 *
 * It's kept with the game's other saved values (area "ls", key "rpgp-autosave"),
 * so save backups and game backups carry it too. The game itself never sees it.
 */
import type { SaveArea } from './types';

export const AUTOSAVE_AREA: SaveArea = 'ls';
export const AUTOSAVE_KEY = 'rpgp-autosave';

/** How often the game is also saved while playing, at a quiet moment, in case leaving can't save. */
export const AUTOSAVE_EVERY_MS = 3 * 60_000;

export interface Autosave {
  format: 'rpgp-autosave';
  version: 1;
  /** When it was made (ms since 1970). */
  savedAt: number;
  /** MV and MZ: the game's own save contents, as JsonEx text. */
  json: string;
}

export function isAutosave(v: unknown): v is Autosave {
  const a = v as Autosave | null;
  return !!a && typeof a === 'object' && a.format === 'rpgp-autosave' && typeof a.savedAt === 'number' && typeof a.json === 'string';
}

export function makeAutosave(json: string, savedAt = Date.now()): Autosave {
  return { format: 'rpgp-autosave', version: 1, savedAt, json };
}

/** "Today, 9:40 PM", "Yesterday, 8:02 AM" or "3 Dec, 9:40 PM", in the device's language. */
export function autosaveTimeText(savedAt: number, now = Date.now()): string {
  const d = new Date(savedAt);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = (t: number) => new Date(t).toDateString();
  if (day(savedAt) === day(now)) return `Today, ${time}`;
  if (day(savedAt) === day(now - 86_400_000)) return `Yesterday, ${time}`;
  const date = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}) });
  return `${date}, ${time}`;
}
