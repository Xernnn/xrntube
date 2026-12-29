import { readFileSync } from "fs";
import vm from "vm";

// The worker's side of sync, in node: the real background.js and
// server-sync.js with chrome.* stubbed and the sync server faked, so a test
// can pause a download and act while it is under way.
//   - a block, an unblock and a keyword added while the list downloads all
//     survive the round, and reach the server with it
//   - the keyword and never-block lists live in local storage, past synced
//     storage's 8 KB an item (about 150 never-block channels), and an install
//     that kept them in synced storage has them moved over on the worker's
//     first start
//   - a list the browser won't store fails the round before anything is
//     sent, so the next round doesn't read what's missing here as deleted;
//     a bulk never-block, a delete or a restore that isn't saved says so
//     instead of reporting it done, and an import changes nothing at all
//   - reconnecting to the same server and user (a new password after a 401)
//     keeps the merge base, so deletions made elsewhere stay deleted; another
//     server, or one that was reset, still merges as a first sync
//   - the saved password goes only to the server and user it was saved for,
//     and only over https (plain http just to this machine)
//   - a device login (xrndev_…) is kept instead of the password and sent as
//     Bearer; one that isn't the shape is refused before anything is sent
//   - after a 401, or a 403 to a device login, no timer calls the server
//     again until Sync now or Reconnect; after a 429, not until the lockout
//     has passed
//   - the server's clock is taken over the device's when they differ by more
//     than a little, and doesn't wobble with each reply; and a change is
//     never stamped before what it supersedes, so an unblock or a block made
//     after the clock moved back still wins
//   - with no YouTube tab open the polls come twice an hour, not every three
//     minutes; a tab opening, a change made here or a failed round brings the
//     usual pace back
//   - a switch only a newer version knows rides through this one's merge:
//     not stripped, and no push over it
//   - pointing sync elsewhere, the server's history, deleting and importing
//     are taken from the extension's own pages only, not from a YouTube tab's
//     content script
//   - a sub-count lookup here doesn't outvote an unblock made on another
//     device before it, yet still reaches the other devices; and two devices'
//     lookups of one channel settle on one copy rather than pushing in turn
// The real server and two browsers are serversync-test's; syncread-test has
// the reply that can't be read.

const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);

const ROOT = new URL("..", import.meta.url).pathname;
const SOURCES = ["shared/constants.js", "background/server-sync.js", "background/background.js"].map((f) => [
  f,
  readFileSync(ROOT + f, "utf8")
]);
const ORIGIN = "https://sync.example";
const URL_ = ORIGIN + "/xrntube";

// A chrome.storage area: get in all three shapes, onChanged like the browser's.
// `perItem` refuses a set with an item over that many bytes (the key plus the
// value as JSON), whole, as Chrome's storage.sync does at 8192. A set that
// writes any key in `refused` is refused whole, as a browser out of space
// would. A set that writes a key in `gates` waits for that gate's release
// (once), so a test can act while that write is under way.
function area(name, data, onChanged, perItem = 0, refused = new Set(), gates = new Map()) {
  return {
    data,
    async get(keys) {
      if (keys == null) return structuredClone(data);
      if (typeof keys === "object" && !Array.isArray(keys)) {
        return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in data ? structuredClone(data[k]) : d]));
      }
      return Object.fromEntries([].concat(keys).filter((k) => k in data).map((k) => [k, structuredClone(data[k])]));
    },
    async set(obj) {
      for (const k of Object.keys(obj)) {
        const gate = gates.get(k);
        if (!gate) continue;
        gates.delete(k);
        gate.arrived();
        await gate.wait;
      }
      const enc = new TextEncoder();
      if (perItem && Object.entries(obj).some(([k, v]) => enc.encode(k + JSON.stringify(v)).length > perItem)) {
        throw new Error("QUOTA_BYTES_PER_ITEM quota exceeded");
      }
      if (Object.keys(obj).some((k) => refused.has(k))) throw new Error("QUOTA_BYTES quota exceeded");
      const changes = {};
      for (const [k, v] of Object.entries(obj)) {
        changes[k] = { oldValue: data[k], newValue: structuredClone(v) };
        data[k] = structuredClone(v);
      }
      for (const fn of onChanged) fn(changes, name);
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete data[k];
    }
  };
}

