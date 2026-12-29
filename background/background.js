// The MV3 service worker. constants.js and server-sync.js are plain scripts
// sharing `self`, so they're loaded first. Chromium runs this as a service
// worker and needs importScripts; Firefox (Zen) runs it as an event page, with
// the two listed before it in the manifest's background.scripts, and has no
// importScripts there.
if (typeof importScripts === "function" && !(self.XrnTube && self.XrnTube.serverSync)) {
  importScripts("../shared/constants.js", "./server-sync.js");
}

const {
  MSG,
  STORAGE,
  CHANNEL_MODE,
  SYNC,
  SETTINGS_KEY,
  ALLOWLIST_KEY,
  KEYWORDS_KEY,
  SUBS_SCRAPE_VERSION,
  subsAttempted,
  knowsOneIdentity,
  resolveRetryDue,
  idTriesUsed,
  RESOLVE_LOOKUP_VERSION,
  cutHandleOf
} = self.XrnTube;

// A cross-device clock: server-sync.js feeds the sync server's Date header back
// through syncHost.setClockOffset so last-write-wins merges aren't corrupted by
// device clock skew. Everything that stamps `updated_at` / a tombstone time
// goes through syncedNow(); with no sync configured this is just Date.now().
let clockOffset = 0;
function syncedNow() {
  return Date.now() + clockOffset;
}
// The stamp for a change to something stamped `after` — an unblock of an
// entry, a block or a restore over a tombstone, an edit of an entry: never at
// or before it. Last-write-wins then keeps this device's own order of events
// even when its clock moves back (the server's taking over from a device clock
// that ran fast, or the device's set back), where an unblock could otherwise
// lose to the block it undid, and the entry come back on the next sync.
function stampAfter(after) {
  return Math.max(syncedNow(), (Number(after) || 0) + 1);
}
const entryStamp = (e) => (e ? e.updated_at || e.ts || 0 : 0);

// ---------- the blocklist store (chrome.storage.local) ----------
// Every blocked channel and video, under one local key, read and written
// whole. Keeping devices in step is the sync server's job (server-sync.js), so
// the blocklist no longer rides chrome.storage.sync — whose 8KB-per-item and
// 512-item limits forced 50-entry chunks with a local-only overflow, and were
// behind both storage bugs of October 2026. ~1MB for 5,000 channels, which
// chrome.storage.local writes in milliseconds; `unlimitedStorage` (manifest)
// lifts its 10MB ceiling.
//
// Every write goes through updateStore(), one at a time: two writers that each
// read the whole list and wrote it back could otherwise drop one another's
// change (a block landing while a sub-count lookup saves, say). The
// tombstones (below) are read and written in the same step, so no writer —
// the sync merge included — sees an entry gone without the tombstone that
// records its removal, or the other way round.
const BLOCKLIST_KEY = STORAGE.BLOCKLIST_KEY;

// Local storage is closed to the pages: it holds the sync login beside the
// lists, and a content script lives in YouTube's renderer, so one that
// YouTube's page took over could read the login there or write the list past
// every check on messages. The browser also sent every tab the whole list,
// old and new, on each write to it. A tab is told what it needs instead
// (GET_BLOCKLIST, BLOCKLIST_UPDATED, LISTS_UPDATED). Firefox may lack the
// setting; there the tabs just don't ask.
(async () => {
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  } catch {}
})();

let migrated = null;
// Every earlier layout moved into this one, once per worker start, before
// anything reads the list, the keywords or the never-block list.
const ensureMigrated = () =>
  migrated ||
  (migrated = (async () => {
    await migrateFromSyncChunks();
    await migrateListsToLocal();
  })());

async function loadAll() {
  await ensureMigrated();
  const r = await chrome.storage.local.get(BLOCKLIST_KEY);
  const bl = r[BLOCKLIST_KEY] || {};
  return { channels: bl.channels || {}, videos: bl.videos || {} };
}

// The list and its tombstones, in one read.
async function readStore() {
  await ensureMigrated();
  const r = await chrome.storage.local.get([BLOCKLIST_KEY, STORAGE.TOMBSTONE_KEY]);
  const bl = r[BLOCKLIST_KEY] || {};
  return { channels: bl.channels || {}, videos: bl.videos || {}, tombstones: r[STORAGE.TOMBSTONE_KEY] || {} };
}

let storeQueue = Promise.resolve();
// Runs `change(state)` on a fresh copy of the store — `state.channels`,
// `state.videos`, `state.tombstones` — then saves all three in one write,
// unless `change` returns false. Other local keys `change` puts in
// `state.also` ({ key: value }, the keyword or never-block list) go in that
// same write, so they are saved with the list or, if the browser refuses it,
// not at all. Resolves to the state, with what `change` returned as `.result`.
function updateStore(change) {
  const run = storeQueue.then(async () => {
    const state = await readStore();
    const result = await change(state);
    if (result !== false) {
      await chrome.storage.local.set({
        [BLOCKLIST_KEY]: { channels: state.channels, videos: state.videos },
        [STORAGE.TOMBSTONE_KEY]: pruneTombstones({ ...state.tombstones }),
        ...(state.also || {})
      });
    }
    state.result = result;
    return state;
  });
  storeQueue = run.catch(() => {});
  return run;
}

// Up to v1, the blocklist lived in chrome.storage.sync as `bt_meta` plus
// `bt_ch_<n>` / `bt_vid_<n>` chunks, with a local `bt_overflow` for what didn't
// fit. Fold it all into the new key once. The old keys are removed only after
// the new one is written, so an interruption loses nothing.
async function migrateFromSyncChunks() {
  const [sync, local] = await Promise.all([
    chrome.storage.sync.get(null),
    chrome.storage.local.get([BLOCKLIST_KEY, "bt_overflow"])
  ]);
  const oldKeys = Object.keys(sync).filter((k) => k === "bt_meta" || /^bt_(ch|vid)_\d+$/.test(k));
  const overflow = local.bt_overflow;
  if (!oldKeys.length && !overflow) return;
  const bl = local[BLOCKLIST_KEY] || { channels: {}, videos: {} };
  const take = (into, from) => {
    for (const [id, e] of Object.entries(from || {})) if (!into[id]) into[id] = e;
  };
  const meta = sync.bt_meta || {};
  for (let i = 0; i < (meta.channelChunkCount || 0); i++) take(bl.channels, sync["bt_ch_" + i]);
  for (let i = 0; i < (meta.videoChunkCount || 0); i++) take(bl.videos, sync["bt_vid_" + i]);
  if (overflow) {
    take(bl.channels, overflow.channels);
    take(bl.videos, overflow.videos);
  }
  await chrome.storage.local.set({ [BLOCKLIST_KEY]: bl });
  if (oldKeys.length) await chrome.storage.sync.remove(oldKeys);
  await chrome.storage.local.remove("bt_overflow");
}

// Up to 2.1.10, the keyword list and the never-block list were one
// chrome.storage.sync item each, and the browser keeps at most 8 KB in one:
// about 150 never-block channels, or a couple of hundred keywords. A write
// past that was refused, and a sync round whose merge went past it failed on
// that device every time. They travel through the sync server now, like the
// blocklist, so they live in chrome.storage.local (see KEYWORDS_KEY). Copied
// over once: a device that already has the local copy keeps it. The synced
// copy is left where it is: another browser on the same account still on an
// older version reads it, and removing it would look to that one like every
// keyword deleted, which its next sync round would send everywhere.
async function migrateListsToLocal() {
  const keys = [KEYWORDS_KEY, ALLOWLIST_KEY];
  const [sync, local] = await Promise.all([chrome.storage.sync.get(keys), chrome.storage.local.get(keys)]);
  const move = {};
  for (const k of keys) if (sync[k] !== undefined && local[k] === undefined) move[k] = sync[k];
  if (Object.keys(move).length) await chrome.storage.local.set(move);
}

async function addEntry(kind, id, label, extra) {
  const bucket = kind === "channel" ? "channels" : "videos";
  return updateStore((s) => {
    if (s[bucket][id]) return false; // already blocked
    const now = stampAfter(s.tombstones[kind + ":" + id]);
    s[bucket][id] = {
      [kind === "channel" ? "name" : "title"]: label || "",
      ts: now,
      updated_at: now, // bumped on every mutation; drives last-write-wins in server-sync.js
      ...(extra || {})
    };
    // Re-blocking supersedes any earlier unblock — drop its tombstone so the
    // sync merge doesn't treat this entry as deleted on the next cycle.
    delete s.tombstones[kind + ":" + id];
  });
}

// ---------- snoozed channels ----------
// "Block for 7 days / 30 days" from the ⋮ menu: a channel entry with `until`
// (ms, the synced clock) is blocked like any other until then, and is then
// removed as an unblock is, tombstone and all, so the removal syncs. Older
// versions keep `until` as one more field and go on blocking; the tombstone
// from a device on this version takes it off them too.
//
// With sync on, a snooze ends here only once this device has read the
// server's copy after the end (`lastPulledAt`). Otherwise a device that was
// off while another made the block permanent, or moved its end, would end
// the old snooze on waking, before its first pull, and its tombstone would
// outrank the change and unblock the channel everywhere.
//
// But no pull comes while the server refuses this device (a 401 or 403, say
// a revoked device login: server-sync.js holds back until the person signs in
// again), and none gets through while every pull fails. A 7-day block would
// then last for good. So with sync refused, or failing for SNOOZE_GRACE_MS
// past the end, the snooze ends here without a tombstone: the entry goes from
// this device only, and the first pull that gets through brings the server's
// copy back, made permanent or moved if another device did that, or ended
// again, this time with a tombstone, once that pull is past its end.
const DAY_MS = 24 * 60 * 60 * 1000;
const SNOOZE_ALARM = "bt-snooze-end";
const SNOOZE_GRACE_MS = 60 * 60 * 1000;
const snoozeDays = (d) => (Number.isInteger(d) && d >= 1 && d <= 365 ? d : 0);

// An already-blocked channel blocked again: `until` its new end, 0 for good.
function resnooze(id, until) {
  return updateStore((s) => {
    const e = s.channels[id];
    if (!e || !e.until) return false;
    const next = { ...e, updated_at: stampAfter(entryStamp(e)) };
    if (until) next.until = until;
    else delete next.until;
    s.channels[id] = next;
  });
}

// Removes every snooze that has ended (and, with sync on, that the server
// had ended too when this device last read it, or here alone while no pull
// gets through). Resolves to their keys.
async function endSnoozes() {
  const cfg = (await chrome.storage.local.get(STORAGE.SYNC_KEY))[STORAGE.SYNC_KEY] || {};
  const now = syncedNow();
  const syncing = !!(cfg.url && cfg.user);
  const seen = syncing ? Math.min(now, Number(cfg.lastPulledAt) || 0) : now;
  const refused = !!(cfg.refused && cfg.refused.code !== 429);
  const failing = !!cfg.lastError;
  const ended = [];
  let waiting = false;
  const state = await updateStore((s) => {
    for (const [id, e] of Object.entries(s.channels)) {
      const until = Number(e && e.until) || 0;
      if (!until || until > now) continue;
      if (until > seen) {
        if (refused || (failing && now - until >= SNOOZE_GRACE_MS)) {
          delete s.channels[id];
          ended.push(id);
        } else {
          waiting = true;
        }
        continue;
      }
      delete s.channels[id];
      s.tombstones["channel:" + id] = stampAfter(entryStamp(e));
      ended.push(id);
    }
    if (!ended.length) return false;
  });
  if (ended.length) await broadcastUpdate(state);
  // Due, but not yet read back from the server: pull now, the next poll may be
  // half an hour off, and look again in a few minutes.
  if (waiting) {
    chrome.alarms.create(SNOOZE_ALARM, { when: Date.now() + 5 * 60 * 1000 });
    self.XrnTube.serverSync.onPoll();
  }
  else if (!ended.length) await scheduleSnoozeEnd(state);
  return ended;
}

// The alarm for the next snooze to end, or none. Set on every change to the
// list (broadcastUpdate), so a snooze that arrived by sync is timed too.
// Async so it always answers a promise: Firefox's alarms.create() returns
// nothing, and broadcastUpdate's .catch() on that threw after every block.
async function scheduleSnoozeEnd(state) {
  let next = Infinity;
  for (const e of Object.values(state.channels || {})) {
    const until = Number(e && e.until) || 0;
    if (until) next = Math.min(next, until);
  }
  if (next === Infinity) return chrome.alarms.clear(SNOOZE_ALARM);
  // `until` is on the synced clock, the alarm on this device's.
  // Chromium fires no alarm sooner than 30 s from now.
  return chrome.alarms.create(SNOOZE_ALARM, { when: Math.max(Date.now() + 30 * 1000, next - clockOffset + 1000) });
}

async function removeEntry(kind, id) {
  const bucket = kind === "channel" ? "channels" : "videos";
  let removed;
  const state = await updateStore((s) => {
    removed = s[bucket][id]; // snapshot for the undo log
    delete s[bucket][id];
    // Record the deletion so the sync merge propagates it instead of another
    // device's stale copy re-adding the entry — even one this device doesn't
    // hold.
    s.tombstones[kind + ":" + id] = stampAfter(entryStamp(removed));
  });
  state.undoTs = removed ? await pushRecentUnblock({ t: "one", kind, id, entry: removed }) : null;
  return state;
}

