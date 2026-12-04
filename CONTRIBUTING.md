# Working on RPG Player

This file is for people who want to build, change or host RPG Player. If you
just want to play games, see the [README](README.md).

## How games run

| RPG Maker | Runs in | Notes |
| --- | --- | --- |
| MV, MZ | the game's own engine, in the browser | "PC mode" stands in for the desktop features (NW.js) that most PC releases use. |
| 2000, 2003 | [EasyRPG Player](https://easyrpg.org/) 0.8.1.1 | Uses the player's own RTP when a game needs it. |
| XP, VX, VX Ace | [mkxp-z](https://github.com/mkxp-z/mkxp-z) (libretro web build) | Experimental. Games that need the RTP stop with a message saying so if it's missing. Needs cross-origin isolation (see `public/_headers`). |

**RTPs are not included.** RPG Maker's Run Time Packages belong to Kadokawa and
Enterbrain, so they are never part of this repository or the website. Players
add their own zip in Settings; the app tells which RTP it is, keeps it in the
browser's private storage, and every game of that version uses it
(`src/shared/rtp.ts`).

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

The public site runs on Cloudflare Pages (free plan). Merging a pull request
into `main` publishes it: GitHub Actions (`.github/workflows/publish.yml`) runs
the type check, the tests and the build, then uploads `dist/` to the Pages
project `rpg-player`. Nothing is published if any of them fails, and pull
requests get the same checks without being published. To publish `main` again
by hand, open Actions > Publish > Run workflow.

The workflow needs two repository secrets (Settings > Secrets and variables >
Actions): `CLOUDFLARE_API_TOKEN`, a Cloudflare account API token with the
"Cloudflare Pages: Edit" permission, and `CLOUDFLARE_ACCOUNT_ID`.

To publish from a computer instead:

```
npx wrangler login   # once per computer
npm run deploy
```

`npm run deploy` publishes only what is committed and pushed to GitHub, so the
site always matches this source code. It runs the same checks, builds the app,
then uploads `dist/`. `public/_headers` sets the security headers, and the
cross-origin isolation headers the XP/VX/VX Ace engine needs.

## Linking devices

**Settings > Link a device** (`src/app/link/`) connects two devices directly
with WebRTC. To find each other, they swap one encrypted message each through
`/api/link`, a Cloudflare Pages Function (`functions/api/link`, code in
`server/link-signal.mjs`). It keeps each message for at most 10 minutes, in a D1
database. The home server does the same in memory. `public/_routes.json` makes
only `/api/*` run the function, so the rest of the site stays plain static files.

One-time setup in the Cloudflare dashboard (free plan):

1. **Storage & Databases > D1 > Create database**, named `rpg-player-link`.
   The function makes its table itself.
2. **Workers & Pages > rpg-player > Settings > Bindings > Add > D1 database**:
   variable name `LINK_DB`, database `rpg-player-link`. Do it for Production.
3. Publish again (Actions > Publish > Run workflow) so the binding takes effect.

Until then, Link a device says it isn't set up on this site.

Devices find their way to each other with Cloudflare's free STUN server
(`stun.cloudflare.com`). That works on the same Wi-Fi and on most home
networks. Some mobile networks block direct connections; for those, a TURN
relay can pass the (still encrypted) data along. It is off unless you set
`TURN_KEY_ID` and `TURN_KEY_API_TOKEN` (a Cloudflare Realtime TURN key) as
Pages variables. Cloudflare TURN is free for the first 1,000 GB a month, then
$0.05 per GB, and anyone using the public site would use that allowance.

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
