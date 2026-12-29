// Shared across background, content script, popup, and options.
// Loaded as a plain classic script everywhere, so it just hangs things off `self`.
self.XrnTube = self.XrnTube || {};

self.XrnTube.MSG = {
  BLOCK_CHANNEL: "BLOCK_CHANNEL",
  BLOCK_VIDEO: "BLOCK_VIDEO",
  UNBLOCK_CHANNEL: "UNBLOCK_CHANNEL",
  UNBLOCK_VIDEO: "UNBLOCK_VIDEO",
  GET_BLOCKLIST: "GET_BLOCKLIST",
  BLOCKLIST_UPDATED: "BLOCKLIST_UPDATED",
  // Background -> content script: { keywords, allowlist }, after either list
  // changed. A tab can't read chrome.storage.local itself (background.js →
  // "local storage is closed to the pages").
  LISTS_UPDATED: "LISTS_UPDATED",
  IMPORT_BLOCKLIST: "IMPORT_BLOCKLIST",
  GET_PAGE_TARGET: "GET_PAGE_TARGET",
  // A blocked channel can be in one of two modes (XrnTube.CHANNEL_MODE
  // below): SET_CHANNEL_MODE flips an already-blocked channel between them,
  // and WHITELIST/UNWHITELIST manage the "let these specific videos through"
  // exception list used by the softer mode.
  SET_CHANNEL_MODE: "SET_CHANNEL_MODE",
  WHITELIST_CHANNEL_VIDEO: "WHITELIST_CHANNEL_VIDEO",
  UNWHITELIST_CHANNEL_VIDEO: "UNWHITELIST_CHANNEL_VIDEO",
  // SET_ENTRY_HIDDEN toggles an entry's `hidden` flag — a pure options-UI
  // convenience (the entry stays fully blocked, it's just filtered out of the
  // blocklist manager). SET_CHANNEL_AGE_RULE sets `blockOlderThanDays` on an
  // EXCEPT_WHITELIST channel (0 = off). FETCH_CHANNEL_SUBS scrapes the
  // channel's public subscriber count and caches it on the entry.
  SET_ENTRY_HIDDEN: "SET_ENTRY_HIDDEN",
  SET_CHANNEL_AGE_RULE: "SET_CHANNEL_AGE_RULE",
  FETCH_CHANNEL_SUBS: "FETCH_CHANNEL_SUBS",
  // Look a few channels up and wait for the answer (one storage write for the
  // lot). Also captures @handle + display name.
  BULK_FETCH_CHANNEL_INFO: "BULK_FETCH_CHANNEL_INFO",
  // The sweep: queue channels for lookup in the background, where it keeps
  // going after the options page closes and pauses itself when YouTube
  // throttles. Progress lives in chrome.storage.local under `bt_sweep`.
  START_SWEEP: "START_SWEEP",
  STOP_SWEEP: "STOP_SWEEP",
  GET_SWEEP: "GET_SWEEP",
  // Push the current blocklist to every open YouTube tab once (after a bulk
  // enrich, so tabs pick up the freshly-scraped @handles without a reload —
  // the enrich messages skip the per-write broadcast for speed).
  REBROADCAST_BLOCKLIST: "REBROADCAST_BLOCKLIST",
  // Asks the background which channel a video belongs to, for the pages that
  // render a player but no channel byline the content script can read — most
  // notably /embed/<id>. Answered from YouTube's public oEmbed endpoint and
  // cached, so it costs one small request per unseen video, and only on those
  // pages (a normal watch page reads the byline from the DOM instead).
  RESOLVE_VIDEO_CHANNEL: "RESOLVE_VIDEO_CHANNEL",
  // How many channels and videos are blocked, for the popup's counters: the
  // whole list (about 1 MB at 5,000 channels) crossed the message channel for
  // two numbers after every click.
  GET_COUNTS: "GET_COUNTS",
  // From an /embed/<videoId> frame with "Block embedded videos" on: whether
  // that video, or its channel, is blocked ({ blocked }). Each embed asked
  // for the whole list instead, once per player on a page full of them.
  EMBED_BLOCKED: "EMBED_BLOCKED",
  // Background -> content script: show a short transient banner on the page.
  // The right-click block has no other way to confirm it worked (the thing you
  // blocked may be off-screen), and this keeps us off the `notifications`
  // permission, which would be a new install-time prompt for a one-line message.
  SHOW_TOAST: "SHOW_TOAST",
  // "Recently unblocked" undo log (chrome.storage.local, not synced).
  // RESTORE_UNBLOCK takes `ts` (the record's own stamp, returned by every
  // removal) or a log `index`; `ts` is what an Undo toast uses, since the
  // index of a record shifts as soon as anything else is removed.
  GET_RECENT_UNBLOCKS: "GET_RECENT_UNBLOCKS",
  RESTORE_UNBLOCK: "RESTORE_UNBLOCK",
  CLEAR_RECENT_UNBLOCKS: "CLEAR_RECENT_UNBLOCKS",
  // Remove many things in ONE storage write and ONE undo record:
  // { channels: [ids] | "all", videos: [ids] | "all", keywords: bool,
  //   allowlist: bool }. Per-entry UNBLOCK_* is one loadAll + write + DNR
  // rebuild each, which is unusable for "delete all" on a 5,000-entry list.
  DELETE_DATA: "DELETE_DATA",
  // Blocklist sync through your own server (see background/server-sync.js
  // and server/xrntube-sync.py). The options page owns the UI; background.js owns
  // the token and runs the push/pull/merge cycle.
  GET_SYNC_STATUS: "GET_SYNC_STATUS",
  SET_SYNC_CONFIG: "SET_SYNC_CONFIG",
  SYNC_NOW: "SYNC_NOW",
  // The server's earlier copies of the document: SYNC_HISTORY lists them
  // ({ items: [{ name, version, updated, channels, videos }] }),
  // SYNC_HISTORY_GET { name } returns one, which the options page restores
  // through its ordinary import preview.
  SYNC_HISTORY: "SYNC_HISTORY",
  SYNC_HISTORY_GET: "SYNC_HISTORY_GET",
  // Options → Sync → Check now: look for a new version immediately. Answers
  // { status, version, installType } — status is the browser's own
  // ("update_available" / "no_update" / "throttled"), or "reloading" for an
  // unpacked install whose folder has a new version, "no_update_url", or
  // "unreachable" when updates.xml couldn't be read (the browser isn't asked).
  CHECK_FOR_UPDATE: "CHECK_FOR_UPDATE",
  // Content script → popup: how the layers are doing on this tab — what the
  // JSON layer removed, and how much the DOM scrub had to catch after it.
  GET_PAGE_HEALTH: "GET_PAGE_HEALTH",
  // Channel allow-list ("never block these"): a hard override that wins over
  // every block path — a collaborator block, a title-keyword / duration
  // filter, an age rule. ALLOW_CHANNEL adds a key ("UC…" or "@handle"),
  // DISALLOW_CHANNEL removes it. Stored in chrome.storage.local under
  // ALLOWLIST_KEY and carried in the GET_BLOCKLIST / BLOCKLIST_UPDATED payload.
  ALLOW_CHANNEL: "ALLOW_CHANNEL",
  DISALLOW_CHANNEL: "DISALLOW_CHANNEL",
  // A playlist or a Mix, blocked by its own id from a tile's ⋮ (PLAYLIST_ID_RE
  // below). Stored in the blocklist's `videos` map, keyed by that id.
  BLOCK_PLAYLIST: "BLOCK_PLAYLIST",
  UNBLOCK_PLAYLIST: "UNBLOCK_PLAYLIST"
};