// ---------- recently-unblocked undo log (chrome.storage.local, not synced) ----------
// A local safety net so an accidental unblock / the "clear all videos" button
// can be reversed. Newest first, capped; each record holds the full entry so a
// restore keeps its mode / whitelist / handle / age rule.
const RECENT_UNBLOCK_KEY = "bt_recent_unblocks";
const RECENT_UNBLOCK_MAX = 40;
// A "delete all" record holds every entry it removed, so 40 of them could be
// 200,000 entries. Cap the log by entries too, keeping at least the newest
// record whole however big it is — that is the one an Undo toast points at.
const RECENT_UNBLOCK_MAX_ENTRIES = 20000;

// Every write of the log goes through here, one at a time, each reading the
// log afresh: two unblocks landing together (the popup and the options page,
// or two tabs) each read it, put their record in front and wrote it back, and
// one record was lost; a restore wrote back the log as it had read it before
// its own store write, dropping a record pushed meanwhile.
let logQueue = Promise.resolve();
function updateLog(change) {
  const run = logQueue.then(change);
  logQueue = run.catch(() => {});
  return run;
}

async function getRecentUnblocks() {
  const res = await chrome.storage.local.get(RECENT_UNBLOCK_KEY);
  return Array.isArray(res[RECENT_UNBLOCK_KEY]) ? res[RECENT_UNBLOCK_KEY] : [];
}

function recordSize(rec) {
  if (rec.t !== "bulk") return 1;
  return (
    Object.keys(rec.entries || {}).length +
    Object.keys(rec.channels || {}).length +
    Object.keys(rec.videos || {}).length +
    ((rec.keywords && rec.keywords.length) || 0) +
    Object.keys(rec.allowlist || {}).length
  );
}

// Returns the record's `ts`, which doubles as its id: strictly increasing, so
// two removals in the same millisecond still get distinct handles.
function pushRecentUnblock(record) {
  return updateLog(() => pushRecentUnblockNow(record));
}
async function pushRecentUnblockNow(record) {
  const log = await getRecentUnblocks();
  const ts = Math.max(syncedNow(), log.length ? (log[0].ts || 0) + 1 : 0);
  log.unshift({ ...record, ts });
  let kept = 0;
  let total = 0;
  for (const rec of log.slice(0, RECENT_UNBLOCK_MAX)) {
    total += recordSize(rec);
    if (kept && total > RECENT_UNBLOCK_MAX_ENTRIES) break;
    kept++;
  }
  await chrome.storage.local.set({ [RECENT_UNBLOCK_KEY]: log.slice(0, kept) });
  return ts;
}

// Re-add every entry in a log record, then drop the record. Returns the fresh
// state. `ref` is { ts } (preferred — stable) or { index }.
//
// Everything goes back in one write. An entry that has since been blocked
// again keeps its current copy.
async function restoreRecentUnblock(ref) {
  const log = await getRecentUnblocks();
  const index =
    ref && ref.ts != null ? log.findIndex((r) => r.ts === Number(ref.ts)) : Number(ref && ref.index);
  const rec = log[index];
  if (!rec) return loadAll();

  const add = { channel: {}, video: {} };
  if (rec.t === "bulk") {
    // Two shapes: { kind, entries } (one kind), and the DELETE_DATA shape
    // { channels, videos, keywords, allowlist }.
    if (rec.entries) Object.assign(add[rec.kind === "channel" ? "channel" : "video"], rec.entries);
    Object.assign(add.channel, rec.channels || {});
    Object.assign(add.video, rec.videos || {});
  } else {
    add[rec.kind === "channel" ? "channel" : "video"][rec.id] = rec.entry || {};
  }

  await updateStore((s) => {
    let revived = 0;
    for (const [kind, map, target] of [["channel", add.channel, s.channels], ["video", add.video, s.videos]]) {
      for (const [id, entry] of Object.entries(map)) {
        if (target[id]) continue;
        target[id] = { ...entry, updated_at: stampAfter(s.tombstones[kind + ":" + id]) };
        delete s.tombstones[kind + ":" + id];
        revived++;
      }
    }
    if (!revived) return false;
  });

  // A list that won't save keeps the record, so the restore can be tried
  // again once there's room; the entries above are back either way.
  let error = null;
  try {
    if (rec.keywords && rec.keywords.length) {
      const cur = await getKeywordsRecord();
      const list = cur.list.slice();
      for (const k of rec.keywords) {
        if (!list.some((x) => x.p === k.p && !!x.re === !!k.re)) list.push(k);
      }
      await saveLists({ [KEYWORDS_KEY]: { ...cur, list, ts: Date.now() } });
    }
    if (rec.allowlist && Object.keys(rec.allowlist).length) {
      const cur = await getAllowlist();
      await saveLists({ [ALLOWLIST_KEY]: { list: { ...rec.allowlist, ...cur.list }, ts: Date.now() } });
    }
    await updateLog(async () => {
      const cur = await getRecentUnblocks();
      const at = rec.ts != null ? cur.findIndex((r) => r.ts === rec.ts) : cur.findIndex((r) => JSON.stringify(r) === JSON.stringify(rec));
      if (at >= 0) cur.splice(at, 1);
      await chrome.storage.local.set({ [RECENT_UNBLOCK_KEY]: cur });
    });
  } catch (err) {
    error = String((err && err.message) || err);
  }
  const fresh = await loadAll();
  fresh.error = error;
  return fresh;
}

// The title-keyword record, as the options page writes it (see KEYWORDS_KEY).
async function getKeywordsRecord() {
  await ensureMigrated();
  const res = await chrome.storage.local.get(KEYWORDS_KEY);
  const k = res[KEYWORDS_KEY];
  return k && Array.isArray(k.list) ? { ...k, list: k.list } : { list: [], ts: 0 };
}

// DELETE_DATA: remove a set of channels / videos (or all of either), and
// optionally every title keyword and never-block entry, as ONE undo record.
// One write whatever the size, the two lists included, so a write the browser
// refuses removes nothing (the keywords' clear used to be dropped silently,
// and its undo record and count still claimed it); and it still propagates
// through sync like a single unblock does.
async function deleteData(req) {
  const pick = (map, ids) => {
    if (ids === "all") return Object.keys(map);
    return Array.isArray(ids) ? ids.filter((id) => map[id]) : [];
  };
  const record = { t: "bulk", kind: "mixed", channels: {}, videos: {}, count: 0 };
  let chIds = [];
  let vidIds = [];
  let keywordCount = 0;
  let allowCount = 0;
  await updateStore(async (s) => {
    chIds = pick(s.channels, req.channels);
    vidIds = pick(s.videos, req.videos);
    const also = {};
    if (req.keywords) {
      const cur = await getKeywordsRecord();
      keywordCount = cur.list.length;
      if (keywordCount) {
        record.keywords = cur.list;
        also[KEYWORDS_KEY] = { ...cur, list: [], ts: Date.now() };
      }
    }
    if (req.allowlist) {
      const cur = await getAllowlist();
      allowCount = Object.keys(cur.list).length;
      if (allowCount) {
        record.allowlist = cur.list;
        also[ALLOWLIST_KEY] = { list: {}, ts: Date.now() };
      }
    }
    if (!chIds.length && !vidIds.length && !keywordCount && !allowCount) return false;
    s.also = also;
    for (const id of chIds) {
      record.channels[id] = s.channels[id];
      delete s.channels[id];
      s.tombstones["channel:" + id] = stampAfter(entryStamp(record.channels[id]));
    }
    for (const id of vidIds) {
      record.videos[id] = s.videos[id];
      delete s.videos[id];
      s.tombstones["video:" + id] = stampAfter(entryStamp(record.videos[id]));
    }
  });

  record.count = chIds.length + vidIds.length + keywordCount + allowCount;
  const undoTs = record.count ? await pushRecentUnblock(record) : null;
  const fresh = await loadAll();
  fresh.undoTs = undoTs;
  fresh.removed = { channels: chIds.length, videos: vidIds.length, keywords: keywordCount, allowlist: allowCount };
  return fresh;
}

// Applies `mutate(entry) -> entry` to existing entries — flipping
// CHANNEL_MODE, editing the per-channel whitelist, the `hidden` flag and the
// age rule, none of which add or remove an entry. One write however many ids,
// and every mutation bumps updated_at so the sync merge sees this device's
// copy as the newer one.
function mutateEntries(kind, ids, mutate) {
  const bucket = kind === "channel" ? "channels" : "videos";
  return updateStore((s) => {
    let n = 0;
    for (const id of ids) {
      if (!s[bucket][id]) continue;
      s[bucket][id] = { ...mutate(s[bucket][id]), updated_at: stampAfter(entryStamp(s[bucket][id])) };
      n++;
    }
    if (!n) return false;
  });
}

const mutateChannelEntry = (id, mutate) => mutateEntries("channel", [id], mutate);

// One id or many — every bulk-capable message accepts either `id` or `ids`.
const idsOf = (msg) => (Array.isArray(msg.ids) ? msg.ids : msg.id != null ? [msg.id] : []);

// ---------- tombstones (chrome.storage.local) ----------
// A deletion has to outlive the entry itself so the sync merge in server-sync.js
// can tell "this device never had it" from "this device deleted it" — otherwise
// another device's stale copy silently re-adds an unblocked channel/video.
// Written only through updateStore(), with the list (`state.tombstones`).

function pruneTombstones(tombs) {
  const cutoff = syncedNow() - STORAGE.TOMBSTONE_TTL_MS;
  for (const k of Object.keys(tombs)) {
    if ((tombs[k] || 0) < cutoff) delete tombs[k];
  }
  return tombs;
}

// ---------- declarativeNetRequest: instant redirect on direct navigation ----------
// Scrubbing feeds/search happens in the content script (DOM removal). But if you
// click an old link or type a blocked video/channel URL directly, DNR redirects
// the network request before YouTube ever renders it — no flash of content.

const DNR_RULE_ID_BASE_VIDEO = 100000;
// Sits between the video base (+ DNR_MAX_VIDEO_RULES) and the channel base, so
// the three ranges can never overlap. Only populated when `blockInEmbeds` is on.
const DNR_RULE_ID_BASE_EMBED = 300000;
const DNR_RULE_ID_BASE_CHANNEL = 500000;
const DNR_RULE_ID_HOME = 900001;
const DNR_RULE_ID_SHORTS = 900002;
// The same two on m.youtube.com, landing on m.: through www it was two page loads.
const DNR_RULE_ID_HOME_PHONE = 900003;
const DNR_RULE_ID_SHORTS_PHONE = 900004;

// DNR is only the no-flash optimisation for *direct* navigation to a blocked
// URL — content.js's checkCurrentPageAndRedirect() / yt-navigate-start guards
// still cover every blocked entry (with a brief flash). Chrome caps dynamic
// rules (historically 5000 total) and regex-filtered rules (1000), and a
// 5000-entry blocklist would blow both, making updateDynamicRules reject and
// take the whole write down with it. So cap the rule set well under those
// limits and give the instant redirect to the most recently blocked entries.
const DNR_MAX_VIDEO_RULES = 800; // each uses regexFilter — stay under the 1000 regex cap (+ home rule)
const DNR_MAX_CHANNEL_RULES = 3000; // urlFilter, not regex; keeps total < 4000

// What a rule may be built from. The list comes from tiles, imports and the
// sync server's document, and only the options page checked ids: one video id
// with a regex character in it ("abcd(efghi") made its regexFilter invalid,
// a channel key with a letter outside ASCII its urlFilter, and either made
// updateDynamicRules refuse the whole set, which the fallback below answers by
// clearing every rule. Such an entry gets no rule; the rest keep theirs. (The
// same shapes as the options page's import, CHANNEL_KEY_RE / VIDEO_ID_RE.)
const DNR_VIDEO_ID_RE = /^[\w-]{11}$/;
const DNR_CHANNEL_KEY_RE = /^(UC[\w-]{22}|@[\w.\-%]+)$/;

// Where blocked content — and now the homepage and Shorts entirely — get
// redirected to at the network layer, before YouTube renders anything. One
// definition, in shared/constants.js, shared with content.js's own redirect.
const { SAFE_LANDING_URL, PHONE_LANDING_URL, PLAYLIST_ID_RE, sentHash } = self.XrnTube;

async function getSettings() {
  const res = await chrome.storage.sync.get({ [SETTINGS_KEY]: null });
  // resolveSettings expands the legacy coarse keys an older version wrote, so
  // an upgrade doesn't quietly switch a disabled DNR rule back on.
  return self.XrnTube.resolveSettings(res[SETTINGS_KEY]);
}

