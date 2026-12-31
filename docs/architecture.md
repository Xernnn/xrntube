# Architecture

How the five contexts fit together and what each one owns.

Four contexts talk to each other exclusively through `chrome.runtime`
messages defined in `shared/constants.js` (`XrnTube.MSG`) — there is no
shared module system, so this file is the map of what messages exist and
must be loaded via `<script>`/`importScripts` before any file that uses
`self.XrnTube`. The fifth, `content/page-hook.js`, runs in the page's own
(MAIN) world with no `chrome.*` at all, and talks to content.js over
`window.postMessage` — see its section below.

The background context is `background.js`, run two ways from one manifest.
Chromium (Chrome, Quetta on the phone) runs it as an MV3 service worker
(`background.service_worker`), and it pulls in the other two plain scripts
with `importScripts("../shared/constants.js", "./server-sync.js")`. Firefox
and Zen (140 or newer) run it as an event page (`background.scripts`), which
lists those two files before it and has no `importScripts`; the guard at the
top of `background.js` skips the call there. What differs between the two at
run time: Firefox has no `runtime.requestUpdateCheck()` and the `.xpi` has
no update address (it updates only when a newer one is installed by hand, so
**Check now** answers "No update address"; a temporary add-on reloads from
its folder like an unpacked one), no service-worker `install` event, and it
may withhold the YouTube host permission, which the popup asks for again
(**Allow on YouTube**).

## `background/background.js`