// The sync server: one document, versioned, behind one login. pause() holds
// the next GET /state until release(). With `skew` (ms) set, every reply has a
// Date header that far off this machine's clock, as a real server's would.
function server({ doc = {}, version = 1, user = "me", password = "pw", token = null, elsewhere = null, status = null } = {}) {
  const s = { doc: structuredClone(doc), version, puts: [], gate: null, skew: null, status };
  s.pause = () => {
    let arrived;
    let release;
    const hold = { arrived: new Promise((r) => (arrived = r)) };
    s.gate = { arrived, wait: new Promise((r) => (release = r)) };
    hold.release = () => {
      s.gate = null;
      release();
    };
    return hold;
  };
  s.handle = async (u, init) => {
    const res = await answer(u, init);
    if (s.skew !== null) res.headers.set("date", new Date(Date.now() + s.skew).toUTCString());
    return res;
  };
  const answer = async (u, init) => {
    const method = init.method || "GET";
    const path = u.pathname.replace(/^\/xrntube/, "");
    const headers = init.headers || {};
    if (s.status) return new Response("refused", { status: s.status });
    // `token`: a device login for this service; `elsewhere`: a right one for other services only.
    if (elsewhere && headers.Authorization === `Bearer ${elsewhere}`) {
      return new Response("this device's login doesn't reach xrntube", { status: 403 });
    }
    if (headers.Authorization !== "Basic " + Buffer.from(`${user}:${password}`).toString("base64") &&
        !(token && headers.Authorization === `Bearer ${token}`)) {
      return new Response("login required", { status: 401 });
    }
    const etag = { etag: `"${s.version}"` };
    if (method === "GET" && path === "/state") {
      if (s.gate) {
        const g = s.gate;
        g.arrived();
        await g.wait;
      }
      if (u.searchParams.get("since") === String(s.version)) return new Response(null, { status: 304, headers: etag });
      return new Response(JSON.stringify(s.doc), { status: 200, headers: etag });
    }
    if (method === "PUT" && path === "/state") {
      // Another device writing between this one's pull and its push.
      if (s.beforePut) {
        const write = s.beforePut;
        s.beforePut = null;
        write(s);
      }
      const want = String(headers["If-Match"] || "");
      if (want !== "*" && want.replace(/"/g, "") !== String(s.version)) return new Response("changed", { status: 412, headers: etag });
      let body = init.body;
      if (headers["Content-Encoding"] === "gzip") {
        body = await new Response(body.stream().pipeThrough(new DecompressionStream("gzip"))).text();
      }
      s.doc = JSON.parse(body);
      s.version++;
      s.puts.push(structuredClone(s.doc));
      return new Response('{"ok":true}', { status: 200, headers: { etag: `"${s.version}"` } });
    }
    return new Response("not found", { status: 404 });
  };
  return s;
}

// One device: the worker's scripts in a fresh context. Timers are recorded and
// never fire, so the debounced push after an edit doesn't start rounds of its
// own; each test runs its rounds with SYNC_NOW.
async function boot({ local = {}, sync = {}, servers = {}, alarms = {} } = {}) {
  const onChanged = [];
  const refused = new Set();
  const gates = new Map();
  const stores = {
    local: area("local", structuredClone(local), onChanged, 0, refused, gates),
    sync: area("sync", structuredClone(sync), onChanged, 8192)
  };
  const requests = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    requests.push({ url: u.href, method: init.method || "GET", auth: (init.headers || {}).Authorization || null });
    const s = servers[u.origin];
    if (!s) throw new TypeError("Failed to fetch"); // YouTube and anything else: offline
    return s.handle(u, init);
  };
  let onMessage = null;
  let onAlarm = null;
  const tabs = []; // the open YouTube tabs, as tabs.query() would list them
  const noop = { addListener() {} };
  const chrome = {
    storage: { local: stores.local, sync: stores.sync, onChanged: { addListener: (fn) => onChanged.push(fn) } },
    runtime: {
      id: "xrntube-test",
      onMessage: { addListener: (fn) => (onMessage = fn) },
      onStartup: noop,
      onInstalled: noop,
      onUpdateAvailable: noop,
      getManifest: () => ({ version: "0.0.0" }),
      getURL: (p) => "chrome-extension://xrntube-test/" + p,
      reload() {}
    },
    alarms: {
      created: [],
      create(name, info) {
        this.created.push(name);
        alarms[name] = { name, ...info };
      },
      clear() {},
      get: async (name) => alarms[name] || null,
      onAlarm: { addListener: (fn) => (onAlarm = fn) }
    },
    tabs: { query: async () => tabs.slice(), sendMessage: async () => {} },
    declarativeNetRequest: { getDynamicRules: async () => [], updateDynamicRules: async () => {} },
    management: { getSelf: async () => ({ installType: "normal" }) }
  };
  const timers = new Set();
  const ctx = vm.createContext({
    console: { log: console.log, warn() {}, error: console.error, debug() {} },
    setTimeout: (fn, ms) => {
      const t = { fn, ms };
      timers.add(t);
      return t;
    },
    clearTimeout: (t) => timers.delete(t),
    structuredClone, TextEncoder, TextDecoder, btoa, atob, crypto, URL,
    Response, Headers, ReadableStream, Blob, CompressionStream, fetch, chrome,
    addEventListener() {}
  });
  ctx.self = ctx;
  const clock = (ctx.testClock = { off: 0 }); // ms this device's clock is moved on by
  vm.runInContext("{ const now = Date.now.bind(Date); Date.now = () => now() + testClock.off; }", ctx);
  for (const [name, src] of SOURCES) vm.runInContext(src, ctx, { filename: name });
  // As the browser fills in `sender`: the options page, or a YouTube tab's content script.
  const OPTIONS_PAGE = { id: "xrntube-test", url: "chrome-extension://xrntube-test/options/options.html" };
  const YOUTUBE_TAB = { id: "xrntube-test", url: "https://www.youtube.com/watch?v=ANmTVYkEtLw", tab: { id: 7 }, frameId: 0, origin: "https://www.youtube.com" };
  const send = (msg) => new Promise((resolve) => onMessage(msg, OPTIONS_PAGE, resolve));
  const sendFromTab = (msg) => new Promise((resolve) => onMessage(msg, YOUTUBE_TAB, resolve));
  await send({ type: "GET_SYNC_STATUS" }); // init() has read its (empty) config by now
  // Holds the next local write of `key` until release().
  const hold = (key) => {
    const g = {};
    const arrived = new Promise((r) => (g.arrived = r));
    const wait = new Promise((r) => (g.release = r));
    gates.set(key, { arrived: g.arrived, wait });
    return { arrived, release: g.release };
  };
  const ring = async (name) => {
    onAlarm({ name });
    await ctx.XrnTube.serverSync.onPoll(); // the round it started, if any, is over
    await new Promise((r) => setTimeout(r, 20));
  };
  return { chrome, send, sendFromTab, tabs, ring, alarms, clock, X: ctx.XrnTube, local: stores.local.data, sync: stores.sync.data, requests, refused, hold };
}

// Connected and agreed with the server at version 6 on `base`; set straight
// into storage, as a device that synced before would have it.
const connect = (d, { base = null, sync = {} } = {}) =>
  d.chrome.storage.local.set({
    bt_sync: { url: URL_, user: "me", password: "pw", lastVersion: '"6"', agreedFp: "older", ...sync },
    ...(base ? { bt_sync_base: base } : {})
  });

const entry = (name, at) => ({ name, ts: at, updated_at: at, mode: "full", whitelist: {} });
const kwIds = (k) => ((k && k.list) || []).map((x) => x.p).sort().join(",");

// ---- 1. what happens here while the list downloads stays ----
// The round read the store and the keywords before the download and wrote its
// merge back over them after: a block made meanwhile vanished (after its
// toast), an unblock made meanwhile came back, and so did a keyword.
{
  const OLD = entry("Old", 1000);
  const srv = server({
    version: 7,
    doc: {
      channels: { "@old": OLD, "@remote": entry("Remote", 2000) },
      videos: {},
      tombstones: {},
      keywords: { list: [{ p: "from-remote" }, { p: "kept" }], ts: 2000 },
      allowlist: { list: {}, ts: 0 }
    }
  });
  const d = await boot({
    servers: { [ORIGIN]: srv },
    local: { bt_blocklist: { channels: { "@old": OLD }, videos: {} }, bt_keywords: { list: [{ p: "kept" }], ts: 1000 } }
  });
  await connect(d, { base: { kw: { items: ["kept"] }, allow: [], settings: null } });

  const hold = srv.pause();
  const round = d.send({ type: "SYNC_NOW" });
  await hold.arrived;
  await d.send({ type: "BLOCK_CHANNEL", id: "@during", name: "During" });
  await d.send({ type: "UNBLOCK_CHANNEL", id: "@old" });
  // The options page writes keywords to storage itself.
  await d.chrome.storage.local.set({ bt_keywords: { list: [{ p: "added-meanwhile" }, { p: "kept" }], ts: 3000 } });
  hold.release();
  const res = await round;

  const ch = d.local.bt_blocklist.channels;
  const tombs = d.local.bt_tombstones || {};
  ch["@during"] && !ch["@old"] && ch["@remote"] && tombs["channel:@old"] && !tombs["channel:@during"]
    ? ok("a block and an unblock made while the list downloaded both stand after the round (with the other device's block merged in)")
    : fail("edits during the download: " + JSON.stringify({ res, channels: Object.keys(ch), tombs }));
  kwIds(d.local.bt_keywords) === "added-meanwhile,from-remote,kept"
    ? ok("…and so does a keyword added meanwhile")
    : fail("keyword added during the download: " + kwIds(d.local.bt_keywords));
  const pushed = srv.doc;
  res.ok && pushed.channels["@during"] && !pushed.channels["@old"] && pushed.tombstones["channel:@old"] && kwIds(pushed.keywords) === "added-meanwhile,from-remote,kept"
    ? ok("the round's push carries all three to the server")
    : fail("what the round pushed: " + JSON.stringify({ res, channels: Object.keys(pushed.channels || {}), tombstones: pushed.tombstones, keywords: pushed.keywords }));
  const puts = srv.puts.length;
  const again = await d.send({ type: "SYNC_NOW" });
  again.ok && again.notModified && srv.puts.length === puts
    ? ok("the next round finds both sides agreeing: a 304, and nothing to push")
    : fail("the round after: " + JSON.stringify({ again, puts: srv.puts.length - puts }));
}

// ---- 2. lists past synced storage's 8 KB an item ----
// chrome.storage.sync holds 8 KB an item, and the keyword list and the
// never-block list were one item each: about 150 never-block channels. A
// bulk never-block past that was refused, and a sync round whose merge went
// past it failed on that device every round until entries were removed by
// hand. They live in local storage now.
const uc = (i) => "UC" + String(i).padStart(22, "x");
// As setAllowed() stores them: ~58 bytes each, so 150 are over 8 KB and 100 are not.
const allowOf = (from, n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [uc(from + i), { note: "", ts: 1762790400000 }]));
const size = (a) => Object.keys((a && a.list) || {}).length;
const kwOf = (n) => Array.from({ length: n }, (_, i) => ({ p: "keyword number " + i, re: false }));

// A bulk "Never block" of 200 rows, and 400 keywords in a round's merge.
{
  const d = await boot({ local: { bt_allowlist: { list: allowOf(0, 1), ts: 1000 } } });
  const res = await d.send({ type: "ALLOW_CHANNEL", ids: Array.from({ length: 200 }, (_, i) => uc(1000 + i)) });
  res.ok && size(d.local.bt_allowlist) === 201 && !d.sync.bt_allowlist
    ? ok("a bulk never-block of 200 channels is saved (201 in all, in local storage)")
    : fail("bulk never-block of 200: " + JSON.stringify({ res, local: size(d.local.bt_allowlist), sync: size(d.sync.bt_allowlist) }));
}
// This device agreed 60 never-block entries and 100 keywords with the server;
// another device has since added 90 and 300. The round failed on the old
// layout, every time, and nothing reached this device.
{
  const mine = allowOf(0, 60);
  const srv = server({
    version: 7,
    doc: { channels: {}, videos: {}, tombstones: {}, allowlist: { list: { ...mine, ...allowOf(500, 90) }, ts: 2000 }, keywords: { list: kwOf(400), ts: 2000 } }
  });
  const d = await boot({ servers: { [ORIGIN]: srv }, local: { bt_allowlist: { list: mine, ts: 1000 }, bt_keywords: { list: kwOf(100), ts: 1000 } } });
  await connect(d, { base: { kw: { items: kwOf(100).map((k) => k.p) }, allow: Object.keys(mine), settings: null } });
  srv.doc.settings = d.X.resolveSettings(null); // the same switches as here: nothing else to push
  const first = await d.send({ type: "SYNC_NOW" });
  const second = await d.send({ type: "SYNC_NOW" });
  first.ok && size(d.local.bt_allowlist) === 150 && d.local.bt_keywords.list.length === 400 && second.ok && second.notModified && srv.puts.length === 0
    ? ok("a round whose merge comes to 150 never-block channels and 400 keywords stores both here, and the next round agrees (a 304)")
    : fail("round past 8 KB: " + JSON.stringify({ first, second, allow: size(d.local.bt_allowlist), keywords: (d.local.bt_keywords || {}).list?.length, puts: srv.puts.length }));
}

