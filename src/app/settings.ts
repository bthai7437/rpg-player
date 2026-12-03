/** Settings and information: storage space, protection from clearing, version, credits. */
import { listGames } from '../shared/db';
import { toast } from './dialogs';
import { formatBytes, h, icon, isIOS, isStandalone } from './dom';
import { navigate } from './router';
import { workerInfo } from './sw-client';

/** Where the app's source code is published (the GNU GPL asks for it to be easy to find). */
const SOURCE_URL = 'https://github.com/bthai7437/rpg-player';

export function settingsView(root: HTMLElement): void {
  const storage = h('dl', { class: 'info' }, h('dt', null, 'Space used'), h('dd', null, '…'));
  const appInfo = h('dl', { class: 'info' }, h('dt', null, 'Version'), h('dd', null, '…'));
  const protect = h('div');

  root.append(
    h(
      'div',
      { class: 'page settings' },
      h(
        'header',
        { class: 'topbar' },
        h('button', { class: 'icon-btn', 'aria-label': 'Back', onClick: () => (history.length > 1 ? history.back() : navigate('/', true)) }, icon('back')),
        h('h1', null, 'Settings'),
      ),
      h('section', null, h('h2', null, 'Storage'), storage, protect),
      isIOS && !isStandalone
        ? h(
            'section',
            null,
            h('h2', null, 'Install on your iPhone'),
            h('p', null, 'In Safari, tap the Share button, then "Add to Home Screen". The app then opens full screen and works without Wi-Fi. Games added in Safari and on the home screen are kept separately.'),
            h('p', null, h('a', { href: '/install.html' }, 'Step-by-step guide')),
          )
        : null,
      h('section', null, h('h2', null, 'App'), appInfo),
      h(
        'section',
        null,
        h('h2', null, 'About'),
        h('p', null, 'RPG Player plays games made with RPG Maker MV, MZ, 2000, 2003, XP, VX and VX Ace. Games and saves stay on this device: nothing is uploaded.'),
        h(
          'p',
          { class: 'small' },
          'RPG Player is free software: you can share and change it under the GNU General Public License, version 3 or later. ',
          h('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener' }, 'Source code'),
          '.',
        ),
        h('p', { class: 'small' }, 'RPG Maker is a trademark of Gotcha Gotcha Games and KADOKAWA. This app is not affiliated with them.'),
        h('p', { class: 'small' }, 'Includes fflate (MIT License) by Arjun Barrett.'),
        h(
          'p',
          { class: 'small' },
          '.rar and .7z games are unpacked with 7-Zip by Igor Pavlov (GNU LGPL; its RAR code is based on unRAR by Alexander Roshal): ',
          h('a', { href: '/licenses/7-zip/SOURCE.txt', target: '_blank', rel: 'noopener' }, 'source code and license'),
          '.',
        ),
        h(
          'p',
          { class: 'small' },
          'RPG Maker 2000 and 2003 games run in EasyRPG Player by the EasyRPG Project (GNU GPL version 3 or later): ',
          h('a', { href: '/runtime/easyrpg-player/SOURCE.txt', target: '_blank', rel: 'noopener' }, 'source code and license'),
          '.',
        ),
        h(
          'p',
          { class: 'small' },
          'RPG Maker XP, VX and VX Ace games run in mkxp-z (GNU GPL version 2 or later) with Ruby, inside the RetroArch web player (GNU GPL version 3), started by Nostalgist.js by arianrhodsandlot (MIT License): ',
          h('a', { href: '/licenses/mkxp-z/SOURCE.txt', target: '_blank', rel: 'noopener' }, 'source code and licenses'),
          '.',
        ),
      ),
    ),
  );

  void (async () => {
    const games = await listGames();
    const gameBytes = games.reduce((n, g) => n + g.sizeBytes, 0);
    const est = await navigator.storage?.estimate?.().catch(() => undefined);
    storage.replaceChildren(
      h('dt', null, 'Games'),
      h('dd', null, `${games.length} (${formatBytes(gameBytes)})`),
      ...(est?.usage !== undefined ? [h('dt', null, 'Space used'), h('dd', null, formatBytes(est.usage))] : []),
      ...(est?.quota ? [h('dt', null, 'Space available to the app'), h('dd', null, formatBytes(est.quota))] : []),
    );
    await renderProtect();
    const info = await workerInfo();
    appInfo.replaceChildren(
      h('dt', null, 'Version'),
      h('dd', null, info?.version ?? 'not installed yet'),
      h('dt', null, 'Game file access'),
      h('dd', null, info ? (info.relay ? 'through the app window (fallback)' : 'direct') : '—'),
    );
  })();

  async function renderProtect() {
    const persisted = await navigator.storage?.persisted?.().catch(() => false);
    const note = h(
      'p',
      { class: 'small' },
      persisted
        ? 'Your games are protected: the browser should not clear them to free up space. Keep save backups anyway, and on iPhone play from the Home Screen app (Safari tabs keep their own, separate storage).'
        : 'The browser may clear the app\'s storage if the device runs low on space. Ask it to keep your games:',
    );
    if (persisted) {
      protect.replaceChildren(note);
      return;
    }
    protect.replaceChildren(
      note,
      h(
        'button',
        {
          class: 'btn secondary',
          onClick: async () => {
            const ok = await navigator.storage?.persist?.().catch(() => false);
            toast(ok ? 'Storage protected.' : isIOS ? 'Add the app to your Home Screen to protect its storage.' : 'The browser declined. Try again after playing for a while.');
            await renderProtect();
          },
        },
        'Protect my games',
      ),
    );
  }
}