// A playlist's id, as a `list=` link carries it: two capitals for its kind
// (PL a user's, UU an uploads list, OL an album, RD a Mix or radio) and at
// least ten more. A blocked one is kept in the blocklist's `videos` map under
// that id: a video id is exactly 11 characters, so the two never meet, and a
// version from before playlists keeps such an entry and syncs it as it does a
// video it never sees (no video tile, link or rule carries a 12+ character
// id), so nothing is lost through it.
self.XrnTube.PLAYLIST_ID_RE = /^[A-Z]{2}[\w-]{10,62}$/;
// A Mix ("Mix – Lofi", "My Mix") and YouTube's radio lists: made by YouTube,
// owned by nobody, and every one of their ids starts RD.
self.XrnTube.isMixId = (id) => typeof id === "string" && id.startsWith("RD") && self.XrnTube.PLAYLIST_ID_RE.test(id);

// FULL: nothing from this channel exists anymore — its own page, videos, and
// playlists are all redirected/removed.
// EXCEPT_WHITELIST: the channel's own page stays reachable, but its videos are
// blocked except the ones listed in the entry's `whitelist` map (keyed by
// video ID). If the entry also has `blockOlderThanDays > 0`, only videos
// published more than that many days ago are blocked — recent uploads pass
// (and whitelisted IDs always pass). Defaults to FULL when a channel entry
// predates the `mode` field, so old blocklists keep behaving exactly as before.
// Where blocked content — and Home / Shorts, when those toggles are on — get
// sent instead. Lives here because background.js redirects to it at the
// network layer (DNR) and content.js redirects to it from the page, and the
// two must not drift; it used to be declared separately in both.
self.XrnTube.SAFE_LANDING_URL = "https://www.youtube.com/feed/subscriptions";
// The same page on the phone's site. www sends a phone on to it, which costs
// a second page load.
self.XrnTube.PHONE_LANDING_URL = "https://m.youtube.com/feed/subscriptions";
// What sent you there, for the line Subscriptions shows after a bounce
// (content.js → "why was I sent here?"): a network redirect can carry it only
// in the address, so background.js's rules land on SAFE_LANDING_URL plus
// this fragment — v (a video id), p (a playlist id) or c (a channel key).
// Read and taken off the address before YouTube's own scripts run.
self.XrnTube.sentHash = (kind, id) => `#xrntube-sent=${kind}.${encodeURIComponent(String(id))}`;