// What 2.1.10 left: both lists in synced storage. The worker's first start
// moves them over, before anything reads them, and leaves the synced copy
// for a browser on the same account still on the old version.
{
  const kw = { list: [{ p: "moved" }, { p: "m.ved", re: true }], ts: 1500, durMinSec: 60, commentLimit: 20 };
  const al = { list: allowOf(0, 3), ts: 1500 };
  const d = await boot({ sync: { bt_keywords: kw, bt_allowlist: al, bt_settings: { removeRelated: false } } });
  const bl = await d.send({ type: "GET_BLOCKLIST" });
  JSON.stringify(d.local.bt_keywords) === JSON.stringify(kw) && JSON.stringify(d.local.bt_allowlist) === JSON.stringify(al) && Object.keys(bl.allowlist).length === 3 && d.sync.bt_keywords && d.sync.bt_allowlist && d.sync.bt_settings
    ? ok("an install with its keywords and never-block list in synced storage has both moved to local storage on the worker's first start, the synced copies left as they were")
    : fail("migration: " + JSON.stringify({ local: { kw: d.local.bt_keywords, al: size(d.local.bt_allowlist) }, answered: Object.keys(bl.allowlist || {}).length, sync: Object.keys(d.sync) }));

  // A device that already moved keeps what it has: the synced copy is stale.
  const d2 = await boot({ local: { bt_keywords: { list: [], ts: 3000 } }, sync: { bt_keywords: kw, bt_allowlist: al } });
  await d2.send({ type: "GET_BLOCKLIST" });
  d2.local.bt_keywords.list.length === 0 && size(d2.local.bt_allowlist) === 3
    ? ok("…once: a list already in local storage (here, every keyword deleted) isn't brought back from the stale synced copy")
    : fail("migration over a local copy: " + JSON.stringify({ kw: d2.local.bt_keywords, al: size(d2.local.bt_allowlist) }));

  // Synced with the server before the update: the moved lists are what it
  // agreed, so the round after has nothing to send.
  const srv = server({ version: 7, doc: { channels: {}, videos: {}, tombstones: {}, keywords: kw, allowlist: al } });
  const d3 = await boot({ servers: { [ORIGIN]: srv }, sync: { bt_keywords: kw, bt_allowlist: al } });
  await connect(d3, { base: { kw: { items: ["moved", "re:m.ved"], durMinSec: 60, commentLimit: 20 }, allow: Object.keys(al.list), settings: null } });
  srv.doc.settings = d3.X.resolveSettings(null);
  const res = await d3.send({ type: "SYNC_NOW" });
  res.ok && srv.puts.length === 0 && kwIds(d3.local.bt_keywords) === "m.ved,moved"
    ? ok("…and a device that synced before the move pushes nothing after it: its lists read as unchanged, not as deleted")
    : fail("sync after the migration: " + JSON.stringify({ res, puts: srv.puts.map((p) => ({ kw: kwIds(p.keywords), al: size(p.allowlist) })) }));
}

// A write the browser refuses (out of space) is still reported, never
// swallowed: a bulk never-block answered "added" and kept nothing.
{
  const d = await boot({ local: { bt_allowlist: { list: allowOf(0, 1), ts: 1000 } } });
  d.refused.add("bt_allowlist");
  const res = await d.send({ type: "ALLOW_CHANNEL", ids: [uc(1000), uc(1001)] });
  res.ok === false && /didn't save/.test(res.error || "") && size(d.local.bt_allowlist) === 1
    ? ok(`a refused never-block write answers so ("${res.error}"), and the list is as it was`)
    : fail("refused never-block: " + JSON.stringify({ res, size: size(d.local.bt_allowlist) }));
}
// This device agreed 60 never-block entries with the server; another device
// has since added 90, and this device can't store the merge. Pushing it, or
// keeping it as the base, would have the next round read the 90 as deleted
// on this device and delete them everywhere.
{
  const mine = allowOf(0, 60);
  const srv = server({ version: 7, doc: { channels: {}, videos: {}, tombstones: {}, allowlist: { list: { ...mine, ...allowOf(500, 90) }, ts: 2000 } } });
  const d = await boot({ servers: { [ORIGIN]: srv }, local: { bt_allowlist: { list: mine, ts: 1000 } } });
  await connect(d, { base: { kw: { items: [] }, allow: Object.keys(mine), settings: null } });
  d.refused.add("bt_allowlist");
  const first = await d.send({ type: "SYNC_NOW" });
  const second = await d.send({ type: "SYNC_NOW" });
  !first.ok && /couldn't save what it merged/.test(first.error || "") && /Nothing was sent/.test(first.error)
    ? ok(`a round whose merge this device can't store fails, saying so: "${first.error}"`)
    : fail("round with a refused write: " + JSON.stringify(first));
  !second.ok && srv.puts.length === 0 && size(srv.doc.allowlist) === 150 && d.local.bt_sync_base.allow.length === 60 && size(d.local.bt_allowlist) === 60
    ? ok("…pushes nothing and keeps its old base, so the round after it doesn't delete the other device's 90 entries from the server")
    : fail("after two refused rounds: " + JSON.stringify({ second, puts: srv.puts.map((p) => size(p.allowlist)), server: size(srv.doc.allowlist), base: (d.local.bt_sync_base || {}).allow?.length }));
}

// An import the browser won't store changes nothing, all or nothing: it used
// to bring the channels in and then stop at a list that wouldn't save, with
// the file's switches never applied and nothing said.
{
  const d = await boot({ local: { bt_allowlist: { list: allowOf(0, 100), ts: 1000 }, bt_keywords: { list: [{ p: "mine" }], ts: 1000 } }, sync: { bt_settings: { removeRelated: false } } });
  d.refused.add("bt_allowlist");
  const res = await d.send({
    type: "IMPORT_BLOCKLIST",
    channels: { "@imported": { name: "Imported" } },
    videos: {},
    allowlist: allowOf(300, 100),
    keywords: { list: [{ p: "theirs" }], durMinSec: 90 },
    settings: { removeRelated: true, removeShorts: false }
  });
  const ch = (d.local.bt_blocklist || { channels: {} }).channels;
  res.ok === false && /didn't save/.test(res.error || "") && !ch["@imported"] && size(d.local.bt_allowlist) === 100 &&
  kwIds(d.local.bt_keywords) === "mine" && !d.local.bt_keywords.durMinSec && JSON.stringify(d.sync.bt_settings) === '{"removeRelated":false}'
    ? ok(`an import the browser won't store says so ("${res.error}") and changes nothing: no channel, keyword, never-block entry or switch`)
    : fail("refused import: " + JSON.stringify({ res, channels: Object.keys(ch), allow: size(d.local.bt_allowlist), kw: d.local.bt_keywords, settings: d.sync.bt_settings }));

  d.refused.delete("bt_allowlist");
  const res2 = await d.send({
    type: "IMPORT_BLOCKLIST",
    channels: { "@imported": { name: "Imported" } },
    videos: {},
    allowlist: allowOf(300, 100),
    keywords: { list: [{ p: "theirs" }, { p: "mine" }], durMinSec: 90 },
    settings: { removeRelated: true }
  });
  const ch2 = d.local.bt_blocklist.channels;
  res2.ok && res2.keywordsAdded === 1 && res2.allowAdded === 100 && ch2["@imported"] && size(d.local.bt_allowlist) === 200 &&
  kwIds(d.local.bt_keywords) === "mine,theirs" && d.local.bt_keywords.durMinSec === 90 && d.sync.bt_settings.removeRelated === true
    ? ok("…and once it does, the same import brings in all of it: the channel, the new keyword and its length rule, 100 never-block entries, the switches")
    : fail("import after the refusal: " + JSON.stringify({ res2, kw: d.local.bt_keywords, allow: size(d.local.bt_allowlist), settings: d.sync.bt_settings }));
}

