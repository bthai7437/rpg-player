/** The library: the list of games, and adding new ones. */
import { encodingLabel, TEXT_ENCODINGS } from '../runtime/easyrpg/game-info';
import { getRgssGameReady } from '../runtime/rgss/prepare';
import { getSaves, listGames, putGame } from '../shared/db';
import { ENGINE_LABELS, isRgss, type GameRecord } from '../shared/types';
import { autoBackupSoon, backUpChanges, folderStatus, markSavesBackedUp, onAutoBackupChange, reminderDue, resumeFolder, firstGameNote, setAskToBackUp, showBackupWhy, snoozeReminder } from './auto-backup';
import { agoText } from '../shared/backup-files';
import { backUpGames } from './backup-ui';
import { coverUrl, upgradeCovers } from './covers';
import { actionSheet, alertDialog, confirmDialog, progressDialog, toast } from './dialogs';
import { formatBytes, h, icon, isIOS, isStandalone } from './dom';
import { canAddFolder, droppedItems, pickGameFolder } from './folder-pick';
import { deleteGame, ImportFailure, importGame, type ImportProgress } from './importer';
import { isFolderSource, type ImportSource } from '../import/protocol';
import { beforeSyncTime, restoreBeforeSync } from './link/sync';
import { navigate } from './router';
import { exportSaves, RestoreError, restoreSaves, shareOrDownload } from './saves';
import { forgetGameInWorker } from './sw-client';

const ENGINE_SHORT: Record<string, string> = { mv: 'MV', mz: 'MZ', rm2k: '2000/2003', xp: 'XP', vx: 'VX', vxace: 'VX Ace' };

let busy = false;

/**
 * What the Add game picker offers. iPhone greys out files that match none of
 * these, so both extensions and the types iOS gives rar and 7z files are listed.
 */
const GAME_ARCHIVES = [
  '.zip',
  '.rar',
  '.7z',
  'application/zip',
  'application/x-zip-compressed',
  'application/vnd.rar',
  'application/x-rar-compressed',
  'application/x-rar',
  'application/x-7z-compressed',
].join(',');

/**
 * iPhones grey out files of a type they don't know (.rar, .7z, .rpgsave, .lsd…)
 * when a file picker lists the types it accepts. So there every file can be
 * picked, and the app checks what it got.
 */
const pickerAccept = (types: string): string | undefined => (isIOS ? undefined : types);

