# Popup & Overlay Blocker

## [⬇ Download for Firefox](https://raw.githubusercontent.com/FoxVR-sudo/filmizip-adblock-popup-remover/main/popup-overlay-blocker.xpi)

Open the downloaded file in Firefox to install it - drag it onto a Firefox
window, or press `Ctrl+O` and pick it. It is signed by Mozilla, so it installs
in ordinary Firefox and updates itself from then on.

The file is `popup-overlay-blocker.xpi` in this repository, so the link above
always points at the current build and is safe to share.

Browser extension for Firefox, Chrome, Edge and other Chromium-based browsers.

Current release: `2.3.0`

## What it does

- blocks popunder windows opened through `window.open` on `filmizip.com`
- blocks click traps: invisible new-tab anchors laid over the page, and links
  carrying affiliate click ids
- guards `window.open` in every same-origin frame and the legacy
  three-argument `document.open`, so a popunder cannot fetch a clean
  `window.open` from a freshly inserted `about:blank` iframe
- blocks navigation started by script instead of by your click -
  `anchor.click()`, a dispatched click event, `form.submit()` - when it goes
  to an ad or affiliate URL, or opens another site in a new tab. That is what
  an invisible click-catcher over the player does: it builds a link in script
  and clicks it for you.
- stops known ad networks (PopAds, Propeller, DoubleClick, ...) from loading
  at all, inside Filmizip tabs
- removes ad slots and full-screen ad interstitials injected at runtime
- stops the tracker iframes that the `vidmoly.biz` player injects around the video before playback
- defuses invisible links laid over the player: a see-through, page-sized link
  to another site is made click-through before you reach it, and a click that
  lands on one anyway is stopped, so it reaches the player underneath
- closes any tab a Filmizip page opens onto another site unless you clicked
  a visible link to it - whatever trick opened it (`window.open`, an
  invisible link over the player, a form, ...)
- works by itself: no setup, nothing to enable per player
- protects any other film site too: open it and press *Protect this site*
  in the popup
- one switch to turn it off, and a list of what was blocked on the current tab
- badge counter showing how many items were blocked on the current tab
- per-feature switches and console logging under "Advanced", for diagnosing a leak

## Supported sites

`filmizip.com`, and every video player and ad frame it embeds, whatever
domain that frame comes from.

Filmizip serves its players from short-lived, rotating domains (`q8y5z.com`,
`vidstream.uns.bio`, `vidz.playerp2p.com`, ...), and the players nest ad
frames of yet other domains, so no fixed list of hosts can cover them.
Versions before `2.2.0` asked the user to grant each player host from the
popup; in practice nobody could find the right host to enable, and the ad
frames nested inside a player were missed even when they did.

So the extension now asks for site access once, at install, and scopes itself
to Filmizip tabs instead of to a host list:

- on any other website's own page both scripts return immediately - nothing
  is patched and nothing is written to the page
- in a frame on an unknown host, the scripts ask the background whether the
  frame's tab is a Filmizip tab (from `sender.tab.url`) and stay inert unless
  it is
- the network rules are limited to Filmizip as the initiator, and to the ids
  of the tabs that currently show Filmizip

### Other sites

Any other site can be added from the popup: open it, click the toolbar icon
and press **Protect this site**. The tab reloads and the site is treated
exactly like Filmizip, its players and ad tabs included. The same button reads
**Stop protecting …** on a site you added, and *Advanced → Your sites* lists
them all with a *Remove* button.

Only the bare host name is stored, in `storage.local`. For those sites the
background registers the same two scripts once more
(`scripting.registerContentScripts`), behind `site-marker.js`, which tells them
that this page's own top frame is to be protected. The copies the manifest
injects everywhere still leave every other website alone. Adding a site needs
no new permission, so it takes effect at once.

Poki support was removed in `2.0.0`.

## How it works

The first line is network blocking. `background.js` keeps a small set of
`declarativeNetRequest` rules that refuse requests to known ad networks, so
their popunder code is never downloaded. Each rule exists twice: as a dynamic
rule limited by `initiatorDomains` to Filmizip and vidmoly, which is in place
before any page loads, and as a session rule limited by `tabIds` to the tabs
currently showing Filmizip, which covers the rotating player hosts and the ad
frames inside them. The tab rules are rebuilt as Filmizip tabs open, navigate
and close; all rules are removed while blocking or the "Ad networks" switch is
off.

Everything not on that list is handled in the page. Two content scripts run
at `document_start`:

