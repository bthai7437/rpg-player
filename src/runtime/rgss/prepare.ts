/**
 * Getting an XP/VX/VX Ace game ready to play offline right after it is added:
 * the engine and the RTPs it needs come from RPG Player on the PC (when it
 * answers), and its files are packed, so even its first start needs no PC.
 * When the PC doesn't answer, the game page fetches them at the first start.
 * Runs in the background in the app (library.ts); the game page waits for it
 * if the game is started meanwhile (files.ts takes turns).
 */
import { toast } from '../../app/dialogs';
import { getManifest } from '../../shared/db';
import type { GameRecord } from '../../shared/types';
import { gatherGameFiles, PageError } from './files';

export async function getRgssGameReady(game: GameRecord): Promise<void> {
  const manifest = await getManifest(game.id);
  if (!manifest) return;
  let fetched = false;
  try {
    await gatherGameFiles(game, manifest, (_label, _total, fromPc) => {
      if (fromPc && !fetched) {
        fetched = true;
        toast(`Getting ${game.title} ready to play offline…`);
      }
      return { update() {}, end() {} };
    });
    if (fetched) toast(`${game.title} is ready to play offline.`);
  } catch (e) {
    if (e instanceof PageError && e.needsPc) {
      toast(`To play ${game.title} without the PC, start it once at home with RPG Player running on the PC.`, { timeout: 10000 });
    } else {
      console.warn('[rgss] getting the game ready failed', e);
    }
  }
}