export function libraryView(root: HTMLElement): () => void {
  const urls: string[] = [];
  let disposed = false;
  const grid = h('div', { class: 'grid' });
  const banner = h('div');
  const stopBanner = backupBanner(banner);
  const fileInput = h('input', {
    type: 'file',
    accept: pickerAccept(GAME_ARCHIVES),
    class: 'hidden-input',
    // Several at once, e.g. to bring back a folder of backups.
    multiple: true,
    onChange: () => {
      const files = [...(fileInput.files ?? [])];
      fileInput.value = '';
      void addGames(files, refresh);
    },
  });

  const page = h(
    'div',
    { class: 'page library' },
    h(
      'header',
      { class: 'topbar' },
      h('h1', null, 'RPG Player'),
      h('button', { class: 'icon-btn', 'aria-label': 'Settings', onClick: () => navigate('/settings') }, icon('gear')),
    ),
    installHint(),
    banner,
    h(
      'div',
      { class: 'toolbar' },
      h('button', { class: 'btn primary', onClick: () => chooseAdd() }, icon('plus'), h('span', null, 'Add game')),
    ),
    grid,
    fileInput,
  );
  root.append(page);

  /** Add game: asks file or folder where folders can be picked, else opens the file picker straight away. */
  function chooseAdd() {
    if (busy) return;
    if (!canAddFolder()) {
      fileInput.click();
      return;
    }
    actionSheet('Add game', [
      { label: 'From a file (.zip, .rar, .7z)', icon: 'upload', onClick: () => fileInput.click() },
      { label: 'From a folder', icon: 'folder', onClick: () => void addFromFolder() },
    ]);
  }

  async function addFromFolder() {
    try {
      const folder = await pickGameFolder();
      if (folder) await addGame(folder, refresh);
    } catch (e) {
      await alertDialog("Couldn't open this folder", String((e as Error)?.message ?? e));
    }
  }

  // Desktop browsers: drop a zip or a game folder anywhere on the page.
  const onDragOver = (e: DragEvent) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
      page.classList.add('dropping');
    }
  };
  const onDragLeave = () => page.classList.remove('dropping');
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    page.classList.remove('dropping');
    void droppedItems(e.dataTransfer).then((items) => addGames(items, refresh));
  };
  page.addEventListener('dragover', onDragOver);
  page.addEventListener('dragleave', onDragLeave);
  page.addEventListener('drop', onDrop);

  async function refresh() {
    const games = await listGames();
    // Covers from older versions are Blobs; they become bytes before anything saves these records again.
    await upgradeCovers(games);
    if (disposed) return;
    games.sort((a, b) => (b.lastPlayedAt ?? b.addedAt) - (a.lastPlayedAt ?? a.addedAt));
    for (const u of urls.splice(0)) URL.revokeObjectURL(u);
    grid.replaceChildren();
    if (games.length === 0) {
      grid.append(
        h(
          'div',
          { class: 'empty' },
          icon('gamepad', 48),
          h('h2', null, 'No games yet'),
          h(
            'p',
            null,
            canAddFolder()
              ? 'Tap Add game and pick a .zip, .rar or .7z of an RPG Maker MV, MZ, 2000, 2003, XP, VX or VX Ace game, or an unzipped game folder. It stays on this device, and nothing is uploaded.'
              : 'Tap Add game and pick a .zip, .rar or .7z of an RPG Maker MV, MZ, 2000, 2003, XP, VX or VX Ace game. It stays on this device, and nothing is uploaded.',
          ),
          canAddFolder()
            ? null
            : h('p', { class: 'small' }, isIOS ? 'To add an unzipped game folder, update iOS to 18.4 or later, or zip it first: in the Files app, touch and hold the folder and tap Compress.' : 'This browser can’t pick folders. Zip the game folder first.'),
          h('p', { class: 'small' }, 'Games can run their own code inside the app, so only add games from people and sites you trust.'),
        ),
      );
      return;
    }
    for (const g of games) grid.append(card(g));
  }

  function card(g: GameRecord): HTMLElement {
    const letter = () => h('span', { class: 'placeholder' }, (g.title.trim()[0] ?? '?').toUpperCase());
    let cover: Node;
    if (g.cover) {
      const url = coverUrl(g.cover);
      urls.push(url);
      // A picture that can't be shown falls back to the letter, never a broken-image icon.
      const img = h('img', { src: url, alt: '', class: g.coverFit === 'contain' ? 'contain' : '', onError: () => img.replaceWith(letter()) });
      cover = img;
    } else {
      cover = letter();
    }
    return h(
      'article',
      { class: 'card' },
      h('button', { class: 'cover', 'aria-label': `Play ${g.title}`, onClick: () => play(g) }, cover),
      h(
        'div',
        { class: 'card-body' },
        h('div', { class: 'card-text' }, h('div', { class: 'card-title' }, g.title), h('div', { class: 'card-meta' }, `${ENGINE_SHORT[g.engine] ?? g.engine} · ${formatBytes(g.sizeBytes)}`)),
        h('button', { class: 'icon-btn', 'aria-label': `Options for ${g.title}`, onClick: () => void options(g, refresh) }, icon('dots')),
      ),
    );
  }

  void refresh();
  // Left out of built copies altogether: __DEV_TOOLS__ is false there, so the bundler drops this and exposeDevTools.
  if (__DEV_TOOLS__ && LOCAL_TEST_HOSTS.has(location.hostname) && new URLSearchParams(location.search).has('dev')) exposeDevTools(refresh);

  return () => {
    disposed = true;
    stopBanner();
    for (const u of urls) URL.revokeObjectURL(u);
  };
}

/**
 * A line above the games about backups: "paused" when the browser needs an OK
 * to keep writing to the backup folder, or the weekly reminder where backups
 * can't be automatic. Empty otherwise.
 */