// The lengths a channel can be blocked for from the ⋮ menu, in days. The entry
// then carries `until` (ms) and is removed when that passes (background.js →
// snoozed channels). BLOCK_CHANNEL takes `days`, 1–365.
self.XrnTube.SNOOZE_DAYS = [7, 30];

self.XrnTube.CHANNEL_MODE = {
  FULL: "full",
  EXCEPT_WHITELIST: "exceptWhitelist"
};

self.XrnTube.STORAGE = {
  // chrome.storage.local. { channels: { <key>: entry }, videos: { <id>: entry } }
  // — the whole blocklist, one key (see background.js → the blocklist store).
  BLOCKLIST_KEY: "bt_blocklist",
  // chrome.storage.local. Tombstones record deletions so the sync merge doesn't
  // resurrect an entry another device already unblocked: { "channel:<key>" |
  // "video:<id>": <deletedAtMs> }. Pruned once older than TOMBSTONE_TTL_MS.
  // A year, not a month: a device that comes back after the TTL no longer
  // sees the deletion and pushes the entry back. A few thousand tombstones are
  // tens of KB in the sync document, which is cheap against that.
  TOMBSTONE_KEY: "bt_tombstones",
  TOMBSTONE_TTL_MS: 365 * 24 * 60 * 60 * 1000,
  // chrome.storage.local. The sync record — server address, user name and
  // password, last seen version, timestamps, last error, and the device's
  // clock offset vs. the server. Deliberately in local (not sync) storage: the
  // password must not ride chrome.storage.sync to other browsers.
  SYNC_KEY: "bt_sync",
  // chrome.storage.local. What this device and the server agreed on at the end
  // of the last sync, for the small records with no tombstones — keyword
  // ids and bounds, never-block keys, settings. The three-way merge in
  // server-sync.js reads a deletion off it: in the base, gone from one side.
  SYNC_BASE_KEY: "bt_sync_base"
};