- `content.js` (isolated world) removes ad containers and overlays. It scans only
  the subtrees a `MutationObserver` reports as added, throttled to one pass per
  200 ms, so no layout-forcing full-document sweep runs on every mutation.
- `page-script.js` runs in the **MAIN world** via the manifest's `"world": "MAIN"`,
  which is how it reaches the page's own `window.open` and `Node.prototype`.
  Nothing is injected at runtime and no code is fetched, so `web_accessible_resources`
  is not needed.

`window.open` is not blanket-disabled. A call is allowed only when it is
same-origin, happens within one second of a trusted user gesture, and is the
first open for that gesture. Every popunder fails at least one of those checks,
while ordinary `<a target="_blank">` links are untouched because they never go
through `window.open`.

The toolbar toggle writes `enabled` to `storage.local`. The content script
mirrors it onto `<html data-popup-blocker="on|off">`, which `style.css` and the
MAIN-world script both read - one flag reaching CSS, DOM cleanup and the
`window.open` guard. Blocking is the default, so nothing flashes while storage
resolves. The page can write that attribute too, so the content script watches
it and puts back any value it did not set itself.

## Diagnosing whether it worked

Ad networks rotate creatives and cap how often a popunder is shown per visitor,
so the same page can be ad-free on one load and not on the next **regardless of
this extension**. Two things make the difference observable:

- **The badge.** A number on the toolbar icon means the extension blocked that
  many things on this tab. An empty badge means it blocked nothing - either the
  page served no ads, or something got through.
- **Console logging.** Turn on "Log to console" in the popup and reload. Blocked
  items are logged in red; anything the guard deliberately *allowed*
  (`ALLOWED window.open`, `ALLOWED new-tab click`) is logged in orange by the
  MAIN-world script. An orange line right before an unwanted tab opens
  identifies the leak exactly.

To compare fairly, always test the same URL in a fresh profile (`web-ext run`
creates one per launch) or clear cookies and localStorage between runs -
otherwise frequency capping, not the extension, decides what you see.

## Privacy

No data is collected, stored or transmitted. The extension makes no network
requests of its own, and its network rules only ever block - they never
redirect, rewrite or log a request.

It holds access to all sites (`host_permissions: ["*://*/*"]`) because the
players it protects live on domains that change every few weeks. It uses that
access for three things only: to run inside frames of Filmizip tabs (and of
the sites you add), to read a tab's address to tell whether it is one of
them, and - with
`webNavigation` - to see which tab opened a new one, so an ad tab opened from
Filmizip can be closed. On every other site the
scripts exit before doing anything. Access can be withdrawn in `about:addons`;
the popup then says the players are unprotected and offers it back.

The list of blocked items shown in the popup is kept per tab in
`storage.session`, which lives in memory, is never written to disk, is cleared
when the tab closes or the browser exits, and is never sent anywhere.

## Development

```sh
npm install
npm test              # jsdom tests for the guard, content script and background
npm run lint          # web-ext lint - run this before every AMO upload
npm start             # launches Firefox with the extension loaded
npm run build         # dist/popup_overlay_blocker-<version>.zip        (Firefox)
npm run build:chrome  # dist/popup_overlay_blocker-<version>-chrome.zip (Chrome/Edge)
```

`manifest.json` is the **Firefox** source of truth. Chrome needs a different
background key and ignores the gecko settings, and each browser warns about the
other's keys, so `scripts/build-chrome.mjs` derives the Chrome manifest at build
time instead: it swaps `background.scripts` for `background.service_worker`,
drops `browser_specific_settings` and adds `minimum_chrome_version`. Edit only
`manifest.json`; the Chrome variant regenerates from it.

## Signing for permanent installation

A temporary add-on (`about:debugging` → Load Temporary Add-on, and everything
`web-ext run` loads) is removed when Firefox restarts, **and its optional host
permissions go with it**. For an install that survives a restart the package has
to be signed.

Put the credentials in a `.env` file next to `package.json`:

```sh
cp .env.example .env      # then edit .env
npm run sign
```

`.env` is gitignored, and `scripts/sign.mjs` passes the values to `web-ext`
through the environment rather than as arguments - command-line arguments show
up in shell history and in the process list, environment variables do not.
Anything already exported in the shell wins over the file, which is what a CI
job wants.

Keys come from <https://addons.mozilla.org/developers/addon/api/key/>. Treat the
secret like a password: anyone holding it can upload and sign add-ons under this
account. If it is ever pasted somewhere it should not be, revoke it on that page
and generate a new pair - revoking is instant and costs nothing.