// { list: { [channelKey]: {note?, ts} }, ts } — channels that must never be
// blocked. `@handle` keys are stored lowercased so a DOM link and a stored
// key compare regardless of case.
async function getAllowlist() {
  await ensureMigrated();
  const res = await chrome.storage.local.get(ALLOWLIST_KEY);
  const a = res[ALLOWLIST_KEY];
  return a && a.list && typeof a.list === "object" ? { list: a.list, ts: Number(a.ts) || 0 } : { list: {}, ts: 0 };
}
function normAllowKey(key) {
  const k = String(key || "").trim();
  if (!k) return null;
  if (k.startsWith("@")) return k.toLowerCase();
  const m = k.match(/(UC[\w-]{22})/);
  return m ? m[1] : k;
}
// `keys` is one key or an array — a bulk never-block is still ONE write.
async function setAllowed(keys, on, note) {
  const norms = [].concat(keys).map(normAllowKey).filter(Boolean);
  if (!norms.length) return { list: {}, ts: 0 };
  const cur = await getAllowlist();
  const list = { ...cur.list };
  for (const norm of norms) {
    if (on) list[norm] = { note: note || "", ts: Date.now() };
    else delete list[norm];
  }
  const next = { list, ts: Date.now() };
  await saveLists({ [ALLOWLIST_KEY]: next });
  return next;
}

// chrome.storage.local.set() for the keyword and never-block lists, with a
// refusal turned into an error that says so. Never swallowed: a bulk "Never
// block" that the browser refused (when these lists were in synced storage,
// 150 rows were over its 8 KB an item) answered "added" and kept none of them.
async function saveLists(items) {
  try {
    await chrome.storage.local.set(items);
  } catch (err) {
    throw new Error(`The browser didn't save it: ${String((err && err.message) || err)}`);
  }
}

// Writes the browser's rules to match the list as it is stored, one write at a
// time. Two blocks close together (or a block and its lookup, or a sync round)
// each worked out ids from the rules they had read before the other wrote, so
// the second asked for ids the first had just taken; the browser refused it
// and the answer to that cleared every rule. Whoever asks while a write is
// under way shares the one after it, which reads the list then.
let dnrQueue = Promise.resolve();
let dnrWaiting = null;
function rebuildDnrRules() {
  if (!dnrWaiting) {
    dnrWaiting = dnrQueue = dnrQueue.then(async () => {
      dnrWaiting = null; // what changes from here on needs a write of its own
      try {
        await writeDnrRules(await wantedDnrRules(await loadAll()));
      } catch (err) {
        console.warn("xrntube: the network rules weren't updated", err);
      }
    });
  }
  return dnrWaiting;
}

// What makes two rules the same one, whatever their ids. Read field by field:
// a browser may hand a rule back with fields nobody set.
const dnrRuleKey = ({ priority, action, condition: c }) =>
  JSON.stringify([
    priority,
    action.type,
    (action.redirect && action.redirect.url) || null,
    c.regexFilter || null,
    c.urlFilter || null,
    c.resourceTypes || null,
    c.excludedRequestDomains || null
  ]);

// Rules already there stay, under the id they have; only the difference is
// written, and nothing when there is none. `wanted` rules carry the first id
// of their range.
async function writeDnrRules(wanted) {
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const byKey = new Map(wanted.map((r) => [dnrRuleKey(r), r]));
  const removeRuleIds = [];
  const taken = new Set();
  for (const r of existing) {
    if (byKey.delete(dnrRuleKey(r))) taken.add(r.id);
    else removeRuleIds.push(r.id);
  }
  const nextId = new Map(); // first id of a range -> the next one to try
  const addRules = [];
  for (const r of byKey.values()) {
    let id = nextId.get(r.id) || r.id;
    while (taken.has(id)) id++;
    nextId.set(r.id, id + 1);
    addRules.push({ ...r, id });
  }
  if (!removeRuleIds.length && !addRules.length) return;
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
  } catch (err) {
    // Never let a DNR failure abort a blocklist write — content.js still
    // enforces everything. Fall back to clearing rules so at least the ones
    // that would apply aren't stale.
    console.warn("xrntube: updateDynamicRules failed, clearing dynamic rules", err);
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: existing.map((r) => r.id) });
  }
}

// Every rule the list and the switches ask for.
async function wantedDnrRules(state) {
  const settings = await getSettings();

  // Newest-blocked first, then cap — those are the entries a user is most
  // likely to navigate straight to right now.
  const byTsDesc = (a, b) => (b[1].ts || 0) - (a[1].ts || 0);

  const videoIds = Object.entries(state.videos)
    .filter(([id]) => DNR_VIDEO_ID_RE.test(id))
    .sort(byTsDesc)
    .slice(0, DNR_MAX_VIDEO_RULES)
    .map(([id]) => id);
  // EXCEPT_WHITELIST channels deliberately keep their own channel page
  // reachable (see CHANNEL_MODE in shared/constants.js) — only a FULL block
  // gets the network-level page redirect. Individual videos from a
  // soft-blocked channel can't be targeted here (this rule only has the
  // channel's URL, not a list of its video IDs); content.js's
  // checkCurrentPageAndRedirect() closes that gap after the page renders.
  const allow = (await getAllowlist()).list;
  const isAllowed = (key) => !!allow[normAllowKey(key)];
  // A channel has two URL identities (/channel/UC… and /@handle) and an entry
  // is keyed by only one of them. Emit a rule for BOTH whenever the other one
  // is known, or navigating by the un-keyed form walks straight past DNR.
  const toPath = (k) => (k.startsWith("@") ? "/" + k : "/channel/" + k);
  const blockedEntries = Object.entries(state.channels)
    .filter(([key, entry]) => DNR_CHANNEL_KEY_RE.test(key) && entry.mode !== CHANNEL_MODE.EXCEPT_WHITELIST && !isAllowed(key))
    .sort(byTsDesc);
  // Primary keys first, alternates only with the budget left over: under the
  // cap, every blocked channel keeping the rule for the identity it is keyed
  // by matters more than any one channel being covered twice.
  const seenPaths = new Set();
  const primary = [];
  const alternate = [];
  for (const [key, entry] of blockedEntries) {
    const p = toPath(key);
    if (!seenPaths.has(p)) {
      seenPaths.add(p);
      primary.push(p);
    }
    const alt = key.startsWith("@") ? entry.ucid : entry.handle;
    if (alt && DNR_CHANNEL_KEY_RE.test(alt) && !isAllowed(alt)) {
      const ap = toPath(alt);
      if (!seenPaths.has(ap)) {
        seenPaths.add(ap);
        alternate.push(ap);
      }
    }
  }
  const fullyBlockedChannelPaths = primary
    .slice(0, DNR_MAX_CHANNEL_RULES)
    .concat(alternate.slice(0, Math.max(0, DNR_MAX_CHANNEL_RULES - primary.length)));

  const addRules = [];

  videoIds.forEach((id) => {
    addRules.push({
      id: DNR_RULE_ID_BASE_VIDEO,
      priority: 1,
      // What sent you, for the line Subscriptions shows (sentHash()).
      action: { type: "redirect", redirect: { url: SAFE_LANDING_URL + sentHash("v", id) } },
      condition: {
        // The same video is reachable as ?v=<id>, /shorts/<id>, /live/<id>,
        // /embed/<id> and /v/<id> — matching only "?v=" left the other four
        // shapes playing a blocked video at the network layer.
        regexFilter: "([?&]v=|/(?:shorts|live|embed|v)/)" + id + "([&?/]|$)",
        resourceTypes: ["main_frame"]
      }
    });
  });

  // With the embeds switch on, a blocked video id is stopped inside an
  // <iframe> too. Sub-frames get `block`, not the redirect the top-level rules
  // use: navigating someone else's embedded player to our Subscriptions feed
  // would be a stranger surprise than an empty frame.
  if (settings.blockInEmbeds) {
    videoIds.forEach((id) => {
      addRules.push({
        id: DNR_RULE_ID_BASE_EMBED,
        priority: 2,
        action: { type: "block" },
        condition: {
          regexFilter: "([?&]v=|/(?:shorts|live|embed|v)/)" + id + "([&?/]|$)",
          resourceTypes: ["sub_frame"]
        }
      });
    });
  }

  fullyBlockedChannelPaths.forEach((path) => {
    addRules.push({
      id: DNR_RULE_ID_BASE_CHANNEL,
      priority: 1,
      action: { type: "redirect", redirect: { url: SAFE_LANDING_URL + sentHash("c", path.startsWith("/channel/") ? path.slice(9) : path.slice(1)) } },
      condition: {
        // `||` anchors the host (youtube.com, www., m.), `^` the end of the
        // key: a slash, a query or the end of the URL, never another letter,
        // digit, `.`, `-` or `_`. A bare "youtube.com/@foo" is a substring
        // match, and redirected @foobar, @foo.tv and @foo-bar too.
        urlFilter: "||youtube.com" + path + "^",
        resourceTypes: ["main_frame"]
      }
    });
  });

  // Home and Shorts as destinations — network-level redirect, toggle-gated
  // (content.js's checkCurrentPageAndRedirect() still covers the SPA case).
  if (settings.redirectHomepage) {
    addRules.push({
      id: DNR_RULE_ID_HOME,
      priority: 1,
      action: { type: "redirect", redirect: { url: SAFE_LANDING_URL } },
      condition: {
        regexFilter: "^https://(www\\.)?youtube\\.com/(\\?[^#]*)?$",
        resourceTypes: ["main_frame"]
      }
    });
    addRules.push({
      id: DNR_RULE_ID_HOME_PHONE,
      priority: 1,
      action: { type: "redirect", redirect: { url: PHONE_LANDING_URL } },
      condition: {
        regexFilter: "^https://m\\.youtube\\.com/(\\?[^#]*)?$",
        resourceTypes: ["main_frame"]
      }
    });
  }
  if (settings.shortsPlayer) {
    addRules.push({
      id: DNR_RULE_ID_SHORTS,
      priority: 1,
      action: { type: "redirect", redirect: { url: SAFE_LANDING_URL } },
      condition: {
        urlFilter: "||youtube.com/shorts/",
        excludedRequestDomains: ["m.youtube.com"],
        resourceTypes: ["main_frame"]
      }
    });
    addRules.push({
      id: DNR_RULE_ID_SHORTS_PHONE,
      priority: 1,
      action: { type: "redirect", redirect: { url: PHONE_LANDING_URL } },
      condition: {
        urlFilter: "||m.youtube.com/shorts/",
        resourceTypes: ["main_frame"]
      }
    });
  }

  return addRules;
}

// ---------- scrape a channel's public page (subs + @handle + name) ----------
// No API key: fetch a page belonging to the channel (host permission covers
// youtube.com) and read its own header out of the embedded JSON. Returns
// { subs, handle, name, ucid } (any may be null), { rateLimited: true } on a
// 429, { gone: true } on a 404/410, or null on any other failure.
//
// WHICH page matters, and so does WHERE in it we read.
//
// The channel's own `pageHeaderRenderer` — the only block on the page that
// describes *this* channel — sits at the very END of the document (~2.5MB in
// on a big channel). Everything before it is feed content: shelves of other
// people's videos and channel cards, each carrying its own
// "subscriberCountText". Reading the first sub count in the document therefore
// reported a STRANGER's number, and the streaming reader stopped at 1.5MB, so
// on a large channel it reported nothing at all. Measured across 27 real
// channels: 10 came back with no count and several of the rest were wrong —
// @mkbhd read as "1.15M" (a shelf card's), @NASA as "62.9K". This is the same
// trap as the ucid parse below, and it is why the sub counts have to come from
// the page header or not at all.
//
// The channel's **search tab with a query that matches nothing** is the
// cheapest page that still carries that header: no feed content, so it is a
// consistent ~800KB with the header at ~765KB, against 2.5MB for the channel
// home or /about. Gzipped that is ~235KB on the wire — the same as the old
// (wrong) 1.5MB read of the home page, so being right here cost no bandwidth —
// and the authoritative `externalId` now lands inside the window too.
const CHANNEL_PROBE_QUERY = "/search?query=zzqqxx9182";
const CHANNEL_HEAD_KEY = '"pageHeaderRenderer":{';
const CHANNEL_HEAD_TAIL = 12000; // enough to cover metadataRows after the key
const CHANNEL_MAX_BYTES = 3000000;

// A phone is sent on to m.youtube.com, whose page carries the same data as one
// quoted script string, `ytInitialData = '\x7b\x22…'`, every quote and brace
// escaped. Written out plainly here, so one parser reads both. In one pass:
// `\\x22` is a backslash and then "x22", not a quote. A string cut short by
// the size limit is decoded as far as it goes.
function plainPage(html) {
  return html.replace(/(ytInitialData\s*=\s*)'((?:[^'\\]|\\.)*)/gs, (_, lead, text) =>
    lead + text.replace(/\\(?:x([0-9a-f]{2})|(.))/gis, (_m, hex, ch) => (hex ? String.fromCharCode(parseInt(hex, 16)) : ch))
  );
}