The service worker, and the *only* writer to the blocklist. **The blocklist
store** is one `chrome.storage.local` key, `bt_blocklist` =
`{ channels, videos }`, read and written whole (~1MB for 5,000 channels;
`unlimitedStorage` lifts the 10MB ceiling). Every write goes through
`updateStore(change)`, a one-at-a-time queue that loads the store, lets
`change` mutate it (returning `false` skips the write) and saves it — without
the queue, two writers that each read the whole list and wrote it back would
drop one another's edit. The tombstones (`bt_tombstones`, below) are loaded
and saved in the same step, as `state.tombstones`, so nothing sees an entry
gone without the tombstone that records it. `addEntry` / `removeEntry` /
`mutateEntries` / `applyChannelInfo` / `deleteData` / the restore and the
import are all `updateStore` callers, and so is the sync merge
(`syncHost.applyMerge()`), which works its result out inside the queue from
the store as it is then — not from a copy read before the download, which
dropped a block made meanwhile and undid an unblock. Until v2 the blocklist lived in `chrome.storage.sync` as
50-entry chunks with a local-only overflow, forced by its 8KB-per-item and
512-item limits — the cause of two silent-write bugs. `migrateFromSyncChunks()`
folds that layout into the new key on the first `loadAll()`, and removes the
old keys only after the new one is written. The keyword and never-block lists
followed after 2.1.10: they were one `chrome.storage.sync` item each, at most
8 KB (about 150 never-block channels), so a bulk never-block or a sync merge
past that was refused every time. `migrateListsToLocal()` copies them into
`chrome.storage.local` under the same keys, once, before anything reads them,
and leaves the synced copy for a browser on the same account still on an
older version (removing it would read there as every keyword deleted). Also rebuilds
`declarativeNetRequest` dynamic rules whenever the blocklist changes, and
broadcasts `BLOCKLIST_UPDATED` to every open YouTube tab after each write.
**`chrome.storage.local` is closed to content scripts**
(`setAccessLevel("TRUSTED_CONTEXTS")` as the worker starts): the sync login
is in it, and content scripts live in YouTube's renderer. A tab gets the list,
the never-block list and the keywords from `GET_BLOCKLIST`, `BLOCKLIST_UPDATED`
and `LISTS_UPDATED` (either of the two short lists changed), with only the
fields it uses (`forTab()`), and listens to `chrome.storage.sync.onChanged`
alone: `chrome.storage.onChanged` hands it every local write too, the whole
list twice over. Firefox may not have `setAccessLevel`.
`rebuildDnrRules()` assigns rule IDs from fixed bases —
`DNR_RULE_ID_BASE_VIDEO = 100000`, `DNR_RULE_ID_BASE_EMBED = 300000` (the
`sub_frame` block rules, see [fragility.md](fragility.md) → embeds) and
`DNR_RULE_ID_BASE_CHANNEL = 500000` are *bases*, one rule per blocklist
entry at the first free ID from there, while
`DNR_RULE_ID_HOME = 900001` / `DNR_RULE_ID_SHORTS = 900002` are singletons
always present regardless of the blocklist. Only the difference from the
rules already there is written (a rule kept keeps its ID, whatever its place
in the list), and calls take turns: two at once each picked IDs the other
had just taken, and Chrome refusing the second cleared every rule.
Rules are **capped** (`DNR_MAX_VIDEO_RULES = 800` — regex-filtered, under
Chrome's 1000 regex-rule limit; `DNR_MAX_CHANNEL_RULES = 3000` — url-filtered,
`||youtube.com/@foo^`: anchored at the host and closed by `^`, since a bare
`youtube.com/@foo` is a substring and redirected `@foobar` and `@foo.tv` too)
and go to the *most recently blocked* entries (`ts` desc); DNR is only the
no-flash optimisation for direct navigation, and `content.js`'s
`checkCurrentPageAndRedirect()` / `yt-navigate-start` guards still cover
everything else. `updateDynamicRules()` is wrapped in try/catch so a DNR
failure can never abort a blocklist write. The `DNR_RULE_ID_HOME` /
`DNR_RULE_ID_SHORTS` singletons are added only when their feature toggle is
on (`getSettings()` reads `bt_settings`), and a `chrome.storage.onChanged`
listener rebuilds the rule set when `bt_settings` changes. All other contexts read/write the
blocklist by sending it messages (`GET_BLOCKLIST`, `BLOCK_CHANNEL`,
`BLOCK_VIDEO`, `UNBLOCK_CHANNEL`, `UNBLOCK_VIDEO`, `IMPORT_BLOCKLIST`) rather
than touching storage directly (also `SET_ENTRY_HIDDEN` /
`SET_CHANNEL_AGE_RULE` — edits in place via
`mutateEntries(kind, ids, mutate)`, with `mutateChannelEntry` as its
one-channel form — `FETCH_CHANNEL_SUBS` / `BULK_FETCH_CHANNEL_INFO` and the
sweep (below), which use `applyChannelInfo()` for one write per batch, and `ALLOW_CHANNEL` /
`DISALLOW_CHANNEL` for the `bt_allowlist` "Never-block" override — see
"Channel allow-list"). `IMPORT_BLOCKLIST` merges in memory and does one
`updateStore()` write (never `addEntry`-per-entry — a multi-thousand-entry
import would blow `chrome.storage.sync`'s write-rate quota and take minutes)
and carries across the optional per-entry extras (`hidden`,
`blockOlderThanDays`, `subs`). It matches an incoming channel against
**every identity** an existing entry answers to — its key, its scraped
`handle`, its scraped `ucid`, handles lowercased — so a file naming a
channel by its `UC…` id lands on the entry you already block by `@handle`
instead of adding a second one; and for an entry that already exists it
fills in only what the entry lacks (sub count, the other identity, a real
name, a video's title), never its mode, whitelist or age rule. It also
merges an optional `allowlist` map, and answers with what the file changed
(`added`, `enriched`, `duplicates`, `allowAdded`) as well as the totals.
The quick-add box and `fillVideoTitles()` both ride this same path.

**Bulk forms.** `SET_CHANNEL_MODE`, `SET_ENTRY_HIDDEN` and `ALLOW_CHANNEL`
take `ids` as well as `id` (`idsOf(msg)`): `mutateEntries()` and
`setAllowed()` are one write for the whole selection — a per-entry loop is a
whole-list write and a DNR rebuild per row.
**`DELETE_DATA`** `{ channels: [ids] | "all", videos: [ids] | "all",
keywords, allowlist }` removes any mix of those, and tombstones them, in one
`updateStore()` write, and pushes **one** undo record holding everything
it removed (keywords and the never-block list included). Every removal answers with
`undoTs`, the record's stamp, which `RESTORE_UNBLOCK { ts }` restores by —
an index shifts the moment anything else is removed, which made "Undo" on a
toast restore the wrong thing. Restoring merges the whole record back in one
write too (a 5,000-entry "delete all" restored through `addEntry()` would
hit the write quota a hundred entries in).
`SET_SYNC_CONFIG`, `SYNC_HISTORY`, `SYNC_HISTORY_GET`, `DELETE_DATA` and
`IMPORT_BLOCKLIST` are taken only from a page of the extension
(`EXTENSION_PAGE_ONLY`, judged by the browser-set `sender.url`): a content
script runs in YouTube's renderer, and one the page took over could
otherwise point sync at its own server or wipe the list.
Every blocked entry also carries `updated_at` (bumped on every mutation,
stamped from `syncedNow()` — `Date.now()` plus the sync server's clock
offset — and by `stampAfter()` never at or before the stamp of what it
supersedes, so an unblock can't lose to the block it undid when the clock
moves back), and `removeEntry()` writes a **tombstone** to `chrome.storage.local`
(`bt_tombstones`, `{ "channel:<key>"|"video:<id>": deletedAtMs }`, pruned
after `TOMBSTONE_TTL_MS` — a year: a device that syncs again after the TTL no
longer sees the deletion and pushes the entry back); both exist so the sync
merge can do last-write-wins without a stale device resurrecting a delete.
A sub-count lookup is not an edit: `applyChannelInfo()` records when it ran
in `subsAt` and moves `updated_at` only one past the entry's own stamp, so it
still reaches the other devices but loses to an unblock or edit made on one
of them meanwhile (stamped now, a sweep here outvoted a newer unblock there).
Two devices' lookups of one entry then tie, and the merge keeps the later
lookup on both (`pickTie()` in server-sync.js) rather than each keeping its
own and pushing it over the other's every round.

**Duplicates fold.** One channel can be stored twice — blocked once as
`@foo`, once as its `UC…` — and only a lookup (or an import) pairs the two.
`foldDuplicateChannels()` runs at the end of `applyChannelInfo()` and of the
import: a union over key / `handle` / `ucid`, each group folded into its
earliest entry (stricter mode wins, video-only exceptions combine, the newer
sub count and both identities kept), the folded keys tombstoned.

**The sweep** — every bulk sub-count / identity lookup. `lookupChannels()`
runs 3 lanes with ~300–600ms between requests; a 429 or a fetch that throws
(YouTube redirecting to Google's "unusual traffic" page, a host the extension
may not follow) stops the batch, and the channel is neither recorded nor
dropped. `START_SWEEP { ids, label }` queues channels in
`chrome.storage.local` `bt_sweep` (`queue`, `total`, `done`, `got`,
`missed`, `pauseUntil`, `backoffMs`…); `runSweep()` works through it 24 at a
time, one `applyChannelInfo()` write per batch, rebroadcasting every 200 so
open tabs pick up new `@handle`s as they arrive. Throttling pauses the queue
30s, doubling to 15min; an alarm (`bt-sweep`) brings a suspended worker back,
and any wake resumes an unfinished queue. `STOP_SWEEP` empties it,
`GET_SWEEP` reports it. The options page only queues and draws progress from
`bt_sweep`'s storage changes, so closing it no longer stops anything.
`BULK_FETCH_CHANNEL_INFO` stays as a small lookup the caller waits for (the
tests use it), through the same `lookupChannels()`.

**Updating itself** (`checkForUpdate()`) — nobody downloads a new version.
`chrome.management.getSelf().installType` says which of two ways applies.
Installed from the signed `.crx` (the phone), the manifest has an
`update_url` on the sync server (`npm run release` writes it into the `.crx`
only; see [sync-server.md](sync-server.md) → Updates), the browser polls it
every few hours, and `requestUpdateCheck()` asks sooner — but only once the
worker has read `updates.xml` itself (public, sent with CORS) and found a
newer version there (`offeredVersion()`, `versionNewer()`). The browser backs
`requestUpdateCheck()` off after every check, doubling the wait, so the hourly
alarm calling it with nothing new soon had every call answered `throttled` —
**Check now** included, right after a release. An unreachable server answers
`unreachable` and the browser isn't asked at all. Loaded unpacked —
`"development"`, the laptop running the working copy — there is no update
URL, but the browser serves an unpacked extension's files straight from its
folder, so `fetch(getURL("manifest.json"))` reads the folder as it is now: a
version there other than the running code's means reload. The running
code's version isn't `getManifest()`'s: Chromium registers the worker's code
when the extension loads and runs that copy again after a browser restart,
while the manifest it loads is the folder's — so a version that landed while
the browser was closed shows in `getManifest()` with the old code running
it. The worker's `install` event, once per install of its code, stores the
version in `bt_worker_version`, and that is what the folder is compared
with; the start that installs the code skips the check (no
`self.registration.active` yet, and nothing stored until the event). That check runs on
every start of the worker (one local file), on browser start and on the
hourly `bt-update-check` alarm, which is created **only when missing** —
creating an alarm again restarts its period, and a worker that starts more
often than hourly would push it back forever. `onUpdateAvailable` reloads at
once, so a downloaded version applies now rather than at the next browser
start. Two catches: Chromium disables an unpacked extension that reloads
while developer mode is off (`unsupportedDeveloperExtension`), which is fine
because loading it by hand needs developer mode on; and open YouTube tabs
keep the orphaned old content script until reloaded (it says so when a block
can't reach the worker). Options → Sync → **Check now** sends
`CHECK_FOR_UPDATE`.

## `background/server-sync.js`

Sync with the user's own server (`server/xrntube-sync.py`; protocol and
deployment in [sync-server.md](sync-server.md)). The address, user name and
password live in `chrome.storage.local` `bt_sync` (never in sync storage). The
password is the server's login, so the calendar's too: it goes only to the
address and user it was saved for (a connect anywhere else with the password
box empty is refused) and only over https, plain http being allowed to
localhost / 127.0.0.1 alone (`safeSyncAddress()`, checked on connect and on
every request). It
exposes `self.XrnTube.serverSync` with `init(host)` / `onLocalChange()`
(debounced push, from `broadcastUpdate()`) / `onPoll()` (the `bt-sync-poll`
alarm, every `SYNC.POLL_PERIOD_MIN`) / `configure({ url, user, password })`
(or `null` to disconnect) / `syncNow()` / `status()` / `history()` /
`historyItem(name)`. The one `cycle()`: GET the document (`?since=` the
version it last agreed on, when nothing changed locally since — a 304 ends
the cycle there) → merge → apply
locally → PUT if the merge differs from the remote, with `If-Match` set to
the version it read. The merge is worked out again from what this device
holds when it is written, since the download can take a while: the keywords,
never-block list and settings are read just before they're written, and the
list is merged inside `host.applyMerge()` — in the store's queue, so no block
or unblock lands between that read and the write (then `broadcastUpdate(…,
{ fromSync: true })`, so it doesn't loop into another push). A **412** means
another device wrote in between: the cycle simply runs again on the newer
copy. The server's `Date` header sets the clock offset (the server exposes
it to these CORS requests; before it did, the offset was never set), taken
as the middle of its second at the middle of the round trip, and only when it
moves the offset by more than `SYNC.CLOCK_SLACK_MS` (2 s) — read afresh
each request it wobbled by a second, which could stamp an unblock before the
block it undid. It never touches
blocklist storage directly — only through `host`.

Two merges. **Channels and videos**: per-entry LWW on `updated_at` with
tombstones. **Keywords, the never-block list and the settings** (`bt_settings`,
the "What gets hidden" switches) have no tombstones, so they merge three ways
against `bt_sync_base` — what this device and the server agreed on at the end
of the last cycle: in the base and gone from one side means deleted there,
not in the base means added. Once a round has stored its merge here and is
about to push, the base becomes the server's copy as pulled, so a push that
gets a 412 reruns against it: an item pulled and stored here, then deleted on
the other device before the push landed, stays deleted rather than reading
as added here. Item by item for keywords and never-block keys,
switch by switch for settings (a switch only a newer version knows rides
through untouched, the server's value standing: dropped, as `resolveSettings()`
drops it, it made an older and a newer device push the list at each other
every cycle), value by value for the keyword bounds
(`durMinSec`, `durMaxSec`, `commentLimit`). No base — a device's first sync,
a connect to another server or user, or a server whose version went
*backwards* (reset or restored) — means nothing counts as deleted. A
reconnect to the same server and user (a new password, say) keeps the base
and `lastVersion`: it is the same copy, and dropping the base there brought
back everything deleted elsewhere since. Without one, lists union, and settings take the server's
set whole, so a newly connected device adopts the others' switches. Settings
(`chrome.storage.sync`), keywords and the allow-list (`chrome.storage.local`)
are written straight to storage by whoever edits them; background.js's
`storage.onChanged` is what calls `onLocalChange()` for them. A round writes
a merged settings set first and the lists after, and a write the browser
refuses ends the round before anything is pushed or kept as the base.

**A merge must converge.** The push decision compares the merged document with
the server's; anything one device normalises differently from the server
(ordering, a defaulted field) differs on every cycle, and each device pushes
every 3 minutes forever. List order therefore follows the server, with this
device's own additions in front — keeping each device's own order was exactly
that loop. `serversync-test` asserts that a second round of syncing pushes
nothing — and pulls nothing either: the 304 depends on the same agreement, a
fingerprint of what `sameBlocklist()` compares, taken of the merge at the end
of each cycle and of local storage at the start of the next. A device whose
storage normalises something away from the merge never matches, and quietly
goes back to downloading the whole list every poll. One wake is also one
pull: `onPoll()` skips while a cycle runs or for `SYNC.POLL_FRESH_MS` after
one, because the alarm usually wakes a stopped worker whose `init()` is
already pulling. The alarm runs every `SYNC.POLL_PERIOD_MIN` (3 minutes)
while a YouTube tab is open, and every `SYNC.IDLE_PERIOD_MIN` (30) once a poll
finds none (`pollAlarm()`); a page's `GET_BLOCKLIST` pulls and puts it back
to 3, and so does any change made here.

`history()` / `historyItem()` read the server's kept copies
(`GET /history`, `GET /history/<name>`). There is no "roll back": the options
page restores a copy through its import preview, which re-adds entries with
fresh `updated_at` and clears their tombstones. Writing an old copy back to
the server would lose to every device's newer tombstones on their next sync.

## `content/page-hook.js`

The **MAIN-world** content script, injected at `document_start`. It is the
only code that runs in the page's own JavaScript world, which is the only
place `window.fetch` and `window.ytInitialData` can be intercepted — an
ordinary content script sees a different `window`.

It is layer 0: it filters YouTube's own JSON **before Polymer renders it**,
for `/youtubei/v1/search`, `/youtubei/v1/browse`, `/youtubei/v1/next` and
`/youtubei/v1/get_watch` (search results, every channel tab, the watch page's
related column, and the continuations all of them page in with) plus the
first paint's `ytInitialData`. `get_watch` — what an in-app click to a video
fetches now — is streamed through part by part (`streamWatchParts()`) so the
player part isn't held back. It also applies one switch rather than a
verdict: `hideAutoChapters` arrives in the `config` message and strips
YouTube's generated chapters synchronously (`stripAutoChapters()`). Everything below reacts to a tile YouTube has already
decided to render; this one deletes the tile from the data. Measured live on
a search page: 4 responses inspected, 203 renderers described, 40 removed
before render.

`/next` is the one endpoint here that is not an optimisation. **A related
tile names its uploader in plain text** — measured live, a rail of 26
`yt-lockup-view-model`s carrying exactly two anchors each, both
`/watch?v=…`, and not one channel link on the page. `tileChannels()`
therefore finds nothing and every channel block misses (the ⋮ menu's channel
row there comes from what this layer read, via `hookUploaders`); matching the
visible name against a blocklist would be guessing a channel, which is the
one thing this codebase never does. The first rail comes with `ytInitialData` and was already covered, but
**every in-app hop from one video to the next fetches a fresh rail from
`/next`** — so without it, blocked channels reappeared in the sidebar the
moment you clicked anything. `/player` is still left alone deliberately: it
is the playback path, and a blocked video is caught by DNR and the nav guard
long before it matters.

**It decides nothing.** It knows only *where* the fields are — the `RULES`
table maps a renderer key (`videoRenderer`, `lockupViewModel`,
`universalWatchCardRenderer`, …) to the paths holding its video id, title,
duration badge and publish text, plus two fields for tags that serve several
kinds of tile: `kindFrom` (a `lockupViewModel` says whether it is a video, a
playlist or a Short in `contentType`, and a playlist's `contentId` is a `PL…`
id, not a video id) and `bylinePaths` (a lockup keeps its channel thirteen
levels down, three past where the generic scan stops — see
[fragility.md](fragility.md)). It reads those raw, posts them to
content.js, and applies the list of indices that comes back. Channel URLs go
across unnormalised and durations un-parsed; every question of *meaning* is
answered by `shared/block-logic.js` in the isolated world.

That split is forced, not stylistic. **Chrome injects a given script path
only once per document, even across `content_scripts` entries in different
worlds.** Listing `shared/block-logic.js` in both entries means only one of
them gets it — and when the isolated entry is the loser, content.js dies on
startup with *"Cannot destructure property 'MSG' of 'self.XrnTube'"*.
Confirmed live in both entry orders, and with dynamic
`chrome.scripting.registerContentScripts` too. So the MAIN entry lists this
file **and nothing else**, and the only way to keep one copy of the decision
is to keep the decision out of that world. Adding a shared file to the MAIN
entry will break the extension in a way that looks nothing like its cause.

Two further consequences worth keeping:

- **A miss here is a latency regression, never a blocking failure.** An
  unhooked endpoint, a renderer with no rule, a shape that changed this
  morning, a verdict that doesn't arrive inside `JUDGE_TIMEOUT_MS` — each
  hands back the original response untouched and lets the DOM scrub do what
  it always did. That is what lets `RULES` be precise (named byline fields,
  no guessing) rather than defensive.
- **Nothing is deferred.** Upstream BlockTube queues YouTube's own bootstrap
  until its blocklist arrives, which filters the first paint reliably but
  means a blocklist that never arrives wedges the page. Here `ytInitialData`
  is filtered opportunistically: the write starts the round-trip, and the
  edit lands in place if Polymer hasn't read it yet. We win the first paint
  often, never at the cost of a hung page. m.youtube.com writes it as a
  string of JSON and parses it into the object in its last inline script,
  just before its deferred bundle reads it, so there the string is filtered
  (a parsed copy, written back as a string for the page's own `JSON.parse`)
  and the object made from it isn't judged again (`filterInitialString()`).

One interaction to keep in mind when touching either side:
`curbRunawayFeed()` decides a feed is short *because of us* by counting
`suppressedOnPage`, which the DOM scrub increments as it removes tiles. A
tile layer 0 deleted never reaches the DOM to be counted, so `content.js`
adds the verdict count when it answers a `judge`. Without that the curb waits
for YouTube to deliver 12 tiles layer 0 failed to catch, and a fully-blocked
feed fires extra continuation fetches before the loop breaks (measured: 2
instead of 0). Anything else that starts removing content earlier in the
pipeline has to feed that counter too.

Tiles a **switch** takes away — Shorts (`scrubShorts()`), members-only —
are counted apart, in `hiddenOnPage` (`noteSwitchHidden()`), and never in
`blockedOnPage`, so the "xrntube blocked N results" line stays true. They
weigh in on the curb only once the page has stopped growing: two batches in
a row that arrived (each brings a new sentinel — measured on search, a
channel grid and the phone) and left the page less than a screen taller,
its sentinel still in range (`stuckBatches`, `STUCK_BATCHES`). Every Home
feed loses a Shorts shelf or two, so counting them like blocked tiles would
leave the curb one scroll from stopping a feed that works; but before they
counted at all, a search whose results were all Shorts paged until YouTube
ran out — measured: 7 more pages in 9s with the page pinned at the
viewport's height. The notices then say what went (`goneWhat()`: blocked,
Shorts, members-only videos).

The same handler also counts **rounds**, which is the half of the runaway
problem geometry cannot see (`noteJudgedRound()` → `feedExhausted`). One
judged batch is one fetch, so a batch that carried videos and had none
survive is an empty round; a single surviving video resets the count. A
Short the Shorts switch removes is no survivor either (`isShort` — the hook
marks one by its renderer, its lockup's content type, or a plain
`videoRenderer` whose click goes to `reelWatchEndpoint`, which is how search
sends them). After
`EXHAUST_ROUNDS` (3) of those on a paging surface — search, the feeds, a
channel's tabs; never `/watch`, whose rail is fixed-length and whose
continuation also loads comments — the surface is declared exhausted:
`postHookConfig()` sends `exhausted: true`, the hook's `stripContinuations()`
takes `continuationItemRenderer` / `continuations` out of every further
response, and `curbRunawayFeed()` puts up the notice without waiting for the
sentinel to be in range. Without this a search page — tall on its own, so
its sentinel sits out of range — kept fetching "until one gets through".

The per-page state — the flag, the rounds, `blockedOnPage`, the popup's
health counts, the notices — is reset by `startPageView()` when a
navigation **starts** (`yt-navigate-start`; `state-navigatestart` on
m.youtube.com, which never fires `yt-navigate-*`), and tells the hook if the
flag was set. Not at `-finish`: the next page's first response arrives
between the two. A reset at finish lifted the flag too late (a watch page's
`/next` carries the "load more comments" continuation, so it could be cut),
and wiped what the new page's first response had already counted —
measured: a search reached from a channel page used up its three rounds on
that response, had its continuation cut, and then lost the flag and the
tally to the reset, so the feed stopped with nothing saying so. The one
count that *does* start over when the page has rendered
(`pageViewRendered()`, at `yt-navigate-finish` / `state-navigateend`) is
`suppressedOnPage`, the curb's trigger: a first page that came back mostly
blocked is short with its sentinel in range, and YouTube fetching page two
is right. Counting the first page there stopped a search for a blocked
channel's name after two results (`datalayer-live-test` caught it: its
continuation never fired).

The notice (`<bt-blocked-notice>`, built by `feedNotice()`) goes where the
next tiles would have appeared, in the feed **on screen**: YouTube keeps
the pages you came from in the DOM, hidden, so a document-wide
`querySelector` for "the sentinel" or "the feed" can return the hidden
page's. `activeSentinels()` / `activeFeedList()` / `activeNotice()` filter
to rendered elements, and `FEED_LIST_SEL` names the phone's lists
(`ytm-section-list-renderer > lazy-list`, `ytm-rich-grid-renderer >
.rich-grid-renderer-contents`) as well as the desktop's. It comes in two
kinds. `kind="stop"` is ours — the curb or the round counter stopped the
feed — and carries the load-bearing `min-height`. `kind="end"` is
`noteFeedEnd()`: the feed on screen has had no sentinel for a moment
(`FEED_END_GRACE_MS` after the page view starts, then `FEED_END_STABLE_MS`
of no sentinel) and something on it was blocked, so YouTube has stopped by
itself — a search that ran out, a channel's last video, or a phone feed
after one fully-blocked batch, which on m.youtube.com ends the feed with no
further request. That one is a single line, no `min-height`, and goes away
if a sentinel comes back, and only appears on `onLayer0Surface()` pages. A
feed nothing was taken from gets neither. The curb never touches a sentinel
inside `ytd-comments` or an engagement panel (`NOT_A_FEED_SEL`): on a watch
page the document's first sentinel is the comments' one, and enough blocked
related videos let the curb stop the comments loading.

It also beats the DOM at channel identity: a `browseEndpoint` usually carries
`browseId` (`UC…`) **and** `canonicalBaseUrl` (`/@handle`) together, so a
`UC…`-keyed blocklist matches a tile that renders only the handle — without
waiting for the enrich sweep to pair them up.

Privacy note: the MAIN world *is* the page, so its `postMessage` traffic is
readable by YouTube's scripts. Keeping the blocklist in the isolated world
means what crosses is only a description of what YouTube itself just sent,
plus a list of indices — never the blocklist, and no `XrnTube` global.

## `content/content.js`

Injected into `youtube.com`/`m.youtube.com` at
`document_start`. Answers layer 0's questions (`judgeHookItem()` translates a
renderer description into the same `blockReasonFor()` call a DOM tile gets),
and does four jobs of its own:
0. **Instant, pre-paint hiding via CSS**: the very first thing this script
   does is create a `<style id="bt-instant-hide">` tag. It holds two
   parts: static rules (Shorts, sidebar Home/Shorts/Report-history,
   masthead Create/Notifications, `#secondary`) set once at startup, and a
   dynamic rule rebuilt by `updateInstantHideBlocklistCSS()` every time
   the blocklist loads/changes, using `:has()` to match any tile
   containing a blocked channel/video link — but only for the
   `INSTANT_HIDE_MAX_CHANNELS` (400) / `INSTANT_HIDE_MAX_VIDEOS` (250)
   *most recently blocked* (`newestFirst()`). **That cap is a measured
   performance budget, not a guess.** The browser re-evaluates the whole
   selector list on every style recalc, continuously, on every page, whether
   or not any of those channels is present — scrolling a search page for
   ~11s cost 0.05s of style recalc with the extension off, 0.21s at 400
   channels, and **0.86s at the old cap of 1500** (23% CPU against a 15%
   baseline). Entries past the cap lose only the pre-paint hide, never the
   block: the JS scrub still removes them a frame later, and they are the
   least recently blocked, so the ones you are least likely to meet.
   Raising it back up is a real, measurable tax on every page. All the links
   go into one `:has(a:is([href=…], …))`: side by side in the `:has()`
   (`a[href=…], a[href=…]`), each made the browser look through every tile
   again, 2 to 3 times the style work. Because `:has()` is
   matched continuously by the browser's style engine as part of normal
   layout — not by a JS callback reacting after the fact — this hides a
   tile before the `MutationObserver` below would ever get a turn to run,
   which matters during a fast burst of insertions (e.g. search results
   loading). It only *hides* (`display: none`); the scrub below is what
   actually deletes the node, and is the only thing that works at all in
   a browser without `:has()` support.
