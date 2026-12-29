# test/

End-to-end tests that drive a **real Chromium with the unpacked extension
loaded, against live youtube.com**. There is no unit-test layer — YouTube's
DOM is the thing under test, so the tests load real pages and assert on what
the content script did to them, and talk to the background service worker via
`chrome.runtime.sendMessage` from the extension's own options page.

## Running

```bash
npm install            # once — pulls playwright
npx playwright install chromium   # once — ~180MB, cached in ~/.cache/ms-playwright

npm test                       # run every *-test.mjs, print a summary
node test/run.mjs settings age # run only files whose name contains these
node test/settings-test.mjs    # run one directly
```

Needs **outbound network** (loads youtube.com). `npm run test:fast` runs the
files that don't (~20s). A failing file is run once more before it counts —
the summary marks "passed on 2nd try" — and `RETRY=0` turns that off. After
a day of runs YouTube may throttle this machine (`/channel/UC…` redirects to
Google's "unusual traffic" page): `enrich`, `gone`, `sweep` and `subs-scrape`
then fail on lookups reported as throttled. Wait it out.

`npm run test:canary` (`scripts/canary.mjs`) runs five live files that touch
the selectors and JSON paths YouTube has moved before — `datalayer-live`,
`ownpage`, `posts-playlists`, `mobile`, `settings` — and none that looks
channels up, so it is safe to run weekly. It skips (not fails) when YouTube
is unreachable or throttling, logs to `~/.cache/xrntube-canary/`, and sends a
desktop notification on failure. `node scripts/canary.mjs --install` adds a
weekly systemd user timer for it; `--uninstall` removes it.

## Contract

Each `*-test.mjs` is standalone: it launches its own persistent context
(`/tmp/bt-test-<pid>-<rand>`, cleaned by the OS), prints `ok: …` /
`FAIL: …` lines, and sets `process.exitCode` non-zero on any failure.
`EXT_PATH` is derived from the file's location, so the folder can move.

Six files don't follow that shape, and all six **run offline**:

- `locale-age-test.mjs` and `contextmenu-test.mjs` are **pure Node, no
  browser** — they slice `AGE_UNITS` + `parseAgeDays()` out of
  `shared/block-logic.js` and `ctxTargetFrom()` out of `background/background.js`
  respectively, and exercise them directly.
- `datalayer-test.mjs` needs a browser but **not YouTube and not the
  extension**: it loads `shared/constants.js`, `shared/block-logic.js` and
  `content/page-hook.js` into a page served by a Playwright route, plays the
  part of content.js using content.js's own lifted `judgeHookItem()`, and
  drives the hook through its real `ytInitialData` interception with
  synthetic response fixtures.
- `tilescope-test.mjs` needs a browser (it wants a real selector engine) but
  **not YouTube**: it lifts `tileChannels()` out of `content/content.js` and
  runs it against synthetic trees on `about:blank`, with no extension loaded.
  Those trees use YouTube's real tag names, which is safe *only* because the
  page isn't YouTube. On a YouTube page, YouTube's own components upgrade an
  element like `ytd-video-renderer` and wipe its children, so fixtures there
  use an unregistered name (`bt-test-tile`) or a plain `div`.
- `look-test.mjs` loads the **extension** and only opens its own options page
  and popup: the map, and what a palette or a phone breaks without an error.
- `subsfeed-test.mjs` loads the **extension** but never reaches YouTube:
  a Playwright route answers every `www.`/`m.youtube.com` request with a
  synthetic page, so the real content.js scrubs it as it would YouTube. Real
  tag names are safe there for the same reason as in `tilescope` — no YouTube
  code is on the page to upgrade them. `datatools-test` uses the same trick
  for the background's channel lookups (section 8b), and `watchscope-test`
  for watch, playlist and channel pages (www and m.youtube.com) whose
  descriptions mention blocked channels.

Lifting the function out of the shipped file, rather than copying it, is what
stops these drifting: rename or reshape the original and the test throws
instead of quietly passing.

## Slow by design

`navguard-test.mjs` is the longest file in the suite (~3 min): it walks every
URL shape a blocked channel and its videos are reachable by, and each case is
a real page load plus a settle window. It also waits ~7s after
`BLOCK_CHANNEL` for the background identity fetch that the `/channel/UC…`
case depends on. Don't shorten those waits to speed it up — a too-short wait
turns "the guard is broken" into "the page hadn't rendered yet", which is the
exact failure mode the file exists to catch.

## Known flaky assertions

`feedloop-test.mjs` — the two "must still page normally" assertions (cases 2
and 3) need YouTube to actually fire a continuation inside the scroll window,
and it sometimes serves enough on the first page not to bother: passing runs
have seen as few as 1 request. Observed failing once in a four-file sequence
and passing on the same sequence immediately after. Re-run before believing
it, and check *which* assertion failed — the curb's own assertions (0 further
fetches, sentinel gone, notice present) failing would be a real regression.