// Feature toggles for the always-on, non-blocklist behaviours. Stored as one
// small object in chrome.storage.sync under SETTINGS_KEY. All default true, so
// an install with nothing saved behaves exactly as it did before toggles
// existed. The options page edits these; content.js reads them (and
// background.js reads redirectHomepage / removeShorts when building DNR rules).
self.XrnTube.SETTINGS_KEY = "bt_settings";

// Which generation of the channel scrape produced an entry's `subs`. Bumped
// when the scrape starts reading a *different, better* place, so entries whose
// number came from the old one are re-fetched exactly once and then left alone
// forever (see subsAttempted() in options.js).
//   1 — the first sub count in the document. It was often another channel's:
//       a channel page embeds shelves of other people's videos and channel
//       cards, and the page's own header sits past where the reader stopped.
//   2 — the channel's own `pageHeaderRenderer`, off its search tab.
//   3 — the same header as YouTube draws it since December 2026, where 2 found
//       no count at all. The numbers 2 did find are right, and stay.
//   4 — the phone's page too, which 3 couldn't read and marked as looked up.
self.XrnTube.SUBS_SCRAPE_VERSION = 4;
// Has the current scrape looked this entry up? An attempt by an older scrape
// doesn't count (its numbers are wrong, not merely old), so that one sweep
// that replaces them is allowed to happen; after it the entry is left alone —
// except for resolveRetryDue() below.
self.XrnTube.subsAttempted = function (entry) {
  const enough = entry && entry.subs ? 2 : self.XrnTube.SUBS_SCRAPE_VERSION;
  return !!(entry && entry.subsAt && (entry.subsV || 0) >= enough);
};
// An entry that knows only the identity it is keyed by: a UC… key with no
// @handle, or an @handle with no UC id. Tiles link one format or the other,
// varying by surface, so such an entry is invisible on the other half.
self.XrnTube.knowsOneIdentity = function (id, entry) {
  return String(id).startsWith("UC") ? !entry.handle : !entry.ucid;
};
// A lookup that left an entry knowing one identity is not the last word. A
// sweep run while YouTube was throttling recorded hundreds of them in one
// day — headerless pages, read as "nothing to find" — and every one sampled
// weeks later looked up fine: handle, count and its own UC id. So such an
// entry is looked up again, days apart, until `idTries` (lookups that left it
// with one identity, counted by applyChannelInfo) reaches the limit: a channel
// that really has no handle stops being asked about after that.
self.XrnTube.RESOLVE_MAX_TRIES = 3;
self.XrnTube.RESOLVE_RETRY_MS = 3 * 24 * 3600 * 1000;
// Which generation of the lookup counted an entry's `idTries` (`idTriesV`).
// Bumped when the lookup starts reading an identity it used to miss: tries
// the older one made don't count, so a channel that ran out of them against
// it is looked up again, with a fresh set.
//   1 — no `idTriesV`.
//   2 — a handle with letters outside ASCII ("@café", Hangul) is read whole.
//       Before, such a channel never learned its handle, and after three
//       tries it stayed "only one ID found" for good.
self.XrnTube.RESOLVE_LOOKUP_VERSION = 2;
self.XrnTube.idTriesUsed = function (entry) {
  if (!entry) return 0;
  return (Number(entry.idTriesV) || 1) >= self.XrnTube.RESOLVE_LOOKUP_VERSION ? Number(entry.idTries) || 0 : 0;
};
self.XrnTube.resolveRetryDue = function (id, entry, now) {
  const X = self.XrnTube;
  if (!entry || entry.gone || !X.subsAttempted(entry) || !X.knowsOneIdentity(id, entry)) return false;
  if (X.idTriesUsed(entry) >= X.RESOLVE_MAX_TRIES) return false;
  return now - entry.subsAt >= X.RESOLVE_RETRY_MS;
};
// chrome.storage.local. { list: [{ p: <pattern>, re: <bool: treat as regex> }],
// ts: <ms> }. A video whose title matches any pattern is scrubbed (JS only —
// CSS can't match text). ts drives last-write-wins in the sync merge. In
// chrome.storage.sync up to 2.1.10, where one item holds at most 8 KB; the
// sync server carries it between devices, and background.js's
// migrateListsToLocal() copied it over.
self.XrnTube.KEYWORDS_KEY = "bt_keywords";
// chrome.storage.local (synced storage up to 2.1.10, as KEYWORDS_KEY).
// { list: { [channelKey]: { note?, ts } }, ts: <ms> } — channels that must
// never be hidden, whatever else matches. `ts` drives last-write-wins in the
// sync merge (same scheme as KEYWORDS_KEY).
self.XrnTube.ALLOWLIST_KEY = "bt_allowlist";
// chrome.storage.sync holds at most 8 KB in one item — its key plus its value
// as JSON — in Chrome and Firefox alike, and refuses the whole write when an
// item is over. Only the settings are kept there now. Which of `items`
// ({ key: value }, as passed to set()) are over, by name.
self.XrnTube.SYNC_ITEM_MAX_BYTES = 8192;
self.XrnTube.oversizeSyncItems = function (items) {
  const X = self.XrnTube;
  const names = { [X.KEYWORDS_KEY]: "keyword list", [X.ALLOWLIST_KEY]: "never-block list", [X.SETTINGS_KEY]: "settings" };
  const enc = new TextEncoder();
  return Object.keys(items)
    .filter((k) => enc.encode(k + JSON.stringify(items[k])).length > X.SYNC_ITEM_MAX_BYTES)
    .map((k) => names[k] || k);
};
// ---------------------------------------------------------------------------
// Feature toggles.
//
// Two levels, and only the LEAVES are stored: each leaf is one thing the
// extension removes from YouTube, and a group is just a heading with a
// "toggle everything here" master in the UI. The master is computed from its
// leaves, never persisted — an independent parent flag would create the
// contradiction of a group switched off while a child inside it reads "on",
// and every consumer would then have to remember to AND the two together.
//
// Adding a leaf: add it here, gate the code on it via `on(key)` in content.js,
// and it appears in the options UI automatically.
self.XrnTube.SETTING_GROUPS = [
  {
    id: "shorts",
    label: "Shorts",
    desc: "YouTube's short-form feed.",
    items: [
      { key: "shortsFeedTiles", label: "Shorts shelves and tiles", desc: "In the home feed, search results and sidebars." },
      { key: "shortsPlayer", label: "The full-screen Shorts player", desc: "Opening a /shorts/ link sends you to Subscriptions instead." },
      { key: "shortsChannelTab", label: "The Shorts tab on channels", desc: "The per-channel Shorts tab." }
    ]
  },
  {
    id: "feeds",
    label: "Feeds and search",
    desc: "",
    items: [
      // YouTube's own lists (RD… ids, see isMixId): in the home feed, search
      // and the related column. A Mix you are playing keeps its queue.
      { key: "hideMixes", label: "Mixes", desc: "" }
    ]
  },
  {
    id: "nav",
    label: "Home page and navigation",
    desc: "Where YouTube sends you by default.",
    items: [
      { key: "redirectHomepage", label: "Skip the home feed", desc: "youtube.com opens your Subscriptions instead of recommendations." },
      { key: "logoToSubscriptions", label: "Point the logo at Subscriptions", desc: "The YouTube logo in the top bar goes to Subscriptions." }
    ]
  },
  {
    id: "sidebar",
    label: "Left sidebar",
    desc: "Entries in the guide. Subscriptions and Library always stay.",
    items: [
      // Starts off: it takes the full guide, subscriptions list and all, away.
      { key: "sidebarCollapsed", default: false, label: "Keep it collapsed", desc: "Only the narrow rail of icons, with no button to open the full sidebar." },
      { key: "sidebarHome", label: "Home", desc: "" },
      { key: "sidebarShorts", label: "Shorts", desc: "" },
      { key: "sidebarExplore", label: "Explore", desc: "" },
      { key: "sidebarMoreFromYouTube", label: "More from YouTube", desc: "" },
      { key: "sidebarReportHistory", label: "Report history", desc: "" },
      { key: "sidebarFooter", label: "The small-print footer", desc: "About, Press, Copyright, Terms, and the rest." }
    ]
  },
  {
    id: "masthead",
    label: "Top bar",
    desc: "The bar across the top of every page.",
    items: [
      { key: "mastheadCreate", label: "Create (+) button", desc: "" },
      { key: "mastheadNotifications", label: "Notifications bell", desc: "" },
      { key: "hideVoiceSearch", label: "Voice search microphone", desc: "" },
      { key: "hideSearchSuggestions", label: "Search autocomplete", desc: "The suggestions dropdown under the search box." },
      { key: "accountButtonOnHover", label: "Account avatar until hovered", desc: "Fades the avatar in only when you move to the top-right." }
    ]
  },
  {
    id: "ai",
    label: "AI features",
    desc: "YouTube's generative-AI surfaces.",
    items: [
      { key: "hideAskYouTube", label: "\u201cAsk\u201d buttons and panels", desc: "The AI chat button beside the search box, and the matching \u201cAsk\u201d section under a video's description." },
      { key: "hideVideoSummaries", label: "AI video summaries", desc: "The collapsible \u201cSummary\u201d card YouTube folds into a search result, above the video's own description." },
      { key: "hideAutoChapters", label: "Auto-generated chapters", desc: "The chapters YouTube makes up for a video whose creator didn't add any \u2014 the marks on the progress bar, the chapter name beside the timer, and the Chapters list. Chapters the creator wrote stay." }
    ]
  },
  {
    id: "watch",
    label: "Watch page",
    desc: "The page a video plays on.",
    items: [
      { key: "removeRelated", label: "Related videos column", desc: "Removes the \u201cup next\u201d column and widens the video into the space." },
      { key: "removeEndScreen", label: "End-screen suggestions", desc: "The grid of videos over the player at the end, in-player cards, and the phone's swipe-up list in full screen." },
      { key: "descriptionInfocards", label: "Channel card in the description", desc: "The creator's avatar, subscriber count, Videos/About buttons and outbound social links, shown under a video's description." },
      { key: "commentsTwoColumn", label: "Comments in two columns", desc: "Lays the comment list out in two columns instead of one, so more fits on screen." },
      { key: "pipButton", label: "Picture-in-picture button", desc: "Adds YouTube's own (normally hidden) pop-out button to the player: the video floats in a small window that stays on top while you use other tabs and apps." },
      { key: "actionShare", label: "Share button", desc: "" },
      { key: "actionSave", label: "Save button", desc: "" },
      { key: "actionDownload", label: "Download button", desc: "" },
      { key: "actionClip", label: "Clip button", desc: "" },
      { key: "actionThanks", label: "Thanks button", desc: "" },
      { key: "actionMore", label: "More actions (\u2026)", desc: "The overflow menu, which is what puts Report out of reach." }
    ]
  },
  {
    id: "channel",
    label: "Channel page",
    desc: "A channel's own page. Home, Videos, Live, Playlists and Search always stay.",
    items: [
      { key: "joinButton", label: "Join button", desc: "The channel-membership button in the header." },
      { key: "membershipPrices", label: "Membership price offers", desc: "The \u201c$0 for 1st month, then $7.49/mo\u201d line beside Join." },
      { key: "membersOnlyTiles", label: "Members-only videos", desc: "Tiles and shelves you cannot watch without paying." },
      { key: "membershipTab", label: "Membership tab", desc: "" },
      { key: "tabPosts", label: "Posts (Community) tab", desc: "" },
      { key: "tabShows", label: "Shows tab", desc: "" },
      { key: "tabPodcasts", label: "Podcasts tab", desc: "" },
      { key: "tabStore", label: "Store tab", desc: "" }
    ]
  },
  {
    id: "embeds",
    label: "Embeds on other sites",
    desc: "YouTube players embedded in pages elsewhere on the web.",
    items: [
      {
        key: "blockInEmbeds",
        // Starts OFF. Nearly everything else here changes
        // youtube.com, which you opened deliberately; this one reaches into
        // every other site you visit, so it has to be a choice you make rather
        // than one you discover.
        default: false,
        label: "Block embedded videos too",
        desc: "Blank a blocked channel's video when it's embedded in someone else's page. Off by default — this is the only setting that affects sites other than YouTube."
      }
    ]
  }
];

