# RPG Player

A free web app that plays RPG Maker games on any phone, tablet or computer,
in a modern browser. Add it to your Home Screen and it works like an app,
offline, with no app store. Your games and saves stay on your device: nothing
is uploaded, unless you turn on [cloud saves](#cloud-saves).

**Open the app: https://rpg-player.pages.dev**

RPG Player doesn't come with any games. You add your own.

## What it plays

| RPG Maker | Notes |
| --- | --- |
| MV, MZ | Most games just work. |
| 2000, 2003 | Games that use the RTP need your own copy of it (see [RTPs](#rtps)). |
| XP, VX, VX Ace | Experimental. Games that use the RTP need your own copy of it. |

## Install it

Installing is optional, since RPG Player also plays games in a normal browser
tab (not a private one). An installed app opens full screen or in its own
window, works without Wi-Fi, and is easy to find again. There's a step-by-step
guide at https://rpg-player.pages.dev/install.html.

### iPhone and iPad

Use Safari, Chrome, Edge or Firefox (iOS 17 or later).

1. Open https://rpg-player.pages.dev in your browser.
2. Open the browser's **Share** menu. In Safari on iOS 26 and later, tap **•••**
   next to the address first, then **Share**. In other browsers, **Share** is in
   the address bar or the browser's menu.
3. Tap **Add to Home Screen** (leave **Open as Web App** on if you see it), then **Add**.
4. Open RPG Player from your Home Screen.

On iPhone and iPad, always play from the Home Screen icon. It keeps its own
games and saves, separate from your browser's tabs, and the device is less
likely to clear them.

### Android

1. Open https://rpg-player.pages.dev in Chrome.
2. Open the browser menu (**⋮**) and tap **Add to Home screen** or **Install app**.
3. Open RPG Player from your Home Screen.

### Computer

- **Chrome or Edge:** click the install icon at the right of the address bar.
- **Safari on a Mac:** choose **File > Add to Dock**.
- **Other browsers:** play in a normal tab.

## Add a game

1. Get the game onto your device as a `.zip`, `.rar` or `.7z` of the game's
   folder, for example through iCloud Drive, OneDrive or Google Drive.
2. In RPG Player, tap **Add game** and pick the file.
3. Tap the game to play.

You can also add an unzipped game folder: tap **Add game**, then **From a folder**, or
drop it on the page on a computer. On iPhone and iPad this needs iOS 18.4 or
later; on older versions, zip the folder first in the Files app (touch and hold
it, then tap **Compress**). Wherever **From a folder** isn't offered, zip the folder first.

Games can run their own code inside the app, so **only add games from people and
sites you trust.**

Tap the **⋯** next to a game for more: back up or restore saves, see what the
game was made with, or delete it. MV and MZ games also have **PC mode**, which
most downloaded games need (it's on by default; turn it off only if a game works
better without it). 2000 and 2003 games have **Text language**, for when a game's
text looks garbled.

## RTPs

Many 2000, 2003, XP, VX and VX Ace games use pictures and sounds from RPG
Maker's RTP (Run Time Package) instead of carrying their own. The RTPs are
copyrighted, so RPG Player can't include them, but you can add your own copy
once and every game of that version uses it.

1. On a Windows PC, install the RTP. It comes with RPG Maker, and the official
   RPG Maker website offers each one as a free download.
2. Find the installed RTP folder. Usually:
   - XP: `C:\Program Files (x86)\Common Files\Enterbrain\RGSS\Standard`
   - VX: `...\Enterbrain\RGSS2\RPGVX`
   - VX Ace: `...\Enterbrain\RGSS3\RPGVXAce`
   - 2000/2003: the `RTP` folder of the RTP install
3. Right-click the folder, choose **Compress to ZIP file**, and send the zip to
   your phone.
4. In RPG Player, go to **Settings > RTPs > Add an RTP** and pick the zip. The
   app works out which RTP it is.

Add the installed folder, not the installer (`.exe`). For 2000/2003, add the RTP
in the same language as the game (English or Japanese).

## Controls

On a touch screen, on-screen controls appear over the game. Tap the round
button on screen to open the game menu, where you can:

- **Adjust touch controls:** drag a control to move it, or tap one to change its
  size or what it does (any game button or keyboard key). You can also add and
  remove buttons, change how see-through they are, or reset everything.
- **Hide touch controls** for a game, if you play with a keyboard or don't need them.
- **Turn on pinch zoom:** spread two fingers on the game to zoom in, pinch to
  zoom out.
- Restart the game, or go back to the library (and, on a computer, go full screen).

**Game controllers:** Xbox, PlayStation and other Bluetooth controllers work in
every game. Pair one in your device's Bluetooth settings, start a game, and press
any button. The touch controls hide while it's connected. To change what its
buttons do, use **Controller buttons** in Settings or the game menu.

On a computer, the game's normal keyboard controls work.

## Cloud saves

Your saves can follow you from one device to another (say, iPhone and
computer) through your own Google Drive. It's optional and free.

1. In **Settings > Cloud saves**, tap **Link Google Drive** and sign in.
2. Do the same on your other devices, with the same Google account.
3. Add the same game on each device. Games themselves aren't copied, only saves
   and app settings.

After that, saves sync by themselves: when the app opens, before a game starts,
within about a minute of saving, and when you leave a game. If the same save
slot changed on two devices, the newer one is kept. Saves are kept in a hidden
RPG Player folder in your Drive that only RPG Player can see, and use very little
space. **Turn off** stops syncing; saves already in Drive stay there (to delete
them, open Google Drive's **Settings > Manage apps**, find RPG Player, then
**Options > Delete hidden app data**).

Cloud saves aren't a full backup: they don't hold your games or RTPs. Keep
backing up as below.

## Keep your saves safe

> [!IMPORTANT]
> **Your games and saves live only in the app on that device.** Deleting the app
> from your Home Screen, or clearing the browser's website data, deletes them.
> On iPhone, apps can't save files by themselves, so back up now and then:
> tap **Back up** in the library, then **Save to Files**, and pick a folder in
> iCloud Drive (choose Replace if asked).

- **Automatic backup (Chrome or Edge on a computer):** in **Settings > Automatic
  backup**, pick a folder once. The app keeps a copy of every game, its saves,
  your RTPs and app settings there. Saves are copied within about a minute.
  Each file keeps the same name, so the folder doesn't fill up.
- **Everywhere else (iPhone, Safari, Firefox):** the library shows **Last
  backup: …** with a **Back up** link. When there are new saves, it asks (at
  most once a week, never during play). **Don't ask again** stops that.
- **Restore everything:** **Settings > Restore from backup**, then pick the
  backup folder (on iPhone, pick all the files in it). Games already in the app
  are left as they are.
- **One game:** tap **⋯** next to a game for **Back up game**, **Back up
  saves** or **Restore saves…** (which also loads save files from the PC version).
- **Settings > Protect my games** asks the device not to clear the app's storage
  when space runs low.

## Source code and licence

RPG Player is free software under the GNU General Public License, version 3 or
later. See [LICENSE](LICENSE). For building it, running your own copy, and the
licences of the programs it includes, see [CONTRIBUTING.md](CONTRIBUTING.md).

RPG Maker is a trademark of Gotcha Gotcha Games and KADOKAWA. RPG Player is not
affiliated with them.