async function fetchChannelPage(path) {
  let html = "";
  try {
    const res = await fetch("https://www.youtube.com" + path, {
      headers: { "Accept-Language": "en-US,en;q=0.9" }
    });
    if (res.status === 429) return { rateLimited: true };
    // A channel that is deleted, terminated, or renamed (its old handle now
    // 404s) is *permanently* unfetchable. Returning null for it — as every
    // non-OK response used to — records nothing, so the auto-fetch retried it
    // on every options-page open forever and it sat in "No sub count"
    // indefinitely. Say so instead, so the attempt gets recorded once.
    // 5xx and network errors stay unrecorded on purpose: those are worth
    // retrying. A 400 is not — YouTube rejecting the path itself means this
    // key will never resolve, and leaving it unrecorded kept it in the
    // "may not block everywhere" note forever, with Resolve unable to clear it.
    if (res.status === 404 || res.status === 410 || res.status === 400) return { gone: true };
    if (!res.ok || !res.body) return res.ok ? { html: "" } : null;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (let i = 0; i < 900; i++) {
      const { done, value } = await reader.read();
      if (done) break;
      html += dec.decode(value, { stream: true });
      if (html.length > CHANNEL_MAX_BYTES) break;
      const at = html.indexOf(CHANNEL_HEAD_KEY);
      if (at >= 0 && html.length > at + CHANNEL_HEAD_TAIL) break;
    }
    reader.cancel().catch(() => {});
  } catch {
    // A fetch that throws before any body arrived is, in practice, YouTube
    // redirecting to Google's "unusual traffic" page — a host this extension
    // may not follow — or the network being down. Either way the right move
    // is to slow down, not to record the channel or skip it.
    return html ? { html: plainPage(html) } : { rateLimited: true };
  }
  return { html: plainPage(html) };
}