// Flat { key: bool } derived from the tree — the stored shape. Everything
// defaults on except a leaf that opts out with `default: false`.
self.XrnTube.DEFAULT_SETTINGS = {};
for (const g of self.XrnTube.SETTING_GROUPS) {
  for (const it of g.items) self.XrnTube.DEFAULT_SETTINGS[it.key] = it.default !== false;
}

// Settings written by an older version used one coarse key per surface. Map
// each to the leaves that replaced it so an upgrade keeps the user's choices
// instead of silently switching removed features back on. Applied on read, and
// only where the user had explicitly turned something OFF.
self.XrnTube.LEGACY_SETTING_MAP = {
  removeShorts: ["shortsFeedTiles", "shortsPlayer", "shortsChannelTab"],
  cleanSidebar: ["sidebarHome", "sidebarShorts", "sidebarExplore", "sidebarMoreFromYouTube", "sidebarReportHistory", "sidebarFooter"],
  cleanMasthead: ["mastheadCreate", "mastheadNotifications"],
  hideVideoActions: ["actionShare", "actionSave", "actionDownload", "actionClip", "actionThanks", "actionMore"],
  hideMemberships: ["joinButton", "membershipPrices", "membersOnlyTiles", "membershipTab"],
  cleanChannelTabs: ["tabPosts", "tabShows", "tabPodcasts", "tabStore", "shortsChannelTab"]
};

