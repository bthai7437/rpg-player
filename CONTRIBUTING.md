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

## Cloud saves (Google Drive)

Cloud saves (`src/app/cloud-sync.ts`) need a small server part, because Google
only gives a lasting sign-in to a client that keeps a secret, which a web page
can't. It runs as a Cloudflare Pages Function (`functions/api/gdrive/`, code in
`src/cloud/gdrive-server.ts`), free on Cloudflare's plan, and is published with
the site. It stores nothing of the player's: their sign-in is encrypted with a
key made from the client secret and kept by the app on their device. The app
only talks to `/api/gdrive`, so the pages keep their strict `connect-src 'self'`.
Until it is set up, Settings doesn't show Cloud saves.

To set it up for your own copy:

1. In [Google Cloud console](https://console.cloud.google.com/), create a
   project, then enable the **Google Drive API** (APIs & Services > Library).
2. **Google Auth Platform > Branding:** app name, support email, and your site's
   address as the home page. **Audience:** External, then **Publish app**.
   **Data Access > Add or remove scopes:** add `.../auth/drive.appdata`. It is
   a non-sensitive scope, so Google doesn't need to review the app.
3. **Clients > Create client:** type Web application. Under Authorized redirect
   URIs add `https://<your site>/api/gdrive/callback`. Copy the client ID and
   the client secret.
4. In Cloudflare: **Storage & databases > Workers KV > Create**, named for
   example `rpg-player-cloud`.
5. In the Pages project, **Settings > Variables and Secrets:** add
   `GOOGLE_CLIENT_ID` (text) and `GOOGLE_CLIENT_SECRET` (secret). **Settings >
   Bindings > Add > KV namespace:** variable name `CLOUD_KV`, the namespace
   from step 4. Then publish again (Actions > Publish > Run workflow).

The home server doesn't run the server part, so Cloud saves stay hidden there.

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