function backupBanner(el: HTMLElement): () => void {
  let gen = 0;
  const render = async () => {
    const my = ++gen;
    const folder = await folderStatus().catch(() => null);
    if (my !== gen) return;
    if (folder?.folder && folder.permission !== 'granted') {
      el.replaceChildren(
        h(
          'div',
          { class: 'hint backup-hint' },
          icon('save', 18),
          h('span', null, `Automatic backup is paused. Allow the app to use "${folder.folder}" again.`),
          h('button', { class: 'btn secondary', onClick: () => void resumeFolder() }, 'Allow'),
        ),
      );
      return;
    }
    const due = await reminderDue().catch(() => null);
    if (my !== gen) return;
    if (!due) return void el.replaceChildren();
    if (due.ask) {
      el.replaceChildren(
        h(
          'div',
          { class: 'hint backup-hint' },
          icon('save', 18),
          h('span', null, h('strong', null, 'Back up now? '), due.lastAt ? `You have new saves since your last backup (${agoText(due.lastAt)}).` : 'Your games and saves aren\'t backed up yet.', ' ', h('button', { class: 'link-btn', onClick: () => void showBackupWhy() }, 'Why?')),
          h('button', { class: 'btn primary', onClick: () => void backUpChanges() }, 'Back up'),
          h('button', { class: 'btn secondary', onClick: () => void snoozeReminder() }, 'Later'),
          h('button', { class: 'btn secondary', onClick: () => void setAskToBackUp(false).then(() => toast('Won\'t ask again. You can turn it back on in Settings.')) }, "Don't ask again"),
        ),
      );
      return;
    }
    el.replaceChildren(
      h(
        'p',
        { class: `backup-line${due.count ? ' due' : ''}` },
        icon('save', 16),
        ` Last backup: ${agoText(due.lastAt)}. `,
        h('button', { class: 'link-btn', onClick: () => void backUpChanges() }, 'Back up'),
        ' · ',
        h('button', { class: 'link-btn', onClick: () => void showBackupWhy() }, 'Why?'),
      ),
    );
  };
  void render();
  return onAutoBackupChange(() => void render());
}

function installHint(): Node | null {
  if (!isIOS || isStandalone) return null;
  return h(
    'div',
    { class: 'hint' },
    icon('info', 18),
    h(
      'span',
      null,
      'Add RPG Player to your Home Screen (Share, then "Add to Home Screen"). In a browser tab, iPhone can delete your games and saves after a week without a visit. ',
      h('a', { href: '/install.html' }, 'How to install'),
    ),
  );
}

function play(g: GameRecord) {
  g.lastPlayedAt = Date.now();
  void putGame(g);
  navigate(`/play/${g.id}`, true);
}

function phaseText(p: ImportProgress, folder: boolean): string {
  if (p.phase === 'reading') return folder ? 'Reading the folder…' : 'Reading the archive…';
  if (p.phase === 'unpacking') return 'Unpacking the archive…';
  if (p.phase === 'finishing') return 'Finishing up…';
  return 'Copying game files…';
}

/** Adds games one after another. Stops at the first one cancelled. */
async function addGames(files: ImportSource[], refresh: () => Promise<void> | void): Promise<void> {
  for (const [i, f] of files.entries()) {
    const ok = await addGame(f, refresh, files.length > 1 ? `${i + 1} of ${files.length}` : undefined);
    if (!ok) return;
  }
}

/** Adds one game. False when it was cancelled (or another is being added). */
export async function addGame(file: ImportSource, refresh: () => Promise<void> | void, count?: string): Promise<boolean> {
  if (busy) return false;
  busy = true;
  let cancel = () => {};
  const dlg = progressDialog(count ? `Adding ${count}: ${file.name}` : `Adding ${file.name}`, () => cancel());
  const running = importGame(file, (p) => {
    const measured = p.phase === 'copying' || p.phase === 'unpacking';
    const found = p.phase === 'reading' && isFolderSource(file) && p.done > 0 ? `${p.done.toLocaleString()} files found` : undefined;
    dlg.update(phaseText(p, isFolderSource(file)), measured && p.total > 0 ? p.done / p.total : null, measured ? `${formatBytes(p.done)} of ${formatBytes(p.total)}` : found);
  });
  cancel = running.cancel;
  try {
    const out = await running.done;
    dlg.close();
    await refresh();
    const n = out.savesImported;
    const r = out.restoredSaves;
    const extra =
      r !== undefined
        ? ` from a backup${r ? `, with ${r} saved item${r === 1 ? '' : 's'}` : ''}`
        : n
          ? `. ${n} save${n === 1 ? '' : 's'} from the PC version came with it`
          : '';
    toast(`Added ${out.game.title}${extra}.`);
    autoBackupSoon();
    // XP, VX and VX Ace: the engine and RTP from the PC now, so the game can start offline.
    if (isRgss(out.game.engine)) void getRgssGameReady(out.game);
    if (out.result.warnings.length) {
      await alertDialog('Added, with notes', h('ul', { class: 'notes' }, ...out.result.warnings.map((w) => h('li', null, w))));
    }
    await firstGameNote().catch(() => {});
    return true;
  } catch (e) {
    dlg.close();
    const err = e as ImportFailure;
    if (err.code === 'cancelled') return false;
    await alertDialog(count ? `Couldn't add ${file.name}` : "Couldn't add this game", friendlyImportError(err));
    return true;
  } finally {
    busy = false;
  }
}

function friendlyImportError(e: ImportFailure): string {
  switch (e.code) {
    case 'storage-full':
      return `${e.message} Delete a game you no longer play, or free up space on the device.`;
    case 'failed':
      return `Something went wrong: ${e.message}`;
    default:
      return e.message;
  }
}