// Merge stored settings over the defaults, expanding any legacy coarse keys.
self.XrnTube.resolveSettings = function (stored) {
  const out = { ...self.XrnTube.DEFAULT_SETTINGS };
  const s = stored || {};
  for (const [legacy, leaves] of Object.entries(self.XrnTube.LEGACY_SETTING_MAP)) {
    if (s[legacy] === false) for (const k of leaves) out[k] = false;
  }
  for (const [k, v] of Object.entries(s)) {
    if (k in out) out[k] = v !== false;
  }
  return out;
};

// A channel's @handle may hold letters outside ASCII: YouTube takes the letters
// of 75 languages, and the Latin middle dot. A link carries those
// percent-encoded (/@caf%C3%A9), and that form is the channel's key: it is
// what the address bar, a tile's link and an imported list all hold, and plain
// ASCII, as a network redirect rule must be. This puts text that spells such
// letters out (/@café: YouTube's JSON, or what someone typed) into that form,
// and leaves everything else as it is. Every reader of a handle takes `%` as
// part of it; one that stopped there keyed @café as @caf, another channel.
self.XrnTube.asciiUrlText = function (text) {
  try {
    return String(text || "").replace(/[^\x00-\x7f]+/g, (run) => encodeURIComponent(run));
  } catch {
    return ""; // half a surrogate pair: nothing a link could name
  }
};

