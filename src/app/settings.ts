/** Settings and information: storage space, protection from clearing, version, credits. */
import { listGames } from '../shared/db';
import { listRtps, RTP_LABELS, type RtpKind, type RtpRecord } from '../shared/rtp';
import { backupWhy, backUpChanges, backUpToFolder, folderStatus, linkFolder, onAutoBackupChange, askToBackUp, resumeFolder, setAskToBackUp, unlinkFolder } from './auto-backup';
import { agoText } from '../shared/backup-files';
import { cancelLink, cloudAvailable, cloudStatus, linkGoogleDrive, onCloudChange, syncNow, unlinkCloud } from './cloud-sync';
import { backUpGames } from './backup-ui';
import { restoreFromBackup } from './restore-all';
import { alertDialog, confirmDialog, progressDialog, toast } from './dialogs';
import { canPickFolder } from './game-backup';
import { formatBytes, h, icon, isIOS, isStandalone } from './dom';
import { controllerDialog } from './gamepad';
import { navigate } from './router';
import { importRtp, removeRtp } from './rtp';
import { workerInfo } from './sw-client';

/** Where the app's source code is published (the GNU GPL asks for it to be easy to find). */
const SOURCE_URL = 'https://github.com/bthai7437/rpg-player';

export function settingsView(root: HTMLElement): () => void {
  const storage = h('dl', { class: 'info' }, h('dt', null, 'Space used'), h('dd', null, '…'));
  const appInfo = h('dl', { class: 'info' }, h('dt', null, 'Version'), h('dd', null, '…'));
  const protect = h('div');
  const rtpList = h('div');
  const auto = h('div', { class: 'auto-backup' });
  const stopAuto = onAutoBackupChange(() => void renderAuto());
  const cloud = h('section', { class: 'cloud', hidden: true });
  const stopCloud = onCloudChange(() => void renderCloud());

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
      !isStandalone
        ? h(
            'section',
            null,
            h('h2', null, 'Install the app'),
            h(
              'p',
              null,
              isIOS
                ? 'Open the Share menu, then tap "Add to Home Screen". The app then opens full screen, works offline and keeps your games. Games in a browser tab are kept separately.'
                : 'Choose Install app from the browser menu, or click the install icon in the address bar. The app then opens in its own window and works offline.',
            ),
            h('p', null, h('a', { href: '/install.html' }, 'Step-by-step guide')),
          )
        : null,
      h('section', null, h('h2', null, 'Storage'), storage, protect),
      h(
        'section',
        null,
        h('h2', null, 'Backups'),
        backupWhy(),
        h(
          'p',
          { class: 'small' },
          canPickFolder()
            ? 'Copies each game, with its saves and settings, to a folder you pick as a .zip. To restore, add the .zip with Add game.'
            : 'Copies each game, with its saves and settings, to a .zip you can keep in Files or iCloud Drive. To restore, add the .zip with Add game.',
        ),
        h(
          'button',
          {
            class: 'btn secondary',
            onClick: async () => {
              const games = await listGames();
              if (games.length === 0) return void toast('No games to back up yet.');
              await backUpGames(games);
            },
          },
          'Back up all games',
        ),
        auto,
        h('h3', { class: 'restore-heading' }, 'Restore'),
        h('p', { class: 'small' }, canPickFolder() ? 'Puts back everything from a backup folder: games, saves, RTPs and app settings. Games already in the app are left as they are.' : 'Pick all the files in your backup folder to put back games, saves, RTPs and app settings. Games already in the app are left as they are.'),
        h('button', { class: 'btn secondary', onClick: () => void restoreFromBackup() }, 'Restore from backup'),
      ),
      cloud,
      h(
        'section',
        null,
        h('h2', null, 'RTPs (Run Time Packages)'),
        h(
          'p',
          { class: 'small' },
          'Many 2000, 2003, XP, VX and VX Ace games need RPG Maker\'s RTP. RPG Player can\'t include it, so add your own copy here once and every game will use it.',
        ),
        rtpList,
        h(
          'details',
          { class: 'small rtp-help' },
          h('summary', null, 'How do I get an RTP?'),
          h(
            'ol',
            null,
            h('li', null, 'On a Windows PC, install the RTP: it comes with RPG Maker (Steam or other), and the official RPG Maker website offers each one as a free download.'),
            h(
              'li',
              null,
              'Find the installed RTP folder. Usually: XP "C:\\Program Files (x86)\\Common Files\\Enterbrain\\RGSS\\Standard", VX "…\\RGSS2\\RPGVX", VX Ace "…\\RGSS3\\RPGVXAce". For 2000/2003, the "RTP" folder of the RTP install.',
            ),
            h('li', null, 'Right-click the folder, choose "Compress to ZIP file", and send the zip to your phone (AirDrop, iCloud Drive, email…).'),
            h('li', null, 'Tap "Add an RTP" and pick the zip. The app works out which RTP it is.'),
          ),
          h('p', null, 'The installer itself (.exe) only runs on Windows, so add the installed folder, not the installer. For 2000/2003, add the RTP in the same language as the game (English or Japanese), since their file names differ.'),
        ),
      ),
      h(
        'section',
        null,
        h('h2', null, 'Game controllers'),
        h(
          'p',
          { class: 'small' },
          'Pair a Bluetooth controller (Xbox, PlayStation and others), start a game and press any button. Touch controls hide while it is connected.',
        ),
        h('button', { class: 'btn secondary', onClick: () => void controllerDialog() }, 'Controller buttons'),
      ),
      h('section', null, h('h2', null, 'App'), appInfo),
      h(
        'section',
        null,
        h('h2', null, 'About'),
        h('p', null, 'Plays RPG Maker MV, MZ, 2000, 2003, XP, VX and VX Ace games. Games and saves stay on this device.'),
        h(
          'p',
          { class: 'small' },
          'Free software under the GNU GPL, version 3 or later. ',
          h('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener' }, 'Source code'),
          '.',
        ),
        h('p', { class: 'small' }, 'RPG Maker is a trademark of Gotcha Gotcha Games and KADOKAWA. RPG Player is not affiliated with them.'),
        h(
          'details',
          { class: 'small licences' },
          h('summary', null, 'Licences'),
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
    await renderAuto();
    await renderCloud();
    await renderRtps();
    const info = await workerInfo();
    appInfo.replaceChildren(
      h('dt', null, 'Version'),
      h('dd', null, info?.version ?? 'not installed yet'),
      h('dt', null, 'Game file access'),
      h('dd', null, info ? (info.relay ? 'through the app window (fallback)' : 'direct') : '—'),
    );
  })();

  return () => {
    stopAuto();
    stopCloud();
  };

  async function renderCloud() {
    const st = await cloudStatus();
    if (!st.link && !(await cloudAvailable())) {
      cloud.hidden = true;
      return;
    }
    cloud.hidden = false;
    const intro = h(
      'p',
      { class: 'small' },
      'Keeps your saves and app settings in your own Google Drive, so you can carry on playing on another device. Games aren\'t copied: add them on each device. Free; uses a tiny bit of your Drive space.',
    );
    if (!st.link) {
      cloud.replaceChildren(
        h('h2', null, 'Cloud saves'),
        intro,
        st.pending
          ? h(
              'div',
              null,
              h('p', { class: 'small' }, 'Finish signing in to Google in the window that opened, then come back here.'),
              h(
                'div',
                { class: 'buttons' },
                h('button', { class: 'btn primary', onClick: () => void linkGoogleDrive() }, 'Open sign-in again'),
                h('button', { class: 'btn secondary', onClick: () => void cancelLink() }, 'Cancel'),
              ),
            )
          : h('div', { class: 'buttons' }, h('button', { class: 'btn primary', onClick: () => void linkGoogleDrive() }, 'Link Google Drive')),
      );
      return;
    }
    const link = st.link;
    cloud.replaceChildren(
      h('h2', null, 'Cloud saves'),
      h(
        'dl',
        { class: 'info' },
        h('dt', null, 'Google Drive'),
        h('dd', null, link.email ?? 'linked'),
        h('dt', null, 'Last sync'),
        h('dd', null, link.signedOut ? 'stopped' : agoText(st.lastAt)),
      ),
      link.signedOut ? h('p', { class: 'small error-text' }, 'Google signed RPG Player out. Link Google Drive again to keep syncing.') : '',
      !link.signedOut && st.error ? h('p', { class: 'small error-text' }, st.error) : '',
      h('p', { class: 'small' }, 'Saves sync by themselves: when the app opens, before a game starts, after you save, and when you leave a game. If the same save slot changed on two devices, the newer one is kept.'),
      h(
        'div',
        { class: 'buttons' },
        link.signedOut
          ? h('button', { class: 'btn primary', onClick: () => void linkGoogleDrive() }, 'Link again')
          : h('button', { class: 'btn primary', onClick: () => void syncNow({ pull: true, report: true }) }, 'Sync now'),
        h(
          'button',
          {
            class: 'btn secondary',
            onClick: async () => {
              if (await confirmDialog('Turn off cloud saves?', 'Saves on this device stay. Saves already in Google Drive stay there too.', 'Turn off')) await unlinkCloud();
            },
          },
          'Turn off',
        ),
      ),
    );
  }

  async function renderAuto() {
    if (canPickFolder()) {
      const st = await folderStatus();
      const intro = h('p', { class: 'small' }, 'Keeps a copy of everything in the app in a folder on this computer: games, saves, RTPs and settings. Each game is copied once. Saves are copied within about a minute of each save. Old copies are replaced, so the folder doesn\'t fill up.');
      if (!st.folder) {
        auto.replaceChildren(
          h('h3', null, 'Automatic backup'),
          intro,
          h('div', { class: 'buttons' }, h('button', { class: 'btn primary', onClick: () => void linkFolder().catch((e) => alertDialog("Couldn't open that folder", (e as Error).message)) }, 'Choose a folder')),
        );
        return;
      }
      const paused = st.permission !== 'granted';
      auto.replaceChildren(
        h('h3', null, 'Automatic backup'),
        h(
          'dl',
          { class: 'info' },
          h('dt', null, 'Folder'),
          h('dd', null, st.folder),
          h('dt', null, 'Last backup'),
          h('dd', null, paused ? 'paused' : agoText(st.lastAt)),
        ),
        paused ? h('p', { class: 'small' }, 'The browser needs your OK to use this folder again.') : '',
        st.error ? h('p', { class: 'small error-text' }, st.error) : '',
        h(
          'div',
          { class: 'buttons' },
          paused
            ? h('button', { class: 'btn primary', onClick: () => void resumeFolder() }, 'Allow')
            : h(
                'button',
                {
                  class: 'btn primary',
                  onClick: async () => {
                    const n = await backUpToFolder({ games: true, report: true });
                    if (n === null) toast('A backup is already running.');
                  },
                },
                'Back up now',
              ),
          h('button', { class: 'btn secondary', onClick: () => void linkFolder().catch((e) => alertDialog("Couldn't open that folder", (e as Error).message)) }, 'Change folder'),
          h(
            'button',
            {
              class: 'btn secondary',
              onClick: async () => {
                if (await confirmDialog('Turn off automatic backup?', `Files already in "${st.folder}" stay there.`, 'Turn off')) await unlinkFolder();
              },
            },
            'Turn off',
          ),
        ),
      );
      return;
    }
    const ask = await askToBackUp();
    const box = h('input', { type: 'checkbox', checked: ask, onChange: () => void setAskToBackUp(box.checked) });
    auto.replaceChildren(
      h('h3', null, 'Backup reminder'),
      h(
        'p',
        { class: 'small' },
        isIOS
          ? 'iPhone doesn\'t let apps save files on their own. The library shows when you last backed up, with a Back up link that saves new games, changed saves, RTPs and settings to Files. Each file keeps the same name, so choose Replace and old copies don\'t pile up.'
          : 'This browser doesn\'t let apps save files on their own. The library shows when you last backed up, with a Back up link that saves new games, changed saves, RTPs and settings.',
      ),
      h('label', null, box, h('span', null, 'Ask me when there are new saves (at most once a week)')),
      h('div', { class: 'buttons' }, h('button', { class: 'btn secondary', onClick: () => void backUpChanges() }, 'Back up changes')),
    );
  }

  async function renderRtps() {
    const have = await listRtps().catch(() => [] as RtpRecord[]);
    const order = Object.keys(RTP_LABELS) as RtpKind[];
    have.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
    const rows = have.map((r) =>
      h(
        'div',
        { class: 'rtp-row' },
        h('div', null, h('div', null, RTP_LABELS[r.kind]), h('div', { class: 'small' }, `${r.files.toLocaleString()} files, ${formatBytes(r.bytes)}`)),
        h(
          'button',
          {
            class: 'btn secondary',
            onClick: async () => {
              const ok = await confirmDialog(`Remove the ${RTP_LABELS[r.kind]}?`, 'Games that use it will miss some pictures and sounds until you add it again.', 'Remove', true);
              if (!ok) return;
              await removeRtp(r);
              toast(`Removed the ${RTP_LABELS[r.kind]}.`);
              await renderRtps();
            },
          },
          'Remove',
        ),
      ),
    );
    const input = h('input', {
      type: 'file',
      accept: isIOS ? undefined : '.zip,.rar,.7z,application/zip,application/x-zip-compressed',
      class: 'hidden-input',
      onChange: () => {
        const f = input.files?.[0];
        input.value = '';
        if (f) void addRtp(f);
      },
    });
    rtpList.replaceChildren(
      ...(rows.length ? rows : [h('p', { class: 'small' }, 'No RTPs added yet.')]),
      input,
      h('button', { class: 'btn primary', onClick: () => input.click() }, 'Add an RTP'),
    );
  }

  async function addRtp(file: File) {
    let cancel = () => {};
    const dlg = progressDialog(`Adding ${file.name}`, () => cancel());
    const running = importRtp(file, (p) => {
      const text =
        p.phase === 'reading' ? 'Reading the archive…' : p.phase === 'unpacking' ? 'Unpacking…' : p.phase === 'packing' ? 'Getting it ready for games…' : p.phase === 'finishing' ? 'Finishing up…' : 'Copying files…';
      const measured = p.phase !== 'reading' && p.phase !== 'finishing' && p.total > 0;
      dlg.update(text, measured ? p.done / p.total : null, measured ? `${formatBytes(p.done)} of ${formatBytes(p.total)}` : undefined);
    });
    cancel = running.cancel;
    try {
      const rec = await running.done;
      dlg.close();
      toast(`Added the ${RTP_LABELS[rec.kind]}. Games that need it can now use it.`);
    } catch (e) {
      dlg.close();
      const err = e as { code?: string; message?: string };
      if (err.code !== 'cancelled') await alertDialog("Couldn't add this RTP", err.message ?? String(e));
    }
    await renderRtps();
  }

  async function renderProtect() {
    const persisted = await navigator.storage?.persisted?.().catch(() => false);
    const note = h(
      'p',
      { class: 'small' },
      persisted
        ? 'Your games are protected from being cleared. Still back them up now and then.'
        : 'The browser may delete games and saves to free up space. On iPhone, Safari also deletes them after a week without a visit, unless you play from the Home Screen.',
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
