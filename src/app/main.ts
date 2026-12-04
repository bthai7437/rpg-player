import './styles.css';
import { startAutoBackup } from './auto-backup';
import { startCloudSync } from './cloud-sync';
import { h } from './dom';
import { sweepUnfinishedImports } from './importer';
import { libraryView } from './library';
import { playerView } from './player';
import { startRouter } from './router';
import { settingsView } from './settings';
import { startServiceWorker } from './sw-client';
import { deleteSave, getMeta, listGames, putMeta } from '../shared/db';

const app = document.getElementById('app')!;

function unsupported(reason: string) {
  app.replaceChildren(
    h(
      'div',
      { class: 'page' },
      h('h1', null, 'RPG Player'),
      h('p', null, reason),
      h('p', { class: 'small' }, 'Open this page in a current Safari, Chrome, Edge or Firefox (on iPhone, iOS 17 or later), using its https:// address.'),
    ),
  );
}

if (!window.isSecureContext) {
  unsupported('This page has to be opened over a secure (https) connection.');
} else if (!('serviceWorker' in navigator) || !navigator.storage?.getDirectory) {
  unsupported("This browser can't run the app: it's missing offline storage features.");
} else {
  startServiceWorker().catch((e) => console.error('Service worker failed', e));
  // Clear out games whose import was interrupted (e.g. the phone closed the app).
  setTimeout(() => void sweepUnfinishedImports().catch((e) => console.warn('Cleanup failed', e)), 3000);
  startAutoBackup();
  setTimeout(() => void removeOldAutosaves().catch(() => {}), 4000);
  startCloudSync();
  startRouter(app, [
    [/^\/?$/, libraryView],
    [/^\/play\/([\w-]+)$/, playerView],
    [/^\/settings$/, settingsView],
  ]);
}

/**
 * For a day (3 Dec 2026) MV and MZ games had an autosave slot, stored with
 * their saves as "rpgp-autosave". It was taken out; this removes any that were
 * made, once, so they don't show up in the game's storage or in backups.
 */
async function removeOldAutosaves() {
  if (await getMeta<boolean>('old-autosaves-removed')) return;
  for (const g of await listGames()) await deleteSave(g.id, 'ls', 'rpgp-autosave');
  await putMeta('old-autosaves-removed', true);
}