// A handle key the way a person reads it: @caf%C3%A9 as @café. Only for the
// eye; the key itself stays encoded.
self.XrnTube.handleText = function (key) {
  const s = String(key || "");
  if (s.charAt(0) !== "@" || s.indexOf("%") < 0) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s; // not a whole encoding: show it as stored
  }
};

// Up to 2.1.8 every reader of a handle stopped at its first letter outside
// ASCII (see asciiUrlText() above), so a channel blocked then may be stored
// under the part before it: @café as "@caf", @Nguyễn… as "@Nguy". That is
// another channel's handle, or nobody's, and the entry blocks that one and not
// the channel meant. What an entry holds tells some of them apart:
//   { fix: key }  its name is the whole handle (the link it was blocked from
//                 showed "@café"), which gives the key it should have had;
//   { cut: true } it can't be a handle (YouTube's have 3 to 30 characters), or
//                 its name goes on past the key in a letter outside ASCII
//                 ("Nguyễn Văn A" stored as "@nguy"): likely cut, but what
//                 the rest of the handle is, nothing here says;
//   null          nothing says so.
// One blocked from a right-click or the add box had no name of its own, and
// the lookup that followed named it after whoever holds the cut handle; and
// a key read whole has a `%` in it. Neither can be told this way.
self.XrnTube.cutHandleOf = function (key, entry) {
  const k = String(key || "");
  if (!/^@[\w.-]*$/.test(k)) return null; // a UC id, or a handle read whole
  const name = self.XrnTube.handleText(String((entry && entry.name) || "").trim()).normalize("NFC");
  const low = k.toLowerCase();
  const lowName = name.toLowerCase();
  const beyond = (s, at) => /[^\x00-\x7f]/.test(s.charAt(at));
  if (/^@[\p{L}\p{M}\p{N}._·-]+$/u.test(name) && lowName.startsWith(low) && beyond(lowName, low.length)) {
    return { fix: self.XrnTube.asciiUrlText(name) };
  }
  if (k.length < 4) return { cut: true };
  // Letters and digits only on both sides: a display name has spaces and dots
  // where the handle may have none.
  const letters = (s) => s.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");
  const bare = letters(k.slice(1));
  const folded = letters(name);
  return bare && folded.startsWith(bare) && beyond(folded, bare.length) ? { cut: true } : null;
};