async function options(g: GameRecord, refresh: () => Promise<void>) {
  const beforeSync = await beforeSyncTime(g.id).catch(() => null);
  actionSheet(g.title, [
    { label: 'Play', icon: 'play', onClick: () => play(g) },
    { label: 'Back up game', icon: 'save', onClick: () => void backUpGames([g]) },
    { label: 'Back up saves', icon: 'save', onClick: () => void backup(g) },
    { label: 'Restore saves…', icon: 'upload', onClick: () => pickRestore(g) },
    ...(beforeSync ? [{ label: 'Saves before sync', icon: 'reload', onClick: () => void savesBeforeSync(g, beforeSync) }] : []),
    { label: 'About this game', icon: 'info', onClick: () => void info(g) },
    ...(g.engine === 'mv' || g.engine === 'mz'
      ? [{ label: `PC mode: ${g.nwjs === false ? 'off' : 'on'}`, icon: 'gear', onClick: () => void togglePcMode(g, refresh) }]
      : []),
    ...(g.engine === 'rm2k'
      ? [{ label: `Text language: ${encodingLabel(g.easyrpg?.encoding)}`, icon: 'gear', onClick: () => pickTextEncoding(g, refresh) }]
      : []),
    {
      label: 'Delete game',
      icon: 'trash',
      danger: true,
      onClick: async () => {
        const ok = await confirmDialog(
          `Delete ${g.title}?`,
          'This removes the game and its saves from this device. Back up the game first if you want to keep them.',
          'Delete',
          true,
        );
        if (!ok || busy) return;
        busy = true;
        // No Cancel: a half-deleted game can't be played anyway.
        const dlg = progressDialog(`Deleting ${g.title}`);
        dlg.update('Deleting files…', null);
        let shown = 0;
        let frame = 0;
        const show = (n: number) => {
          shown = n;
          if (frame) return;
          frame = requestAnimationFrame(() => {
            frame = 0;
            const total = Math.max(g.fileCount, shown);
            dlg.update('Deleting files…', total > 0 ? shown / total : null, `${Math.min(shown, total).toLocaleString()} of ${total.toLocaleString()} files`);
          });
        };
        try {
          await deleteGame(g.id, show);
          forgetGameInWorker(g.id);
        } catch (e) {
          dlg.close();
          await refresh();
          await alertDialog("Couldn't delete this game", `Something went wrong: ${(e as Error).message}. Try again.`);
          return;
        } finally {
          cancelAnimationFrame(frame);
          busy = false;
        }
        dlg.close();
        await refresh();
        toast(`Deleted ${g.title}.`);
      },
    },
  ]);
}

/**
 * PC mode makes the game believe it runs as its PC release (with file access).
 * Most downloaded games are PC releases, so it is on unless turned off here.
 */
async function togglePcMode(g: GameRecord, refresh: () => Promise<void>) {
  const on = g.nwjs !== false;
  const ok = await confirmDialog(
    on ? 'Turn off PC mode?' : 'Turn on PC mode?',
    on
      ? 'PC mode lets games made for computers use their files and window, as they would on a PC. Most downloaded games need it. Turn it off only if this game works better without it. Saves stay the same either way.'
      : 'PC mode lets games made for computers use their files and window, as they would on a PC. Most downloaded games need it. Saves stay the same either way.',
    on ? 'Turn off' : 'Turn on',
  );
  if (!ok) return;
  await putGame({ ...g, nwjs: on ? false : undefined });
  forgetGameInWorker(g.id);
  await refresh();
  toast(`PC mode is ${on ? 'off' : 'on'} for ${g.title}.`);
}

/** 2000/2003 games: the player works out the text encoding, but it can be set when a game's text looks garbled. */
function pickTextEncoding(g: GameRecord, refresh: () => Promise<void>) {
  const current = g.easyrpg?.encoding;
  const choose = async (code: string | undefined) => {
    const { encoding: _previous, ...rest } = g.easyrpg ?? {};
    const easyrpg = code ? { ...rest, encoding: code } : rest;
    await putGame({ ...g, easyrpg: Object.keys(easyrpg).length ? easyrpg : undefined });
    forgetGameInWorker(g.id);
    await refresh();
    toast(`Text language for ${g.title}: ${encodingLabel(code)}.`);
  };
  const mark = (on: boolean) => (on ? ' (current)' : '');
  actionSheet('Text language. Change it only if the game shows garbled text.', [
    { label: `Automatic${mark(!current)}`, onClick: () => void choose(undefined) },
    ...TEXT_ENCODINGS.map((e) => ({ label: `${e.label}${mark(e.code === current)}`, onClick: () => void choose(e.code) })),
  ]);
}

