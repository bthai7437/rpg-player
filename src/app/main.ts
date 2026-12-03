import './styles.css';
import { startAutoBackup } from './auto-backup';
import { h } from './dom';
import { sweepUnfinishedImports } from './importer';
import { libraryView } from './library';
import { playerView } from './player';
import { startRouter } from './router';
import { settingsView } from './settings';
import { startServiceWorker } from './sw-client';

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
  startRouter(app, [
    [/^\/?$/, libraryView],
    [/^\/play\/([\w-]+)$/, playerView],
    [/^\/settings$/, settingsView],
  ]);
}
