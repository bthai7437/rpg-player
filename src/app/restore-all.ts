/**
 * "Restore from backup": puts the whole app back from a backup folder (see
 * auto-backup.ts for what one holds): app settings, RTPs, games, then saves.
 * Games already in the app are skipped, and so are their saves, so nothing
 * newer on this device is replaced.
 */
import { listGames, putMeta } from '../shared/db';
import { listRtps, RTP_LABELS } from '../shared/rtp';
import type { GameRecord } from '../shared/types';
import { sortBackupFiles } from '../shared/backup-files';
import { APP_SETTING_KEYS, type SettingsBackup } from './auto-backup';
import { alertDialog, confirmDialog, progressDialog } from './dialogs';
import { formatBytes, h, isIOS } from './dom';
import { canPickFolder } from './game-backup';
import { cleanPadMap } from './gamepad-map';
import { addGame } from './library';
import { importRtp } from './rtp';
import { RestoreError, restoreSaves, safeFileTitle } from './saves';
import { cleanLayout } from './touch-layout';

/** Asks for the backup folder (or its files, on iPhone) and restores from it. Call it straight from a tap. */
export async function restoreFromBackup(): Promise<void> {
  if (canPickFolder()) {
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await (window as unknown as { showDirectoryPicker(o: object): Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({ id: 'rpg-player-backups', mode: 'read' });
    } catch (e) {
      if ((e as DOMException)?.name !== 'AbortError') await alertDialog("Couldn't open that folder", (e as Error).message);
      return;
    }
    const files: File[] = [];
    for await (const entry of (dir as unknown as { values(): AsyncIterable<FileSystemHandle> }).values()) {
      if (entry.kind === 'file') files.push(await (entry as FileSystemFileHandle).getFile());
    }
    await restoreFiles(files);
    return;
  }
  const input = h('input', { type: 'file', multiple: true, accept: isIOS ? undefined : '.zip,.rar,.7z,.json', class: 'hidden-input' });
  input.addEventListener('change', () => {
    const files = [...(input.files ?? [])];
    input.remove();
    if (files.length) void restoreFiles(files);
  });
  document.body.appendChild(input);
  input.click();
}

/** Puts back app-wide settings from a settings file. False when the file isn't one. */
export async function applySettingsBackup(text: string): Promise<boolean> {
  let data: SettingsBackup;
  try {
    data = JSON.parse(text) as SettingsBackup;
  } catch {
    return false;
  }
  if (!data || data.format !== 'rpg-player-settings' || !data.settings || typeof data.settings !== 'object') return false;
  const s = data.settings as Record<string, unknown>;
  for (const k of APP_SETTING_KEYS) {
    const v = s[k];
    if (v === undefined) continue;
    if (k === 'pinch-zoom' && typeof v === 'boolean') await putMeta(k, v);
    if (k === 'touch-layout' && v && typeof v === 'object') await putMeta(k, cleanLayout(v));
    if (k === 'gamepad-map' && v && typeof v === 'object') await putMeta(k, cleanPadMap(v));
  }
  return true;
}

async function restoreFiles(files: File[]): Promise<void> {
  const sorted = sortBackupFiles(files);
  const before = await listGames();
  const have = new Set(before.map((g) => safeFileTitle(g.title).toLowerCase()));
  const newGames = sorted.games.filter((g) => !have.has(g.base));
  const skipped = sorted.games.length - newGames.length;
  const haveRtps = new Set((await listRtps().catch(() => [])).map((r) => r.kind));
  const newRtps = sorted.rtps.filter((r) => !haveRtps.has(r.kind));

  if (!sorted.settings.length && !newRtps.length && !newGames.length) {
    await alertDialog(
      'Nothing to restore',
      skipped ? 'Every game in this backup is already in the app.' : 'No backup files were found. Pick the folder the app backed up to, or the files in it.',
    );
    return;
  }
  const parts = [
    newGames.length ? `${newGames.length} game${newGames.length === 1 ? '' : 's'} (with saves)` : '',
    newRtps.length ? `${newRtps.length} RTP${newRtps.length === 1 ? '' : 's'}` : '',
    sorted.settings.length ? 'app settings' : '',
  ].filter(Boolean);
  const ok = await confirmDialog(
    'Restore from backup?',
    `This adds ${parts.join(', ')}.${skipped ? ` ${skipped} game${skipped === 1 ? ' is' : 's are'} already in the app and will be left as they are.` : ''}`,
    'Restore',
  );
  if (!ok) return;

  // They are restoring a backup, so the first-game note about backups isn't needed.
  await putMeta('backup-note-shown', true).catch(() => {});
  const notes: string[] = [];
  let settingsDone = false;
  for (const f of sorted.settings) {
    if (await applySettingsBackup(await f.text()).catch(() => false)) {
      settingsDone = true;
      break;
    }
  }
  if (sorted.settings.length && !settingsDone) notes.push('The app settings file could not be read.');

  let rtpsDone = 0;
  for (const r of newRtps) {
    if (await addRtpQuietly(r.file)) rtpsDone++;
    else notes.push(`${RTP_LABELS[r.kind]} could not be added.`);
  }

  // Games, then each one's newest saves.
  const added = new Map<string, GameRecord>();
  let gamesDone = 0;
  for (const [i, g] of newGames.entries()) {
    const ids = new Set((await listGames()).map((x) => x.id));
    const go = await addGame(g.file, () => {}, newGames.length > 1 ? `${i + 1} of ${newGames.length}` : undefined);
    const rec = (await listGames()).find((x) => !ids.has(x.id));
    if (rec) {
      added.set(g.base, rec);
      gamesDone++;
    }
    if (!go) break; // cancelled
  }
  let savesDone = 0;
  for (const s of sorted.saves) {
    const rec = added.get(s.base);
    if (!rec) continue;
    try {
      await restoreSaves(rec, s.file);
      savesDone++;
    } catch (e) {
      notes.push(`Saves for ${rec.title}: ${e instanceof RestoreError ? e.message : (e as Error).message}`);
    }
  }

  const done = [
    gamesDone ? `${gamesDone} game${gamesDone === 1 ? '' : 's'}` : '',
    savesDone ? `newer saves for ${savesDone}` : '',
    rtpsDone ? `${rtpsDone} RTP${rtpsDone === 1 ? '' : 's'}` : '',
    settingsDone ? 'app settings' : '',
  ].filter(Boolean);
  await alertDialog(
    'Restore finished',
    h('div', null, h('p', null, done.length ? `Restored ${done.join(', ')}.` : 'Nothing was restored.'), notes.length ? h('ul', { class: 'notes' }, ...notes.map((n) => h('li', null, n))) : null),
  );
}

async function addRtpQuietly(file: File): Promise<boolean> {
  let cancel = () => {};
  const dlg = progressDialog(`Adding ${file.name}`, () => cancel());
  const running = importRtp(file, (p) => {
    const measured = p.phase !== 'reading' && p.phase !== 'finishing' && p.total > 0;
    dlg.update(p.phase === 'packing' ? 'Getting it ready for games…' : 'Copying files…', measured ? p.done / p.total : null, measured ? `${formatBytes(p.done)} of ${formatBytes(p.total)}` : undefined);
  });
  cancel = running.cancel;
  try {
    await running.done;
    return true;
  } catch {
    return false;
  } finally {
    dlg.close();
  }
}