1. **DOM scrubbing**: a `MutationObserver` on `document.documentElement`
   catches every inserted node, matches it against `RENDERER_SELECTOR`
   (the list of YouTube's custom element tag names for video/playlist/
   channel-card tiles across every surface — home grid, search, sidebar,
   shorts, playlists), and removes it outright if it matches the
   blocklist. Mutation batching happens via `requestAnimationFrame` to
   avoid re-scanning on every one of YouTube's frequent DOM writes. After
   a removal, `scheduleShelfPrune()` checks the tile's shelf ancestor
   (`SHELF_SELECTOR` — "Latest from [channel]", a Shorts shelf, etc.) and
   removes the whole shelf ~1s later if it's now empty, so blocking
   doesn't leave a headless shelf frame behind. Running dry is not the
   only way a shelf goes, though: `scrubShelfOwners()` (in `runExtras()`,
   so throttled) reads the owner off the shelf's own **header** and
   removes a FULL-blocked channel's shelf up front. Waiting for it to
   empty left the channel's name, avatar and "View full channel" button on
   screen for a beat — and permanently whenever one tile survived, which
   an `EXCEPT_WHITELIST` channel with a whitelisted video in the shelf
   always does. This is upstream BlockTube's `shelfRenderer` rule
   (`endpoint.browseEndpoint.browseId`) done through the DOM. It is FULL
   blocks only: a video-only channel may legitimately show whitelisted or
   recent videos in a shelf, so those shelves stay and their tiles are
   judged one at a time as before. The same observer also
   watches for the `is-active` attribute flipping on
   `ytd-reel-video-renderer` — YouTube's vertical Shorts feed keeps
   several mounted at once and just re-flags which is current, so a plain
   childList watch would miss it.
