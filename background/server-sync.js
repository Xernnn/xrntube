// ---------------------------------------------------------------------------
// Blocklist sync through your own server (server/xrntube-sync.py).
//
// chrome.storage.sync only bridges browsers signed into the same Google
// account, and a phone browser such as Quetta has no account sync at all. So
// every device that should share one blocklist points at a small server you
// run — the user's home server, published over HTTPS — with a user name and
// password typed into the options page once per device.
//
// Wire format — one JSON document per user on the server:
//   { v: 1,
//     channels:   { <key>: { name, ts, updated_at, mode, whitelist, … } },
//     videos:     { <id>:  { title, ts, updated_at } },
//     tombstones: { "channel:<key>" | "video:<id>": <deletedAtMs> },
//     keywords:   { list: [{ p, re }], ts, durMinSec, durMaxSec, commentLimit,
//                   subsMaxAgeDays, subsHideWatched, subsHideUpcoming },
//     allowlist:  { list: { <key>: { note, ts } }, ts },
//     settings:   { <leaf>: bool } }   — the "What gets hidden" switches
//
// Channels and videos merge last-write-wins per entry on `updated_at`, with
// tombstones so an unblock on one device is not silently resurrected by a
// stale copy on another. Timestamps come from the server's `Date` header (fed
// back to background.js via host.setClockOffset) rather than the device clock,
// so skew between devices can't decide a merge — which needs the server to
// expose Date to these CORS requests (Access-Control-Expose-Headers), and is
// taken only when it moves the offset past SYNC.CLOCK_SLACK_MS (see request()).
// Tombstones past STORAGE.TOMBSTONE_TTL_MS are dropped on each cycle.
//
// Keywords, the never-block list and settings have no tombstones; they merge
// three ways against STORAGE.SYNC_BASE_KEY (see mergeItems). Item by item, so
// a keyword added on the phone and another added on the laptop between two
// syncs both survive — the whole-record last-write-wins this replaced kept
// only one of them.
//
// A push carries the version it read (If-Match): when another device wrote in
// between, the server answers 412 and the cycle simply runs again on the
// newer copy.
//
// There is no realtime channel: a change propagates on the next poll
// (SYNC.POLL_PERIOD_MIN) or the next debounced push after a local edit. The
// poll alarm also backstops the debounce timer, which a suspended service
// worker can otherwise drop.
//
// Most polls find nothing new on either side, and the document is the whole
// list (~1MB, a few hundred KB gzipped). So a device that still holds exactly
// what it last agreed with the server (`agreedFp`) pulls with ?since=<that
// version>, and the server answers 304 with no body unless it has moved on —
// in which case nothing could merge, apply or push, and the cycle ends there.
// The whole document is still pulled every SYNC.FULL_PULL_MS. And one wake is
// one pull: a poll that finds a cycle running, or one just finished (the worker
// woken by that alarm has already pulled from init), adds nothing.
//
// This module never touches blocklist storage directly — background.js passes
// it a `host` with the few operations it needs, and calls serverSync.init(host).
// ---------------------------------------------------------------------------
(() => {
  const {
    STORAGE,
    SYNC,
    KEYWORDS_KEY,
    ALLOWLIST_KEY,
    SETTINGS_KEY,
    DEFAULT_SETTINGS,
    LEGACY_SETTING_MAP,
    resolveSettings,
    oversizeSyncItems,
    safeSyncAddress,
    isDeviceLogin
  } = self.XrnTube;

  let host = null;

  // In-memory mirror of the chrome.storage.local `bt_sync` record.
  let cfg = null;

  let ready = null; // init()'s loadCfg(), which a poll arriving first waits for
  let pushTimer = null;
  let running = false; // exactly one cycle at a time
  let rerunQueued = false; // a trigger arrived mid-cycle → run once more after
  let cycleDone = Promise.resolve(); // settles when the running cycle ends

  // A running cycle owns cfg, so it isn't read back from storage under it: the
  // options page asking for the status between a push and the end of the
  // round replaced the version just pushed with the stored one, and the next
  // poll downloaded the whole list instead of getting a 304.
  async function loadCfg() {
    if (running && cfg) return cfg;
    const res = await chrome.storage.local.get(STORAGE.SYNC_KEY);
    cfg = Object.assign(
      {
        url: null, // e.g. https://myserver.example/xrntube
        user: null,
        password: null,
        token: null, // a device login (xrndev_…), kept instead of the password
        refused: null, // { code, until } after a 401, 403 or 429: no timer calls the server (heldBack)
        lastVersion: null, // the server's ETag for what we last read or wrote
        agreedFp: null, // fingerprint() of what this device and lastVersion both hold
        lastFullPullAt: 0, // the last pull that fetched the whole document
        lastPulledAt: 0,
        lastPushedAt: 0,
        lastError: null,
        clockOffset: 0
      },
      res[STORAGE.SYNC_KEY] || {}
    );
    return cfg;
  }

  async function persistCfg() {
    await chrome.storage.local.set({ [STORAGE.SYNC_KEY]: cfg });
  }

  // ---- the server --------------------------------------------------------
  const enabled = () => !!(cfg && cfg.url && cfg.user);

  // See safeSyncAddress() in shared/constants.js.
  const UNSAFE_ADDRESS = "the server's address must start with https:// (plain http:// only for localhost): over plain http the password would cross the network readable";

  function authHeader() {
    if (cfg.token) return "Bearer " + cfg.token;
    // btoa() takes Latin-1 only; encode first so any password works.
    const bytes = new TextEncoder().encode(`${cfg.user}:${cfg.password || ""}`);
    return "Basic " + btoa(String.fromCharCode(...bytes));
  }

  // A login the server turned down isn't tried again by a timer (the poll
  // alarm, a worker's wake, the push after an edit): every try is one more
  // wrong login against the address, and ten lock it out, behind Funnel the
  // whole household's. After a 401, or a 403 to a device login (it doesn't
  // reach this service), it waits for the person: Sync now, or Reconnect.
  // After a 429 it waits for the lockout to pass.
  const refusalOf = (err) => {
    const code = err && err.status;
    return code === 401 || code === 403 || code === 429 ? { code, until: Date.now() + SYNC.LOCKOUT_MS } : null;
  };
  const heldBack = () => !!(cfg && cfg.refused) && (cfg.refused.code !== 429 || Date.now() < cfg.refused.until);

  async function request(method, body, ifMatch, path = "/state") {
    // configure() refuses such an address; this covers one saved before it did.
    if (!safeSyncAddress(cfg.url)) throw new Error(UNSAFE_ADDRESS + ". Reconnect with the https address");
    const headers = { Authorization: authHeader() };
    if (ifMatch) headers["If-Match"] = ifMatch;
    let payload;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
      // A few thousand channels is ~1MB of JSON; gzip it when the browser can.
      if (typeof CompressionStream === "function") {
        payload = await new Response(new Blob([payload]).stream().pipeThrough(new CompressionStream("gzip"))).blob();
        headers["Content-Encoding"] = "gzip";
      }
    }
    const sent = Date.now();
    // The default cache mode, not "no-store": the server answers every request
    // Cache-Control: no-store, so nothing is ever kept or reused, and with
    // "no-store" the browser also skipped its cache of CORS preflights, so
    // every request was an OPTIONS and then the request, two round trips.
    const r = await fetch(cfg.url.replace(/\/+$/, "") + path, { method, headers, body: payload });

    // Trust the server's clock over the device's for merge timestamps. Date is
    // in whole seconds, so it's read as the middle of its second at the middle
    // of the round trip, and taken only when that moves the offset by more
    // than SYNC.CLOCK_SLACK_MS: read afresh on every request, the offset
    // wobbled by up to a second, and a stamp could come out earlier than one
    // this device had just made — an unblock losing to the block it undid.
    // Kept in memory here; persisted with the rest of cfg at the end of the
    // cycle.
    const date = Date.parse(r.headers.get("date") || "");
    if (Number.isFinite(date)) {
      const offset = Math.round(date + 500 - (sent + Date.now()) / 2);
      if (Math.abs(offset - (cfg.clockOffset || 0)) > SYNC.CLOCK_SLACK_MS) {
        cfg.clockOffset = offset;
        if (host) host.setClockOffset(offset);
      }
    }
    if (!r.ok && r.status !== 304) {
      const err = new Error(
        r.status === 401
          ? "Sign in again"
          : r.status === 403 && cfg.token
            ? "Device login doesn't reach xrntube"
            : `server answered ${r.status} ${r.statusText}`
      );
      err.status = r.status;
      throw err;
    }
    return r;
  }

  // `since`: the version this device last agreed with the server. A server
  // still at that version answers 304, and this returns { notModified }; one
  // older than ?since= ignores the query and sends the document as always.
  async function fetchRemote(since) {
    const path = since ? `/state?since=${versionNo(since)}` : "/state";
    const r = await request("GET", undefined, null, path);
    if (r.status === 304) return { notModified: true, version: since };
    // The server always sends a document ("{}" for a new user). A reply that
    // can't be read (the connection dropped mid-download) or doesn't parse
    // fails the round, and the next poll tries again. Reading it as empty kept
    // the real ETag, so the merge took every keyword and never-block entry for
    // deleted over there and pushed that, with a valid If-Match, to every device.
    let parsed;
    try {
      const text = await r.text();
      parsed = text.trim() ? JSON.parse(text) : {};
    } catch {
      parsed = null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("the server's reply was cut off or damaged; nothing was changed, and the next sync tries again");
    }
    const data = {
      v: SYNC.SCHEMA_VERSION,
      channels: parsed.channels || {},
      videos: parsed.videos || {},
      tombstones: parsed.tombstones || {},
      // null = the document doesn't carry this record at all (a fresh
      // server, or one last written by an older version). The three-way
      // merge must not read that as "every item in it was deleted".
      keywords: parsed.keywords && Array.isArray(parsed.keywords.list) ? parsed.keywords : null,
      allowlist:
        parsed.allowlist && parsed.allowlist.list && typeof parsed.allowlist.list === "object"
          ? parsed.allowlist
          : null,
      settings: parsed.settings && typeof parsed.settings === "object" ? parsed.settings : null
    };
    return { data, version: r.headers.get("etag") };
  }

  async function pushRemote(snapshot, version) {
    const r = await request("PUT", snapshot, version || "*");
    cfg.lastVersion = r.headers.get("etag") || cfg.lastVersion;
    cfg.lastPushedAt = host.now();
  }

  // ---- merge -----------------------------------------------------------
  function emptySnapshot() {
    return {
      v: SYNC.SCHEMA_VERSION,
      channels: {},
      videos: {},
      tombstones: {},
      keywords: { list: [], ts: 0 },
      allowlist: { list: {}, ts: 0 },
      settings: null
    };
  }

  // The keyword bounds that travel with the list. `commentLimit` is optional:
  // a record saved before it existed has none, which the options page reads as
  // the default (not as "no cap"), so it is carried only when present.
  // The Subscriptions feed's rules (`subsMaxAgeDays`, `subsHideWatched`,
  // `subsHideUpcoming`) are carried only when present for a different reason:
  // a device older than a field drops it from what it pushes, and mergeValue()
  // keeps this device's value only when the server's copy has none at all — a
  // 0 or false filled in here would be a value, and whichever side changed it
  // last would win, erasing the rule everywhere.
  const KW_FIELDS = ["durMinSec", "durMaxSec", "commentLimit", "subsMaxAgeDays", "subsHideWatched", "subsHideUpcoming"];
  function readKeywords(k) {
    if (!k || !Array.isArray(k.list)) return { list: [], ts: 0, durMinSec: 0, durMaxSec: 0 };
    const out = { list: k.list, ts: Number(k.ts) || 0, durMinSec: Number(k.durMinSec) || 0, durMaxSec: Number(k.durMaxSec) || 0 };
    if (k.commentLimit !== undefined) out.commentLimit = Math.max(0, Number(k.commentLimit) || 0);
    if (k.subsMaxAgeDays !== undefined) out.subsMaxAgeDays = Math.max(0, Math.floor(Number(k.subsMaxAgeDays) || 0));
    if (k.subsHideWatched !== undefined) out.subsHideWatched = !!k.subsHideWatched;
    if (k.subsHideUpcoming !== undefined) out.subsHideUpcoming = !!k.subsHideUpcoming;
    return out;
  }
  const kwId = (k) => (k.re ? "re:" : "") + k.p;
  function kwFingerprint(kw) {
    const k = kw || {};
    const subs = Number(k.subsMaxAgeDays) || 0;
    return stableStringify({
      list: k.list || [],
      durMinSec: k.durMinSec || 0,
      durMaxSec: k.durMaxSec || 0,
      commentLimit: k.commentLimit === undefined ? null : k.commentLimit,
      // Only while it's on: off and absent are the same limit, and a record
      // without one then fingerprints exactly as it did before it existed
      // (no device reads that as a change and pushes, or pulls in full).
      ...(subs > 0 ? { subsMaxAgeDays: subs } : {}),
      ...(k.subsHideWatched ? { subsHideWatched: true } : {}),
      ...(k.subsHideUpcoming ? { subsHideUpcoming: true } : {})
    });
  }

  function readAllowlist(a) {
    return a && a.list && typeof a.list === "object" ? { list: a.list, ts: Number(a.ts) || 0 } : { list: {}, ts: 0 };
  }
  function allowFingerprint(al) {
    return stableStringify((al && al.list) || {});
  }

  // The keywords and the never-block list are in chrome.storage.local, the
  // settings in chrome.storage.sync (see KEYWORDS_KEY in shared/constants.js).
  async function readLocalRecords() {
    const [lists, synced] = await Promise.all([
      chrome.storage.local.get([KEYWORDS_KEY, ALLOWLIST_KEY]),
      chrome.storage.sync.get(SETTINGS_KEY)
    ]);
    const r = { ...lists, ...synced };
    return {
      keywords: readKeywords(r[KEYWORDS_KEY]),
      allowlist: readAllowlist(r[ALLOWLIST_KEY]),
      settings: readSettings(r[SETTINGS_KEY])
    };
  }

  // The switches this version knows, resolved (resolveSettings()), plus any it
  // doesn't — a newer version's — as stored. resolveSettings() alone dropped
  // those, so a device a version behind left a new switch out of its merge,
  // found the server's copy different and pushed it stripped; the newer device
  // put it back on its next round, and the two pushed the whole list at each
  // other every few minutes.
  const unknownSetting = (k) =>
    !Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, k) && !Object.prototype.hasOwnProperty.call(LEGACY_SETTING_MAP, k);
  function readSettings(raw) {
    const out = resolveSettings(raw);
    if (raw && typeof raw === "object") for (const [k, v] of Object.entries(raw)) if (unknownSetting(k)) out[k] = v;
    return out;
  }

  // ---- three-way merge for the small records ---------------------------
  //
  // Keywords, the never-block list and settings carry no tombstones, so on
  // their own two copies can't tell "deleted over there" from "added over
  // here". The base — what this device and the server agreed on at the end of
  // the last sync — tells them apart: an item in the base that is gone from
  // one side was deleted on that side; an item not in the base was added. No
  // base (this device's first sync, or the server was reset) means nothing
  // counts as deleted, and the two sides are unioned.

  async function loadBase() {
    const res = await chrome.storage.local.get(STORAGE.SYNC_BASE_KEY);
    return res[STORAGE.SYNC_BASE_KEY] || null;
  }
  const kwBase = (keywords) => {
    const kw = { items: keywords.list.map(kwId) };
    for (const f of KW_FIELDS) if (keywords[f] !== undefined) kw[f] = keywords[f];
    return kw;
  };
  async function saveBase(merged) {
    await chrome.storage.local.set({
      [STORAGE.SYNC_BASE_KEY]: { kw: kwBase(merged.keywords), allow: Object.keys(merged.allowlist.list), settings: merged.settings }
    });
  }
  // What this device and the server agree on once the merge is stored here
  // and before it is pushed: the server's copy as pulled. A push that then
  // fails (a 412: another device wrote meanwhile) leaves this as the base, so
  // the rerun tells "deleted over there since" from "added here". With the
  // older base kept, an item pulled and stored here, then deleted by the other
  // device before this push landed, read as added here and was pushed back. A
  // record the server's copy doesn't carry keeps the older base's part.
  async function savePulledBase(remote, base) {
    const b = base || {};
    await chrome.storage.local.set({
      [STORAGE.SYNC_BASE_KEY]: {
        kw: remote.keywords ? kwBase(readKeywords(remote.keywords)) : b.kw,
        allow: remote.allowlist ? Object.keys(readAllowlist(remote.allowlist).list) : b.allow,
        settings: remote.settings ? readSettings(remote.settings) : b.settings
      }
    });
  }

  // `local` / `remote` are [id, item] pairs; `baseIds` a Set, or null for no
  // base. `pick` chooses between the two copies of an item both sides hold.
  //
  // Order follows the server, with this device's own additions in front (the
  // options page lists newest first). Keeping each device's own order instead
  // never converged: two devices holding the same keywords in a different
  // order each saw "the server differs from mine" and pushed, every cycle.
  function mergeItems(local, remote, baseIds, pick) {
    const l = new Map(local);
    const r = new Map(remote);
    const out = [];
    for (const [id, item] of l) {
      if (!r.has(id) && (!baseIds || !baseIds.has(id))) out.push([id, item]); // added here
      // (in the base and gone over there: deleted there)
    }
    for (const [id, item] of r) {
      if (l.has(id)) out.push([id, pick ? pick(l.get(id), item) : l.get(id)]);
      else if (!baseIds || !baseIds.has(id)) out.push([id, item]); // added there
      // (in the base and gone here: deleted here)
    }
    return out;
  }

  // One value: whichever side changed it since the base, this device if both
  // did. A remote that doesn't carry the value at all has no say.
  function mergeValue(l, r, b) {
    if (r === undefined) return l;
    return stableStringify(l) !== stableStringify(b) ? l : r;
  }

  function mergeKeywords(local, remote, base) {
    if (!remote) return local; // the server has none yet: ours stands
    remote = readKeywords(remote);
    const list = mergeItems(
      local.list.map((k) => [kwId(k), k]),
      remote.list.map((k) => [kwId(k), k]),
      base ? new Set(base.items) : null
    ).map(([, k]) => k);
    const out = { list, ts: Math.max(local.ts || 0, remote.ts || 0) };
    // With no base, the bounds follow the newer record, as they always did.
    const newer = (remote.ts || 0) > (local.ts || 0) ? remote : local;
    for (const f of KW_FIELDS) {
      const v = base ? mergeValue(local[f], remote[f], base[f]) : newer[f] !== undefined ? newer[f] : local[f];
      if (v !== undefined) out[f] = v;
    }
    return out;
  }

  function mergeAllowlist(local, remote, baseKeys) {
    if (!remote) return local;
    remote = readAllowlist(remote);
    const newer = (a, b) => (((b && b.ts) || 0) > ((a && a.ts) || 0) ? b : a);
    const list = mergeItems(Object.entries(local.list), Object.entries(remote.list), baseKeys ? new Set(baseKeys) : null, newer);
    return { list: Object.fromEntries(list), ts: Math.max(local.ts || 0, remote.ts || 0) };
  }

  // Settings are one shared set. On a device's first sync the server's set
  // wins whole — connecting a new device adopts the others' choices rather
  // than imposing its defaults on them; after that, switch by switch. A
  // switch this version doesn't know it can't change either, so the server's
  // value stands whenever there is one, and this device's copy only fills in
  // when the server's set has none (an older device wrote it last).
  function mergeSettings(local, remote, base) {
    if (!remote) return local;
    if (!base) return readSettings(remote);
    const out = {};
    for (const k of Object.keys(local)) out[k] = unknownSetting(k) ? local[k] : mergeValue(local[k], remote[k], base[k]);
    for (const [k, v] of Object.entries(remote)) if (unknownSetting(k)) out[k] = v;
    return out;
  }

  function entryTs(e) {
    return e ? e.updated_at || e.ts || 0 : -1;
  }

  // Two copies of an entry stamped alike: a lookup on each of two devices
  // (applyChannelInfo() stamps one past the entry's own). Both devices have to
  // keep the same one, or each keeps its own and pushes it over the other's on
  // every round. The later lookup wins; past that, a fixed order.
  function pickTie(l, r) {
    const la = Number(l && l.subsAt) || 0;
    const ra = Number(r && r.subsAt) || 0;
    if (la !== ra) return la > ra ? l : r;
    return stableStringify(l) >= stableStringify(r) ? l : r;
  }

  // Merge one kind ("channel" / "video"). For each id, the newest surviving
  // entry across both sides competes with the newest tombstone across both
  // sides; the later timestamp wins, an entry taking a tie (and pickTie()
  // choosing between two entries that tie).
  function mergeKind(kind, localMap, localTombs, remoteMap, remoteTombs, outMap, outTombs) {
    const idsFromTombs = (t) =>
      Object.keys(t)
        .filter((k) => k.startsWith(kind + ":"))
        .map((k) => k.slice(kind.length + 1));

    const ids = new Set([
      ...Object.keys(localMap),
      ...Object.keys(remoteMap),
      ...idsFromTombs(localTombs),
      ...idsFromTombs(remoteTombs)
    ]);

    for (const id of ids) {
      const tombKey = kind + ":" + id;
      const lTs = entryTs(localMap[id]);
      const rTs = entryTs(remoteMap[id]);
      const liveTs = Math.max(lTs, rTs);
      const liveEntry = lTs > rTs ? localMap[id] : rTs > lTs ? remoteMap[id] : pickTie(localMap[id], remoteMap[id]);
      const delTs = Math.max(localTombs[tombKey] || -1, remoteTombs[tombKey] || -1);

      if (liveTs >= 0 && liveTs >= delTs) {
        outMap[id] = liveEntry;
      } else if (delTs >= 0) {
        outTombs[tombKey] = delTs;
      }
    }
  }

  function pruneTombstones(tombs, now) {
    const cutoff = now - STORAGE.TOMBSTONE_TTL_MS;
    for (const k of Object.keys(tombs)) {
      if ((tombs[k] || 0) < cutoff) delete tombs[k];
    }
    return tombs;
  }

  // Order-independent structural stringify, so a no-op write (same entries,
  // different key order after re-chunking) isn't mistaken for a change.
  function stableStringify(x) {
    if (x === null || typeof x !== "object") return JSON.stringify(x);
    if (Array.isArray(x)) return "[" + x.map(stableStringify).join(",") + "]";
    return (
      "{" +
      Object.keys(x)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + stableStringify(x[k]))
        .join(",") +
      "}"
    );
  }
  function sameBlocklistCore(a, b) {
    const norm = (s) =>
      stableStringify({ channels: s.channels || {}, videos: s.videos || {}, tombstones: s.tombstones || {} });
    return norm(a) === norm(b);
  }
  // Full comparison incl. keywords (list + bounds, ignoring ts), the channel
  // allow-list and settings — decides whether a push is needed, so a
  // duration-only, allow-list-only or one-switch edit still pushes.
  function sameBlocklist(a, b) {
    return (
      sameBlocklistCore(a, b) &&
      kwFingerprint(a.keywords) === kwFingerprint(b.keywords) &&
      allowFingerprint(a.allowlist) === allowFingerprint(b.allowlist) &&
      stableStringify(a.settings || null) === stableStringify(b.settings || null)
    );
  }
  // What sameBlocklist() compares, hashed: equal fingerprints are equal under
  // it. Kept in cfg in place of a second copy of the list.
  async function fingerprint(s) {
    const text = [
      stableStringify({ channels: s.channels || {}, videos: s.videos || {}, tombstones: s.tombstones || {} }),
      kwFingerprint(s.keywords),
      allowFingerprint(s.allowlist),
      stableStringify(s.settings || null)
    ].join("\n");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return btoa(String.fromCharCode(...new Uint8Array(digest)));
  }

  // The server's version, as a number ("12" from the ETag `"12"`).
  const versionNo = (etag) => Number(String(etag || "").replace(/\D/g, "")) || 0;

  // ---- one cycle: pull, merge, apply locally, push -------------------
  async function cycle() {
    if (!enabled()) return { ok: false, reason: "not-configured" };
    if (running) {
      rerunQueued = true;
      return { ok: true, deferred: true };
    }
    running = true;
    let done;
    cycleDone = new Promise((resolve) => (done = resolve));
    try {
      const local = await host.read(); // { channels, videos, tombstones: { "kind:id": ts } }
      const rec = await readLocalRecords();
      const localSnapshot = {
        v: SYNC.SCHEMA_VERSION,
        channels: local.channels,
        videos: local.videos,
        tombstones: local.tombstones,
        keywords: rec.keywords,
        allowlist: rec.allowlist,
        settings: rec.settings
      };

      // Unchanged here since the last cycle, and the server still at the
      // version that cycle left it at: there is nothing to merge, apply or
      // push, so don't download the list to find that out (see the top).
      const localFp = await fingerprint(localSnapshot);
      const agreed =
        !!cfg.lastVersion && cfg.agreedFp === localFp && host.now() - (cfg.lastFullPullAt || 0) < SYNC.FULL_PULL_MS;
      const { data: remote, version, notModified } = await fetchRemote(agreed ? cfg.lastVersion : null);
      if (notModified) {
        cfg.lastPulledAt = host.now();
        cfg.lastError = null;
        await persistCfg();
        return { ok: true, changedLocally: false, pushed: false, notModified: true };
      }

      // A server whose version went backwards was reset or restored from a
      // backup: what we agreed with it before says nothing about what it
      // holds now, so this cycle merges as if for the first time.
      let base = await loadBase();
      if (base && cfg.lastVersion && versionNo(version) < versionNo(cfg.lastVersion)) base = null;

      // The download takes a while, and a block, an unblock or a keyword
      // added meanwhile is in storage, not in `local` or `rec`. Merging those
      // and writing the result back dropped the block and undid the unblock.
      // So the merge is worked out again from storage as it is when it's
      // written: the small records read just before they're written, the
      // list inside host.applyMerge(), which no block or unblock can cut into.
      const fresh = await readLocalRecords();
      const merged = emptySnapshot();
      merged.keywords = mergeKeywords(fresh.keywords, remote.keywords, base && base.kw);
      merged.allowlist = mergeAllowlist(fresh.allowlist, remote.allowlist, base && base.allow);
      merged.settings = mergeSettings(fresh.settings, remote.settings, base && base.settings);

      const writes = {};
      if (kwFingerprint(merged.keywords) !== kwFingerprint(fresh.keywords)) writes[KEYWORDS_KEY] = merged.keywords;
      if (allowFingerprint(merged.allowlist) !== allowFingerprint(fresh.allowlist)) writes[ALLOWLIST_KEY] = merged.allowlist;
      const settingsChanged = stableStringify(merged.settings) !== stableStringify(fresh.settings);
      if (settingsChanged) writes[SETTINGS_KEY] = merged.settings;
      if (Object.keys(writes).length) {
        try {
          // The settings first: synced storage is the one with limits, and
          // a refusal there then leaves nothing half written.
          if (settingsChanged) await chrome.storage.sync.set({ [SETTINGS_KEY]: merged.settings });
          const lists = { ...writes };
          delete lists[SETTINGS_KEY];
          if (Object.keys(lists).length) await chrome.storage.local.set(lists);
        } catch (err) {
          // Pushing this merge, or keeping it as the base, would say this
          // device holds what it couldn't save, and the next round would read
          // every item missing here as deleted here — and delete it on every
          // device. So the round ends before anything is changed or sent.
          const over = settingsChanged ? oversizeSyncItems({ [SETTINGS_KEY]: merged.settings }) : [];
          throw new Error(
            over.length
              ? "merged with the server's, the settings won't fit in this browser's synced storage (8 KB an item). Nothing was sent"
              : `this device couldn't save what it merged (${String((err && err.message) || err)}). Nothing was sent, and the next sync tries again`
          );
        }
      }

      const changedLocally = await host.applyMerge((cur) => {
        const out = { channels: {}, videos: {}, tombstones: {} };
        mergeKind("channel", cur.channels, cur.tombstones, remote.channels, remote.tombstones, out.channels, out.tombstones);
        mergeKind("video", cur.videos, cur.tombstones, remote.videos, remote.tombstones, out.videos, out.tombstones);
        pruneTombstones(out.tombstones, host.now());
        Object.assign(merged, out);
        return sameBlocklistCore(cur, out) ? null : out;
      });

      let pushed = false;
      if (!sameBlocklist(remote, merged)) {
        await savePulledBase(remote, base);
        await pushRemote(merged, version);
        pushed = true;
      } else {
        cfg.lastVersion = version || cfg.lastVersion;
      }

      // Both sides now hold `merged`: that is the next cycle's base, and what
      // the next cycle's local state must still match to pull with ?since=.
      await saveBase(merged);
      cfg.agreedFp = await fingerprint(merged);
      cfg.lastFullPullAt = host.now();
      cfg.lastPulledAt = host.now();
      cfg.lastError = null;
      cfg.refused = null;
      cfg.remoteChannels = Object.keys(merged.channels).length;
      cfg.remoteVideos = Object.keys(merged.videos).length;
      await persistCfg();
      return { ok: true, changedLocally: changedLocally || Object.keys(writes).length > 0, pushed };
    } catch (err) {
      if (err && err.status === 412) {
        // Another device wrote between our read and our write: start over on
        // its copy. Nothing was lost — our edits are still in local storage.
        rerunQueued = true;
        return { ok: true, deferred: true };
      }
      cfg.lastError = String((err && err.message) || err);
      cfg.refused = refusalOf(err) || cfg.refused;
      await persistCfg().catch(() => {});
      return { ok: false, reason: "error", error: cfg.lastError, status: err && err.status };
    } finally {
      running = false;
      done();
      if (rerunQueued) {
        rerunQueued = false;
        cycle();
      }
    }
  }

  // ---- public API (consumed by background.js) --------------------------
  self.XrnTube.serverSync = {
    // Called once, at background.js top level (every worker wake). The
    // worker wakes for any message, so on every page load; a round there
    // fingerprinted the whole list and asked the server each time. Like a
    // poll, it runs only when the last pull isn't fresh: a change made here
    // pushes on its own (onLocalChange), and the poll alarm is the backstop
    // for one whose debounce the sleeping worker lost.
    async init(hostImpl) {
      host = hostImpl;
      ready = loadCfg();
      await ready;
      host.setClockOffset(cfg.clockOffset || 0);
      if (enabled() && !heldBack() && host.now() - (cfg.lastPulledAt || 0) >= SYNC.POLL_FRESH_MS) cycle();
    },

    // From broadcastUpdate() after any local write — schedule a debounced push.
    onLocalChange() {
      if (!enabled() || heldBack()) return;
      clearTimeout(pushTimer);
      pushTimer = setTimeout(() => cycle(), SYNC.PUSH_DEBOUNCE_MS);
    },

    // Poll tick — background.js owns the alarm and forwards it here, and
    // onStartup calls it too. The alarm usually wakes a stopped worker, whose
    // init() is already pulling by now (it was ahead in line for `ready`): a
    // poll that queued a rerun behind it fetched the whole list twice a poll.
    // Resolves once that round is over, to whether it failed and the next try
    // shouldn't be far off.
    async onPoll() {
      if (ready) await ready;
      if (running) await cycleDone;
      else if (enabled() && !heldBack() && host.now() - (cfg.lastPulledAt || 0) >= SYNC.POLL_FRESH_MS) await cycle();
      return enabled() && !heldBack() && !!cfg.lastError;
    },

    // options page: connect with { url, user, password } or { url, user,
    // token } (a device login, kept instead of the password), or pass null to
    // disconnect this device.
    async configure(conn) {
      // A round under way against the old connection finishes first: changed
      // under it, it pushed the old server's merge to the new address with the
      // old version as If-Match, and a disconnect left it an error to record.
      while (running) await cycleDone;
      await loadCfg();
      const url = conn && conn.url ? String(conn.url).trim().replace(/\/+$/, "") : null;
      const user = url ? String(conn.user || "").trim() : null;
      const same = !!url && url === cfg.url && user === cfg.user;
      const token = url && conn.token !== undefined ? String(conn.token).trim() : undefined;
      // Refused before anything changes, so the connection already there stands.
      if (url && !safeSyncAddress(url)) return { ok: false, error: UNSAFE_ADDRESS, enabled: enabled() };
      if (token !== undefined && !isDeviceLogin(token)) return { ok: false, error: "Not a device login", enabled: enabled() };
      // An empty password box reuses the saved password only where it was
      // saved: sent to any address typed with the box left empty, it was
      // handed to whoever runs that one. The same goes for a device login.
      if (url && conn.password === undefined && token === undefined && !same) {
        return { ok: false, error: "type the password or device login: the saved one is only sent to the server and user it was saved for", enabled: enabled() };
      }
      clearTimeout(pushTimer);
      // The same server and user — a new password after a run of 401s, say —
      // is the same copy, and what this device agreed with it is still the
      // base (and lastVersion, which tells a reset server by its version going
      // backwards). Dropping it made the next round a first sync, a union,
      // which brought back everything deleted elsewhere since. A different
      // server, or none, has nothing to do with what the old one agreed.
      if (!same) {
        await chrome.storage.local.remove(STORAGE.SYNC_BASE_KEY);
        Object.assign(cfg, { lastVersion: null, agreedFp: null });
      }
      if (!url) {
        Object.assign(cfg, { url: null, user: null, password: null, token: null, refused: null, lastError: null });
        await persistCfg();
        return { ok: true, enabled: false };
      }
      Object.assign(cfg, {
        url,
        user,
        // A device login replaces the password, which is then kept nowhere; a
        // password typed again replaces the device login. Neither given keeps
        // the saved one (the same server and user: above).
        token: token !== undefined ? token : conn.password !== undefined ? null : cfg.token || null,
        password: token !== undefined ? null : conn.password !== undefined ? String(conn.password) : cfg.password || "",
        refused: null,
        lastError: null
      });
      await persistCfg();
      const res = await cycle();
      return { ...res, enabled: true };
    },

    async syncNow() {
      await loadCfg();
      // Asked for by the person: past a refusal (heldBack), which only stops the timers.
      cfg.refused = null;
      return cycle();
    },

    // The server's earlier copies (server/xrntube-sync.py keeps them on every
    // write). Listing and fetching only — a restore goes through the options
    // page's import, which re-adds entries with fresh timestamps; writing an
    // old copy back to the server would lose to every device's newer
    // tombstones on their next sync.
    async history() {
      await loadCfg();
      if (!enabled()) return { ok: false, error: "sync is not set up on this device" };
      try {
        const r = await request("GET", undefined, null, "/history");
        const body = await r.json();
        return { ok: true, items: Array.isArray(body.items) ? body.items : [] };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err), status: err && err.status };
      }
    },

    async historyItem(name) {
      await loadCfg();
      if (!enabled()) return { ok: false, error: "sync is not set up on this device" };
      try {
        const r = await request("GET", undefined, null, "/history/" + encodeURIComponent(String(name)));
        return { ok: true, data: await r.json() };
      } catch (err) {
        return { ok: false, error: String((err && err.message) || err), status: err && err.status };
      }
    },

    async status() {
      await loadCfg();
      return {
        enabled: enabled(),
        url: cfg.url || null,
        user: cfg.user || null,
        login: cfg.token ? "device" : "password",
        lastPulledAt: cfg.lastPulledAt || 0,
        lastPushedAt: cfg.lastPushedAt || 0,
        remoteChannels: cfg.remoteChannels || 0,
        remoteVideos: cfg.remoteVideos || 0,
        lastError: cfg.lastError || null
      };
    }
  };
})();