// Deleting the keywords while the browser refuses the write: the clear was
// dropped silently, and the undo record and the count still claimed it.
{
  const d = await boot({ local: { bt_keywords: { list: [{ p: "a" }, { p: "b" }], ts: 1000 } } });
  d.refused.add("bt_keywords");
  const res = await d.send({ type: "DELETE_DATA", keywords: true });
  const log = (await d.send({ type: "GET_RECENT_UNBLOCKS" })).log;
  res.ok === false && kwIds(d.local.bt_keywords) === "a,b" && !log.length
    ? ok("deleting the keywords while the browser refuses the write says so, keeps them, and leaves no undo record claiming they went")
    : fail("refused keyword delete: " + JSON.stringify({ res, kw: d.local.bt_keywords, log }));
}

// Restoring a cleared never-block list while the browser refuses the write.
{
  const d = await boot({ local: { bt_allowlist: { list: allowOf(0, 100), ts: 1000 } } });
  const cleared = await d.send({ type: "DELETE_DATA", allowlist: true });
  await d.send({ type: "ALLOW_CHANNEL", ids: Object.keys(allowOf(700, 60)) });
  d.refused.add("bt_allowlist");
  const res = await d.send({ type: "RESTORE_UNBLOCK", ts: cleared.undoTs });
  const kept = (await d.send({ type: "GET_RECENT_UNBLOCKS" })).log.some((r) => r.ts === cleared.undoTs);
  d.refused.delete("bt_allowlist");
  const retry = await d.send({ type: "RESTORE_UNBLOCK", ts: cleared.undoTs });
  res.ok === false && /didn't save/.test(res.error || "") && kept && retry.ok && size(d.local.bt_allowlist) === 160
    ? ok("a restore that isn't saved says so and keeps its undo record, which restores once the browser takes the write")
    : fail("restore with a refused write: " + JSON.stringify({ res, kept, retry, size: size(d.local.bt_allowlist) }));
}

// ---- 2b. a push refused after the merge was stored here ----
// This device pulled the other device's keyword "theirs" and stored it, but
// its push (it had a keyword of its own) got a 412: the other device had
// written again, deleting "theirs". The rerun still held the old base, which
// lacks "theirs", so "theirs" read as added here and was pushed back.
{
  const srv = server({ version: 7, doc: { channels: {}, videos: {}, tombstones: {}, keywords: { list: [{ p: "kept" }, { p: "theirs" }], ts: 2000 }, allowlist: { list: { [uc(1)]: { note: "", ts: 2000 } }, ts: 2000 } } });
  const d = await boot({ servers: { [ORIGIN]: srv }, local: { bt_keywords: { list: [{ p: "mine" }, { p: "kept" }], ts: 1000 } } });
  await connect(d, { base: { kw: { items: ["kept"] }, allow: [], settings: null } });
  srv.doc.settings = d.X.resolveSettings(null);
  srv.beforePut = (s) => {
    s.doc = { ...s.doc, keywords: { list: [{ p: "kept" }], ts: 3000 }, allowlist: { list: {}, ts: 3000 } };
    s.version++;
  };
  await d.send({ type: "SYNC_NOW" });
  for (let i = 0; i < 50 && !srv.puts.length; i++) await new Promise((r) => setTimeout(r, 20));
  kwIds(srv.doc.keywords) === "kept,mine" && size(srv.doc.allowlist) === 0 && kwIds(d.local.bt_keywords) === "kept,mine" && size(d.local.bt_allowlist) === 0
    ? ok("a keyword and a never-block entry pulled, then deleted by the other device before this one's push landed, stay deleted on the rerun; this device's own keyword still goes out")
    : fail("rerun after a 412: " + JSON.stringify({ server: kwIds(srv.doc.keywords), serverAllow: size(srv.doc.allowlist), here: kwIds(d.local.bt_keywords), allowHere: size(d.local.bt_allowlist), puts: srv.puts.length }));
}

const kwRecords = (list) => ({ channels: {}, videos: {}, tombstones: {}, keywords: { list: list.map((p) => ({ p })), ts: 2000 }, allowlist: { list: {}, ts: 0 } });

// ---- 2c. the record a running round works on ----
// The options page asks for the sync status while the round is between its
// push and its end. That read the stored record back over the one the round
// was using, the version just pushed was lost, and the next poll downloaded
// the whole list instead of getting a 304.
{
  const srv = server({ version: 7, doc: kwRecords(["a"]) });
  const d = await boot({ servers: { [ORIGIN]: srv }, local: { bt_keywords: { list: [{ p: "a" }, { p: "new" }], ts: 1000 } } });
  await connect(d, { base: { kw: { items: ["a"] }, allow: [], settings: null } });
  srv.doc.settings = d.X.resolveSettings(null);
  const gate = d.hold("bt_sync_base");
  const round = d.send({ type: "SYNC_NOW" });
  await gate.arrived; // the pulled copy saved as the base, before the push
  gate.release();
  const gate2 = d.hold("bt_sync_base");
  await gate2.arrived; // the merge saved as the base, after the push
  await d.send({ type: "GET_SYNC_STATUS" });
  gate2.release();
  await round;
  const pushedAs = d.local.bt_sync.lastVersion;
  const before = d.requests.length;
  const next = await d.send({ type: "SYNC_NOW" });
  srv.puts.length === 1 && pushedAs === `"${srv.version}"` && next.notModified && d.requests.length === before + 1
    ? ok("the status asked for between a push and the end of its round doesn't undo the version it pushed: the next round is a 304")
    : fail("status during a round: " + JSON.stringify({ puts: srv.puts.length, pushedAs, server: srv.version, next }));
}
// Connecting to another server while a round against the old one is under
// way: the round went on with the new address and pushed the old server's
// merge there, If-Match the old server's version.
{
  const old = server({ version: 7, doc: kwRecords(["from-old"]) });
  const other = server({ version: 7, doc: kwRecords(["from-other"]) });
  const d = await boot({ servers: { [ORIGIN]: old, "https://other.example": other }, local: { bt_keywords: { list: [{ p: "mine" }], ts: 1000 } } });
  await connect(d, { base: { kw: { items: [] }, allow: [], settings: null } });
  const hold = old.pause();
  const round = d.send({ type: "SYNC_NOW" });
  await hold.arrived;
  const switched = d.send({ type: "SET_SYNC_CONFIG", conn: { url: "https://other.example/xrntube", user: "me", password: "pw" } });
  await new Promise((r) => setTimeout(r, 20));
  hold.release();
  await round;
  const res = await switched;
  for (let i = 0; i < 50 && !other.puts.length; i++) await new Promise((r) => setTimeout(r, 20));
  const toOther = other.puts.map((p) => kwIds(p.keywords));
  res.ok && kwIds(old.doc.keywords) === "from-old,mine" && toOther.length === 1 && toOther[0] === "from-old,from-other,mine" && !d.local.bt_sync.lastError
    ? ok("connecting elsewhere waits for the round under way: the old server gets its merge, the new one a first sync of its own")
    : fail("connect during a round: " + JSON.stringify({ res, old: kwIds(old.doc.keywords), toOther, error: d.local.bt_sync.lastError }));
}

// ---- 2d. a worker waking ----
// The worker sleeps after ~30 s idle and wakes for any message, so every page
// load woke it. Each wake ran a sync round (fingerprinting the whole list and
// asking the server) however recently the last one ran, and created the poll
// alarm again, which restarts its 3-minute period.
{
  const at = Date.now();
  const srv = server({ version: 6, doc: kwRecords(["a"]) });
  const cfg = { url: URL_, user: "me", password: "pw", lastVersion: '"6"', agreedFp: "older" };
  const fresh = await boot({ servers: { [ORIGIN]: srv }, local: { bt_sync: { ...cfg, lastPulledAt: at - 20e3 } } });
  await new Promise((r) => setTimeout(r, 50));
  const stale = await boot({ servers: { [ORIGIN]: srv }, local: { bt_sync: { ...cfg, lastPulledAt: at - 5 * 60e3 } } });
  await new Promise((r) => setTimeout(r, 50));
  !fresh.requests.length && stale.requests.length >= 1
    ? ok("a worker woken 20 s after its last pull asks the server nothing; one woken 5 minutes after syncs")
    : fail("wake rounds: " + JSON.stringify({ fresh: fresh.requests.length, stale: stale.requests.length }));
  const kept = await boot({ alarms: { "bt-sync-poll": { name: "bt-sync-poll", periodInMinutes: 3 } } });
  const made = await boot();
  !kept.chrome.alarms.created.includes("bt-sync-poll") && made.chrome.alarms.created.includes("bt-sync-poll")
    ? ok("…and the poll alarm is created only when there isn't one, so a wake doesn't restart its period")
    : fail("poll alarm: " + JSON.stringify({ kept: kept.chrome.alarms.created, made: made.chrome.alarms.created }));
}