// Where the sync password may be sent. It is the server's login, which the
// server reads from Radicale's htpasswd, so it is the calendar password too,
// and Basic auth over plain http hands it to anyone on the way. So: https, or
// plain http to this machine only. server-sync.js enforces it; the options
// page says so before asking.
self.XrnTube.safeSyncAddress = function (url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
};

// A device login: a token the sync server's owner makes for one device and
// the services it names, sent as Bearer instead of the password, so the
// browser holds no password (the calendar's) at all.
self.XrnTube.isDeviceLogin = (text) => /^xrndev_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/.test(String(text || ""));

// Sync through your own server (background/server-sync.js).
self.XrnTube.SYNC = {
  SCHEMA_VERSION: 1,
  POLL_ALARM: "bt-sync-poll",
  POLL_PERIOD_MIN: 3, // how often each device pulls (no realtime channel)
  IDLE_PERIOD_MIN: 30, // …and while it has no YouTube tab open
  POLL_FRESH_MS: 60 * 1000, // a poll this soon after a pull has nothing to add
  FULL_PULL_MS: 6 * 60 * 60 * 1000, // pull the whole document at least this often, changed or not
  PUSH_DEBOUNCE_MS: 4000, // coalesce a burst of local edits into one push
  CLOCK_SLACK_MS: 2000, // the server's clock is taken over the device's only when they differ by more
  LOCKOUT_MS: 15 * 60 * 1000 // after a 429, how long no timer calls the server (its lockout window)
};