`npm run sign` uses the **unlisted** channel: AMO signs the package and returns
it, without publishing it in the store or putting it through review. The signed
`.xpi` lands in `dist/` and installs permanently by opening it in Firefox.
`npm run sign:listed` is the same call for a public store listing.

Bump `version` in `manifest.json` before every signing run - AMO refuses a
version it has already seen. `npm run sign` regenerates `updates.json` from
that version first, and renames the signed file from AMO's internal upload id
to `popup-overlay-blocker-<version>.xpi`, which is the name the update manifest
points at.

Releasing a new version, in order:

1. Bump `version` in `manifest.json` and `package.json`
2. `npm test && npm run lint && npm run sign`
3. Commit `popup-overlay-blocker.xpi` and `updates.json` together, push to `main`

That is the whole release. Both files are written by `npm run sign`, and
committing them in one go is what keeps them consistent: `updates.json`
announces a version, and the `.xpi` sitting next to it *is* that version.

A release that adds a permission does not update silently. Firefox holds it
and shows a notice in the ☰ menu until the user accepts the new permission;
until then they stay on the previous version. `2.2.0` is such a release - it
adds `declarativeNetRequest`, `webNavigation` and access to all sites - so
mention it wherever users get release news.

Publishing a GitHub release as well is optional and changes nothing - the
download link and the update check both read from the default branch, not from
a tag.

`npm run lint` passes `--self-hosted`, because `update_url` is only allowed for
self-hosted add-ons. `npm run lint:listed` is the stricter check to use if this
is ever submitted for a public AMO listing - that route needs `update_url`
removed, since AMO then serves updates itself.

## Install (users)

Use the [download link at the top](#-download-for-firefox), then open the file in
Firefox - drag it onto a Firefox window, or `Ctrl+O`, or ☰ → Add-ons and themes
→ gear icon → *Install Add-on From File…*

It is signed by Mozilla, so ordinary Firefox installs it without any config
changes, and it survives a restart.

Firefox shows the permissions once, while installing - accept them, and that
is all. There is nothing to set up: open a film on filmizip.com and the
protection is already running, players included.

Updates are automatic. `browser_specific_settings.gecko.update_url` points at
`updates.json` on the default branch, Firefox polls it, and installs the build
committed next to it.

## Install for testing

Firefox:

1. Open `about:debugging#/runtime/this-firefox`
2. Click `Load Temporary Add-on`
3. Select `manifest.json`

Chrome or Edge:

1. Run `npm run build:chrome`
2. Open the extensions page
3. Enable `Developer mode`
4. Click `Load unpacked`
5. Select `build/chrome` (not the repository root - that holds the Firefox manifest)

## Browser requirements

- Firefox 128+ (and Firefox for Android 128+) - `"world": "MAIN"` in content scripts
- Chrome / Edge 111+ - same reason

## Publishing to addons.mozilla.org

1. Bump `version` in `manifest.json` and `package.json` - AMO rejects duplicate versions
2. `npm run lint`, then `npm run build`
3. Upload the `dist/*.zip` at <https://addons.mozilla.org/developers/addon/submit/distribution>
4. Answer "no" to the minified/bundled code question - no source upload is required
5. In the notes to reviewers, state that the MAIN-world script is loaded by the
   manifest, no remote code is used, and no data is collected
6. Expect a question about `host_permissions: ["*://*/*"]`. Answer that the
   video players Filmizip embeds live on domains that rotate every few weeks,
   that the scripts exit immediately on any page outside a Filmizip tab, and
   that the per-host opt-in of earlier versions failed real users
7. `declarativeNetRequest` is used for block rules only, each limited by
   `initiatorDomains` to Filmizip or by `tabIds` to open Filmizip tabs

`browser_specific_settings.gecko` carries the add-on id, the minimum version and
`data_collection_permissions: { required: ["none"] }`, which AMO requires as an
explicit no-data-collection declaration.

Upload the artifact from `npm run build`, not the one from `npm run build:chrome`.
`npm run lint` must report zero errors **and zero warnings** - Firefox rejects
unknown manifest keys, including `_`-prefixed comment keys that Chrome tolerates.

## Author

Made by **[FoxVR-sudo](https://github.com/FoxVR-sudo)**.

Bug reports and leaking popunders are welcome as
[issues](https://github.com/FoxVR-sudo/filmizip-adblock-popup-remover/issues) -
the "Copy list" button in the popup gives exactly what is needed to report one.