async function backup(g: GameRecord) {
  const file = await exportSaves(g);
  if (!file) {
    await alertDialog('No saves yet', `${g.title} has no saves on this device yet.`);
    return;
  }
  // Sharing needs a fresh tap, so ask for one.
  const ok = await confirmDialog(
    'Backup ready',
    `"${file.name}" holds all saves for this game. It also works with the PC version (copy the ${g.engine === 'rm2k' ? '.lsd files' : isRgss(g.engine) ? 'Save files' : 'save folder'} inside it into the game's folder).`,
    isIOS ? 'Save or share' : 'Download',
  );
  if (!ok) return;
  await shareOrDownload(file);
  await markSavesBackedUp(g).catch(() => {});
}

/** Puts back the saves a sync with a linked device replaced (see link/sync.ts). */
async function savesBeforeSync(g: GameRecord, at: number) {
  const ok = await confirmDialog(
    'Put back saves from before the sync?',
    `This game's saves go back to how they were before the last sync with another device (${new Date(at).toLocaleString()}). The saves it has now are kept, so you can switch back the same way.`,
    'Put back',
  );
  if (!ok) return;
  try {
    const n = await restoreBeforeSync(g.id);
    toast(`Put back ${n} saved item${n === 1 ? '' : 's'} for ${g.title}.`);
  } catch (e) {
    await alertDialog("Couldn't put them back", (e as Error).message);
  }
}

function pickRestore(g: GameRecord) {
  const input = h('input', { type: 'file', accept: pickerAccept('.zip,.rpgsave,.rmmzsave,.lsd,.rxdata,.rvdata,.rvdata2,application/zip'), class: 'hidden-input' });
  input.addEventListener('change', async () => {
    const f = input.files?.[0];
    input.remove();
    if (!f) return;
    const existing = (await getSaves(g.id)).length;
    if (existing > 0) {
      const ok = await confirmDialog(
        'Restore saves?',
        `Saves from "${f.name}" will replace or add to the ${existing} saved items this game has on this device.`,
        'Restore',
      );
      if (!ok) return;
    }
    try {
      const n = await restoreSaves(g, f);
      toast(`Restored ${n} saved item${n === 1 ? '' : 's'} for ${g.title}.`);
    } catch (e) {
      await alertDialog("Couldn't restore", e instanceof RestoreError ? e.message : `Something went wrong: ${(e as Error).message}`);
    }
  });
  document.body.appendChild(input);
  input.click();
}

async function info(g: GameRecord) {
  const saves = await getSaves(g.id);
  const rows: Array<[string, string]> = [
    ['Made with', `${ENGINE_LABELS[g.engine]}${g.engineVersion ? ` ${g.engineVersion}` : ''}`],
    ['Size', `${formatBytes(g.sizeBytes)} in ${g.fileCount.toLocaleString()} files`],
    ['Saved items', String(saves.length)],
    ['Added', new Date(g.addedAt).toLocaleString()],
    ['From', g.sourceName ?? '—'],
  ];
  if (g.encrypted?.images || g.encrypted?.audio) rows.push(['Encrypted', [g.encrypted.images && 'images', g.encrypted.audio && 'audio'].filter(Boolean).join(', ')]);
  const body = h(
    'div',
    null,
    h('dl', { class: 'info' }, ...rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
    g.warnings?.length ? h('ul', { class: 'notes' }, ...g.warnings.map((w) => h('li', null, w))) : null,
  );
  await alertDialog(g.title, body);
}

/**
 * Where the test hooks below may be turned on (with ?dev in the address): a
 * copy of the app running on this computer, as test scripts use it. Never on
 * the public site or the home server.
 */
const LOCAL_TEST_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether this copy of the app has the test hooks at all (set in vite.config.ts):
 * only "npm run dev", or a copy built for testing with VITE_DEV_TOOLS=1 (never
 * deploy that one).
 */
declare const __DEV_TOOLS__: boolean;

/** Test hooks for scripts that drive a local copy of the app (see LOCAL_TEST_HOSTS). */
function exposeDevTools(refresh: () => Promise<void>) {
  (window as unknown as Record<string, unknown>).__rpgpDev = {
    async importUrl(url: string) {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const name = decodeURIComponent(url.split('/').pop() || 'game.zip');
      await addGame(new File([blob], name, { type: 'application/zip' }), refresh);
      return (await listGames()).map((g) => ({ id: g.id, title: g.title, engine: g.engine, files: g.fileCount }));
    },
    listGames,
  };
}