// ---- 2e. how often it polls ----
// Every three minutes, day and night, the worker woke, read and hashed the
// whole list and asked the server, with no YouTube tab open to use it: 480
// rounds a day.
{
  const POLL = "bt-sync-poll";
  const srv = server({ version: 6, doc: kwRecords(["a"]) });
  const d = await boot({ servers: { [ORIGIN]: srv } });
  await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: "me", password: "pw" } });
  // Lets the alarm ring as often as it is set to for so many minutes; answers
  // how many times the server was asked.
  const pass = async (minutes) => {
    const from = d.requests.length;
    for (let left = minutes; left > 0; ) {
      const period = d.alarms[POLL].periodInMinutes;
      d.clock.off += period * 60e3;
      left -= period;
      await d.ring(POLL);
    }
    return d.requests.length - from;
  };
  const settle = () => new Promise((r) => setTimeout(r, 50));
  d.tabs.push({ id: 7 });
  const withTab = await pass(60);
  d.tabs.length = 0;
  const day = await pass(24 * 60);
  const idle = d.alarms[POLL].periodInMinutes;
  withTab === 20 && day <= 50 && idle === 30
    ? ok(`with a YouTube tab open it asks the server 20 times an hour; with none, ${day} times a day`)
    : fail("polls: " + JSON.stringify({ withTab, day, idle }));

  d.clock.off += 10 * 60e3;
  let from = d.requests.length;
  await d.sendFromTab({ type: "GET_BLOCKLIST" });
  await d.X.serverSync.onPoll(); // the round that started, if one did, is over
  const opened = { asked: d.requests.length - from, every: d.alarms[POLL].periodInMinutes };
  await pass(3);
  await d.send({ type: "GET_BLOCKLIST" }); // the options page reading the list again
  await settle();
  const options = d.alarms[POLL].periodInMinutes;
  await d.send({ type: "BLOCK_CHANNEL", id: "@another", name: "Another" });
  await settle();
  const changed = d.alarms[POLL].periodInMinutes;
  srv.status = 500;
  await pass(3);
  const failing = d.alarms[POLL].periodInMinutes;
  srv.status = null;
  await pass(3);
  const mended = d.alarms[POLL].periodInMinutes;
  opened.asked === 1 && opened.every === 3 && options === 30 && changed === 3 && failing === 3 && mended === 30
    ? ok("a YouTube page opening pulls at once and sets the pace back to 3 minutes, as does a change made here; a failed round is tried again in 3")
    : fail("back to the usual pace: " + JSON.stringify({ opened, options, changed, failing, mended }));
}

// ---- 3. reconnecting ----
// Agreed on keywords a and b at version 6; another device has since deleted
// b. Then the password changes: rounds get 401 until it's typed again.
// configure() dropped the base on every connect, so the round after the new
// password was a first sync — a union — and b came back, on every device.
const agreedAB = { base: { kw: { items: ["a", "b"] }, allow: [], settings: null } };
{
  const srv = server({ version: 7, password: "new-pw", doc: kwRecords(["a"]) });
  const d = await boot({ servers: { [ORIGIN]: srv }, local: { bt_keywords: { list: [{ p: "a" }, { p: "b" }], ts: 1000 } } });
  await connect(d, agreedAB);
  const refused = await d.send({ type: "SYNC_NOW" });
  const res = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_ + "/", user: "me", password: "new-pw" } });
  refused.status === 401 && res.ok && kwIds(d.local.bt_keywords) === "a" && kwIds(srv.doc.keywords) === "a"
    ? ok("a new password for the same server and user keeps the base: a keyword deleted on another device stays deleted, here and on the server")
    : fail("reconnect to the same server: " + JSON.stringify({ refused, res, here: kwIds(d.local.bt_keywords), server: kwIds(srv.doc.keywords) }));
}
// The base belongs to the copy it was agreed with: another server, or the
// same one reset (its version went backwards), merges as a first sync.
{
  const other = server({ version: 3, doc: kwRecords(["a"]) });
  const d = await boot({ servers: { "https://other.example": other }, local: { bt_keywords: { list: [{ p: "a" }, { p: "b" }], ts: 1000 } } });
  await connect(d, agreedAB);
  const res = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: "https://other.example/xrntube", user: "me", password: "pw" } });
  const reset = server({ version: 2, doc: kwRecords(["a"]) });
  const d2 = await boot({ servers: { [ORIGIN]: reset }, local: { bt_keywords: { list: [{ p: "a" }, { p: "b" }], ts: 1000 } } });
  await connect(d2, agreedAB);
  const res2 = await d2.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: "me", password: "pw" } });
  res.ok && kwIds(other.doc.keywords) === "a,b" && res2.ok && kwIds(reset.doc.keywords) === "a,b"
    ? ok("…while another server, or the same one reset to an older version, takes this device's keywords as a first sync does")
    : fail("first-sync merges: " + JSON.stringify({ res, other: kwIds(other.doc.keywords), res2, reset: kwIds(reset.doc.keywords) }));
}

// ---- 4. where the saved password may go ----
// It is the server login, which is also the calendar's. With the password box
// left empty, Reconnect sent the saved one to whatever address was typed, and
// took http:// too, which shows it to the network.
{
  const srv = server({ version: 7, doc: kwRecords(["a"]) });
  const local = { 5233: server({ doc: kwRecords(["a"]) }) };
  const d = await boot({
    servers: { [ORIGIN]: srv, "http://127.0.0.1:5233": local[5233], "http://localhost:5233": local[5233] },
    local: { bt_keywords: { list: [{ p: "a" }], ts: 1000 } }
  });
  await connect(d, agreedAB);
  const elsewhere = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: "https://elsewhere.example/xrntube", user: "me" } });
  const otherUser = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: "someone" } });
  const plain = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: "http://192.168.1.5:5233/xrntube", user: "me", password: "pw" } });
  const after = d.local.bt_sync;
  !elsewhere.ok && /password/.test(elsewhere.error || "") && !otherUser.ok && !plain.ok && /https/.test(plain.error || "") &&
  !d.requests.length && after.url === URL_ && after.user === "me" && after.password === "pw" && d.local.bt_sync_base
    ? ok("no password typed, another address or user is refused; http:// to another machine is refused even with one — nothing is sent, and the connection stands")
    : fail("refusals: " + JSON.stringify({ elsewhere, otherUser, plain, requests: d.requests, url: after.url, user: after.user }));

  const same = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_ + "/", user: "me" } });
  same.ok && d.requests.length && d.requests.every((r) => r.url.startsWith(URL_ + "/") && r.auth)
    ? ok("the same address and user with the box left empty reconnects with the saved password")
    : fail("reconnect with the saved password: " + JSON.stringify({ same, requests: d.requests }));

  d.requests.length = 0;
  const loop = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: "http://127.0.0.1:5233/xrntube", user: "me", password: "pw" } });
  const named = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: "http://localhost:5233/xrntube", user: "me", password: "pw" } });
  loop.ok && named.ok && d.requests.length >= 2
    ? ok("plain http:// to 127.0.0.1 or localhost connects (a server on this machine)")
    : fail("http to this machine: " + JSON.stringify({ loop, named, requests: d.requests }));
}
// Saved before this check existed: the round refuses to send the password.
{
  const lan = server({ doc: kwRecords(["a"]) });
  const d = await boot({ servers: { "http://192.168.1.5:5233": lan } });
  await connect(d, { sync: { url: "http://192.168.1.5:5233/xrntube" } });
  const res = await d.send({ type: "SYNC_NOW" });
  !res.ok && /https/.test(res.error || "") && !d.requests.length
    ? ok(`a connection saved with http:// to another machine sends nothing: "${res.error}"`)
    : fail("saved http connection: " + JSON.stringify({ res, requests: d.requests }));
}

