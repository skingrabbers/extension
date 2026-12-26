# Skin Grabbers companion

Open source code of the Skin Grabbers browser extension for Chrome and Firefox. It lets
skingrabbers.com show and organise your CS2 inventory and storage units, and change items once you
approve it, through your own Steam account.

This repository (`skingrabbers/extension`) is a read-only mirror of the companion extension's
source. Each release is published here as one commit and one tag (`v<version>`), with the built
extension attached to the GitHub release of the same name. Development happens in a private
repository. Pull requests here cannot be merged; if you send one, it may be applied upstream by
hand and show up in a later release.

## What it does

The extension runs a Steam client inside your browser, so the site can work with your inventory
without ever seeing your Steam login.

- **Sign-in.** You add an account by scanning a QR code with the Steam mobile app. Steam returns a
  refresh token for that account. The token stays in the extension's local storage
  (`chrome.storage.local`) and is never sent to skingrabbers.com.
- **Steam connection.** The extension asks `api.steampowered.com` for Steam's connection servers,
  connects to one over a WebSocket, signs in with the stored token, and talks to the CS2 Game
  Coordinator through it. The socket runs in a hidden `steamcommunity.com/robots.txt` frame,
  because Steam only accepts connections from its own origins. In Chrome the frame sits in an
  offscreen document; in Firefox it sits in the extension's background page.
- **The site.** A content script on `https://skingrabbers.com` pages passes messages between the
  page and the extension. It runs in the top window only, not in frames, and the extension checks
  the sender's origin again before it answers. The site can ask for your inventory and storage
  unit contents and start the actions below.
- **Confirmations.** These actions open a confirmation window drawn by the extension itself, and
  nothing happens until you approve it there: renaming an item with a name tag, removing a name
  tag, trade-ups, applying, scraping, slabbing and unslabbing stickers, and attaching and
  detaching charms. So does removing an account when the site asks for it. The window names each
  item from the extension's own copy of your inventory and marks the site's label as the site's.
  Your click there creates a one-time approval for exactly that command; the part of the extension
  that talks to Steam refuses any of these commands without one.
  Only one window opens at a time. Patches and free rewards are in the message contract, but the extension
  refuses them as not implemented.
- **No confirmation window.** Moving items into or out of storage units and renaming a storage
  unit run when the site asks; these change no item permanently and can be undone. Store
  purchases are authorised on Steam's own checkout page, never by the extension.
- **Limits.** Item-changing requests run one at a time, with at most 1,000 per hour. Name tags,
  stickers, charms, trade-ups and store purchases also need skingrabbers.com to have approved them
  for the current CS2 build; if that check fails, they are off.
- **Idle disconnect.** The Steam session disconnects after a period with no site activity. It
  never takes the session over from a game you are playing elsewhere.

### Permissions

| Permission | Browser | Why |
|---|---|---|
| `storage` | both | Your added accounts and their refresh tokens, connection state, pending store orders, recent item actions and a short diagnostics log |
| `alarms` | both | The idle disconnect timer |
| `offscreen` | Chrome | The hidden document that holds the Steam connection |
| `https://api.steampowered.com/*` | both | Steam's server list and the QR sign-in API |
| Content script on `https://skingrabbers.com/*` | both | Passes messages between the site and the extension, top window only |
| Content script on `https://steamcommunity.com/robots.txt` | both | The frame the Steam connection runs in; no other Steam page is touched |

Chrome shows these as "Read and change your data on api.steampowered.com, skingrabbers.com, and
steamcommunity.com". Firefox has no offscreen documents, so its build leaves that permission out.

Item images in confirmation windows load only from Steam's image hosts
(`community.akamai.steamstatic.com`, `community.cloudflare.steamstatic.com`).

## Layout

- `src/`: the extension (`background/` service worker or event page, `steam_runtime/` Steam client
  and Game Coordinator, `popup/`, `confirm/`, `offscreen/`, `content_scripts/`, `static/`
  manifest and assets)
- `vendor/types/companion/`: the message contract shared with the site, copied from the private
  repository
- `proto/steam.proto`: the Steam and CS2 protobuf messages used, with their sources;
  `src/steam_runtime/proto/steam_pb.ts` is generated from it with `protoc-gen-es` (`buf.gen.yaml`)
- `scripts/`: build steps (copy static files, write each browser's manifest, check the output) and
  `item_names.ts`, which refreshes the bundled item names from ByMykel's CSGO-API
- `dev/`: a local test page for development builds
- `test/`: unit tests

## Build

You need [Bun](https://bun.sh) 1.5.0 (the `packageManager` field in `package.json`),
`git`, and `zip` for packaging. Other Bun versions may produce different output. Releases are
built on Ubuntu Linux (GitHub Actions `ubuntu-latest`).

```sh
git clone https://github.com/skingrabbers/extension.git && cd extension
git checkout v<version>
bun install --frozen-lockfile
bun run build
```

One build makes both browsers' extensions: `dist/chrome/` and `dist/firefox/`. They hold the same
files; only `manifest.json` differs. `bun run test` runs the unit tests. `bun run package` writes
`companion-chrome.zip` and `companion-firefox.zip`. `bun run build:dev` makes a development build
that also accepts `http://localhost` pages; do not use it with your real account.

## Release files

- `skingrabbers-companion-<version>-chrome.zip`: the Chrome extension (Load unpacked).
- `skingrabbers-companion-firefox.xpi`: the Firefox extension, signed by Mozilla for
  self-distribution. Mozilla signs each version after the release goes out, usually within
  minutes and sometimes a day or more later; the file is attached to the release once it is
  signed.
- `skingrabbers-companion-<version>-firefox.zip`: the same Firefox build unsigned, for comparing.
  Firefox does not install it.
- `SHA256SUMS`: the SHA-256 of every file above.

## Verify a release

Every file you build should be byte-identical to the release you are checking.

1. Build the release's tag as above.
2. Download the release files and `SHA256SUMS` from this repository's releases. Check them with
   `sha256sum --ignore-missing -c SHA256SUMS`.
3. Unpack each into its own folder and compare:

   ```sh
   mkdir release-chrome release-firefox
   unzip -q skingrabbers-companion-<version>-chrome.zip -d release-chrome
   unzip -q skingrabbers-companion-<version>-firefox.zip -d release-firefox
   diff -r dist/chrome release-chrome
   diff -r dist/firefox release-firefox
   ```

   No output means the build matches.

4. The signed `.xpi` is the same build plus Mozilla's signature in a `META-INF/` folder:

   ```sh
   mkdir release-xpi
   unzip -q skingrabbers-companion-firefox.xpi -d release-xpi
   diff -r -x META-INF dist/firefox release-xpi
   ```

A copy installed from the Chrome Web Store can differ only in files the store adds: a
`_metadata/` folder, and `key` or `update_url` entries in `manifest.json`.

## Security issues

Email help@skingrabbers.com. Please do not open a public issue for a security problem.

## License

Copyright (C) 2026 Skin Grabbers

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU Affero General Public License as published by the Free Software Foundation, version 3.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without
even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License along with this program.
If not, see <https://www.gnu.org/licenses/>.

### What you may do

In short, and `LICENSE` decides wherever this summary falls short: you may use, study, change and
share this code, including for commercial purposes. If you share it, changed or not, you must
share the complete source of your version under the same license and keep the copyright and
license notices. If you change it and let people use your version over a network, you must offer
them its source too. It comes with no warranty.

`src/static/THIRD_PARTY_NOTICES.txt` lists the third-party code the extension bundles or adapts,
with their licenses.