async function scrapeChannelInfo(key) {
  const base = key.startsWith("@") ? "/" + key : "/channel/" + key;
  const page = await fetchChannelPage(base + CHANNEL_PROBE_QUERY);
  if (!page || page.rateLimited || page.gone) return page;
  let info = parseChannelHtml(page.html);
  let html = page.html;
  // No header in the cheap page (search disabled for this channel, a consent
  // wall, a truncated response): pay for the full channel page rather than
  // record a blank.
  if (!info.headed) {
    const full = await fetchChannelPage(base);
    if (full && (full.rateLimited || full.gone)) return full;
    if (full && full.html) {
      html = full.html;
      const alt = parseChannelHtml(full.html);
      if (alt.headed || alt.subs || alt.ucid) info = alt;
    }
  }
  // Gone, but disguised as a 200. A `/channel/UC…` that names no real channel
  // does NOT 404 — it serves a full page carrying
  // `"alerts":[{"alertRenderer":{"type":"ERROR","text":…"This channel does not
  // exist."}}]` and no channel header at all. Without this it looked like a
  // transient failure and went back in the fetch queue on every options-page
  // open, which is the loop `gone` exists to end. The alert text is localised,
  // so the match is on the structure; requiring *no header* is what keeps it
  // off a live channel page that happens to carry an error alert somewhere.
  if (!info.headed && /"alertRenderer":\{"type":"ERROR"/.test(html)) return { gone: true };
  return verifyChannelInfo(key, info);
}

// Last line of defence for the identity fields. We asked for ONE specific
// channel, so whichever identity the page reports for the format we requested
// by must be the one we requested — if /@foo comes back claiming to be
// "@bar", the parse latched onto some other channel embedded in the page and
// the UC id next to it is not "@foo"'s either. Drop both rather than write a
// stranger's id onto the entry: a wrong ucid/handle cross-indexes the
// blocklist and generates a DNR redirect against an innocent channel. `subs`
// and `name` are cosmetic and survive.
function verifyChannelInfo(key, info) {
  if (!info || info.rateLimited) return info;
  const asked = String(key || "");
  const mismatch = asked.startsWith("@")
    ? info.handle && info.handle.toLowerCase() !== asked.toLowerCase()
    : info.ucid && info.ucid !== asked;
  if (mismatch) {
    console.debug("[xrntube] identity mismatch for", asked, "— discarding scraped handle/ucid");
    return { ...info, handle: null, ucid: null };
  }
  return info;
}

// The header as drawn since December 2026: one row, the handle and then both
// counts as a single text, "21.5M1.8K", with an icon in place of each word. The
// person icon leads it and the video icon sits at `startIndex`, where the
// subscribers end. Icons, not words, so it reads the same in every language.
// Null when the header isn't this one; "hidden" when it is and has no person.
function iconRowSubs(head) {
  const parts = head.split('{"text":{"content":"').slice(1);
  let iconRow = false;
  for (const part of parts) {
    const icon = part.match(/"leadingIcon":\{.*?"icon":"(YTICON_[A-Z0-9_]+)"/s);
    if (!icon) continue;
    iconRow = true;
    if (!/_PERSON/.test(icon[1])) continue;
    const text = (part.match(/^((?:[^"\\]|\\.)*)"/) || [])[1] || "";
    const cut = part.match(/^(?:[^"\\]|\\.)*","attachmentRuns":\[\{"startIndex":(\d+)/);
    const subs = (cut ? text.slice(0, Number(cut[1])) : text).replace(/\s+/g, " ").trim();
    if (/\d/.test(subs)) return subs;
  }
  return iconRow ? "hidden" : null;
}

function parseChannelHtml(html) {
  // The channel's own header. Everything read from inside it describes THIS
  // channel; everything outside it may describe anyone whose video or channel
  // card the page happens to embed.
  const headAt = html.indexOf(CHANNEL_HEAD_KEY);
  const head = headAt >= 0 ? html.slice(headAt, headAt + CHANNEL_HEAD_TAIL) : "";

  // metadataRows is [ [@handle], [ "21.3M subscribers", "1.8K videos" ] ].
  // A channel that hides its count simply has no subscribers part — that is a
  // real answer ("hidden"), not a failure, and must not be retried forever.
  const rowsM = head.match(/"metadataRows":\[(.*?)\],"delimiter"/s);
  const rows = rowsM ? rowsM[1] : "";
  const parts = [...rows.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  let subs = null;
  const subsPart = parts.find((t) => /\d/.test(t) && /subscriber/i.test(t));
  if (subsPart) {
    subs = subsPart.replace(/\s*subscribers?\s*$/i, "").replace(/\s+/g, "");
  } else if (rows) {
    // Not English (Accept-Language is only a request, not a promise). The row
    // is [<subscribers>, <videos>] in every language, so take its first part —
    // but ONLY when it really has two, because a channel that hides its count
    // renders the same row with the video count alone, and reading that as a
    // sub count writes "12 videos" into the number field.
    const second = rows.split('"metadataParts"')[2] || "";
    const cells = [...second.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    const t = cells.length >= 2 ? cells[0] : null;
    if (t && /\d/.test(t) && !/^@/.test(t)) subs = t.replace(/\s+/g, " ").trim();
  }
  if (!subs && rows) subs = "hidden";
  if (!subs) subs = iconRowSubs(head);

  // Ordered most- to least-authoritative, and page-identity sources only.
  // "canonicalBaseUrl" is LAST because it is not unique to this page: every
  // video/shelf item in the response carries its own, so on a page whose first
  // shelf item is someone else's video it names the WRONG channel.
  //
  // A handle is read whole, up to the quote: the header spells letters
  // outside ASCII out ("@café"), the URLs encode them ("/@caf%C3%A9"), and
  // asciiUrlText() puts either in the encoded form every key has. Read as
  // [A-Za-z0-9._-] only, such a handle matched nowhere, and a channel blocked
  // by its UC id never learned it.
  const headHandle = head.match(/"content":"(@[^"\\\s/?#]+)"/);
  const handleM =
    headHandle ||
    html.match(/"vanityChannelUrl":"https?:\/\/[^"]*\/(@[^"\\\s/?#]+)"/i) ||
    html.match(/<link[^>]+rel="canonical"[^>]+href="https:\/\/www\.youtube\.com\/(@[^"\s/?#]+)"/i) ||
    html.match(/"canonicalBaseUrl":"\/(@[^"\\\s/?#]+)"/i);
  const handle = handleM ? self.XrnTube.asciiUrlText(handleM[1]) || null : null;

  const nameM =
    head.match(/"pageTitle":"((?:[^"\\]|\\.)*)"/) ||
    html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i) ||
    html.match(/<meta[^>]+name="title"[^>]+content="([^"]+)"/i);
  const name = nameM
    ? nameM[1]
        .replace(/\\u0026/g, "&")
        .replace(/\\"/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim()
    : null;

  // The canonical UC… id — lets an @handle-keyed entry also match tiles /
  // navigation that use /channel/UC….
  //
  // ORDER MATTERS, and only page-identity sources are safe here. The bare
  // `"channelId"` and `/channel/UC…` matches that used to lead this list are
  // NOT unique to the page: a channel page embeds shelves of other people's
  // videos, each carrying its own channelId, so the old order recorded a
  // STRANGER's UC id. That id then went into blockedByUcid and into a DNR
  // redirect rule, silently blocking an innocent channel.
  // <link rel="canonical"> and <meta itemprop> both describe only this page.
  const ucM =
    html.match(/<link[^>]+rel="canonical"[^>]+href="https?:\/\/[^"]*\/channel\/(UC[A-Za-z0-9_-]{22})"/i) ||
    html.match(/<meta[^>]+itemprop="(?:identifier|channelId)"[^>]+content="(UC[A-Za-z0-9_-]{22})"/i) ||
    html.match(/"externalId":"(UC[A-Za-z0-9_-]{22})"/);
  const ucid = ucM ? ucM[1] : null;

  return { subs, handle, name, ucid, headed: !!head };
}

// Which channel does this video belong to? /embed/<id> renders a working
// player with no channel byline, no canonical link and no ytInitialData the
// content script can read, so the DOM simply cannot answer this — without a
// lookup, a blocked channel's video plays fine under /embed/. oEmbed is a
// small public JSON endpoint (no API key) that returns author_url.
// Bounded in-memory cache; a service-worker restart just re-fetches.
const videoChannelCache = new Map(); // videoId -> "@handle" | "UC…" | null
const VIDEO_CHANNEL_CACHE_MAX = 500;
// Whether an embedded player's video is blocked: by its id, or by its channel
// (oEmbed, cached), through either identity the entry knows, unless the
// channel is on the never-block list or the video is a video-only channel's
// exception. What an /embed/ frame worked out for itself from the whole list.
async function embedBlocked(videoId) {
  const state = await loadAll();
  if (state.videos[videoId]) return true;
  const key = await resolveVideoChannel(videoId);
  if (!key) return false;
  const norm = (k) => (String(k).startsWith("@") ? String(k).toLowerCase() : String(k));
  const allow = new Set(Object.keys((await getAllowlist()).list).map(norm));
  if (allow.has(norm(key))) return false;
  let entry = state.channels[key];
  if (!entry) {
    for (const [k, e] of Object.entries(state.channels)) {
      if (norm(k) === norm(key) || (e && ((e.handle && norm(e.handle) === norm(key)) || e.ucid === key))) {
        entry = e;
        break;
      }
    }
  }
  if (!entry) return false;
  return !(entry.mode === CHANNEL_MODE.EXCEPT_WHITELIST && entry.whitelist && entry.whitelist[videoId]);
}

async function resolveVideoChannel(videoId) {
  if (!/^[\w-]{11}$/.test(videoId || "")) return null;
  if (videoChannelCache.has(videoId)) return videoChannelCache.get(videoId);
  let key = null;
  try {
    const res = await fetch(
      "https://www.youtube.com/oembed?format=json&url=" +
        encodeURIComponent("https://www.youtube.com/watch?v=" + videoId)
    );
    // 401/404 = private, deleted or age-restricted. Nothing to resolve; cache
    // the miss so a page that keeps re-checking doesn't keep re-fetching.
    if (res.ok) {
      const data = await res.json();
      // `%`: a handle with letters outside ASCII (asciiUrlText() in shared/constants.js).
      const m = self.XrnTube.asciiUrlText(data.author_url).match(/\/(channel\/UC[\w-]{22}|@[\w.%-]+)/);
      if (m) key = m[1].startsWith("channel/") ? m[1].slice("channel/".length) : m[1];
    }
  } catch (e) {
    return null; // offline — don't cache a network failure as "no channel"
  }
  if (videoChannelCache.size >= VIDEO_CHANNEL_CACHE_MAX) {
    videoChannelCache.delete(videoChannelCache.keys().next().value);
  }
  videoChannelCache.set(videoId, key);
  return key;
}

// A channel is keyed by whichever identity the DOM link the user blocked from
// happened to carry — but feed tiles link @handles while imports and channel
// URLs carry UC ids, and DNR needs both. Resolve the other half right when a
// channel is blocked (fire-and-forget: the block itself must not wait on the
// network), then rebroadcast so open tabs and the DNR rules pick it up.
// Without this, blocking a channel from its /@handle page leaves
// youtube.com/channel/UC… reachable until the next "fetch sub counts" sweep.
async function enrichChannelIdentity(key) {
  try {
    const info = await scrapeChannelInfo(key);
    if (!info || info.rateLimited) return;
    if (!info.handle && !info.ucid && info.subs == null && !info.name) return;
    await applyChannelInfo({ [key]: info });
    await broadcastUpdate(await loadAll());
  } catch (e) {
    // Offline / blocked fetch — the entry still blocks by the key it has.
    console.debug("[xrntube] identity enrich failed", e);
  }
}

// Two entries can be one channel — blocked once as "@foo" and once as
// "UC…" — and that only shows once a lookup (or an import) has paired the
// identities. Fold each such group into its earliest entry: the stricter mode
// wins, video-only exceptions combine, and whatever the survivor lacks comes
// from the rest. Mutates `channels`; returns the keys folded away, which need
// tombstones so other devices drop them too (tombstoneFolded()).
function foldDuplicateChannels(channels) {
  const norm = (k) => (k && k[0] === "@" ? k.toLowerCase() : k);
  const parent = new Map();
  const find = (k) => (parent.get(k) === k ? k : (parent.set(k, find(parent.get(k))), parent.get(k)));
  const owner = new Map(); // identity -> a key that answers to it
  for (const [key, e] of Object.entries(channels)) {
    parent.set(key, key);
    for (const id of [key, e.handle, e.ucid].filter(Boolean).map(norm)) {
      if (owner.has(id)) parent.set(find(key), find(owner.get(id)));
      else owner.set(id, key);
    }
  }
  const groups = new Map();
  for (const key of parent.keys()) {
    const root = find(key);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(key);
  }
  const folded = [];
  const now = syncedNow();
  for (const keys of groups.values()) {
    if (keys.length < 2) continue;
    keys.sort((a, b) => (channels[a].ts || 0) - (channels[b].ts || 0) || (a < b ? -1 : 1));
    const [keep, ...rest] = keys;
    const m = { ...channels[keep] };
    for (const k of rest) {
      const o = channels[k];
      const soft = (e) => e.mode === CHANNEL_MODE.EXCEPT_WHITELIST;
      if (soft(m) && soft(o)) {
        m.whitelist = { ...(o.whitelist || {}), ...(m.whitelist || {}) };
        if (!(m.blockOlderThanDays > 0) && o.blockOlderThanDays > 0) m.blockOlderThanDays = o.blockOlderThanDays;
      } else if (soft(m)) {
        m.mode = CHANNEL_MODE.FULL; // a full block anywhere is a full block
        delete m.blockOlderThanDays;
      }
      if (!m.name || m.name === keep) m.name = o.name || m.name;
      if (!keep.startsWith("@") && !m.handle) m.handle = k.startsWith("@") ? k : o.handle;
      if (!keep.startsWith("UC") && !m.ucid) m.ucid = k.startsWith("UC") ? k : o.ucid;
      if ((o.subsAt || 0) > (m.subsAt || 0) && o.subs) Object.assign(m, { subs: o.subs, subsAt: o.subsAt, subsV: o.subsV });
      if (m.gone && !o.gone) delete m.gone;
      delete channels[k];
      folded.push(k);
    }
    for (const f of ["handle", "ucid"]) if (!m[f]) delete m[f];
    if (!knowsOneIdentity(keep, m)) {
      delete m.idTries; // paired up by the fold
      delete m.idTriesV;
    }
    m.updated_at = now;
    channels[keep] = m;
  }
  return folded;
}

function tombstoneFolded(tombs, keys) {
  const now = syncedNow();
  for (const k of keys) tombs["channel:" + k] = now;
}

// A channel a version before 2.1.9 stored under the start of its @handle, and
// whose own name spells the whole handle out (cutHandleOf() in
// shared/constants.js), moves to the key it should have had. What the lookup
// after the block wrote (a UC id, a handle, the sub count, "gone") was about
// whoever holds the cut handle, so it goes, and the next lookup asks about the
// right channel. The cut key gets a tombstone, so other devices drop it too.
// Resolves to whether anything moved.
async function repairCutHandles() {
  const state = await updateStore((s) => {
    const taken = new Set();
    for (const [key, e] of Object.entries(s.channels)) {
      for (const id of [key, e.handle]) if (id && id[0] === "@") taken.add(String(id).toLowerCase());
    }
    let moved = 0;
    for (const [key, e] of Object.entries(s.channels)) {
      const fix = (cutHandleOf(key, e) || {}).fix;
      if (!fix) continue;
      const { handle, ucid, subs, subsAt, subsV, gone, idTries, idTriesV, ...kept } = e;
      delete s.channels[key];
      s.tombstones["channel:" + key] = stampAfter(entryStamp(e));
      // Blocked again under the right key already: that entry stands.
      if (!taken.has(fix.toLowerCase())) {
        s.channels[fix] = { ...kept, updated_at: stampAfter(s.tombstones["channel:" + fix]) };
        delete s.tombstones["channel:" + fix];
        taken.add(fix.toLowerCase());
      }
      moved++;
    }
    if (!moved) return false;
  });
  return state.result !== false;
}

// Merge a { id: {subs, handle, name, ucid} } map into the blocklist in one
// write. `name` only replaces a name that's empty or just the id/handle;
// `handle` never overwrites an existing one.
//
// A lookup says when it ran in `subsAt`, and moves `updated_at` just past the
// entry's own stamp, not to now. `updated_at` is what the sync merge weighs
// against an unblock or an edit on another device: stamped now, a sweep here
// outvoted a newer unblock there that hadn't synced yet, and the channel came
// back blocked everywhere (or a mode change was undone). One past the entry's
// stamp still carries the lookup to the other devices, which hold the entry
// at its own stamp, and loses to any change they made since.
async function applyChannelInfo(map) {
  const ids = Object.keys(map);
  if (!ids.length) return 0;
  const now = syncedNow();

  const patch = (id, e) => {
    const info = map[id];
    const n = { ...e, subsAt: now, updated_at: entryStamp(e) + 1, subsV: SUBS_SCRAPE_VERSION };
    // Permanently unfetchable: stamp it so the auto-fetch stops asking and the
    // row can say "gone" rather than looking like it just hasn't loaded.
    if (info.gone) {
      n.gone = true;
      n.subs = "n/a";
      return n;
    }
    if (e.gone) delete n.gone; // it came back
    if (info.subs != null) n.subs = info.subs;
    if (info.handle && !e.handle) n.handle = info.handle;
    // Store the UC id on @handle-keyed entries (for a UC-keyed entry the key
    // already is the UC id, so no point duplicating it).
    if (info.ucid && !e.ucid && !id.startsWith("UC")) n.ucid = info.ucid;
    if (info.name && (!e.name || e.name === id || e.name === e.handle || e.name === info.handle)) {
      n.name = info.name;
    }
    // Still one identity: count the try, so resolveRetryDue() knows when to
    // stop asking, and which lookup made it (an older one's don't count).
    // Paired up: nothing left to retry.
    if (knowsOneIdentity(id, n)) {
      n.idTries = idTriesUsed(e) + 1;
      n.idTriesV = RESOLVE_LOOKUP_VERSION;
    } else {
      delete n.idTries;
      delete n.idTriesV;
    }
    return n;
  };

  await updateStore((s) => {
    let n = 0;
    for (const id of ids) {
      if (!s.channels[id]) continue;
      s.channels[id] = patch(id, s.channels[id]);
      n++;
    }
    if (!n) return false;
    // A lookup is what pairs a channel's two identities.
    tombstoneFolded(s.tombstones, foldDuplicateChannels(s.channels));
  });
  return ids.length;
}

// ---------- broadcast fresh blocklist to every open YouTube tab ----------
// Sends every open YouTube tab what `make()` answers, made only if there is one.
const youtubeTabs = () => chrome.tabs.query({ url: ["*://www.youtube.com/*", "*://m.youtube.com/*"] });
async function tellTabs(make) {
  const tabs = await youtubeTabs();
  if (!tabs.length) return;
  const payload = await make();
  for (const tab of tabs) chrome.tabs.sendMessage(tab.id, payload).catch(() => {});
}

// The list as a tab needs it: what an entry matches by and is called, and only
// where it says something. The rest of an entry (its sub count, lookup and
// sync times, the options page's flags) is half its size, and every tab was
// sent it on every load and every change.
const TAB_FIELDS = ["name", "title", "ts", "until", "handle", "ucid", "blockOlderThanDays"];
function forTab({ channels, videos }) {
  const slim = (entries) =>
    Object.fromEntries(
      Object.entries(entries).map(([id, e]) => {
        const t = {};
        if (!e) return [id, t];
        for (const f of TAB_FIELDS) if (e[f]) t[f] = e[f];
        if (e.mode === CHANNEL_MODE.EXCEPT_WHITELIST) t.mode = e.mode;
        if (e.whitelist && Object.keys(e.whitelist).length) t.whitelist = e.whitelist;
        return [id, t];
      })
    );
  return { channels: slim(channels), videos: slim(videos) };
}

// `fromSync` is set when the write came from the sync merge itself — skip
// re-notifying server-sync.js in that case, or every pull would schedule another
// push (harmless, since the next cycle finds nothing to do, but wasteful).
async function broadcastUpdate(state, { fromSync = false } = {}) {
  await tellTabs(async () => ({
    type: MSG.BLOCKLIST_UPDATED,
    ...forTab(state),
    allowlist: (await getAllowlist()).list
  }));
  await rebuildDnrRules();
  await scheduleSnoozeEnd(state).catch(() => {});
  if (!fromSync && self.XrnTube.serverSync) {
    self.XrnTube.serverSync.onLocalChange();
    pollEvery(SYNC.POLL_PERIOD_MIN); // tries that push again soon if it fails
  }
}

// ---------- looking channels up, gently ----------
// Each lookup is one or two channel-page fetches from youtube.com. Fired 16 at
// a time (as it used to be), a few hundred of them in a row got this machine
// answered with Google's "unusual traffic" page. So: a few lanes, a pause
// between requests, and the first sign of throttling (a 429, or a fetch that
// fails outright — see fetchChannelPage) stops the run and hands the rest back
// to be tried later. A channel is never recorded, or dropped, on a throttle.
const LOOKUP_LANES = 3;
const LOOKUP_SPACING_MS = 300; // per lane, plus up to as much again of jitter
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function lookupChannels(ids) {
  const results = {};
  const left = [];
  let next = 0;
  let throttled = false;
  const lane = async () => {
    while (!throttled && next < ids.length) {
      const id = ids[next++];
      const info = await scrapeChannelInfo(id).catch(() => null);
      if (info && info.rateLimited) {
        throttled = true;
        left.push(id);
        break;
      }
      // null (a 5xx and the like) is left unrecorded: the next sweep asks
      // again. So is a page with no channel header that yielded nothing at
      // all: a live channel always has one, and recording that as an answer
      // is how a throttled sweep marked hundreds of channels looked-up for
      // good with neither a handle nor a count.
      const empty = info && !info.gone && !info.headed && !info.handle && !info.ucid && info.subs == null;
      if (info && !empty) results[id] = info;
      await sleep(LOOKUP_SPACING_MS * (1 + Math.random()));
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOOKUP_LANES, ids.length) }, lane));
  left.push(...ids.slice(next));
  return { results, throttled, left };
}

// ---------- the sweep: a big lookup that outlives the options page ----------
// "Fetch all sub counts", the auto-fetch on opening the options page, an
// import's follow-up: all of them queue channels here instead of looping in
// the page, so closing the page no longer stops the work. The queue and the
// counters live in chrome.storage.local, which is also how the options page
// shows progress; an alarm brings a suspended worker back to finish it.
// Throttling pauses the whole queue with a growing delay (30s up to 15min).
const SWEEP_KEY = "bt_sweep";
const SWEEP_ALARM = "bt-sweep";
const SWEEP_BATCH = 24; // channels per storage write
let sweep = null; // in-memory copy of SWEEP_KEY
let sweepLoop = null;

async function loadSweep() {
  if (!sweep) {
    const r = await chrome.storage.local.get(SWEEP_KEY);
    sweep = r[SWEEP_KEY] || { queue: [], total: 0, done: 0, got: 0, missed: 0, label: "" };
  }
  return sweep;
}
const saveSweep = () => chrome.storage.local.set({ [SWEEP_KEY]: sweep });

// What the options page needs: everything but the queue itself.
function sweepStatus(s) {
  const { queue, ...rest } = s;
  return { ...rest, queued: queue.length };
}

async function startSweep(ids, label) {
  const s = await loadSweep();
  if (!s.queue.length) {
    Object.assign(s, { total: 0, done: 0, got: 0, missed: 0, label: label || "", stopped: false, finishedAt: 0 });
  }
  const queued = new Set(s.queue);
  const fresh = [...new Set(ids)].filter((id) => !queued.has(id));
  s.queue.push(...fresh);
  s.total += fresh.length;
  await saveSweep();
  kickSweep();
  return s;
}

async function stopSweep() {
  const s = await loadSweep();
  s.queue = [];
  s.stopped = true;
  s.pauseUntil = 0;
  await saveSweep();
  chrome.alarms.clear(SWEEP_ALARM);
  return s;
}

function kickSweep() {
  // A failed step (storage, most likely) ends this run; the alarm or the next
  // wake picks the queue up again.
  if (!sweepLoop) sweepLoop = runSweep().catch(() => {}).finally(() => (sweepLoop = null));
}

async function runSweep() {
  const s = await loadSweep();
  let sinceBroadcast = 0;
  while (s.queue.length) {
    const wait = (s.pauseUntil || 0) - Date.now();
    if (wait > 0) {
      // A long pause belongs to the alarm, so a suspended worker comes back.
      chrome.alarms.create(SWEEP_ALARM, { when: s.pauseUntil });
      if (wait > 25000) return;
      await sleep(wait);
      continue;
    }
    chrome.alarms.create(SWEEP_ALARM, { delayInMinutes: 1 }); // watchdog while working
    // Drop what no longer needs asking: deleted meanwhile, or looked up and
    // paired by another device (every device's options page queues the same
    // retries, and the answers arrive here through sync). Asking anyway only
    // doubles the traffic YouTube throttles on.
    const { channels } = await loadAll();
    const now = syncedNow();
    const stale = new Set(
      s.queue
        .slice(0, SWEEP_BATCH)
        .filter((id) => !channels[id] || (subsAttempted(channels[id]) && !resolveRetryDue(id, channels[id], now)))
    );
    if (stale.size) {
      s.queue = s.queue.filter((id) => !stale.has(id));
      s.done += stale.size;
      await saveSweep();
      continue;
    }
    const batch = s.queue.slice(0, SWEEP_BATCH);
    const { results, throttled, left } = await lookupChannels(batch);
    await applyChannelInfo(results);
    const handled = new Set(batch.filter((id) => !left.includes(id)));
    // The queue may have been stopped or added to meanwhile.
    s.queue = s.queue.filter((id) => !handled.has(id));
    s.done += handled.size;
    s.got += Object.keys(results).length;
    s.missed += handled.size - Object.keys(results).length;
    if (throttled) {
      s.backoffMs = Math.min(Math.max((s.backoffMs || 0) * 2, 30000), 15 * 60000);
      s.pauseUntil = Date.now() + s.backoffMs;
    } else {
      s.backoffMs = 0;
    }
    await saveSweep();
    // Open tabs start matching by the new @handles as they arrive, not only at the end.
    if ((sinceBroadcast += handled.size) >= 200) {
      sinceBroadcast = 0;
      await broadcastUpdate(await loadAll());
    }
  }
  chrome.alarms.clear(SWEEP_ALARM);
  if (!s.finishedAt) {
    s.finishedAt = Date.now();
    s.pauseUntil = 0;
    s.backoffMs = 0;
    await saveSweep();
    await broadcastUpdate(await loadAll());
  }
}

// ---------- message handling ----------
// What only the extension's own pages (the options page) send: pointing sync
// at a server, reading the server's earlier copies, deleting data, importing
// it. A content script lives in YouTube's renderer, and one that YouTube's
// page took over could send these too: point sync at its own server and have
// the list sent there and replaced from there, or wipe it. The browser, not
// the renderer, says which page a message came from (`sender.url`), so these
// are taken only from a page of this extension. And not only these: anything
// a content script doesn't send itself (the options page's allow list,
// restores, sweeps, "sync now"...) is refused from one too, so a message
// added to the options page later is closed to YouTube's renderer from the
// start. These are what content/content.js sends, and nothing else is taken
// from a web page.
const FROM_WEB_PAGES = new Set([
  MSG.GET_BLOCKLIST,
  MSG.EMBED_BLOCKED,
  MSG.BLOCK_CHANNEL,
  MSG.UNBLOCK_CHANNEL,
  MSG.BLOCK_VIDEO,
  MSG.UNBLOCK_VIDEO,
  MSG.BLOCK_PLAYLIST,
  MSG.UNBLOCK_PLAYLIST,
  MSG.RESOLVE_VIDEO_CHANNEL
]);
function fromExtensionPage(sender) {
  return !!(sender && sender.id === chrome.runtime.id && String(sender.url || "").startsWith(chrome.runtime.getURL("")));
}
// What a tab may name in those: a channel key or a video id of the shape a
// tile gives (normalizeChannelKey(), a watch link's 11 characters). They were
// taken as they came, so a content-script bug or a renderer taken over could
// store "undefined" or a path as a channel, sync it to every device, and have
// the identity lookup fetch youtube.com/channel/<it>. The extension's own
// pages may name any key the list holds, an old one of another shape too.
const WEB_ID_RE = {
  [MSG.BLOCK_CHANNEL]: DNR_CHANNEL_KEY_RE,
  [MSG.UNBLOCK_CHANNEL]: DNR_CHANNEL_KEY_RE,
  [MSG.BLOCK_VIDEO]: DNR_VIDEO_ID_RE,
  [MSG.UNBLOCK_VIDEO]: DNR_VIDEO_ID_RE,
  [MSG.BLOCK_PLAYLIST]: PLAYLIST_ID_RE,
  [MSG.UNBLOCK_PLAYLIST]: PLAYLIST_ID_RE
};
// The name or title that comes with it is kept, synced and drawn on every
// device: text, and no longer than a title can be. Never half an emoji where it
// is cut: an older sync server can't store one.
const labelOf = (v) => (typeof v === "string" ? v.slice(0, 300).replace(/[\uD800-\uDBFF]$/, "") : "");
const webIdOk = (msg) =>
  msg.type === MSG.EMBED_BLOCKED
    ? typeof msg.videoId === "string" && DNR_VIDEO_ID_RE.test(msg.videoId)
    : !WEB_ID_RE[msg.type] || (typeof msg.id === "string" && WEB_ID_RE[msg.type].test(msg.id));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    // A handler that throws still answers. Otherwise the caller waits on a
    // port that closes empty and the worker logs an uncaught rejection — two
    // entries in the extension's Errors list for one failure.
    try {
      if (!FROM_WEB_PAGES.has(msg.type) && !fromExtensionPage(sender)) {
        sendResponse({ ok: false, error: "only the extension's own pages may send " + msg.type });
        return;
      }
      if (!webIdOk(msg) && !fromExtensionPage(sender)) {
        sendResponse({ ok: false, error: "not a channel or video id: " + String(msg.id).slice(0, 40) });
        return;
      }
      switch (msg.type) {
        case MSG.GET_BLOCKLIST: {
          await ensureMigrated();
          // One read, and the answer goes out right after it: a change later
          // than this reaches the tab after it too.
          const r = await chrome.storage.local.get([BLOCKLIST_KEY, ALLOWLIST_KEY, KEYWORDS_KEY]);
          const bl = { channels: {}, videos: {}, ...r[BLOCKLIST_KEY] };
          sendResponse({
            ...(fromExtensionPage(sender) ? { channels: bl.channels, videos: bl.videos } : forTab(bl)),
            allowlist: (r[ALLOWLIST_KEY] && r[ALLOWLIST_KEY].list) || {},
            keywords: r[KEYWORDS_KEY] || null
          });
          // A YouTube page has opened: the list may be half an hour old by now
          // (see pollAlarm()). Not for the options page, which asks again after
          // every write to storage, a failed round's included.
          if (!fromExtensionPage(sender)) {
            pollEvery(SYNC.POLL_PERIOD_MIN);
            self.XrnTube.serverSync.onPoll();
          }
          break;
        }
        case MSG.ALLOW_CHANNEL:
        case MSG.DISALLOW_CHANNEL: {
          await setAllowed(idsOf(msg), msg.type === MSG.ALLOW_CHANNEL, msg.note);
          await broadcastUpdate(await loadAll());
          sendResponse({ ok: true });
          break;
        }
        case MSG.BLOCK_CHANNEL: {
          const mode = msg.mode === CHANNEL_MODE.EXCEPT_WHITELIST ? CHANNEL_MODE.EXCEPT_WHITELIST : CHANNEL_MODE.FULL;
          const days = snoozeDays(msg.days);
          const until = days ? syncedNow() + days * DAY_MS : 0;
          let state = await addEntry("channel", msg.id, labelOf(msg.name), { mode, whitelist: {}, ...(until ? { until } : {}) });
          // Already blocked: a snooze moves to its new end, or ends with a
          // block for good; a block for good stays one.
          if (state.result === false) state = await resnooze(msg.id, until);
          await broadcastUpdate(state);
          sendResponse({ ok: true });
          enrichChannelIdentity(msg.id);
          break;
        }
        case MSG.SET_CHANNEL_MODE: {
          const mode = msg.mode === CHANNEL_MODE.EXCEPT_WHITELIST ? CHANNEL_MODE.EXCEPT_WHITELIST : CHANNEL_MODE.FULL;
          const state = await mutateEntries("channel", idsOf(msg), (entry) => ({ ...entry, mode }));
          await broadcastUpdate(state);
          sendResponse({ ok: true });
          break;
        }
        case MSG.WHITELIST_CHANNEL_VIDEO: {
          const state = await mutateChannelEntry(msg.id, (entry) => ({
            ...entry,
            whitelist: { ...(entry.whitelist || {}), [msg.videoId]: msg.title || "" }
          }));
          await broadcastUpdate(state);
          sendResponse({ ok: true });
          break;
        }
        case MSG.UNWHITELIST_CHANNEL_VIDEO: {
          const state = await mutateChannelEntry(msg.id, (entry) => {
            const whitelist = { ...(entry.whitelist || {}) };
            delete whitelist[msg.videoId];
            return { ...entry, whitelist };
          });
          await broadcastUpdate(state);
          sendResponse({ ok: true });
          break;
        }
        case MSG.SET_ENTRY_HIDDEN: {
          // Pure options-UI flag — the entry stays blocked. No need to re-scrub
          // tabs, but broadcastUpdate keeps the flag flowing to the sync server / other
          // devices and refreshes any open options page via storage.onChanged.
          const kind = msg.kind === "video" ? "video" : "channel";
          const state = await mutateEntries(kind, idsOf(msg), (entry) => ({ ...entry, hidden: !!msg.hidden }));
          await broadcastUpdate(state);
          sendResponse({ ok: true });
          break;
        }
        case MSG.SET_CHANNEL_AGE_RULE: {
          const days = Math.max(0, Math.floor(Number(msg.days) || 0));
          const state = await mutateChannelEntry(msg.id, (entry) => ({
            ...entry,
            blockOlderThanDays: days
          }));
          await broadcastUpdate(state);
          sendResponse({ ok: true, days });
          break;
        }
        case MSG.FETCH_CHANNEL_SUBS: {
          // Single channel (per-row chip). No broadcastUpdate — sub count /
          // handle / name are cosmetic (content scripts and DNR don't need
          // them), and the options page repaints from storage.onChanged. Doing
          // a full broadcast + DNR rebuild per fetch is what made a big sweep
          // crawl.
          const info = await scrapeChannelInfo(msg.id);
          if (info && info.rateLimited) {
            sendResponse({ ok: false, rateLimited: true });
            break;
          }
          if (info && (info.subs != null || info.handle || info.name)) {
            await applyChannelInfo({ [msg.id]: info });
            sendResponse({ ok: true, subs: info.subs || null, handle: info.handle || null });
          } else {
            sendResponse({ ok: false });
          }
          break;
        }
        case MSG.BULK_FETCH_CHANNEL_INFO: {
          // A small lookup the caller waits for (tests, mostly). Anything big
          // goes through START_SWEEP, which survives the caller going away.
          const ids = Array.isArray(msg.ids) ? msg.ids.slice(0, 80) : [];
          const { results, throttled } = await lookupChannels(ids);
          const written = await applyChannelInfo(results);
          sendResponse({ ok: true, got: Object.keys(results).length, written, rateLimited: throttled });
          break;
        }
        case MSG.START_SWEEP: {
          const s = await startSweep(Array.isArray(msg.ids) ? msg.ids : [], msg.label);
          sendResponse({ ok: true, sweep: sweepStatus(s) });
          break;
        }
        case MSG.STOP_SWEEP: {
          sendResponse({ ok: true, sweep: sweepStatus(await stopSweep()) });
          break;
        }
        case MSG.GET_SWEEP: {
          sendResponse({ ok: true, sweep: sweepStatus(await loadSweep()) });
          break;
        }
        case MSG.BLOCK_VIDEO: {
          const state = await addEntry("video", msg.id, labelOf(msg.title));
          await broadcastUpdate(state);
          sendResponse({ ok: true });
          break;
        }
        case MSG.BLOCK_PLAYLIST: {
          // In the `videos` map under its own id (see PLAYLIST_ID_RE): it
          // syncs, undoes and restores as a video does.
          const state = await addEntry("video", msg.id, labelOf(msg.title));
          await broadcastUpdate(state);
          sendResponse({ ok: true });
          break;
        }
        case MSG.UNBLOCK_PLAYLIST: {
          const state = await removeEntry("video", msg.id);
          await broadcastUpdate(state);
          sendResponse({ ok: true, undoTs: state.undoTs });
          break;
        }
        case MSG.UNBLOCK_CHANNEL: {
          const state = await removeEntry("channel", msg.id);
          await broadcastUpdate(state);
          sendResponse({ ok: true, undoTs: state.undoTs });
          break;
        }
        case MSG.UNBLOCK_VIDEO: {
          const state = await removeEntry("video", msg.id);
          await broadcastUpdate(state);
          sendResponse({ ok: true, undoTs: state.undoTs });
          break;
        }
        case MSG.DELETE_DATA: {
          const state = await deleteData(msg);
          await broadcastUpdate(state);
          sendResponse({ ok: true, undoTs: state.undoTs, removed: state.removed });
          break;
        }
        case MSG.IMPORT_BLOCKLIST: {
          // Merge everything in one store update — not addEntry per entry,
          // which on a few-thousand-channel file is a few thousand writes.
          // A file's keywords and never-block list go in that same write,
          // and its switches just before it (they are in synced storage), so
          // an import the browser won't store changes nothing: it used to
          // bring the channels in, then stop at a keyword list that wouldn't
          // save, with no word about it and the switches never applied.
          const now = syncedNow();
          const clearedTombs = [];
          const added = { channels: 0, videos: 0 };
          let enriched = 0;
          let duplicates = 0;
          let allowAdded = 0;
          let keywordsAdded = 0;
          let folded = [];
          let settingsBefore;
          if (msg.settings && typeof msg.settings === "object") {
            settingsBefore = (await chrome.storage.sync.get(SETTINGS_KEY))[SETTINGS_KEY];
            await chrome.storage.sync.set({ [SETTINGS_KEY]: self.XrnTube.resolveSettings(msg.settings) }).catch((err) => {
              throw new Error(`The browser didn't save it: ${String((err && err.message) || err)}`);
            });
          }
          await updateStore(async (state) => {
            const { channels, videos } = state;

            // Every identity an existing entry answers to — its key, its scraped
            // @handle, its scraped UC id — so an import naming a channel by the
            // OTHER format lands on the entry that's already there instead of
            // creating a second one. Handles compare lowercased, as everywhere.
            const idKey = (k) => (String(k).startsWith("@") ? String(k).toLowerCase() : String(k));
            const owner = new Map();
            const indexEntry = (key, e) => {
              owner.set(idKey(key), key);
              if (e && e.handle) owner.set(idKey(e.handle), key);
              if (e && e.ucid) owner.set(idKey(e.ucid), key);
            };
            for (const [key, e] of Object.entries(channels)) indexEntry(key, e);

            for (const [id, entry] of Object.entries(msg.channels || {})) {
              if (!entry || typeof entry !== "object") continue;
              const existingKey = owner.get(idKey(id)) || (entry.handle && owner.get(idKey(entry.handle))) ||
                (entry.ucid && owner.get(idKey(entry.ucid)));
              if (existingKey) {
                // Already blocked: its mode, whitelist and age rule stay as they
                // are, but anything it doesn't know yet — the sub count, the
                // other identity, a real name — comes in from the file. Skipping
                // the entry outright is what made re-importing a backup unable to
                // restore sub counts onto a list that already had the channels.
                const cur = channels[existingKey];
                const next = { ...cur };
                if (entry.subs && !cur.subs) {
                  next.subs = String(entry.subs);
                  next.subsAt = Number(entry.subsAt) || now;
                  if (Number(entry.subsV) > 0) next.subsV = Number(entry.subsV);
                }
                const otherHandle = id.startsWith("@") ? id : entry.handle;
                const otherUcid = id.startsWith("UC") ? id : entry.ucid;
                if (otherHandle && !existingKey.startsWith("@") && !cur.handle) next.handle = String(otherHandle);
                if (otherUcid && !existingKey.startsWith("UC") && !cur.ucid) next.ucid = String(otherUcid);
                if (entry.name && (!cur.name || cur.name === existingKey || cur.name === cur.handle)) {
                  next.name = String(entry.name);
                }
                if (JSON.stringify(next) !== JSON.stringify(cur)) {
                  next.updated_at = now;
                  channels[existingKey] = next;
                  indexEntry(existingKey, next);
                  enriched++;
                } else {
                  duplicates++;
                }
                continue;
              }
              // Preserve mode/whitelist from an exported blocklist — otherwise a
              // re-imported EXCEPT_WHITELIST channel would silently revert to a
              // full block and lose its exceptions.
              added.channels++;
              channels[id] = {
                name: entry.name || "",
                ts: Number(entry.ts) || now,
                updated_at: stampAfter(state.tombstones["channel:" + id]),
                mode: entry.mode === CHANNEL_MODE.EXCEPT_WHITELIST ? CHANNEL_MODE.EXCEPT_WHITELIST : CHANNEL_MODE.FULL,
                whitelist: entry.whitelist && typeof entry.whitelist === "object" ? entry.whitelist : {}
              };
              // Carry across the optional per-entry extras if the export had them.
              if (entry.hidden) channels[id].hidden = true;
              if (Number(entry.blockOlderThanDays) > 0) {
                channels[id].blockOlderThanDays = Math.floor(Number(entry.blockOlderThanDays));
              }
              if (entry.subs) channels[id].subs = String(entry.subs);
              // The lookup's stamp travels with the entry even when the lookup
              // found no number — otherwise every failed lookup in a backup came
              // back as "never tried" and was fetched again on each restore.
              // `subsV` says which scrape produced it; without it a re-imported
              // export looks like it predates the current scrape and the whole
              // list gets swept again for counts it already has.
              if (Number(entry.subsAt) > 0 || entry.subs) channels[id].subsAt = Number(entry.subsAt) || now;
              if (channels[id].subsAt && Number(entry.subsV) > 0) channels[id].subsV = Number(entry.subsV);
              // …and so does how often it came back with one identity, or a
              // restore would hand every such channel its retries again.
              if (channels[id].subsAt && Number(entry.idTries) > 0) {
                channels[id].idTries = Math.floor(Number(entry.idTries));
                if (Number(entry.idTriesV) > 0) channels[id].idTriesV = Math.floor(Number(entry.idTriesV));
              }
              if (entry.handle) channels[id].handle = String(entry.handle);
              if (entry.ucid) channels[id].ucid = String(entry.ucid);
              // A channel the export already knew was gone stays gone — otherwise
              // re-importing a backup puts every dead channel back in the
              // auto-fetch queue, which is the loop the flag exists to end. A
              // later successful scrape clears it (see applyChannelInfo).
              if (entry.gone) channels[id].gone = true;
              // ...and the same channel named twice in one file, once per format,
              // is one entry.
              indexEntry(id, channels[id]);
              clearedTombs.push("channel:" + id);
            }
            for (const [id, entry] of Object.entries(msg.videos || {})) {
              if (!entry || typeof entry !== "object") continue;
              if (videos[id]) {
                if (entry.title && !videos[id].title) {
                  videos[id] = { ...videos[id], title: String(entry.title), updated_at: now };
                  enriched++;
                } else {
                  duplicates++;
                }
                continue;
              }
              added.videos++;
              videos[id] = { title: entry.title || "", ts: Number(entry.ts) || now, updated_at: stampAfter(state.tombstones["video:" + id]) };
              if (entry.hidden) videos[id].hidden = true;
              clearedTombs.push("video:" + id);
            }

            state.also = {};
            // A backup's never-block list, merged with this one.
            if (msg.allowlist && typeof msg.allowlist === "object") {
              const cur = await getAllowlist();
              const list = { ...cur.list };
              for (const [key, v] of Object.entries(msg.allowlist)) {
                const norm = normAllowKey(key);
                if (!norm || list[norm]) continue;
                list[norm] = { note: (v && v.note) || "", ts: Number(v && v.ts) || Date.now() };
                allowAdded++;
              }
              if (allowAdded) state.also[ALLOWLIST_KEY] = { list, ts: Date.now() };
            }
            // Its keywords added to these, and any of the bounds it carries
            // (length, comment limit, the Subscriptions rules) in place of
            // these.
            if (msg.keywords && typeof msg.keywords === "object") {
              const cur = await getKeywordsRecord();
              const kwKey = (k) => (k.re ? "re:" : "") + k.p;
              const have = new Set(cur.list.map(kwKey));
              const next = { ...cur, list: cur.list.slice() };
              for (const k of Array.isArray(msg.keywords.list) ? msg.keywords.list : []) {
                if (!k || typeof k.p !== "string" || !k.p.trim()) continue;
                const item = { p: k.p, re: !!k.re };
                if (have.has(kwKey(item))) continue;
                have.add(kwKey(item));
                next.list.push(item);
                keywordsAdded++;
              }
              let changed = keywordsAdded > 0;
              for (const f of ["durMinSec", "durMaxSec", "commentLimit", "subsMaxAgeDays"]) {
                if (msg.keywords[f] === undefined) continue;
                next[f] = Math.max(0, Math.floor(Number(msg.keywords[f]) || 0));
                changed = true;
              }
              for (const f of ["subsHideWatched", "subsHideUpcoming"]) {
                if (msg.keywords[f] === undefined) continue;
                next[f] = !!msg.keywords[f];
                changed = true;
              }
              if (changed) state.also[KEYWORDS_KEY] = { ...next, ts: Date.now() };
            }
            folded = foldDuplicateChannels(channels);
            tombstoneFolded(state.tombstones, folded);
            for (const k of clearedTombs) delete state.tombstones[k];
          }).catch(async (err) => {
            // Nothing of the file is in local storage; put the switches back.
            if (msg.settings && typeof msg.settings === "object") {
              await (settingsBefore === undefined
                ? chrome.storage.sync.remove(SETTINGS_KEY)
                : chrome.storage.sync.set({ [SETTINGS_KEY]: settingsBefore })
              ).catch(() => {});
            }
            throw new Error(`The browser didn't save it: ${String((err && err.message) || err)}`);
          });

          const fresh = await loadAll();
          await broadcastUpdate(fresh);
          sendResponse({
            ok: true,
            // totals after the merge
            channels: Object.keys(fresh.channels).length,
            videos: Object.keys(fresh.videos).length,
            // what this file changed
            added,
            enriched,
            duplicates,
            allowAdded,
            keywordsAdded,
            folded: folded.length
          });
          break;
        }
        case MSG.RESOLVE_VIDEO_CHANNEL: {
          sendResponse({ ok: true, channelKey: await resolveVideoChannel(msg.videoId) });
          break;
        }
        case MSG.GET_COUNTS: {
          const state = await loadAll();
          // Videos only: a playlist blocked by its id is in the same map.
          const videos = Object.keys(state.videos).filter((id) => !PLAYLIST_ID_RE.test(id)).length;
          sendResponse({ ok: true, channels: Object.keys(state.channels).length, videos, playlists: Object.keys(state.videos).length - videos });
          break;
        }
        case MSG.EMBED_BLOCKED: {
          sendResponse({ ok: true, blocked: await embedBlocked(msg.videoId) });
          break;
        }
        case MSG.REBROADCAST_BLOCKLIST: {
          await broadcastUpdate(await loadAll());
          sendResponse({ ok: true });
          break;
        }
        case MSG.GET_RECENT_UNBLOCKS: {
          sendResponse({ ok: true, log: await getRecentUnblocks() });
          break;
        }
        case MSG.RESTORE_UNBLOCK: {
          const state = await restoreRecentUnblock(msg.ts != null ? { ts: msg.ts } : { index: msg.index });
          await broadcastUpdate(state);
          sendResponse(state.error ? { ok: false, error: state.error } : { ok: true });
          break;
        }
        case MSG.CLEAR_RECENT_UNBLOCKS: {
          await updateLog(() => chrome.storage.local.set({ [RECENT_UNBLOCK_KEY]: [] }));
          sendResponse({ ok: true });
          break;
        }
        case MSG.GET_SYNC_STATUS: {
          sendResponse(await self.XrnTube.serverSync.status());
          break;
        }
        case MSG.SET_SYNC_CONFIG: {
          // msg.conn: { url, user, password } to connect, or null to disconnect.
          sendResponse(await self.XrnTube.serverSync.configure(msg.conn || null));
          break;
        }
        case MSG.SYNC_NOW: {
          sendResponse(await self.XrnTube.serverSync.syncNow());
          break;
        }
        case MSG.SYNC_HISTORY: {
          sendResponse(await self.XrnTube.serverSync.history());
          break;
        }
        case MSG.SYNC_HISTORY_GET: {
          sendResponse(await self.XrnTube.serverSync.historyItem(msg.name));
          break;
        }
        case MSG.CHECK_FOR_UPDATE: {
          sendResponse(await checkForUpdate());
          break;
        }
        default:
          break;
      }
    } catch (err) {
      try {
        sendResponse({ ok: false, error: String((err && err.message) || err) });
      } catch {}
    }
  })();
  return true; // keep the message channel open for the async response
});

// Rebuild DNR rules on browser/extension startup since dynamic rules don't
// automatically re-derive themselves from storage.
// Both also move an entry stored under a cut-off handle (repairCutHandles()):
// on the update that brings the fix, and on each start for one that arrived
// since from a device still on an older version.
chrome.runtime.onStartup.addListener(async () => {
  if (await repairCutHandles().catch(() => false)) self.XrnTube.serverSync.onLocalChange();
  await rebuildDnrRules();
  self.XrnTube.serverSync.onPoll();
  checkForUpdate();
  endSnoozes().catch(() => {});
});
chrome.runtime.onInstalled.addListener(async () => {
  if (await repairCutHandles().catch(() => false)) self.XrnTube.serverSync.onLocalChange();
  await rebuildDnrRules();
  setUpContextMenus();
  endSnoozes().catch(() => {});
});

// ---------- right-click to block ----------
// The `contextMenus` permission had been declared for years without a single
// call behind it. This is what it was for: block straight from a link (or the
// page you're on) without opening the popup.
//
// Menu items can't inspect what you right-clicked before they're shown, so
// both items always appear on youtube.com and the click handler works out what
// the URL actually is. A click that resolves to nothing reports back rather
// than failing silently — feedback goes through the content script's toast, so
// this needs no `notifications` permission.
const CTX_BLOCK_CHANNEL = "bt-block-channel";
const CTX_BLOCK_VIDEO = "bt-block-video";

function setUpContextMenus() {
  if (!chrome.contextMenus) return;
  // Every call gets a callback that reads lastError: one left unread is an
  // "Unchecked runtime.lastError" in the Errors list (creating over an id that
  // exists, or a phone browser with no context menu to add to).
  const settle = () => void chrome.runtime.lastError;
  try {
    chrome.contextMenus.removeAll(() => {
      settle();
      const common = { contexts: ["link", "page", "video"], documentUrlPatterns: ["*://*.youtube.com/*"] };
      chrome.contextMenus.create({ id: CTX_BLOCK_CHANNEL, title: "xrntube: block this channel", ...common }, settle);
      chrome.contextMenus.create({ id: CTX_BLOCK_VIDEO, title: "xrntube: block this video", ...common }, settle);
    });
  } catch {}
}

// Same URL shapes the nav guard covers (see content.js) — a link can be any of
// them, and /c/ and /user/ name neither identity so they can't be keyed.
const CTX_VIDEO_RE = /(?:[?&]v=|\/(?:shorts|live|embed|v)\/)([\w-]{11})/;
// (`%`: a handle with letters outside ASCII, which a link's URL has encoded.)
const CTX_CHANNEL_RE = /youtube\.com\/(channel\/UC[\w-]{22}|@[\w.%-]+)/;

function ctxTargetFrom(info) {
  const url = info.linkUrl || info.srcUrl || info.pageUrl || "";
  const v = url.match(CTX_VIDEO_RE);
  const c = url.match(CTX_CHANNEL_RE);
  const key = c ? (c[1].startsWith("channel/") ? c[1].slice("channel/".length) : c[1]) : null;
  return { url, videoId: v ? v[1] : null, channelKey: key };
}

async function toast(tabId, text) {
  if (tabId == null) return;
  try {
    await chrome.tabs.sendMessage(tabId, { type: MSG.SHOW_TOAST, text });
  } catch {
    // no content script in that tab (not a YouTube page, or not loaded yet)
  }
}

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener(async (info, tab) => {
    const tabId = tab && tab.id;
    const { videoId, channelKey } = ctxTargetFrom(info);

    if (info.menuItemId === CTX_BLOCK_VIDEO) {
      if (!videoId) return toast(tabId, "xrntube: no video in that link.");
      const state = await addEntry("video", videoId, "");
      await broadcastUpdate(state);
      return toast(tabId, "Video blocked.");
    }

    if (info.menuItemId !== CTX_BLOCK_CHANNEL) return;
    // A channel link names the channel outright. A video link doesn't, so fall
    // back to the same oEmbed lookup the /embed/ guard uses.
    let key = channelKey;
    if (!key && videoId) key = await resolveVideoChannel(videoId);
    if (!key) return toast(tabId, "xrntube: couldn't work out which channel that is.");
    const state = await addEntry("channel", key, "", { mode: CHANNEL_MODE.FULL, whitelist: {} });
    await broadcastUpdate(state);
    // Fills in the real name and the other identity format, as a popup block does.
    enrichChannelIdentity(key);
    toast(tabId, `Blocked ${key}.`);
  });
}

// ---------- sync through your own server (background/server-sync.js) ----------
// server-sync.js never touches blocklist storage itself — it goes through this
// host object. applyMerge() is the merge's write path: `merge(store)` is
// handed { channels, videos, tombstones } as they are at that moment, inside
// the queue every block and unblock goes through, and returns what replaces
// them (or null: no change). The merge used to be worked out from the list as
// it was before the download and written back whole after it, so a block made
// meanwhile vanished and an unblock came undone. Then it broadcasts with
// fromSync so the write doesn't loop back into a push. Resolves to whether it
// wrote.
const syncHost = {
  read: readStore,
  now: syncedNow,
  setClockOffset: (ms) => {
    if (Number.isFinite(ms)) clockOffset = ms;
  },
  applyMerge: async (merge) => {
    const state = await updateStore((s) => {
      const next = merge({ channels: s.channels, videos: s.videos, tombstones: s.tombstones });
      if (!next) return false;
      Object.assign(s, { channels: next.channels, videos: next.videos, tombstones: next.tombstones });
    });
    if (state.result === false) return false;
    await broadcastUpdate(state, { fromSync: true });
    return true;
  }
};

self.XrnTube.serverSync.init(syncHost);

// Periodic pull. The listener is registered at top level and synchronously
// (MV3-safe); the debounced push in server-sync.js can be lost if the worker
// sleeps, and this is its backstop. The alarm is created only when missing
// (or set to another period): creating it again restarts its period, and the
// worker wakes for every page load.
async function pollEvery(minutes) {
  const a = await chrome.alarms.get(SYNC.POLL_ALARM);
  if (!a || (minutes && a.periodInMinutes !== minutes)) {
    chrome.alarms.create(SYNC.POLL_ALARM, { periodInMinutes: minutes || SYNC.POLL_PERIOD_MIN });
  }
}
pollEvery();
// With no YouTube tab open nothing here uses a newer list, yet every three
// minutes, day and night, the worker woke, read and hashed the whole list and
// asked the server whether it had changed. So the polls then come twice an
// hour, until a YouTube page opens or something is changed on this device;
// one that failed is still tried again at the usual pace.
async function pollAlarm() {
  const failed = await self.XrnTube.serverSync.onPoll();
  const open = (await youtubeTabs()).length > 0;
  await pollEvery(open || failed ? SYNC.POLL_PERIOD_MIN : SYNC.IDLE_PERIOD_MIN);
}
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SYNC.POLL_ALARM) pollAlarm();
  if (alarm.name === SWEEP_ALARM) kickSweep();
  if (alarm.name === UPDATE_ALARM) checkForUpdate();
  if (alarm.name === SNOOZE_ALARM) endSnoozes().catch(() => {});
});

// ---------- updating itself ----------
// Nobody downloads a new version by hand. Installed from the signed .crx
// (`npm run release`; the phone), the manifest carries an update_url on the
// sync server and the browser fetches new versions from there on its own —
// every few hours, or now through requestUpdateCheck(). Loaded unpacked (the
// laptop, from the working copy) there is no update URL, but the browser
// serves an unpacked extension's files straight from its folder, so a
// manifest there naming another version means the folder has moved on.
// Either way the new version applies at once, not at the next browser start.
// Open YouTube tabs keep the old content script until they're reloaded, and
// it says so when a block can't reach this worker.
const UPDATE_ALARM = "bt-update-check";
// The version this worker's code was installed at. Unpacked, that isn't
// getManifest()'s: the browser keeps the worker code it registered when the
// extension loaded and runs it again after a restart, while the manifest it
// loads is the folder's. So after a release made with the browser closed, the
// manifest names the new version and the old code goes on running.
const WORKER_VERSION_KEY = "bt_worker_version";
chrome.runtime.onUpdateAvailable.addListener(() => chrome.runtime.reload());
// Fires once per install of this code, which the browser has just read from
// the folder, so the manifest loaded now is this code's version.
self.addEventListener("install", (e) => {
  e.waitUntil(chrome.storage.local.set({ [WORKER_VERSION_KEY]: chrome.runtime.getManifest().version }));
});

async function checkForUpdate() {
  const running = chrome.runtime.getManifest();
  const { installType } = await chrome.management.getSelf();
  if (installType === "development") {
    const code = (await chrome.storage.local.get(WORKER_VERSION_KEY))[WORKER_VERSION_KEY] || running.version;
    let onDisk = code;
    try {
      const res = await fetch(chrome.runtime.getURL("manifest.json"), { cache: "no-store" });
      onDisk = (await res.json()).version;
    } catch {} // mid-edit; the next check reads it again
    if (onDisk === code) return { status: "no_update", version: code, installType };
    setTimeout(() => chrome.runtime.reload(), 250); // the reply reaches the caller first
    return { status: "reloading", version: onDisk, installType };
  }
  // Zen and Firefox: an .xpi from `npm run release` names updates.json in
  // gecko.update_url, and the browser takes new versions from it on its own
  // schedule. There is no call that asks it to look now, so a newer version
  // there is only reported: about:addons → Check for Updates installs it.
  const geckoUrl = running.browser_specific_settings && running.browser_specific_settings.gecko && running.browser_specific_settings.gecko.update_url;
  if (!running.update_url && geckoUrl) {
    let offered;
    try {
      const res = await fetch(geckoUrl, { cache: "no-store", credentials: "omit" });
      if (res.ok) offered = geckoOfferedVersion(await res.json(), chrome.runtime.id);
    } catch {}
    if (offered === undefined) return { status: "unreachable", version: running.version, installType };
    if (!versionNewer(offered, running.version)) return { status: "no_update", version: running.version, installType };
    return { status: "update_waiting", version: offered, installType };
  }
  if (!running.update_url) return { status: "no_update_url", version: running.version, installType };
  // Ask the server first, and the browser only when there's something to
  // take. The browser backs requestUpdateCheck() off after every check it
  // makes, doubling the wait each time, so an hourly call that found nothing
  // soon had it answering "throttled" — the user's own Check now included,
  // right after a release, which is the one time it matters. updates.xml is
  // public and sent with CORS, so reading it needs no host permission.
  let offered;
  try {
    const res = await fetch(running.update_url, { cache: "no-store", credentials: "omit" });
    if (res.ok) offered = offeredVersion(await res.text(), chrome.runtime.id);
  } catch {}
  // Unreachable (offline, or the server down): a browser check would fail the
  // same way and only push its backoff further. The browser's own periodic
  // check still runs regardless.
  if (offered === undefined) return { status: "unreachable", version: running.version, installType };
  if (!versionNewer(offered, running.version)) return { status: "no_update", version: running.version, installType };
  // "update_available" (onUpdateAvailable follows once it's downloaded),
  // "no_update", or "throttled" when asked too often. Firefox has no
  // requestUpdateCheck: it reads gecko.update_url on its own schedule.
  if (typeof chrome.runtime.requestUpdateCheck !== "function") {
    return { status: "unsupported", version: running.version, installType };
  }
  const res = await chrome.runtime.requestUpdateCheck();
  return { status: res.status, version: res.version || offered, installType };
}

// The version updates.xml (scripts/crx.mjs's updateManifest) offers this
// extension, or "" when it lists none for it. A service worker has no
// DOMParser; the file is ours and one line per element.
function offeredVersion(xml, id) {
  for (const app of String(xml).split(/<app\b/).slice(1)) {
    if (!new RegExp(`^[^>]*\\bappid=["']${id}["']`).test(app)) continue;
    const m = /<updatecheck\b[^>]*\bversion=["']([\d.]+)["']/.exec(app);
    return m ? m[1] : "";
  }
  return "";
}

// The newest version updates.json (scripts/crx.mjs's geckoUpdateManifest)
// offers the add-on `id`, or "" when it lists none for it.
function geckoOfferedVersion(doc, id) {
  const addon = doc && doc.addons && doc.addons[id];
  const list = (addon && Array.isArray(addon.updates) ? addon.updates : []).map((u) => String((u && u.version) || "")).filter((v) => /^[\d.]+$/.test(v));
  return list.reduce((a, b) => (versionNewer(b, a) ? b : a), "");
}

// "2.1.10" is newer than "2.1.9": compared numerically, part by part.
function versionNewer(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0;
  }
  return false;
}

// Created only when missing: creating an alarm again restarts its period, and
// this worker starts far more often than once an hour.
chrome.alarms.get(UPDATE_ALARM).then((a) => {
  if (!a) chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 60 });
});
// Reading one local file is cheap enough for every start of the worker, so
// the laptop picks up a new version the next time anything wakes it. Not on
// the start that installs this code (no active worker yet): that code is the
// folder's, and its version isn't stored until the install event, after this.
// Firefox runs this as an event page: no service worker registration, no
// cached worker code, so every start is "this code" and the check is safe.
if (!self.registration || self.registration.active) {
  chrome.management.getSelf().then((s) => {
    if (s.installType === "development") checkForUpdate();
  });
}
// Whatever woke the worker, an unfinished sweep carries on.
loadSweep().then((s) => {
  if (s.queue.length) kickSweep();
});