// ---- 4b. a device login instead of the password ----
// The add-on kept the server's password, which is the calendar's, in each
// browser's storage: a leaked profile opened every calendar. A device login
// reaches this service alone, and is revoked on its own.
const TOKEN = "xrndev_1a2b3c4d_" + "Ab3-_".repeat(8) + "xyz";
const OTHER_TOKEN = "xrndev_5e6f7a8b_" + "Zq9_-".repeat(8) + "abc";
{
  const srv = server({ version: 7, doc: kwRecords(["a"]), token: TOKEN });
  const d = await boot({ servers: { [ORIGIN]: srv }, local: { bt_keywords: { list: [{ p: "a" }], ts: 1000 } } });
  await connect(d, agreedAB);
  const res = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: "me", token: " " + TOKEN + "\n" } });
  const saved = d.local.bt_sync;
  const st = await d.send({ type: "GET_SYNC_STATUS" });
  res.ok && d.requests.length && d.requests.every((r) => r.auth === `Bearer ${TOKEN}`) && saved.token === TOKEN && !saved.password &&
  st.login === "device" && !JSON.stringify(st).includes(TOKEN)
    ? ok("a device login is kept instead of the password (none is left saved) and sent as Bearer; the status names it, never shows it")
    : fail("connect with a device login: " + JSON.stringify({ res, requests: d.requests, saved, st }));

  d.requests.length = 0;
  const kept = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: "me" } });
  const bad = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: "me", token: "xrndev_nothex!_short" } });
  kept.ok && d.requests.length && d.requests.every((r) => r.auth === `Bearer ${TOKEN}`) && !bad.ok && d.local.bt_sync.token === TOKEN
    ? ok("Reconnect with both boxes empty keeps the saved device login; one that isn't xrndev_<id>_<secret> is refused, the saved one stands")
    : fail("keep or refuse a device login: " + JSON.stringify({ kept, bad, requests: d.requests, token: d.local.bt_sync.token }));

  d.requests.length = 0;
  const back = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: "me", password: "pw" } });
  back.ok && d.requests.every((r) => r.auth && r.auth.startsWith("Basic ")) && !d.local.bt_sync.token && d.local.bt_sync.password === "pw"
    ? ok("a password typed again replaces the device login")
    : fail("back to the password: " + JSON.stringify({ back, requests: d.requests, saved: d.local.bt_sync }));
}
// A refused login isn't tried again by a timer: each try is one more wrong
// login against the address, and ten lock it out of the server (behind
// Funnel, every device of the household's). The poll alarm and the debounced
// push after an edit kept trying every 3 minutes.
// What a timer does next: a poll here, then a worker woken later (by the
// poll alarm) from what this one saved, with its last pull long ago.
const timersAsk = async (d, srv, edit = (c) => c) => {
  const before = d.requests.length;
  await d.X.serverSync.onPoll();
  await new Promise((r) => setTimeout(r, 30));
  const woken = await boot({ servers: { [ORIGIN]: srv }, local: { bt_sync: edit({ ...structuredClone(d.local.bt_sync), lastPulledAt: 0 }) } });
  await new Promise((r) => setTimeout(r, 50));
  return [d.requests.length - before, woken.requests.length];
};
{
  const srv = server({ version: 7, doc: kwRecords(["a"]), password: "new-pw", elsewhere: OTHER_TOKEN });
  const d = await boot({ servers: { [ORIGIN]: srv } });
  await connect(d);
  const refused = await d.send({ type: "SYNC_NOW" });
  const polled = await timersAsk(d, srv);
  const st = await d.send({ type: "GET_SYNC_STATUS" });
  refused.status === 401 && polled.join() === "0,0" && st.lastError === "Sign in again" && refused.error === "Sign in again"
    ? ok(`after a 401 no poll calls the server again, nor a worker woken later; the status says "${st.lastError}"`)
    : fail("polls after a 401: " + JSON.stringify({ refused, polled, st }));

  d.requests.length = 0;
  const now = await d.send({ type: "SYNC_NOW" });
  const fixed = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: "me", password: "new-pw" } });
  const resumed = await timersAsk(d, srv);
  now.status === 401 && d.requests[0].method === "GET" && fixed.ok && resumed[1] >= 1
    ? ok("Sync now still asks (and is refused); after Reconnect with the new password, the timers go on")
    : fail("after the login is typed again: " + JSON.stringify({ now, fixed, resumed }));

  // A right device login for other services only.
  const other = await d.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: "me", token: OTHER_TOKEN } });
  const after403 = await timersAsk(d, srv);
  other.status === 403 && other.error === "Device login doesn't reach xrntube" && after403.join() === "0,0"
    ? ok(`a device login for other services: "${other.error}", and no timer asks again`)
    : fail("403 to a device login: " + JSON.stringify({ other, after403 }));
}
{
  const srv = server({ version: 7, doc: kwRecords(["a"]), status: 429 });
  const d = await boot({ servers: { [ORIGIN]: srv } });
  await connect(d);
  const locked = await d.send({ type: "SYNC_NOW" });
  const held = await timersAsk(d, srv);
  srv.status = null;
  const passed = await timersAsk(d, srv, (c) => ({ ...c, refused: { ...c.refused, until: 0 } })); // the lockout has passed
  locked.status === 429 && held.join() === "0,0" && passed[1] >= 1
    ? ok("after a 429 the timers wait for the lockout to pass, then go on")
    : fail("polls after a 429: " + JSON.stringify({ locked, held, passed }));
}

// ---- 5. whose clock ----
// The offset was read afresh off every reply's Date header, which is in whole
// seconds, so it wobbled by up to a second from one request to the next.
{
  const srv = server({ version: 7, doc: kwRecords(["a"]) });
  const d = await boot({ servers: { [ORIGIN]: srv } });
  await connect(d);
  const offset = () => d.local.bt_sync.clockOffset;
  srv.skew = 700;
  await d.send({ type: "SYNC_NOW" });
  const near = offset();
  srv.skew = 3600e3;
  await d.send({ type: "SYNC_NOW" });
  const far = offset();
  srv.skew = 3600e3 + 900;
  await d.send({ type: "SYNC_NOW" });
  await d.send({ type: "SYNC_NOW" });
  const steady = offset();
  await d.send({ type: "BLOCK_CHANNEL", id: "@stamped", name: "Stamped" });
  const at = d.local.bt_blocklist.channels["@stamped"].updated_at;
  near === 0 && Math.abs(far - 3600e3) < 1500 && steady === far && Math.abs(at - (Date.now() + far)) < 2000
    ? ok(`a server clock 0.7 s off is left alone; one an hour off is taken (offset ${Math.round(far / 1000)} s) and held through a reply 0.9 s further off, and blocks are stamped by it`)
    : fail("clock offset: " + JSON.stringify({ near, far, steady, stampedFromNow: at - Date.now() }));
}

// An entry stamped an hour ahead: this device's clock ran fast when it was
// blocked, and has since been put right (or the server's clock taken over).
// Unblocking it now stamped the tombstone an hour before the entry, the
// entry won the next merge, and the unblock came undone; a block over a
// tombstone stamped ahead was undone the same way.
{
  const ahead = Date.now() + 3600e3;
  const srv = server({
    version: 7,
    doc: { channels: { "@fast": entry("Fast", ahead) }, videos: {}, tombstones: { "channel:@gone": ahead }, allowlist: { list: {}, ts: 0 } }
  });
  const d = await boot({
    servers: { [ORIGIN]: srv },
    local: { bt_blocklist: { channels: { "@fast": entry("Fast", ahead) }, videos: {} }, bt_tombstones: { "channel:@gone": ahead } }
  });
  await connect(d);
  await d.send({ type: "UNBLOCK_CHANNEL", id: "@fast" });
  await d.send({ type: "BLOCK_CHANNEL", id: "@gone", name: "Back" });
  const res = await d.send({ type: "SYNC_NOW" });
  const ch = d.local.bt_blocklist.channels;
  res.ok && !ch["@fast"] && ch["@gone"] && !srv.doc.channels["@fast"] && srv.doc.channels["@gone"]
    ? ok("an unblock of an entry stamped ahead, and a block over a tombstone stamped ahead, both stand after a sync, here and on the server")
    : fail("stamps after a clock moved back: " + JSON.stringify({ res, here: Object.keys(ch), server: Object.keys(srv.doc.channels || {}) }));
}

