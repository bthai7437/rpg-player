/** "Back up game" and "Back up all games": making the zips and handing them over. */
import type { GameRecord } from '../shared/types';
import { ZipCancelled } from '../shared/zip-writer';
import { markGamesBackedUp } from './auto-backup';
import { alertDialog, confirmDialog, progressDialog, toast } from './dialogs';
import { formatBytes, isIOS } from './dom';
import { backupFileNames, canPickFolder, makeGameBackup, pickBackupFolder, writeToFolder } from './game-backup';
import { shareOrDownload } from './saves';

let running = false;

/**
 * Backs up the given games. Where the browser can write into a folder
 * (Chrome and Edge on computers and Android), the person picks one first and
 * each zip goes straight in. Elsewhere (iPhone) the zips are made, then handed
 * to the share sheet, where "Save to Files" puts them in a folder.
 */
export async function backUpGames(games: GameRecord[]): Promise<void> {
  if (running || games.length === 0) return;
  running = true;
  try {
    if (canPickFolder()) await toFolder(games);
    else await toShareSheet(games);
  } finally {
    running = false;
  }
}

function progressText(games: GameRecord[], i: number): string {
  return games.length === 1 ? 'Reading game files…' : `Game ${i + 1} of ${games.length}: ${games[i].title}`;
}

async function toFolder(games: GameRecord[]): Promise<void> {
  // The picker needs the tap that started this, so it comes first.
  let dir: FileSystemDirectoryHandle | null;
  try {
    dir = await pickBackupFolder();
  } catch (e) {
    await alertDialog("Couldn't open that folder", `${(e as Error).message}`);
    return;
  }
  if (!dir) return;
  let stop = false;
  const dlg = progressDialog(games.length === 1 ? `Backing up ${games[0].title}` : 'Backing up games', () => (stop = true));
  const names = backupFileNames(games);
  let saved = 0;
  try {
    for (const [i, g] of games.entries()) {
      const file = await makeGameBackup(g, {
        fileName: names[i],
        cancelled: () => stop,
        onProgress: (p) => dlg.update(progressText(games, i), p.total ? p.done / p.total : null, `${formatBytes(p.done)} of ${formatBytes(p.total)}`),
      });
      dlg.update(games.length === 1 ? 'Saving to the folder…' : `Saving ${i + 1} of ${games.length} to the folder…`, null);
      await writeToFolder(dir, file);
      saved++;
      if (stop) break;
    }
  } catch (e) {
    dlg.close();
    if (e instanceof ZipCancelled) return void toast(saved ? `Stopped. ${saved} backed up.` : 'Backup cancelled.');
    await alertDialog("Couldn't finish the backup", `${saved ? `${saved} of ${games.length} games were saved. ` : ''}Something went wrong: ${(e as Error).message}`);
    return;
  }
  dlg.close();
  toast(games.length === 1 ? `Backed up ${games[0].title} to "${dir.name}".` : `Backed up ${saved} games to "${dir.name}".`);
}

async function toShareSheet(games: GameRecord[]): Promise<void> {
  let stop = false;
  const dlg = progressDialog(games.length === 1 ? `Backing up ${games[0].title}` : 'Backing up games', () => (stop = true));
  const names = backupFileNames(games);
  const files: File[] = [];
  try {
    for (const [i, g] of games.entries()) {
      files.push(
        await makeGameBackup(g, {
          fileName: names[i],
          cancelled: () => stop,
          onProgress: (p) => dlg.update(progressText(games, i), p.total ? p.done / p.total : null, `${formatBytes(p.done)} of ${formatBytes(p.total)}`),
        }),
      );
    }
  } catch (e) {
    dlg.close();
    if (e instanceof ZipCancelled) return void toast('Backup cancelled.');
    await alertDialog("Couldn't make the backup", `Something went wrong: ${(e as Error).message}`);
    return;
  }
  dlg.close();
  const size = formatBytes(files.reduce((n, f) => n + f.size, 0));
  const what = files.length === 1 ? `"${files[0].name}" (${size})` : `${files.length} files (${size})`;
  // Sharing needs a fresh tap, so ask for one.
  const ok = await confirmDialog(
    'Backup ready',
    isIOS
      ? `${what}. Tap Save, then "Save to Files" and pick a folder. To restore, add the file with Add game.`
      : `${what}. To restore, add the file with Add game.`,
    isIOS ? 'Save' : 'Download',
  );
  if (!ok) return;
  await shareOrDownloadAll(files);
  await markGamesBackedUp(games).catch(() => {});
}

/** Opens the share sheet with all the files, or downloads them one by one. */
async function shareOrDownloadAll(files: File[]): Promise<void> {
  if (files.length === 1) return shareOrDownload(files[0]);
  const nav = navigator as Navigator & { canShare?: (d: ShareData) => boolean };
  if (nav.canShare?.({ files })) {
    try {
      await navigator.share({ files });
      return;
    } catch (e) {
      if ((e as DOMException)?.name === 'AbortError') return;
    }
  }
  for (const f of files) await shareOrDownloadOne(f);
}

async function shareOrDownloadOne(file: File): Promise<void> {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60_000);
  // Browsers drop downloads started too close together.
  await new Promise((r) => setTimeout(r, 400));
}