// The homepage/Shorts network redirects are toggle-gated in rebuildDnrRules,
// so a settings change has to rebuild the DNR rule set. (content.js watches
// bt_settings itself for its own behaviours.)
//
// Settings (chrome.storage.sync), keywords and the never-block list
// (chrome.storage.local) are written straight to storage by whichever page
// edits them, never through broadcastUpdate(), so this is where the server
// sync hears about them, and where the open tabs do of the two lists. A change
// the sync cycle itself wrote lands here too; the cycle it schedules finds
// nothing to push.
chrome.storage.onChanged.addListener(async (changes, area) => {
  const settings = area === "sync" && changes[SETTINGS_KEY];
  const lists = area === "local" && (changes[KEYWORDS_KEY] || changes[ALLOWLIST_KEY]);
  if (settings || lists) {
    self.XrnTube.serverSync.onLocalChange();
    pollEvery(SYNC.POLL_PERIOD_MIN);
  }
  if (lists) {
    await tellTabs(async () => {
      const r = await chrome.storage.local.get([KEYWORDS_KEY, ALLOWLIST_KEY]);
      return { type: MSG.LISTS_UPDATED, keywords: r[KEYWORDS_KEY] || null, allowlist: (r[ALLOWLIST_KEY] && r[ALLOWLIST_KEY].list) || {} };
    });
  }
  if (settings) {
    await rebuildDnrRules();
  }
});