// ---- 6. a switch this version doesn't know ----
// A newer version adds a switch and pushes it. resolveSettings() keeps only
// the switches this version knows, so the merge left the new one out, found
// the server's copy different, and pushed it stripped; the newer device put it
// back, and the two pushed the whole list at each other every few minutes.
{
  const srv = server({ version: 7 });
  const d = await boot({ servers: { [ORIGIN]: srv } });
  const defaults = d.X.resolveSettings({});
  const newer = { ...defaults, futureSwitch: false };
  srv.doc = { channels: {}, videos: {}, tombstones: {}, keywords: { list: [], ts: 0 }, allowlist: { list: {}, ts: 0 }, settings: newer };
  await d.chrome.storage.sync.set({ bt_settings: defaults });
  await connect(d, { base: { kw: { items: [] }, allow: [], settings: defaults } });
  const first = await d.send({ type: "SYNC_NOW" });
  const quiet = srv.puts.length === 0 && srv.doc.settings.futureSwitch === false;
  // This version's options page writes the switches it knows, and only those.
  await d.chrome.storage.sync.set({ bt_settings: { ...defaults, actionClip: false } });
  await d.send({ type: "SYNC_NOW" });
  const carried = srv.doc.settings;
  await d.send({ type: "SYNC_NOW" });
  first.ok && quiet && srv.puts.length === 1 && carried.futureSwitch === false && carried.actionClip === false
    ? ok("a newer version's switch rides through: no push over it, and a push for this device's own switch carries it along")
    : fail("unknown switch: " + JSON.stringify({ first, quiet, puts: srv.puts.length, futureSwitch: carried && carried.futureSwitch, actionClip: carried && carried.actionClip }));

  // A first sync takes the server's switches whole, the newer one included.
  srv.doc.settings = { ...newer };
  const d2 = await boot({ servers: { [ORIGIN]: srv } });
  await connect(d2);
  const puts = srv.puts.length;
  const res = await d2.send({ type: "SYNC_NOW" });
  res.ok && srv.puts.length === puts && d2.sync.bt_settings && d2.sync.bt_settings.futureSwitch === false
    ? ok("…and a device's first sync keeps it too, with nothing to push")
    : fail("unknown switch, first sync: " + JSON.stringify({ res, puts: srv.puts.length - puts, settings: d2.sync.bt_settings }));
}

// ---- 7. what a YouTube tab may ask for ----
// Nothing checked who sent a message, so a content script, which lives in
// YouTube's renderer, could do anything the options page does: point sync at
// another server (and send it the list, and take that server's in its
// place), read the server's earlier copies, delete everything, import.
{
  const srv = server({ version: 7, doc: { channels: {}, videos: {}, tombstones: {} } });
  const evil = server({ version: 1, user: "them", password: "theirs" });
  const d = await boot({
    servers: { [ORIGIN]: srv, "https://evil.example": evil },
    local: { bt_blocklist: { channels: { "@kept": entry("Kept", 1000) }, videos: { aaaaaaaaaaa: { title: "v", ts: 1000, updated_at: 1000 } } } }
  });
  await connect(d);
  const before = JSON.stringify({ sync: d.local.bt_sync, list: d.local.bt_blocklist });
  const refused = [];
  for (const m of [
    { type: "SET_SYNC_CONFIG", conn: { url: "https://evil.example/xrntube", user: "them", password: "theirs" } },
    { type: "SET_SYNC_CONFIG", conn: null },
    { type: "SYNC_HISTORY" },
    { type: "SYNC_HISTORY_GET", name: "x" },
    { type: "DELETE_DATA", channels: "all", videos: "all", keywords: true, allowlist: true },
    { type: "IMPORT_BLOCKLIST", channels: { "@planted": { name: "Planted" } }, videos: {} },
    // What only the options page sends, besides: none of it is a content script's to ask.
    { type: "SYNC_NOW" },
    { type: "GET_SYNC_STATUS" },
    { type: "ALLOW_CHANNEL", id: "@kept" },
    { type: "RESTORE_UNBLOCK", key: "channel:@gone" },
    { type: "CLEAR_RECENT_UNBLOCKS" },
    { type: "SET_ENTRY_HIDDEN", kind: "channel", id: "@kept", hidden: true },
    { type: "START_SWEEP" }
  ]) {
    const res = await d.sendFromTab(m);
    if (res && res.ok === false && /extension's own pages/.test(res.error || "")) refused.push(m.type);
  }
  const after = JSON.stringify({ sync: d.local.bt_sync, list: d.local.bt_blocklist });
  refused.length === 13 && after === before && !d.requests.some((r) => r.url.startsWith("https://evil.example"))
    ? ok("from a YouTube tab, repointing or turning off sync, the server's history, deleting, importing and every other options-page message are refused, and nothing changes")
    : fail("from a YouTube tab: " + JSON.stringify({ refused, changed: after !== before, evil: d.requests.filter((r) => r.url.startsWith("https://evil.example")).length }));
  const blocked = await d.sendFromTab({ type: "BLOCK_CHANNEL", id: "@fromtile", name: "From a tile" });
  const deleted = await d.send({ type: "DELETE_DATA", channels: ["@kept"] });
  blocked.ok && d.local.bt_blocklist.channels["@fromtile"] && deleted.ok && !d.local.bt_blocklist.channels["@kept"]
    ? ok("…while a tile's block still works from the tab, and the options page still deletes")
    : fail("allowed messages: " + JSON.stringify({ blocked, deleted, channels: Object.keys(d.local.bt_blocklist.channels) }));

  // The ids a tab sends were taken as they came: a content-script bug (or a
  // renderer taken over) stored "undefined" or anything else as a channel,
  // synced it to every device, and the identity lookup fetched
  // youtube.com/channel/<it>.
  const listBefore = JSON.stringify(d.local.bt_blocklist);
  const odd = [];
  for (const m of [
    { type: "BLOCK_CHANNEL", name: "No id" },
    { type: "BLOCK_CHANNEL", id: "../../feed", name: "A path" },
    { type: "BLOCK_CHANNEL", id: { toString: null }, name: "An object" },
    { type: "BLOCK_VIDEO", id: "not-a-video-id", title: "Too long" },
    { type: "UNBLOCK_CHANNEL", id: "@fromtile/../x" },
    { type: "UNBLOCK_VIDEO", id: 42 }
  ]) {
    const res = await d.sendFromTab(m);
    if (res && res.ok === false) odd.push(m.type);
  }
  const fetched = d.requests.filter((r) => r.url.includes("youtube.com/channel/")).map((r) => r.url);
  const unchanged = listBefore === JSON.stringify(d.local.bt_blocklist);
  const good = await Promise.all([
    d.sendFromTab({ type: "BLOCK_CHANNEL", id: "UC" + "a".repeat(22), name: "By UC id" }),
    d.sendFromTab({ type: "BLOCK_VIDEO", id: "abcdefghijk", title: "A video" }),
    d.sendFromTab({ type: "BLOCK_CHANNEL", id: "@caf%C3%A9", name: "Café" })
  ]);
  odd.length === 6 && unchanged && !fetched.some((u) => /undefined|feed|object/.test(u)) && good.every((r) => r.ok) &&
  d.local.bt_blocklist.channels["UC" + "a".repeat(22)] && d.local.bt_blocklist.videos.abcdefghijk && d.local.bt_blocklist.channels["@caf%C3%A9"]
    ? ok("from a tab, a block or an unblock naming no channel or video id of a tile's shape is refused and stores nothing; a UC id, an @handle and an 11-character video id still go through")
    : fail("ids from a tab: " + JSON.stringify({ odd, unchanged, fetched, good, channels: Object.keys(d.local.bt_blocklist.channels) }));

  // So was the name or title beside it, of any kind and any length.
  await d.sendFromTab({ type: "BLOCK_CHANNEL", id: "@longname", name: "n".repeat(100000) });
  await d.sendFromTab({ type: "BLOCK_CHANNEL", id: "@oddname", name: { not: "text" } });
  await d.sendFromTab({ type: "BLOCK_VIDEO", id: "longtitle01", title: "t".repeat(299) + "\u{1F600} and on" });
  await d.sendFromTab({ type: "BLOCK_PLAYLIST", id: "PL" + "a".repeat(32), title: "p".repeat(299) + "\u{1F600} and on" });
  const { channels: c, videos: v } = d.local.bt_blocklist;
  const names = [c["@longname"].name, c["@oddname"].name, v.longtitle01.title, v["PL" + "a".repeat(32)].title];
  JSON.stringify(names) === JSON.stringify(["n".repeat(300), "", "t".repeat(299), "p".repeat(299)])
    ? ok("…and the name or title beside it is kept as text of 300 characters at most, with no half emoji where it was cut")
    : fail("names from a tab: " + JSON.stringify(names.map((n) => (typeof n === "string" ? [n.length, n.slice(-3)] : n))));
}

// ---- 7b. two numbers, one answer ----
// The popup asked for the whole list (about 1 MB at 5,000 channels) after every
// click, for its two counters; each /embed/ player on a page asked for it too,
// to work out whether its one video was blocked.
{
  const oembed = { "@embedchan": 0 };
  const youtube = {
    handle: async (u) => {
      const v = new URL(u.searchParams.get("url") || "https://x/").searchParams.get("v");
      const author = { vidofchann1: "@EmbedChan", vidallowed1: "@allowedchan", vidwhitelis: "@softchan", vidnobody01: "@nobody" }[v];
      if (author === "@EmbedChan") oembed["@embedchan"]++;
      return author ? new Response(JSON.stringify({ author_url: "https://www.youtube.com/" + author }), { status: 200 }) : new Response("", { status: 404 });
    }
  };
  const d = await boot({
    servers: { "https://www.youtube.com": youtube },
    local: {
      bt_blocklist: {
        channels: {
          "@embedchan": entry("Embed Chan", 1000),
          "@allowedchan": entry("Allowed", 1000),
          "@softchan": { ...entry("Soft", 1000), mode: "exceptWhitelist", whitelist: { vidwhitelis: true } }
        },
        videos: { blockedvid1: { title: "x", ts: 1000, updated_at: 1000 } }
      },
      bt_allowlist: { list: { "@allowedchan": { note: "", ts: 1000 } }, ts: 1000 }
    }
  });
  const within = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r("no answer"), 500))]);
  const counts = await within(d.send({ type: "GET_COUNTS" }));
  const ask = (videoId) => within(d.sendFromTab({ type: "EMBED_BLOCKED", videoId }));
  const answers = {};
  for (const v of ["blockedvid1", "vidofchann1", "vidallowed1", "vidwhitelis", "vidnobody01", "vidofchann1"]) answers[v] = (await ask(v)).blocked;
  const odd = await ask("not a video id");
  const embedReply = await ask("blockedvid1");
  counts.ok && counts.channels === 3 && counts.videos === 1 && Object.keys(embedReply).sort().join() === "blocked,ok"
    ? ok("the popup's counters come as two numbers (3 channels, 1 video), and an embed's answer is one yes or no, not the list")
    : fail("counts: " + JSON.stringify({ counts, embedReply }));
  JSON.stringify(answers) === JSON.stringify({ blockedvid1: true, vidofchann1: true, vidallowed1: false, vidwhitelis: false, vidnobody01: false }) && oembed["@embedchan"] === 1 && odd.ok === false
    ? ok("an embed asks one question: its video blocked, or its channel (by either identity, looked up once), unless never-blocked or a video-only channel's exception")
    : fail("embed answers: " + JSON.stringify({ answers, lookups: oembed, odd }));
}