`settings-test.mjs` — "a Shorts-only search kept paging" allows 4 pages in 9s, and
YouTube has served 5 once, passing on the retry. Three 30s runs straight after
stopped at 2 or 3 pages and stayed stopped. The real bug was 6 or 7 pages in 9s and
never stopping, so count the pages over a longer wait before believing it.

## What isn't covered

No signed-in account is used or improvised, so: masthead Create/Notifications,
a real Subscriptions feed, personalized recommendations. Chromium only.
`m.youtube.com` is covered by `mobile-test` (phone emulation) only for
search, channel pages, the watch page's popup target and its related list and
action row, the bottom bar, and the ⋮-menu block. See the per-file matrix
below.

## Per-file coverage

Uses **synthetic data only** — never a real blocklist export (those are
personal data, and gitignored).

| file | what it checks |
|---|---|
| `settings-test`, `features-test`, `ui-hide-test` | 41 per-element toggles render/persist (39 on by default — `blockInEmbeds` and `sidebarCollapsed` are opt-in) to `bt_settings`; DNR home rule tracks `redirectHomepage`; the logo's href stays `/` with `logoToSubscriptions` off, and with it on a logo click reaches Subscriptions with **no document load** (the old href-only version got there too, via a reload); Shorts on/off live, and a search of nothing but Shorts stops paging them in (it used to fetch 7 more pages in 9s, which is why its Shorts check failed now and then); masthead / video-actions / voice / account / search-suggestions each remove+restore; the “Ask YouTube” AI button matched against the real markup YouTube ships for it (signed-in only, so the rule is applied to a synthetic copy rather than waited for on the page); the AI video-summary card hidden while a chapters card in the same element stays |
| `import-test`, `improve-test` | 4.7k-channel synthetic import in <0.5s, one write, the whole list in one local key with nothing in sync storage, idempotent re-import; an install still on the v1 layout (sync chunks + local overflow) migrates on the first load after a worker restart, old keys removed, other sync keys untouched |
| `oldformat-debug-test` | `convertOldBlockTube()` parses the original BlockTube export shape — names with parentheses or a line break, channel/video links, ids with a trailing `// note`, newline-joined string fields, title filters as keywords (regex too), `vidLength` as the length rule — and reports exactly the lines it can't import (`channelName`, `comment`, junk, a bad regex) while staying quiet about the do-nothing JS template; `?bt-debug` logs the banner + every removal's reason to the page console |
| `datatools-test` | the data tools, **no network needed**: import matching a channel by its *other* identity (no duplicate, missing fields filled in), the bulk `ids` forms of `SET_CHANNEL_MODE` / `SET_ENTRY_HIDDEN` / `ALLOW_CHANNEL`, `DELETE_DATA` (listed entries, tombstones, keywords + never-block) and `RESTORE_UNBLOCK {ts}` restoring the right record when another landed on top, a full backup → *Delete everything* (typed confirmation) → import round trip through the UI, a row's Delete + toast Undo, what `parseTargets()` reads out of pasted text, the Subscriptions age limit saving from its field (and riding through `DELETE_DATA`, the backup and the import), the age rule saving as you go, and the lookup-failure cleanup (gone + failed pre-selected, hidden-count opt-in, never a not-yet-looked-up channel; exact deletion; Undo), and two entries for one channel folding into one once an import pairs their identities (stricter mode, newer count, tombstone for the folded key); the cleanup dialog's groups (only *gone* pre-ticked — one-ID, no-count and hidden-count are opt-in, and the one-ID group says retries are pending); and the identity retry against a faked YouTube — a one-ID channel looked up days ago is asked again on opening the page and pairs up, one out of tries or tried an hour ago isn't, one that ran out of tries against an older lookup (no `idTriesV`) gets a fresh set and pairs up, and a headerless page that yields nothing isn't recorded; and the Subscriptions page's age field and its two checkboxes saving; and a keyword paste and a length save the browser refuses each say “Not saved” (not “Added”), and the next save once it takes writes stores without the refused keywords |
| `serversync-test` | sync through the real `server/xrntube-sync.py` on 127.0.0.1, **no network needed** (needs `python3` + `bcrypt`): two browser profiles — a wrong password refused readably, A pushes and B pulls channels and keywords, an unblock crosses as a tombstone, both writing at once keep both edits (the 412 path), one versioned document on disk; a settings switch / a keyword / a never-block entry changed on each device all survive on both, and a deletion of each crosses (three-way merge against `bt_sync_base`), the comment limit crosses, and so does the Subscriptions age limit — which a record written without it (an older device's) doesn't erase; **once both agree, another round of syncing pushes nothing** (the convergence check — a list-order mismatch once pushed every cycle), and every pull of such a round is a 304 (`?since=`), and a poll that lands beside a running pull doesn't pull again; a *Delete everything* crosses, the server lists its kept copies newest first, and restoring the last pre-wipe copy through options → Sync → *Restore an earlier copy…* brings every channel back on **both** devices, past the tombstones; a device clock an hour fast is corrected by the server's `Date` header (which the server must expose to CORS — before it did, the offset stayed 0 and the fast device's stamps beat even a later *Delete everything*); `/update/` serves `updates.xml` and the `.crx` without a login (the `.crx` never gzipped) and nothing else, while `/download/` still needs one; thirty wrong passwords sent at once from one address get ten checks and twenty 429s (counted after bcrypt, 18 of 30 were checked); a right login for another name, or a device syncing with its known password, doesn't give a guesser at the same address its guesses back (it cleared the whole address), and two right logins checked at once at an address with nine mistakes both get in (one got 429); a locked-out address is answered at once, and of twelve wrong logins at once only eight are held 2 s |
| `syncworker-test` | the worker's half of sync in **pure Node, no browser**: the real `background.js` and `server-sync.js` with `chrome.*` stubbed, against a fake server that can hold a download — a block, an unblock and a keyword added while the list downloads all survive the round and go out with its push, and the next round is a 304; the keyword and never-block lists in local storage, past synced storage's 8 KB an item: a bulk never-block of 200 saves, a merge that comes to 150 never-block channels and 400 keywords is stored and agreed (both were refused on every round), an install with both lists in synced storage has them moved on the worker's first start (once: a local copy already there stands) and pushes nothing after; with the browser refusing a write, a merge it won't store fails the round with nothing pushed and the base kept, so the next round doesn't delete the other device's never-block entries from the server (it did: 150 became 60), a bulk never-block, a keyword delete and a restore each say so (the restore keeping its undo record, the delete leaving none), and an import changes nothing at all — channel, keywords, never-block list, switches — then brings in all of it once the browser takes the write; a keyword and a never-block entry pulled and stored, then deleted on the other device before this device's push landed (a 412), stay deleted on the rerun instead of being pushed back; the sync status asked for between a push and the end of its round doesn't undo the version pushed (the next round is a 304), and connecting to another server mid-round waits for that round, so the old server's merge doesn't go to the new address; a worker woken within a minute of its last pull asks the server nothing (every wake used to run a round), and the poll alarm is created only when missing; a new password for the same server and user keeps the merge base, so a keyword deleted on another device stays deleted (it came back as a first-sync union), while another server, or the same one reset to an older version, still merges as a first sync; with the password box empty, another address or user is refused and sent nothing (the saved password went to whatever was typed), plain `http://` is refused except to localhost / 127.0.0.1, and a connection saved with `http://` to another machine sends nothing; a server clock 0.7 s off is left alone, one an hour off is taken and held through a reply 0.9 s further off; and an unblock of an entry stamped an hour ahead, and a block over such a tombstone, stand after a sync; a switch only a newer version knows rides through this one's merge — no push over it, carried along by a push for another switch, kept by a first sync (it was pushed stripped, and two versions would push at each other forever); from a YouTube tab, options-page messages are refused, and a block or unblock naming no channel key or video id of a tile's shape (no id, a path, an object) stores nothing (it stored `undefined`), while a UC id, an @handle and an 11-character video id still go through; the popup's counters come as two numbers (`GET_COUNTS`) and an embed's check as one yes or no (`EMBED_BLOCKED`: its video, its channel by either identity looked up once, never-block and a video-only exception applied), not the whole list; two unblocks at once both keep their undo record, and a restore landing beside a third unblock keeps that one's (it wrote back the log it had read); and with no YouTube tab open the polls come every 30 minutes (49 a day, not 480), a tab opening, a change made here or a failed round putting them back to 3 |
| `selfupdate-test` | updating itself, **no network needed**: the `.crx` `scripts/crx.mjs` builds has a CRX3 header whose signature verifies over the zip, an ID derived from the key, every shipped file byte for byte and `update_url` in its manifest (none in the zip's), and `updates.xml` names that ID, version, file and hash; a release goes out as `manifest.json`'s version, bumped past the server's only when the server already has it, and a checkout *behind* the server's version (2.1.6 with 2.1.7 live, which used to ship as 2.1.8) is refused; an unpacked copy (in a temp folder, developer mode on) answers *Up to date* from options → Sync → **Check now** with nothing new, reloads into the version its folder's manifest names when that changes — from Check now, and with nothing clicked on the worker's next start — and after a browser restart when the folder moved on while it was closed (a "Load unpacked" install, made from the `--load-extension` one by its location in `Preferences`: the browser alone runs the old worker code under the new manifest), and keeps the hourly `bt-update-check` alarm's schedule across a worker restart. A browser installing the `.crx` and taking an update from the server was checked by hand on Quetta (Android); and an installed copy's `checkForUpdate()`, lifted and run against a fake browser and server — nothing newer (same or older) never asks the browser, a newer version (2.1.10 over 2.1.9) asks once, an unreachable server is reported and asks nothing, and an `updates.xml` for another extension offers nothing |
| `release-test` | what stops `npm run release`, in **pure Node, no network**: `scripts/release-guard.mjs` refuses a tree that isn't `master` or has an edit or a file not added, refuses a missing key unless `--new-key` (and never replaces one), and reads the extension ID back out of an `updates.xml`; then the real `scripts/package.mjs --release` in a throwaway git copy, with a throwaway HOME and an `ssh` that only records its calls: no key stops it before the server with no key made (the old script made one and went on), a dirty tree likewise, `--new-key` makes the key (0600), and a key whose ID isn't the one the last `dist/updates.xml` names stops it before the server is reached |
| `sweep-test` | the background sub-count sweep: it finishes after the page that started it closes, a 429 (faked by routing youtube.com) pauses it with the channel still queued and unrecorded, Stop empties the queue |
| `phone-player-test` | m.youtube.com's full screen, offline on a made-up page: the tray of recommended videos is hidden and a swipe up doesn't reach the player, while a swipe down, a sideways drag and the progress bar do; a tap that heads Home goes to Subscriptions every time, and Home and Shorts by address land on the phone's own site in one load |
| `mobile-test` | m.youtube.com in phone emulation (Pixel 7 UA, touch): a blocked channel leaves mobile search and its page redirects, the popup's target on a mobile watch page names the channel and title; no button of ours on any tile, and a rich-grid cell's ⋮ (`ytm-rich-item-renderer` > tile) opens YouTube's sheet with one set of xrntube rows, all on screen, gone when the sheet closes; the watch page shows no related videos (comments teaser kept) and no Share / Save / Report (Like kept); the bottom bar loses Home and Shorts without leaving a blank tab; ⋮ → Block channel blocks, removes the tile, closes the sheet and offers Undo; tapping the logo (a `<button>`, no href) reaches Subscriptions with no document load |
| `uc-handle-test` | UC-keyed block → 0 tiles (repro), enrich → `@handle` cached → 18→0 on a fresh page **and** a live open tab via `REBROADCAST_BLOCKLIST` |
| `enrich-test` | 8 channels (subs+@handle+name), one write; a UC id naming no channel is recorded as `gone` and never handed a number |
| `age-test`, `locale-age-test` | `age=3d` removes week/month/year-old MKBHD tiles; on the watch page a recent video still plays under a 365-day rule **and** an older one is still bounced under a 30-day rule (read off the live grid, not hard-coded); `parseAgeDays()` (pure Node, extracted from shared/block-logic.js) parses "…ago" in 13 languages plus YouTube's compact "3d ago" / "2w ago" / "7y ago", and rejects non-dates ("6.7M" is a view count, not 7 minutes) |
| `allowlist-test` | "Never-block" beats a full block + the pre-paint CSS + the DNR redirect; removing it re-blocks |
| `dnr-test` | the network-level redirect for a blocked channel's page, **offline**, asked of Chrome's own matcher (`declarativeNetRequest.testMatchOutcome`): `@foo` redirects on www., m. and the bare host, with a path, a query, in capitals, and `/channel/UC…` with its tabs; `@foobar`, `@foo.tv`, `@foo-bar` and `@foo_2` don't (the rule was a bare substring and caught all four); nothing off youtube.com does |
| `ownpage-test` | a video-only channel's own `/videos` grid 30→0; whitelisted video survives; the same grid reached by a legacy `/c/<name>` URL (which names neither identity format) still resolves to the channel via its canonical metadata; and an age rule reaching the channel's **Shorts** tab (Shorts toggle turned off first, or it would pass for the wrong reason) with no empty grid wrappers left behind |
| `commentui-test` | the comment section's shape rather than its contents: the two-column layout actually lays threads across two columns, and **only grows** — loading another batch moves none of the threads already placed, the batch fills in under both columns, they end within one thread of each other with the sentinel below both, opening a thread's replies moves nothing in the other column; the switch works live both ways; `commentLimit` caps the thread list, the continuation sentinel is removed so it stops paging in more, the notice explains why, and both switch off independently |
| `datalayer-test` | layer 0's **filter**, offline: a blocked channel's renderer removed and its wrapper spliced out, a description `@mention` left alone, `UC…`-keyed and `@handle`-keyed entries both matching one `browseEndpoint`, both block modes, the allow-list, blocked video ids, keyword + duration bounds (the 250th of 250 keywords too: only the first 200 used to count), a shelf taken by its header's owner (FULL only), a rich grid's wrapper pruned, and an empty blocklist leaving the response byte-identical; plus the paging brakes — an exhausted surface losing its continuation while a normal response keeps it, and `noteJudgedRound()`'s own thresholds (lifted from content.js: three empty responses stop it, one survivor resets it, a small batch counts for nothing, a watch page never counts at all); and the age rule against Shorts — a dateless Short and a 3-week-old video go while today's upload stays, a plain video-only block still takes Shorts, and a whitelisted Short survives; a playlist lockup taken by `contentType` with its byline at the real thirteen-level depth, which is what the fixture exists to prove; the `hideAutoChapters` strip (every surface of generated chapters goes, a creator's chapters stay byte-identical, off means off); and m.youtube.com's `ytInitialData` written as a string and parsed a script later — the page's own parse reads it filtered (also with the blocklist arriving after the string), the object isn't judged again, and a string with nothing blocked is left as it came; and `/get_watch` served in 7-byte chunks — the player part streams through byte-identical, the watch-next part loses a blocked related tile and its auto chapters; and the Subscriptions age limit — a response stamped `browse_id` `FEsubscriptions` loses its videos of 7+ days while recent, undated, Short and never-block ones stay, the same response stamped Home (or unstamped) keeps everything, and a 0 limit is off; a lockup's length off its bottom-overlay badge and its date off the second metadata row, in the live shape (a length cap and a channel age rule now reach lockups in this layer), without a channel name like "1 Year Challenge" dating it; and the Subscriptions watched (≥90%) and upcoming rules in both shapes, off on Home, each its own switch; the round counter treats a Short the Shorts switch hides as gone (three all-Shorts responses end the paging, not with the switch off, not with one ordinary survivor), and a Short sent as a plain `videoRenderer` (`reelWatchEndpoint`) is a Short to the hook too |
| `datalayer-live-test` | layer 0's **wiring**, live: the `world: "MAIN"` script actually loads, installs both hooks, leaks no `XrnTube` global, neither world throws on startup, and a real `/youtubei/v1/search` continuation gets renderers described and removed; the popup's health line (`GET_PAGE_HEALTH`, asked of the top frame the way the popup asks) reports the hook present, tiles removed before render, not degraded. Exists because the DOM scrub covers for a dead layer 0 — every other test passes without it |
| `tilescope-test` | which channels a tile *belongs* to: `tileChannels()` lifted out of content.js and run against synthetic trees on `about:blank` — a search result's description `@mention` is not its uploader, byline collaborators all count, an unhydrated or unknown tile shape falls back to the whole tile, and search's watch card is attributed to its header channel rather than to its first video row; plus what `extractInfo()` makes of a tile — a watch card carrying a “play all” link is neither a video nor a playlist, while a real playlist tile still is, and a Shorts tile is flagged as a Short; a tile inside `ytd-browse[page-subtype="subscriptions"]` is marked on the Subscriptions feed and dated with no channel age rule anywhere, the same tile on Home is neither, and with the limit off nothing is asked; a byline's channel link left out of the date text (a channel called "a" still leaves "2 days ago" whole); and watch progress and "upcoming" read off all three markups' thumbnails (old desktop, lockup, phone), a LIVE or length badge not upcoming, a `max-width` not read as progress, the bar not read with its rule off |
| `look-test` | how the options page and popup are built, **offline**: one map spot per switch (fails when a new setting has no spot), map and list in step both ways, focus kept through a toggle, a search hiding the map and still reading the descriptions the page doesn't show, the Danger zone keeping its warning and counts, every field with a name a screen reader reads (not only a placeholder), no delete in the ⋯ menu, Sync's buttons hidden with nothing connected, the address box matching the other fields, no sideways scroll at phone width with a long progress line, all six pages in the phone's strip, 4.5:1 text in light and dark (grey, hatched, solid, and text on the danger red), and a hovered popup button staying readable |
| `subsfeed-test` | the Subscriptions rules through the real extension's DOM scrub, **offline** (a route serves synthetic youtube.com pages): on the phone an old, a watched and an upcoming tile go while a recent one stays, and a tile whose date arrives after it was first judged goes too (the phone's late-hydration re-check — fails without the `ytm-*` tags in `VIDEO_RECHECK_SELECTOR`); on the desktop the same on lockups, judged by their own `ytd-browse`, with a hidden Home page's old tile left alone; and no removal leaves an empty grid slot behind; and a page that has settled is no longer rescanned every 2 s (a shelf turned into a Shorts shelf by an href alone stays until the next element is added); and with “Block embedded videos” on, an /embed/ player on another site — youtube.com's or youtube-nocookie.com's — is blanked when its channel is blocked (oEmbed faked) while another plays, and a youtube-nocookie.com player opened as a page of its own is blanked for a blocked channel with nothing else of ours set up there |
| `heartbeat-test` | pure Node: content.js's heartbeat lifted out and run on fake timers — five beats after the page last grew and then none, every beat while a tile or shelf waits to hydrate, and none on a hidden tab (it stops at once when the tab is hidden) |
| `posts-playlists-test` | a blocked channel's playlists gone from its own Playlists tab + playlist search (both modes); its community posts gone from the Posts tab; and search's channel watch card — a channel card carrying a "play all" link — kept under a video-only block with its video rows emptied, gone under a full one |
| `members-test` | Join button, members-only tiles, Membership tab all gone; toggle off restores |
| `channeltabs-test` | `cleanChannelTabs`: Shorts/Shows/Store/Posts/Podcasts tabs gone from a channel page, Home/Videos/Playlists kept, toggle off restores, Shorts tab still follows `removeShorts`; the modern header's Join button removed while Subscribe survives; membership price offers removed (span-split) while price-shaped video titles survive |
| `endscreen-test`, `layout2-test`, `player-fit-test` | modern `.ytp-fullscreen-grid` neutralised; no horizontal overflow 1200–2560px; player + title above the fold |
| `extras-test`, `ux-test` | always-on scrubs; 6 page tabs, page memory, mass-clear through the confirmation dialog + tombstones |
| `subs-ui-test` | options page: subs↓ default sort, "Show all" growing past the 300-row cap, the "No sub count" filter, auto-fetch on open, and no re-fetch of a count already recorded by the current `SUBS_SCRAPE_VERSION` |
| `snooze-test` | blocking a channel for 7 or 30 days, **offline** (synthetic search page): the ⋮ row with a button per length, the entry's end date and its alarm, the options page's "until" tag, re-blocking moving or dropping the end, and the end removing the entry with a tombstone (with sync on, only once the server's copy was read after it) |
| `playlist-test` | blocking a playlist or Mix by its id, **offline**: the ⋮ rows on a Mix tile (no video row) and a playlist tile, the stored ids, both tiles gone on the next load while the Mix's first video stays, a playing list's queue row kept, the playlist page bouncing, the options rows and counts; and the *Mixes* switch hiding Mix and radio tiles but not a playlist, a video or a playing Mix's queue |
| `sent-test` | the line Subscriptions shows after a bounce, **offline**: the network rules' fragment, a blocked video's and channel's address and two page bounces (an uploader, a keyword) each naming the right thing, the fragment taken off, the line going after a few seconds, and nothing for an address naming what the list doesn't hold |
| `tabstorage-test` | what a YouTube tab reaches of the extension's storage, **offline**: from the content script's own world, local storage (the sync login is in it) can be neither read nor written; the list, the never-block list and the keywords it is sent carry only the fields it uses, while the options page gets every entry whole; and a keyword added, or a blocked channel taken off the never-block list, takes its tile off a tab that is open |
| `passes-test` | what the repeated passes cost, **offline**, counting the questions `content.js` asks the page: as many with 400 tiles as with 40, and none for a caption; and a tile already looked at still goes when its channel, a members-only badge or a link to a Short comes late, or another video takes its place; and the hiding stylesheet, read before the script has had a turn: a blocked channel's, video's and playlist's tile is hidden, what should stay isn't, by a rule that looks through a tile once |
| `switchload-test` | tiles that are on the page before the switches have been read, **offline**, with storage answering late: switched-off Mixes and Members-only tiles stay, left on they go, and a keyword still takes a tile that was there first |
| `watchscope-test` | whose video the nav guard reads, **offline** (a synthetic watch page shaped like the live one): a video whose description links blocked channels, by `@handle` and by UC id, stays put (it bounced to Subscriptions), a video-only block of one too, and the popup offers the uploader alone; a blocked uploader still bounces, and so does one blocked by its UC id alone, read off its creator card under the description; a collaboration (its channels only in the page's JSON, its byline plain text) bounces for a blocked second channel and for the first blocked by UC id alone, not for a description mention, and the popup lists both channels by name; on m.youtube.com, a collaboration named only by the handles in the line under its title bounces for a blocked second channel and the popup lists both, while a line that doesn't name the uploader is ignored; a playlist whose description links blocked channels stays and the popup offers its owner alone, while a blocked owner's playlist bounces; a video-only channel's page hides its videos and the next channel's page, reached in-app, keeps all of its own (the first page's og:url made it the blocked one's), and a channel blocked video-only by its UC id alone, reached in-app by its @handle, hides its videos (its UC id read from the page's `/browse` data); and the age an age rule reads is the video on screen's: after an in-app hop the page's publish-date block still names the first video, and an age-ruled channel's new upload bounced after an old video, its old one played after a new one |
| `popup-test` | popup counters + its off-YouTube state + "Manage blocklist" (it also has Unblock for what's already blocked and "Backup & import"); and the contract its buttons rest on — `GET_PAGE_TARGET` returns one row per real channel, never the same channel under both identity formats (the `withAliases` split); opened as a tab of its own (as a phone browser does), it finds the YouTube page behind it |
| `not-saved-test` | a change that isn't saved is never said to be, **offline**: with the browser refusing the write, the worker giving no answer, and the message failing, the popup's Block and Unblock say "Not saved" and work on the next press; the options page's Delete, Hide, block mode, whitelist and bulk Hide say so and leave the row; and a tile's Undo on YouTube |
| `tilemenu-test` | xrntube's rows in YouTube's ⋮ menu on the desktop: no button of ours on any tile; search's dropdown (`ytd-menu-popup-renderer`) gets one set of rows, all inside the popup and on screen (it refit around them), as tall as YouTube's own; closing the menu removes them; a related-column lockup's ⋮ offers its channel, read from YouTube's JSON (the DOM names none); the watch page's own "…" menu, opened in the same reused dropdown, has none of our rows; picking Block channel blocks, removes the tile, closes the menu, and its Undo unblocks |
| `bulkactions-test` | the bulk-select bar end to end: Hide / Video-only / Never-block / Delete across a selection (the last two through `#modal-confirm`), and that a bulk Delete is ONE undo record that restores the whole selection |
| `duration-test` | the duration half of the keyword filter (shorter-than / longer-than bounds read off the real time badge, not "4K"/"New"), regex keywords, and that a malformed regex doesn't take the page down |
| `name-test` | pure Node: the name a person sees — the manifest's `name` is exactly `xrntube` (the Firefox add-on id still starts `xrntube@`, so a new `.xpi` installs over the old one), the popup and options tabs are titled `xrntube`, and no shipped file has `XrnTube` anywhere but the code's namespace (`self.XrnTube`, `XrnTube.MSG`); the right-click items, a blanked embed and the feed notices name it |
| `contextmenu-test` | pure Node: `ctxTargetFrom()` + its regexes lifted out of background.js — every video/channel URL shape resolves, `/c/` `/user/` home and search resolve to *nothing*, link beats page URL, menus scoped to youtube.com |
| `embeds-test` | `blockInEmbeds`: a youtube.com/embed iframe on a third-party page is untouched by default, blanked once opted in, and an unblocked channel's embed still plays |
| `comments-test` | a blocked channel's comment threads go while everyone else's stay, a comment that only *mentions* them survives, and video-only mode keeps their comments; the author to block is read off the live page rather than hard-coded |
| `feedloop-test` | the runaway-feed curb: a fully-blocked feed stops fetching and stays small, a search with nothing left to show stops too and says so **on screen** — also when reached in-app from a channel page (the hidden page YouTube keeps behind it once got the notice) and on m.youtube.com in phone emulation; a feed YouTube ends by itself with its videos blocked (`@jawed`'s one video) gets the "Nothing more to load" line; a watch page with its related videos blocked still pages in comments (the curb once took the comments' sentinel); an unblocked and a partially-blocked feed both still page normally on scroll |
| `subs-scrape-test` | pure Node: the sub count is read from the channel's own header and not from an embedded card, a hidden count reads as "hidden", a non-English header still yields the count and not the video count, and live — the same channel via `@handle` and via `UC…` reports the same number |
| `gone-test` | a channel that is gone — by 404 and by the 200-with-an-error-alert shape a nonexistent `/channel/UC…` actually returns: recorded gone once (so it is not retried on every open), `subs: "n/a"`, a **gone** tag in the row, a live channel in the same sweep unaffected, the flag carried through import and cleared by a later successful scrape |
| `navguard-test` | can a blocked channel still be *reached*? every channel URL shape (`/@h`, `/channel/UC…`, `/c/…`) and video URL shape (`?v=`, `&list=`, `/live/`, `/embed/`); Back after a bounce; blocking while watching; auto-resolved UC id; plus the must-still-work cases (soft mode, allow-list, unrelated channel) |

## Driving live YouTube by hand

There's no *product* test harness, but a real Chromium instance with this
extension loaded and pointed at the live site can be driven from the shell
via Playwright — this has been done successfully in this environment and is
how the `yt-lockup-view-model` finding in [docs/fragility.md](../docs/fragility.md)
was actually caught, not guessed. It needs outbound network access, which is not guaranteed in every
sandbox this repo might be worked in — try it, and fall back to
asking the user for a live DOM sample if it's unavailable.

```bash
cd /tmp && mkdir pw-test && cd pw-test && npm init -y
npm install playwright@latest
npx playwright install chromium   # ~180MB download, cached under ~/.cache/ms-playwright after
```

Then, loading the unpacked extension requires `headless: "new"` (old
headless mode can't load extensions at all) plus `--no-sandbox` (there's
usually no permission to run `playwright install-deps`, i.e. no real Chrome
sandbox available, in these environments):

```js
import { chromium } from "playwright";
const EXT_PATH = "/absolute/path/to/xrntube"; // this repo
const ctx = await chromium.launchPersistentContext("/tmp/pw-test/profile", {
  headless: false, // overridden by --headless=new below; extensions require this combo
  args: [
    `--disable-extensions-except=${EXT_PATH}`,
    `--load-extension=${EXT_PATH}`,
    "--headless=new",
    "--no-sandbox",
  ],
});
const page = ctx.pages()[0] ?? await ctx.newPage();
await page.goto("https://www.youtube.com/...");
// ctx.serviceWorkers() finds background.js's service worker (confirms it started
// without errors); page.on("pageerror", ...) surfaces content-script exceptions.
```

To exercise the blocklist itself (rather than just watching the DOM get
scrubbed), open the extension's own popup/options page as a normal
Playwright page — those origins get full `chrome.runtime` access, unlike a
page-world `page.evaluate()` on youtube.com itself (that's the content
script's *isolated* world, which Playwright can't target directly):

```js
const extPage = await ctx.newPage();
await extPage.goto(`chrome-extension://${extensionId}/popup/popup.html`);
await extPage.evaluate(() => chrome.runtime.sendMessage({ type: "BLOCK_CHANNEL", id: "@handle", name: "..." }));
```

Caveats hit in practice: no logged-in test account exists or should be
improvised here (don't attempt to automate a real Google login), so
anything gated on being signed in — the masthead's Create/Notifications
buttons, a real subscriptions feed, personalized recommendations — can't be
verified this way. Mobile is emulated (`mobile-test`: a phone's user agent,
viewport and touch), not run on a real phone browser.

**Pitfall when unit-testing a CSS selector in isolation**: don't
`document.createElement()` a real YouTube tag name (`ytd-video-renderer`,
etc.) on a live youtube.com page to build a synthetic test fixture — it gets
silently upgraded by YouTube's own registered custom element definition the
instant it's connected, and that component's own logic can rewrite or wipe
the children you just appended before you get to assert anything, making
the test fail for reasons that have nothing to do with the selector being
tested. Use a fake, unregistered tag name (`bt-test-tile`, plain `div`,
whatever) to test a selector's *logic* in isolation, then separately verify
the real thing end-to-end (block something for real, load a real page,
check what's left) — that's how the `:has()` instant-hide layer
(see [docs/architecture.md](../docs/architecture.md)) was actually confirmed.