2. **Block rows in YouTube's ⋮ menu**: a click on a tile's own ⋮ is noted
   on its way down (capture phase, `onTileMenuTap()`), and when YouTube's
   popup opens, rows are added under its own: "Block this video" plus, per
   distinct channel found in that tile (a tile can list more than one via
   YouTube's channel-collaboration feature — see `collectChannels()`),
   *two*: a full "Block channel: X" and a softer "Block all videos from X"
   (its channel stays; allow some later) — see
   [blocking-rules.md](blocking-rules.md) for what the difference actually
   does. A related-column tile names its uploader only as text, so its
   channel comes from `hookUploaders`: the uploader layer 0 read for that
   video id, kept only when the item named exactly one channel. Details
   under `content/content.css` below.
3. **Navigation interception**: `declarativeNetRequest` (background.js)
   only catches exact blocked video IDs or exact channel *page* URLs
   belonging to a FULL-mode channel at the network layer — it cannot know
   "this video's channel/collaborator is blocked" or "this playlist
   belongs to a blocked channel" from the URL alone, and deliberately
   doesn't redirect an EXCEPT_WHITELIST channel's own page at all.
   `checkCurrentPageAndRedirect()` closes the remaining gap by
   re-checking the page's actual rendered channel(s) — via
   `findScopeForCurrentPage()` (scoped to e.g.
   `ytd-watch-metadata`/`ytd-playlist-header-renderer` so it never picks
   up unrelated channels from elsewhere on the page), narrowed on a watch
   page to the owner byline (`OWNER_BYLINE_SEL`) plus the uploader's own
   creator card (`CREATOR_CARD_SEL`), never the description, and `channelBlocks()`
   (which knows about whitelist exceptions) — redirecting to
   `SAFE_LANDING_URL` (Subscriptions) if blocked, handing what it bounced
   off to the next page in sessionStorage (`noteSent()`); the network rules
   put it in the landing address's fragment instead (`sentHash()`). The
   landing page reads and removes both at document_start and shows one line
   naming it (`showSentLine()`), only for a key the user's own list holds.
   `yt-navigate-start` is
   also intercepted for an earlier bounce on exact video-ID matches and on
   navigating straight to a FULL-blocked channel's page.

   **It must run repeatedly, not once.** It is part of the
   `runExtras()` batch, so the `scheduleExtrasScrub()` throttle and the 2s
   heartbeat re-run it until the page has hydrated; the one-shot calls at
   blocklist-load and on `yt-navigate-finish` are *not* sufficient on their
   own, because a fresh (non-SPA) load renders its channel byline long
   after the blocklist arrives and need not fire `yt-navigate-finish` at
   all. That combination is exactly how a blocked channel's video used to
   play normally. It also runs on `BLOCKLIST_UPDATED` (blocking a channel
   while watching its video takes you off the page) and on `pageshow`
   (`persisted`) / `popstate`, since a back/forward-cache restore re-runs
   no script and fires no `yt-navigate-*` event.

   **History matters as much as the redirect.** `bounce()` uses
   `location.replace()` — we are standing *on* the offending page, so the
   blocked URL must not be left in session history; with a plain
   `location.href` assignment, Back returns to the blocked page (and, now
   that the check repeats, bounces forward again, so Back looks broken).
   The `yt-navigate-start` guards are the opposite case — they fire while
   the *innocent* referring page is still current, so they deliberately
   push instead, and the blocked URL never enters history at all.

   URL shapes: a video is reachable as `?v=<id>`, `/shorts/<id>`,
   `/live/<id>`, `/embed/<id>` and `/v/<id>`, and a channel as `/@handle`,
   `/channel/UC…`, `/c/<name>` and `/user/<name>` — all of which the guard
   and the DNR rules must cover, not just the canonical two.
   `pageIdentityKeys()` reads the page's own `<link rel="canonical">` /
   `<meta itemprop>` / channel header so a block matches whichever identity
   format the URL carries (see "Channel identity"). `/embed/<id>` is the
   one page with no readable byline at all — nothing on it names the
   uploader — so a videoId with no channel in scope is resolved through
   `MSG.RESOLVE_VIDEO_CHANNEL` (background, YouTube's public oEmbed
   endpoint, cached per video id).

Separately, `content/content.js` also enforces things that are **not**
blocklist-driven. Each is gated on its own **feature toggle**, and the
toggles are a two-level tree (`SETTING_GROUPS` in `shared/constants.js`):
nine groups, and **one leaf per thing removed** — 40 of them. Only leaves are
stored (flat, in `chrome.storage.sync` under `SETTINGS_KEY` / `bt_settings`).
All default `true` **except `sidebarCollapsed`** (it takes the whole guide away) **and `blockInEmbeds`**, which ships off because it is
the only leaf that affects sites other than YouTube; a leaf opts out with
`default: false` in the tree and `DEFAULT_SETTINGS` is derived from that; a group's master switch in the options UI is *derived*
from its leaves, never persisted, so it cannot disagree with what is applied.
`resolveSettings(stored)` merges over `DEFAULT_SETTINGS` and expands
`LEGACY_SETTING_MAP` — the coarse per-surface keys an older version wrote
(`cleanSidebar`, `hideVideoActions`, `hideMemberships`, `cleanChannelTabs`,
`cleanMasthead`, `removeShorts`) — so an upgrade keeps a user's disabled
features off instead of silently switching them back on. `applySettings()`
goes through it, rebuilds the static instant-hide stylesheet
(`buildStaticCSS()` joins the `STATIC_CSS_PARTS` whose **leaf** key is on,
so the CSS layer is per-element too) plus the blocklist half, and — on a
*live* change — re-runs `runExtras()`. The startup `runExtras()` is deferred
until the settings (`chrome.storage.sync`) are read (`settingsLoaded`),
because a `remove*` a user has turned off must not fire its irreversible
`.remove()` once before their settings arrive.
`chrome.storage.sync.onChanged` keeps it live.
Blocklist enforcement itself has no toggle — it's the point of the extension.

A scrub that covers several leaves bails early only when *nothing* in its
group is on (`anyOn(KEYS)`), then re-checks the specific key at each place it
acts — `activeNavLabels()` / `activeActionLabels()` rebuild their match sets
per call for exactly that reason. The groups and what they gate:
- **Shorts** — `shortsFeedTiles` (shelves/tiles, and the CSS part),
  `shortsPlayer` (the full-screen player, the `/shorts/*` and
  `reelWatchEndpoint` nav guards, and the `DNR_RULE_ID_SHORTS` network rule),
  `shortsChannelTab`.
- **Home page and navigation** — `redirectHomepage` (the `/` → Subscriptions
  bounce: `DNR_RULE_ID_HOME` plus the nav guards), `logoToSubscriptions`
  (page-hook.js swaps the logo's endpoint in `ytInitialData` for the
  Subscriptions one, so a click goes there in one in-app hop; `retargetLogo()`
  here only fixes the href, for middle-click, and the nav guard's reload is
  the fallback if the swap missed).
- **Left sidebar** — `sidebarHome` / `sidebarShorts` (matched by link, not
  label), `sidebarExplore`, `sidebarMoreFromYouTube`, `sidebarReportHistory`,
  `sidebarFooter`. `sidebarMoreFromYouTube` also hides the collapsed guide's
  "More" entry (the last one, its link a bare `#`), by CSS only.
  `sidebarCollapsed` hides the guide drawer and its button by CSS, and
  `keepGuideShut()` clicks that button once when `ytd-app` says the guide is
  open (`guide-persistent-and-visible`); YouTube remembers it from there.
- **Top bar** — `mastheadCreate`, `mastheadNotifications`, `hideVoiceSearch`,
  `hideSearchSuggestions`, `accountButtonOnHover`.
- **AI features** — `hideAskYouTube` (the chat button beside the search box
  *and* the "Ask" section under a description; both surfaces of one feature,
  so one leaf), `hideVideoSummaries` (the AI summary card in a search result;
  its host element is shared with a watch page's chapters, so the rule keys
  off `has-video-summary` / the inner view model, never the tag),
  `hideAutoChapters` (YouTube's generated chapters; creator and AI chapters
  render identically, so this one is applied in `page-hook.js` — the switch
  rides the hook's `config` message — with only a CSS backstop for the side
  panel, whose `target-id` names the auto kind).
- **Watch page** — `removeRelated` (plus the reflow CSS described below),
  `removeEndScreen`, `descriptionInfocards`, `commentsTwoColumn`, `pipButton` (the
  one leaf that *shows* something: YouTube's own picture-in-picture button,
  which every player carries hidden; gated on `document.pictureInPictureEnabled`,
  so a browser without the API gets no dead button), and one leaf
  per action button: `actionShare`,
  `actionSave`, `actionDownload`, `actionClip`, `actionThanks`, `actionMore`
  (Report rides with More, since removing the overflow menu is what puts it
  out of reach).
- **Channel page** — `joinButton`, `membershipPrices`, `membersOnlyTiles`,
  `membershipTab`, `tabPosts`, `tabShows`, `tabPodcasts`, `tabStore`.

`removeRelated`'s reflow CSS caps `#primary` at
`min(100%, max(426px, calc((100vh - 144px) * 16/9)))` — wide enough to use
the freed space, but bounded so a 16:9 player's height stays under
`viewport − masthead − title`, i.e. the player *and* the title still fit
above the fold (going full-width made the player taller than the viewport on
wide screens). The inner chain (`#player-container` etc.) is forced to fill
that capped column with zero right padding (YouTube's JS had sized it for the
2-column layout, leaving a right gap), and `overflow-x: clip` on `ytd-app`
stops the page ever scrolling sideways — without that, at some widths a
scrollbar appears and arrow keys pan the page instead of seeking. The body's
`overflow-x: hidden` (it is the window's) backs that up against a touchpad:
in the dark theme the glow around a *playing* video is wider than the window.
The player alone is narrowed again by the video's shape
(`--ytd-watch-flexy-width-ratio` / `-height-ratio`, which YouTube sets once
the video loads): its height is its width by that shape, so a square video at
the 16:9 width ran far below the fold. A signed-out test browser gets no
playing video, so `steady-player` sets the shape and the glow itself.
`[theater]` is left alone.

All of the above `scrub*` / `retargetLogo` / `scrubOwnChannelPage` /
`scrubShelfOwners` / `capComments` functions (there are ~12) plus
`checkCurrentPageAndRedirect()` live in
**`runExtras()`**, and `recheckHydratingTiles()` (playlist tiles with
late-hydrating bylines, and keyword tiles with late titles) alongside it,
run through the `scheduleExtrasScrub()` throttle — at most every ~400ms
rather than on every mutation, because several full-document
`querySelectorAll` passes per DOM write made the first page load
noticeably slower.

**A pass must not cost more the longer the page is.** Look for the rare
thing (a link to a Short, a members-only badge) and go up to its tile
(`outermostTile()`); don't ask every tile whether it holds one. A tile
`recheckHydratingTiles()` has judged is judged again only when what it holds
has changed (`tileState()`), and all are when the list, the keywords, the
switches or the page change (`forgetJudged()`). Captions, a new element every
second or two while a video plays, start no pass (`CAPTIONS_SEL`).

**Keep that list in exactly one place.** `scheduleExtrasScrub()` and the
`yt-navigate-finish` handler both *call* `runExtras()`; they used to repeat
its contents inline instead, and anything added to only one of the three
copies silently never ran on a normal page load — that is precisely how the
page-redirect check ended up dead on fresh loads while looking wired up. A
heartbeat re-triggers the same throttle every 2s as a fallback, for what
changes without adding an element the observer sees — but only for five
beats after the page last grew or navigated, and while a tile or a shelf
still waits to hydrate (`data-bt-pending`, `data-bt-shelf-try`), and never
on a hidden tab (`wakeHeartbeat()` / `heartbeatBeat()`). It used to beat for
as long as a tab stayed open, a video playing for an hour included.
`yt-navigate-finish` runs the batch on SPA navigation. Only
the blocklist-driven removals in `processRenderer()` — and `scrubPosts()`,
cheap because posts are rare — run in the hot per-mutation path
(`scheduleFlush` / the `MutationObserver` callback via `sweep()`) —
don't add a new document-wide scan there without routing it through the
throttle. A hidden tab gets no frames, so nothing added there is kept for that
path: the page is swept once, when the tab is shown (`addedUnseen`).

**Comment columns** (`commentsTwoColumn`) are the one thing with observers
of its own, and they watch one element, not the document.
`syncCommentColumns()` (in `runExtras()`) attaches to the comment list,
marks it `[bt-cols]`, and `layoutCommentColumns()` positions each
`ytd-comment-thread-renderer` absolutely: a thread goes into whichever
column is shorter when it first appears and stays in that column (a
`WeakMap`, cleared when the list empties for the next video), so a batch
that loads fills in under both columns and nothing already on screen moves.
A thread that grows pushes down only its own column. The positions are CSS
custom properties (`--bt-x`, `--bt-y`, `--bt-cols-h` for the list's
`padding-top`, which keeps the sentinel and the cap notice below both
columns), so they are inert the moment the rule is gone. The list's
`MutationObserver` places a new batch before it paints; a `ResizeObserver`
on each thread re-lays out after one grows. This replaced CSS
`column-count: 2`, which balances the whole list: every batch moved the
split point, and the top of the right column slid into the bottom of the
left. Until the list is attached (≤ one throttle tick), a plain two-column
grid stands in, which never moves a thread either.

`SAFE_LANDING_URL` (`https://www.youtube.com/feed/subscriptions`) lives in
`shared/constants.js`. It used to be declared separately in
`content/content.js` and `background/background.js`, on the grounds that
there was no shared module system to hold one copy — which stopped being
true once `constants.js` was loaded by both.

## `content/content.css` and the ⋮ menu rows

The manifest's only stylesheet, and it covers **just xrntube's rows in
YouTube's ⋮ menu** (`<bt-tile-menu>` and its `.bt-menu-row`s). Everything
else that was once here — the `#secondary` removal, the `#primary` reflow —
lives in content.js's `<style id="bt-instant-hide">`, because it is
toggle-driven and a static stylesheet cannot be switched off. **A new rule
belongs here only if it should apply unconditionally, forever.**

Tiles used to carry a 🚫 button of their own beside YouTube's ⋮: two menus
per video, and on a phone, with no hover to hide it, both always on screen.
Now there is no button of ours at all. `onTileMenuTap()` listens for clicks
in the capture phase, so it runs before YouTube's handler opens anything; a
click inside `MENU_TRIGGER_SEL` within a tile (`MENU_TILE_SEL`) records that
tile and its `extractInfo()`. A `*-rich-item-renderer` cell is lifted to the
wrapper, since that is what removing the tile has to remove. `tendTileMenu()`
then polls (50ms) for up to `MENU_OPEN_WAIT_MS` until YouTube's popup is up
and adds the rows; it is never ours, and comes in four shapes, all measured
live:

| where | popup | rows go |
|---|---|---|
| desktop, `ytd-video-renderer` (search), the playlist panel | `ytd-popup-container > tp-yt-iron-dropdown > ytd-menu-popup-renderer` | after `#items`, inside the renderer |
| desktop, every lockup (related column, channel tabs, home grid) | `… tp-yt-iron-dropdown > yt-sheet-view-model … yt-list-view-model` | after the list |
| phone, `ytm-*` tiles | `bottom-sheet-container > bottom-sheet-layout` | into `#content-wrapper`'s content |
| phone, lockups | `bottom-sheet-container > yt-sheet-view-model > bottom-sheet-layout` | the same |

Two traps, both from the popup having sized itself before our rows existed:

- **The dropdown clips them.** iron-fit gave `ytd-menu-popup-renderer` an
  inline `max-height` from its content at open time (160px for three rows),
  and the lockup sheet's dropdown simply has that height. Rows appended
  after that sit under the edge. An `iron-resize` event on the
  `tp-yt-iron-dropdown` makes it refit around them.
- **The phone's sheet writes its content height into an inline
  `max-height`** on `#content-wrapper` (96px for two rows) and is anchored to
  the bottom, so added rows are cut off below the screen. That max-height is
  raised to the new `scrollHeight`, capped at 70% of the viewport; the
  sheet, anchored at `bottom: 0`, grows upward.

And one from desktop reusing **one dropdown for every menu on the page**,
the watch page's own "…" included. Rows left in it after it closed turned
up in the next menu it showed, so once placed they are tended (250ms) until
the popup stops rendering and are then removed. A click anywhere outside
YouTube's popups drops a pending tap too, or a menu opened within the wait
would have received a tile's rows. If the popup re-renders and drops them
while still open, they are put back.

Picking a row closes the popup (Escape on the dropdown, with a click outside
it as the fallback; the sheet's own close button on a phone) and then
`blockAndRemove()`. The rows take their colours from the popup (`color:
inherit`, separators and hover mixed from `currentColor`), so they follow
the light and dark themes. Their height and icon inset are read off
YouTube's first row (`matchNativeRows()`): 36px on the dropdown, 40px on
the lockup sheet, 48px on the phone. `tilemenu-test` (desktop) and
`mobile-test` (phone) guard all of the above.

A tile with no ⋮ of its own gets no rows: a search result's channel card,
or a channel's Playlists tab on the desktop. The toolbar popup and
right-click cover those.

## `popup/`

Quick-block UI for the tab you're currently on. Asks the
content script for `GET_PAGE_TARGET` (current video + the channels found
in scope) and renders both block-mode buttons per channel (see [Channel
block modes](blocking-rules.md)), same as the ⋮ menu rows. It renders **one row per
returned channel**, which is why `getCurrentPageTarget(withAliases)` splits:
the nav guard passes `true` and wants every identity format of the uploader
it can find (more chances to match however an entry is keyed), the popup
passes nothing and wants one row per real channel. Both read the owner byline
(`OWNER_BYLINE_SEL`) and never the rest of `ytd-watch-metadata`, whose
**description** links every channel it mentions: read whole, a video by
someone never blocked bounced as soon as its description (or its "...more")
showed a blocked channel, and the popup offered the description's channels
as rows (measured live on a MrBeast upload, 2 Dec 2026; `watchscope-test`).
The byline holds only `/@handle`; the uploader's creator card under the
description (`CREATOR_CARD_SEL`, its Videos / About buttons) carries
`/channel/UC…/videos`, the other format, so the guard adds that card and the
popup doesn't — with it the popup offered to block the same channel twice.
A **collaboration** is the exception: its byline is an avatar stack and
"A and B" in plain text, and the channels are only in the dialog that text
opens, which isn't in the DOM until opened (measured live on an MKBHD
upload, 2 Dec 2026). `page-hook.js` reads them from the video's
`videoOwnerRenderer` (ytInitialData, `/next`, `/get_watch`) and posts them as
`owners` for that video id (`noteOwners()`); `getCurrentPageTarget()` takes
them from `hookOwners`: every channel's two identities for the guard, one
row per channel, by name, for the popup. Without them a blocked collaborator's
video played, the popup offered the first channel twice and the second not
at all, and a description mention bounced the video (the byline linking
nobody, the whole metadata was read). m.youtube.com's watch data has no
owner renderer: its byline (`slimOwnerRenderer`, or a compact channel bar)
names the uploader alone, and a collaboration's other channels are only in
the line under the title, `videoMetadataViewModel`'s subtitle, as handles in
text ("@mkbhd and @TheStudio", measured live 3 Dec 2026). `phoneOwnersIn()`
adds those handles, and only when the uploader's own is among them, so a
line that says something else is never read as channels. `popup-test` and
`watchscope-test` guard it.

A **playlist page** is read the same way: its page header holds the owner's
"by …" line (`yt-content-metadata-view-model`, `PLAYLIST_OWNER_SEL`) and the
playlist's description, which links whatever channels it mentions, so only
the owner's line counts while it names a channel (`watchscope-test`).

On **m.youtube.com** (a phone browser) the owner is the icon link in
`ytm-slim-video-action-bar-renderer` and the scope is
`ytm-slim-video-metadata-section-renderer`; the tab title stays a bare
"YouTube" for a while there, so the title falls back to
`h2.slim-video-information-title`, or `yt-video-metadata-view-model h2` in
the view-model layout YouTube began rolling out there in October 2026
(`mobile-test` guards both). That rollout moved the "1mo ago" line too, into
`yt-video-subtitle-view-model`, which `AGE_SCOPE_SELECTORS` lists next to the
old `.slim-video-information-subtitle` as the fallback for when the page has
no `datePublished` meta to read first.

A phone browser may also open the popup **as a tab of its own**, which is
then the active tab, with the YouTube page behind it. `getActiveTab()`
therefore falls back to the most recently used YouTube tab when the active
tab isn't YouTube and `chrome.tabs.getCurrent()` says the popup is in a
tab. A real popup has no tab of its own, so the desktop is unaffected
(`popup-test`).

Anything already blocked shows its status with an **Unblock** button rather
than a dead label, and `findChannelKey()` recognises a channel stored under
its *other* identity (key, `handle` or `ucid`) — without it a channel blocked
as `@foo` was offered for blocking again on a page that names it by `UC…`.

**The health line** (`renderHealth()`) asks the top frame for
`GET_PAGE_HEALTH`: whether page-hook.js answered (`hook` — its "hello", a
reply to content.js's "ping" when content.js started second, or any "judge"),
how many tiles layer 0 removed on this page view (`early`), how many the DOM
scrub removed after they rendered (`dom`), and `layer0Misses` past the grace
period (`late`, `degraded` at `LAYER0_WARN_AT`). The counters reset on
`yt-navigate-start`, before the next page's responses arrive. It exists
because `noteLayer0Miss()`'s note goes to a console a phone doesn't have;
`datalayer-live-test` asserts what it reports.

## `options/`

The full blocklist manager (search, block, delete, backup/import), opened via
`chrome.runtime.openOptionsPage()`. Listens to `chrome.storage.onChanged` to
live-refresh (debounced ~300ms; `suppressStorageRefresh` mutes it during a
bulk sub-count load or a bulk action). The page is a two-column shell: a
sticky `.sidenav` (brand, six `.page-tab` buttons with live count badges)
beside a `.main` column holding `.wrap`.
`showPage()` toggles the `.page` divs `#page-blocklist` / `#page-keywords` /
`#page-allowlist` / `#page-settings` / `#page-sync` / `#page-data`, last one
remembered in `localStorage`; a `#<page>` hash (the popup's "Backup &
import" opens `options.html#data`) wins over that. Under 860px the rail
collapses to a horizontal icon strip.

**No native dialogs.** Every confirmation is the page's own `#modal`
(`openModal()` → a promise; `#modal-confirm` / `#modal-cancel`, Esc and a
backdrop click cancel), every notice a `toast()` in `#toasts` — a removal's
toast carries an **Undo** that calls `RESTORE_UNBLOCK { ts: undoTs }`. Tests
accept a confirmation by clicking `#modal-confirm`; `page.on("dialog")` no
longer sees anything. `confirmDelete()` adds a "Download a backup first"
button to the dialog, and "Delete everything" passes `requireText` so the
confirm stays disabled until `delete` is typed.

**Backup & data** (`#page-data`): `exportBackup()` writes
`{ format: "xrntube-backup", version: 2, channels, videos, allowlist,
keywords: { list, durMinSec, durMaxSec, commentLimit }, settings }` — the
blocklist from `GET_BLOCKLIST`, the rest read fresh from storage, `localOnly`
stripped, never the sync token. Import goes `importFile()` →
`buildImportPlan()` (an xrntube backup of any version, a bare array of ids,
or the original BlockTube's `filterData` via `convertOldBlockTube()`) →
`previewAndImport()`, which shows a checkbox per part with its "new" count
(`countNewChannels()` uses the background's identity matching) and every
line in `plan.skipped` grouped by reason, then sends `IMPORT_BLOCKLIST` and
writes keywords / switches itself. The sub-count sweep then starts on its
own — an imported `UC…`-only channel blocks nothing in feeds until it has its
`@handle`. The danger zone is `DELETE_DATA` in its various shapes, plus
`deleteLookupFailures()`: `lookupFailures()` splits the channels the lookup
has *attempted* (`subsAttempted()`) into gone / one ID found / no sub count /
hiding-their-count, and only *gone* is pre-ticked — the others still block,
and the one-ID group is mostly lookups YouTube was throttling, which
`resolveRetryDue()` has the page queue again (see
[subscriber-counts.md](subscriber-counts.md) → "One identity is not a
result"). The import keeps an entry's `subsAt`/`subsV`/`idTries`/`idTriesV` even when it
carries no `subs` — a lookup has to survive a backup round trip as "tried",
or it is fetched again and never lands in a group.

**Per-viewer preferences** — sort, the "hide under N subs" filter and the
thumbnail toggle — live in `localStorage` (`xt-blocklist-view`). The
**Show** filter deliberately is not remembered: reopening on "Hidden" and
seeing three rows out of five thousand reads as data loss.
Every colour is a CSS custom property defined once on `:root`, with a
`prefers-color-scheme: dark` block redefining **only** the tokens — no rule
hard-codes a colour.

Blocklist's chrome is **one row** (`.bl-bar`): search, a **Show** select
(`#filter-by`), a **Sort** select (`#sort-by`), **Select**, and a **⋯**
overflow menu (`#bl-menu-btn` / `#bl-menu`). Everything used to sit out in
the open — six filter pills, both sub-count sweeps, export, import, the
small-channel filter, clear-all-videos — and a page whose every control is
permanently visible is a page you have to read before you can use it. The
menu holds what's touched about once a month (the two sweeps, the "hide
under N subs" filter, export/import, clear all videos); the bar holds what's
touched every visit. The menu closes on an outside click and on Escape, but
**not** when the click lands on a `<label>` inside it — the threshold filter
is a control, not a command, and closing the menu out from under it made it
unusable.

`#filter-by` narrows to All / full channels / video-only channels / videos /
**No sub count** / **Hidden** ("No sub count" = `subsToNumber(e.subs) ==
null`, so it gathers the never-fetched *and* the ones whose count is hidden
or came back "n/a" — exactly the rows the subs sort can't place and the size
filter can't judge). Only those last two options carry a **count** in their
label, and only when non-zero: a count is there to answer "is there anything
in here?", which is a question you only ask of the two exception buckets.
A seventh, **Cut-off handles**, is there only while some entry looks stored
under the start of its @handle by a version before 2.1.9
(`cutHandleOf()` in `shared/constants.js`); `#cut-note` says why and links to
it, and each such row carries a "handle cut off?" tag. The background moves
the ones whose own name spells the handle out (`repairCutHandles()`, on
install/update and on each start). Handle keys are percent-encoded
(`@caf%C3%A9`), and the page shows them decoded (`handleText()`).
Tests drive it with `selectOption("#filter-by", …)` — the `.filter-tab`
pills are gone. Anything in the ⋯ menu (`#fetch-all-subs-btn`,
`#load-subs-btn`, `#clear-videos-btn`, `#clear-channels-btn`,
`#menu-export-btn`, `#menu-import-btn`, `#hide-small`) is `isHidden()` until
`#bl-menu-btn` is clicked, so a test that touches one must open the menu
first — the same shape as the row drawer holding **Hide from list**. The
real `#export-btn` and `#import-input` live on the Backup & data page.
Above the bar sit four `.stat` tiles (channels, videos, sub counts known as
a meter, combined subscribers — `renderStats()`) and the **quick-add** form
(`#quick-add` → `parseTargets()` → `IMPORT_BLOCKLIST`, then a sweep for the
new channels' names/identities and `fillVideoTitles()` via oEmbed);
`parseTargets()` refuses `/c/` and `/user/` links rather than guess. The
bar itself is `position: sticky`, and so is `#bulk-bar` under it. Lists
render `RENDER_CAP` (300) rows and then **grow** — `renderList()`'s
`#…-more` line carries "Show N more" / "Show all", stepping `shown[key]` by
`RENDER_STEP`. It is a cap, not a truncation: the whole blocklist has to be
reachable by scrolling, not only by guessing a search term. `resetShown()`
runs whenever the visible set changes (tab / search / sort) so a list never
opens mid-way down. Rows are **two lines**: the
channel/video name on its own, then a quiet `.row-meta` line carrying the
`@handle`/id, the subs chip, the block-mode badge and any "gone" tag —
a row gets scanned far more often than it gets acted on, and eight controls
competing on one line is what made the list unreadable. The right-hand
`.row-actions` column holds only **Delete** (`.unblock-btn`, with an Undo
toast) plus a **⋯** disclosure; ⋯ opens `.row-drawer`, which holds the mode
switch, **Hide from list** (`buildHideBtn` → `SET_ENTRY_HIDDEN`), **Copy
link**, and — for a video-only channel — **Open on YouTube** and the
whitelist/age editor. Open drawers and whitelist panels are tracked in
`openDrawers` / `openWhitelists` so a storage-triggered re-render doesn't
snap them shut under the cursor. Select mode (`selected` holds
`"c:<key>"` / `"v:<id>"`, so channels and videos mix) puts a `.row-check` on
every row, makes the row itself a hit target, and supports Shift-click
ranges; every bulk action is one message with `ids`. Because the actions column is fixed-width, the buttons
line up down the list instead of landing at a different x on every row. each section header has a
**Delete all** (and the ⋯ menu a "Clear all N blocked videos" /
"Delete all N channels" — `deleteAll()` → `DELETE_DATA`, one bulk write +
a tombstone per entry) with an undo entry in the **Recently removed**
`<details>` at the bottom; a
video-only channel's whitelist/age panel is a `<details>` inside that drawer,
so a page of them stays short. Channel rows show a subscriber-count
chip (`buildSubsChip` → `FETCH_CHANNEL_SUBS` for one, cached on the entry
**permanently** — there is deliberately no staleness window; see
[subscriber-counts.md](subscriber-counts.md)) and — once known — the channel's **`@handle`** in place of
the raw `UC…` id (a channel keyed by `@handle` shows no separate id line at
all; the `UC…` becomes a tooltip). `bulkFetchSubs()` only queues ids for the
background sweep (`START_SWEEP`); `renderSweep()` draws `#bulk-progress`
(text, a meter, `#bulk-stop`, "paused — YouTube is throttling" with the
resume time) from `bt_sweep`'s storage changes, the menu button doubles as
Stop, and a summary toast appears when a sweep this page watched ends. "Load sub counts"
(`#load-subs-btn`) does the rendered rows, "Fetch all sub counts"
(`#fetch-all-subs-btn`) the whole blocklist (resumable — skips channels
already attempted); a successful **import** starts the
whole-blocklist sweep by itself. `#sort-by`
(`sortBy`: recent / oldest / subs↓ / subs↑ / name — `subsToNumber()` parses
"1.2M"-style strings, unknowns sort last; **defaults to subs↓**, and the
`selected` attribute in `options.html` must track that default) and the
**"Hide under N subs"** view filter (`hideSmall` / `smallThreshold`, unknown
counts kept, in the ⋯ menu) narrow the channel list. The **"What gets hidden"** page
(`#settings-list`, `SETTING_GROUPS` → `renderSettings()`) renders the toggle
tree: one `.sgroup` card per group, a `.group-toggle` master in its header,
and one `.switch` per leaf. The master is **derived** — checked when every
leaf in the group is on, cleared when none are, `indeterminate` in between —
and clicking it writes every leaf in that group. No group state is stored, so
a master can never claim a group is on while a leaf inside it is off.
`#settings-search` filters by group and item text. Writes land in
`bt_settings` on every flip; it live-updates from `chrome.storage.onChanged`.
**Count contract:** `#settings-list .switch` is exactly the leaves (40, of
which 39 are checked by default) —
masters use `.group-toggle` precisely so they don't inflate it. Each switch
carries **`data-key="<setting>"`** and every test must select through it —
`nth(11)` and hand-maintained mirrors of the settings order are how adding a
setting silently re-points a test at the wrong switch, so the failure lands
on an unrelated assertion (adding `cleanChannelTabs` once made `layout2-test`
report "autocomplete did not return"). Adding a setting means: a leaf in
`SETTING_GROUPS`, the gating code in `content.js`, and the toggle-count
assertions in `settings` / `ui-hide` / `members` / `ux` / `layout2`. Those
tests' `setToggle()` takes a key **or an array of keys**, so a former coarse
toggle is flipped as its group of leaves. Also hosts the **Sync** card
(`#sync-card`, `initSync()`): the server address, user name and password,
Connect / "Sync now" / "Disconnect this device", and a status block from
`GET_SYNC_STATUS` (the server's host, the remote counts, last push and
pull). An empty password on an already-connected device keeps the saved one.
The options page never talks to the server itself — everything goes through
`SET_SYNC_CONFIG` / `SYNC_NOW` to `server-sync.js`. Under it, the **Updates**
card (`initUpdates()`): the running version, how this copy updates (unpacked
from a folder, from the `update_url`'s host, or neither), and **Check now** →
`CHECK_FOR_UPDATE`, whose answer it puts in words; a reload closes the page. Each EXCEPT_WHITELIST channel row expands into a panel
(`buildWhitelistSection()`) with the whitelist editor (`extractVideoId()`
parses a URL or bare ID), the "only block videos older than N days" control
(`buildAgeRule()` → `SET_CHANNEL_AGE_RULE`), and a flip-to-FULL button.

## `shared/constants.js`

Holds the message-type enum, the storage keys (`STORAGE.BLOCKLIST_KEY`,
`TOMBSTONE_KEY` / `TOMBSTONE_TTL_MS`, `SYNC_KEY`, `SYNC_BASE_KEY`), the sync timing block
(`SYNC.*` — poll period, push debounce), and the feature-toggle
contract — `SETTINGS_KEY` = `bt_settings`, `SETTING_GROUPS` (the two-level
toggle tree), `DEFAULT_SETTINGS` (40 leaf booleans derived from the tree —
all `true` bar the opt-in `blockInEmbeds` and `sidebarCollapsed`), `LEGACY_SETTING_MAP` and
`resolveSettings()`. Loaded as a plain script
everywhere (`importScripts` in the service worker, `<script src>` in HTML
pages, first entry in the manifest's `content_scripts.js` array) and
attaches to `self`.

## `shared/block-logic.js`

The verdict. Pure functions only — no DOM, no `chrome.*` — because the same
answer has to be reachable from the DOM scrub and from layer 0's questions:
`buildBlockIndex()` (the channel map plus the `@handle` / `UC…` side
indexes, blocked video ids, allow-list, and whether any entry has an age
rule), `lookupEntry()` / `isAllowedKey()`, `channelBlocks()` (the block-mode
semantics), `compileFilters()`, the locale-independent `parseAgeDays()` /
`AGE_UNITS`, `parseDurationSec()`, `normalizeChannelKey()`, and
`blockReasonFor()` which ties them together into one reason string.

It exists because the decision was about to be written twice. The DOM scrub
and the JSON filter look at completely different inputs — an element versus a
renderer object — but must reach the same verdict for the same video, or a
tile is hidden on one path and not the other and the two layers disagree
about what "blocked" means. **Layers may differ in what they can SEE; never
in what they DECIDE.** `content.js` holds exactly one `blockIndex` built here
and reads through it rather than caching pieces of it.

Loaded after `shared/constants.js` (it needs `CHANNEL_MODE`) and, like it,
only in the isolated world — see `content/page-hook.js` for why it must not
also be listed in the MAIN entry.

## Sync

One layer: the user's server, through `server-sync.js` (see that section and
[sync-server.md](sync-server.md)). `chrome.storage.sync` still carries
`bt_settings` between Chrome profiles on one Google account; `bt_keywords`
and `bt_allowlist` are local, like the blocklist. The server merge carries
all three (three-way, against `bt_sync_base`), and the blocklist.

The blocklist merges per entry, last-write-wins on `updated_at` with
tombstones. It is intentionally simple — conflicts are rare for one person
with a few devices, and the semantics are forgiving (re-adding an
already-blocked entry is a no-op; the worst case is a resurrected unblock,
which the year-long tombstone TTL bounds). The server keeps the copy every
write replaces, which is the way back from a mistake that synced
everywhere. If a genuinely
robust multi-writer story is ever needed, that's a CRDT/vector-clock
rewrite, not a tweak here.