// ---- 7c. the undo log, written one at a time ----
// Two unblocks landing together (the popup and the options page, or two
// tabs) each read the log, put their record in front and wrote it back, so
// one record was lost; a restore wrote back the log as it read it before its
// own write, dropping a record pushed meanwhile.
{
  const d = await boot({
    local: { bt_blocklist: { channels: { "@one": entry("One", 1000), "@two": entry("Two", 1000), "@three": entry("Three", 1000), "@four": entry("Four", 1000) }, videos: {} } }
  });
  await Promise.all([d.send({ type: "UNBLOCK_CHANNEL", id: "@one" }), d.sendFromTab({ type: "UNBLOCK_CHANNEL", id: "@two" })]);
  const both = (await d.send({ type: "GET_RECENT_UNBLOCKS" })).log.map((r) => r.id).sort().join();
  const first = (await d.send({ type: "GET_RECENT_UNBLOCKS" })).log.find((r) => r.id === "@one");
  await Promise.all([d.send({ type: "RESTORE_UNBLOCK", ts: first.ts }), d.sendFromTab({ type: "UNBLOCK_CHANNEL", id: "@three" })]);
  const after = (await d.send({ type: "GET_RECENT_UNBLOCKS" })).log.map((r) => r.id).sort().join();
  both === "@one,@two" && after === "@three,@two" && d.local.bt_blocklist.channels["@one"]
    ? ok("two unblocks at once both keep their undo record, and a restore landing beside a third unblock keeps that one's")
    : fail("undo log: " + JSON.stringify({ both, after }));
}

// ---- 8. a lookup is not an edit ----
// applyChannelInfo() stamped `updated_at` with the time of the lookup, which
// is what the merge weighs an unblock on another device against. So a sweep
// here, run after the channel was unblocked there but before this device
// heard of it, brought the channel back blocked everywhere.
{
  const HTML =
    '<html>"externalId":"UCsubsxxxxxxxxxxxxxxxxx1" "pageHeaderRenderer":{"metadataRows":[{"metadataParts":[{"text":{"content":"@subbed"}}]},' +
    '{"metadataParts":[{"text":{"content":"12K subscribers"}}]}],"delimiter":"•"}</html>';
  const youtube = { handle: async () => new Response(HTML, { status: 200 }) };
  const blocked = Date.now() - 3600000; // blocked an hour ago, unblocked elsewhere a second later
  const srv = server({
    version: 7,
    doc: { channels: { "@other": entry("Other", blocked) }, videos: {}, tombstones: { "channel:@subbed": blocked + 1000 } }
  });
  const d = await boot({
    servers: { [ORIGIN]: srv, "https://www.youtube.com": youtube },
    local: { bt_blocklist: { channels: { "@subbed": entry("Subbed", blocked), "@other": entry("Other", blocked) }, videos: {} } }
  });
  await connect(d);
  const looked = await d.send({ type: "FETCH_CHANNEL_SUBS", id: "@subbed" });
  const res = await d.send({ type: "SYNC_NOW" });
  looked.ok && looked.subs === "12K" && res.ok && !d.local.bt_blocklist.channels["@subbed"] && !srv.doc.channels["@subbed"] && srv.doc.tombstones["channel:@subbed"]
    ? ok("a sub-count lookup here after the channel was unblocked elsewhere doesn't bring it back: the unblock wins, here and on the server")
    : fail("lookup vs a newer unblock: " + JSON.stringify({ looked, res, here: d.local.bt_blocklist.channels["@subbed"], server: srv.doc.channels["@subbed"] }));

  // …and on an entry nobody changed meanwhile, the count still goes out.
  await d.send({ type: "FETCH_CHANNEL_SUBS", id: "@other" });
  await d.send({ type: "SYNC_NOW" });
  srv.doc.channels["@other"] && srv.doc.channels["@other"].subs === "12K"
    ? ok("…while a lookup of an entry nobody changed since still reaches the server")
    : fail("lookup not pushed: " + JSON.stringify(srv.doc.channels["@other"]));
}

// Two devices looked the same channel up before either synced: both copies
// carry the same stamp. Each kept its own on a tie and pushed it, so the two
// took turns overwriting each other on every round, for good.
{
  const looked = (subs, subsAt) => ({ ...entry("Twice", 1000), updated_at: 1001, subs, subsAt, subsV: 2 });
  const A_COPY = looked("12K", 5000);
  const B_COPY = looked("13K", 6000);
  const srv = server({ version: 7, doc: { channels: { "@twice": A_COPY }, videos: {}, tombstones: {} } });
  const a = await boot({ servers: { [ORIGIN]: srv }, local: { bt_blocklist: { channels: { "@twice": A_COPY }, videos: {} } } });
  const b = await boot({ servers: { [ORIGIN]: srv }, local: { bt_blocklist: { channels: { "@twice": B_COPY }, videos: {} } } });
  await connect(a);
  await connect(b);
  await a.send({ type: "SYNC_NOW" });
  await b.send({ type: "SYNC_NOW" });
  const settled = srv.puts.length;
  for (const dev of [a, b, a, b]) await dev.send({ type: "SYNC_NOW" });
  const subsOf = (dev) => dev.local.bt_blocklist.channels["@twice"].subs;
  srv.puts.length === settled && subsOf(a) === "13K" && subsOf(b) === "13K" && srv.doc.channels["@twice"].subs === "13K"
    ? ok("two devices' lookups of one channel settle on the later one, and nothing is pushed after")
    : fail("tied lookups: " + JSON.stringify({ morePuts: srv.puts.length - settled, a: subsOf(a), b: subsOf(b), server: srv.doc.channels["@twice"].subs }));
}

console.log("\nDONE");
