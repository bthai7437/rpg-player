# RPG Player

A free web app that plays RPG Maker games (MV, MZ, 2000, 2003, XP, VX and VX Ace)
on an iPhone, or in any modern browser. Add it to your Home Screen and it works
like an app, offline, with no App Store. Games and saves stay on your device:
nothing is uploaded.

- **Open the app:** https://rpg-player.pages.dev
- **Put it on an iPhone:** https://rpg-player.pages.dev/install.html

RPG Player doesn't come with any games. You add your own, as a `.zip`, `.rar`
or `.7z` of the game's folder.

## What it plays

| RPG Maker | Runs in | Notes |
| --- | --- | --- |
| MV, MZ | the game's own engine, in the browser | "PC mode" stands in for the desktop features (NW.js) that most PC releases use. |
| 2000, 2003 | [EasyRPG Player](https://easyrpg.org/) 0.8.1.1 | Games that rely on the RTP need the player's own copy (Settings, RTPs). |
| XP, VX, VX Ace | [mkxp-z](https://github.com/mkxp-z/mkxp-z) (libretro web build) | Experimental. Games that need the RTP need the player's own copy (Settings, RTPs), or stop with a message saying so. Needs cross-origin isolation (see `public/_headers`). |

**RTPs are not included.** RPG Maker's Run Time Packages belong to Kadokawa and
Enterbrain, so they are never part of this repository or the website. Players who
own one add it themselves: zip the installed RTP folder, then **Settings > RTPs > Add
an RTP**. The app tells which RTP it is (2000, 2003, XP, VX or VX Ace), keeps it in
the browser's private storage, and every game of that version uses it
(`src/shared/rtp.ts`). On your own PC, the optional home server (below) can also hand
your installed RTPs to the app.

## Build it

You need [Node.js](https://nodejs.org/) 22.12 or later.

```
npm install
npm run build      # the finished site is in dist/
npm test
```

`dist/` is a plain static site. The engine for XP/VX/VX Ace is split into 20 MB
pieces, because Cloudflare Pages allows at most 25 MiB a file.

## Publish it

The public site runs on Cloudflare Pages (free plan).

```
npx wrangler login   # once per computer
npm run deploy
```

`npm run deploy` publishes only what is committed and pushed to GitHub, so the
site always matches this source code. It builds the app, then uploads `dist/`
to the Pages project `rpg-player`. `public/_headers` sets the security headers,
and the cross-origin isolation headers the XP/VX/VX Ace engine needs.

## Home server (optional)

To play from your own Windows PC over home Wi-Fi instead, double-click
`Start RPG Player Server.cmd` (or run `npm run serve`). It serves the app over
HTTPS on your home network, with a certificate it makes for that network only
(`npm run cert`), and gives XP/VX/VX Ace games the RTPs installed on the PC.
Certificates, keys and RTPs stay on the PC: they are never committed.

## Licence

RPG Player is free software: you can share and change it under the terms of the
GNU General Public License, version 3 or (at your option) any later version.
See [LICENSE](LICENSE).

Additional permission under GNU GPL version 3 section 7: if you modify this
program, or any covered work, by linking or combining it with 7-Zip (or a
modified version of it), including its RAR decompression code, which is under
the unRAR licence restriction, the licensors of this program grant you
additional permission to convey the resulting work.

The app includes these programs, each under its own licence. Each folder below
holds the licence text and says where to get that program's source code:

| Part | Licence | Where |
| --- | --- | --- |
| EasyRPG Player 0.8.1.1 (web build) | GPL 3.0 or later | `public/runtime/easyrpg-player/` |
| mkxp-z with RetroArch (web build) | GPL 3.0 (mkxp-z: GPL 2.0 or later) | `public/rgss/mkxp-z/`, `public/licenses/mkxp-z/` |
| Nostalgist.js 0.23.0 | MIT | `src/runtime/rgss/vendor/` |
| 7-Zip 24.09 (npm `7z-wasm` 1.2.0) | LGPL 2.1 or later, plus the unRAR restriction | `public/licenses/7-zip/` |
| fflate | MIT | npm package `fflate` |

RPG Maker is a trademark of Gotcha Gotcha Games and KADOKAWA. RPG Player is not
affiliated with them.
