# Vendored: Nostalgist.js 0.23.0

`nostalgist.js` is the unmodified `dist/nostalgist.js` from the npm package
nostalgist@0.23.0 (https://nostalgist.js.org/, https://github.com/arianrhodsandlot/nostalgist),
sha256 745a0fbef6b65213ba88b133251f891365507cda42caf56c180f169c0d28b665
(package tarball sha256 529099b3993111b6f6f80e645f5321b5fd7c38734e54806ab8830b3e602e23ca).

License: MIT, Copyright (c) 2023 arianrhodsandlot (see `nostalgist-LICENSE.txt`).
It bundles `ini` (ISC, Isaac Z. Schlueter and contributors) and `path-browserify` (MIT).

It is kept here rather than in package.json so the RPG Maker XP/VX/VX Ace player is
pinned to the exact version it was tested with. `nostalgist.d.ts` declares only the
parts RPG Player uses. Nostalgist can download cores, ROMs and shaders from public
CDNs when it is given names instead of files; RPG Player always hands it files, so it
never does.
