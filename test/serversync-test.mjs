import { spawn, spawnSync, execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createServer } from "http";
import { connect } from "net";
import { gzipSync } from "zlib";
import { createHash, randomBytes } from "crypto";
import { chromium } from "playwright";

// Sync through your own server, end to end and offline: the real
// server/xrntube-sync.py on 127.0.0.1, and two browser profiles with the
// extension (think laptop and phone) syncing through it.
//   - connecting pulls what's there; a block on one device reaches the other
//   - an unblock travels too (a tombstone, not a resurrected entry)
//   - two devices writing at once both keep their edits (the 412 path)
//   - keywords travel with the blocklist
//   - a wrong password is refused, with a readable error
//   - settings, keywords and the never-block list merge item by item: two
//     devices each changing a different one keep both, a deletion travels
//   - the server keeps earlier copies, and restoring one through the options
//     page brings back what a "delete everything" took, on both devices
//   - /update/ hands out the update files (the .crx, and Zen's .xpi) without a
//     login, and nothing else
//   - a PUT that says gzip and isn't gets an answer, and one that inflates
//     past the size limit is refused before it is inflated in full
//   - wrong passwords sent all at once still get only ten guesses an address
//   - a right login clears only its own name's mistakes, a device syncing
//     clears none, and two right logins being checked at once both get in
//   - a login in a lockout is held as a wrong one is; only eight are held
//     their 2 s at a time
//   - a lockout refuses no device already signed in there: its token, or a
//     password that was right from the same address. Any other login is
//     answered alike, right or wrong
//   - the same wrong login sent again and again counts once
//   - the login block is the one every xrn server shares, unedited, and takes
//     the logins of the server from before it
//   - the address counted is the proxy's own hop, and an IPv6 line is its /64
//   - a write sent from another site's page is refused; the extension's go on
//   - CORS headers go to an extension's origin only: a web page's preflight
//     allows nothing, and a login it tries never reaches the server
//   - a connection that goes quiet is let go
//   - only so many connections at once: one more is answered 503, and the
//     server serves again when one ends
//   - connections that come together while the server is busy all wait their
//     turn, none tried again a second later
//   - a request with no password isn't held for the 2 s a wrong one is
//   - a user name that isn't there costs a bcrypt check like a wrong password
//   - a request line that doesn't parse gets its 400
//   - the log shows a caller's control characters escaped
//   - no answer names the Python version
//   - a Content-Length that isn't a number gets a 400
//   - a document nested too deep to write back gets a 400, before anything is
//     written; one nested up to the limit is taken
//   - a title holding half an emoji is stored with a stand-in for it, and the
//     device that sent it goes on syncing
//   - a state.json that can't be read is kept aside, and the newest earlier
//     copy stands in for it, never an empty document
//   - a device token (Bearer xrndev_…) signs in as its user; one for other
//     services gets 403 and isn't counted; wrong ones count like wrong
//     passwords; a revoked one is refused at once; --device-users names the
//     users file the tokens sit beside
// Needs python3 with `bcrypt` (the server's one dependency).

const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);

const EXT_PATH = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const dir = mkdtempSync(join(tmpdir(), "xt-sync-"));
const USER = "me";
const PASS = "pässword-123"; // non-ASCII on purpose: Basic auth must survive it
// A second login with a costlier hash, as a real htpasswd's is: a guess at it
// is still being checked while the next ones arrive.
const SLOW_USER = "slowhash";
// A third, for two right logins being checked at the same time.
const THIRD_USER = "third";
// A fourth, whose state only the over-deep and the half-emoji documents touch.
const DEEP_USER = "deep";
// A fifth, whose state.json is damaged on purpose.
const DAMAGED_USER = "damaged";
writeFileSync(
  join(dir, "users"),
  execFileSync("python3", [
    "-c",
    "import bcrypt,sys\nfor u, pw, cost in ((sys.argv[1], sys.argv[2], 4), (sys.argv[3], sys.argv[4], 10), (sys.argv[5], sys.argv[6], 10), (sys.argv[7], sys.argv[8], 4), (sys.argv[9], sys.argv[10], 4)):\n    print(u + ':' + bcrypt.hashpw(pw.encode(), bcrypt.gensalt(cost)).decode())",
    USER,
    PASS,
    SLOW_USER,
    "slow-pass",
    THIRD_USER,
    "third-pass",
    DEEP_USER,
    "deep-pass",
    DAMAGED_USER,
    "damaged-pass"
  ])
);
const PORT = 5300 + Math.floor(Math.random() * 500);
const server = spawn("python3", [join(EXT_PATH, "server/xrntube-sync.py"), "--port", String(PORT), "--data", join(dir, "data"), "--users", join(dir, "users")], {
  stdio: ["ignore", "ignore", "pipe"]
});
let serverLog = "";
server.stderr.on("data", (d) => (serverLog += d));
const URL_ = `http://127.0.0.1:${PORT}/xrntube`;
for (let i = 0; i < 50; i++) {
  const up = await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.ok, () => false);
  if (up) break;
  await new Promise((r) => setTimeout(r, 100));
}

async function device(name) {
  const ctx = await chromium.launchPersistentContext(join(dir, "profile-" + name), {
    headless: false,
    args: [`--disable-extensions-except=${EXT_PATH}`, `--load-extension=${EXT_PATH}`, "--headless=new", "--no-sandbox"]
  });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${sw.url().split("/")[2]}/options/options.html`);
  const send = (m) => p.evaluate((mm) => chrome.runtime.sendMessage(mm), m);
  return { ctx, p, send, list: async () => (await send({ type: "GET_BLOCKLIST" })).channels };
}
// A sync can hand its push to a rerun (412); keep syncing until both agree.
async function settle(...devs) {
  for (let round = 0; round < 4; round++) for (const d of devs) await d.send({ type: "SYNC_NOW" });
}
const stamped = (name) => ({ name, mode: "full", subsAt: Date.now(), subsV: 9 });

// Closed in `finally` too: an exception that skipped the closes left both
// browsers running and the process waiting on them until the runner's timeout.
let A;
let B;
try {
  // ---- only so many connections at once ----
  // Each connection is a thread, kept up to two minutes by a caller that goes
  // quiet, and nothing capped them: a flood of connections started threads
  // until the phone ran out of memory. First, before any device talks to the
  // server, so these are the only connections open.
  {
    const cap = Number(
      execFileSync("python3", [
        "-B",
        "-c",
        "import importlib.util as u, sys\ns = u.spec_from_file_location('s', sys.argv[1])\nm = u.module_from_spec(s)\ns.loader.exec_module(m)\nprint(m.MAX_CONNECTIONS)",
        join(EXT_PATH, "server/xrntube-sync.py")
      ]).toString()
    );
    const quietConn = () =>
      new Promise((resolve) => {
        const sock = connect(PORT, "127.0.0.1");
        sock.got = "";
        sock.on("data", (d) => (sock.got += d));
        sock.on("error", () => {});
        sock.ended = new Promise((r) => sock.on("close", r));
        sock.on("connect", () => resolve(sock));
      });
    const healthy = async () => {
      for (let i = 0; i < 40; i++) {
        if (await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.ok, () => false)) return true;
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };
    const quiet = [];
    try {
      const from = serverLog.length;
      // One at a time, so the server takes them in this order.
      for (let i = 0; i < cap; i++) quiet.push(await quietConn());
      const extra = await quietConn();
      await Promise.race([extra.ended, new Promise((r) => setTimeout(r, 5000))]);
      const heldQuietly = quiet.every((s) => s.got === "" && !s.destroyed);
      quiet.pop().destroy();
      const servesAgain = await healthy();
      /^HTTP\/1\.0 503 /.test(extra.got) && extra.destroyed && heldQuietly && servesAgain && /warning: all \d+ connections in use/.test(serverLog.slice(from))
        ? ok(`${cap} connections open at once: one more is answered 503 and closed, and when one of them ends the server serves again`)
        : fail(`${cap} quiet connections, then one more: ${JSON.stringify(extra.got.slice(0, 60)) || "nothing"} (closed: ${extra.destroyed}); the ${cap} untouched: ${heldQuietly}; serves after one ends: ${servesAgain}`);
      extra.destroy();
    } finally {
      for (const s of quiet) s.destroy();
      await healthy();
      await new Promise((r) => setTimeout(r, 300)); // the rest of the threads see their callers gone
    }

    // ---- connections that come together all wait their turn ----
    // Python's server lets five wait. The sixth was tried again a second later,
    // or cut off. The server is stopped (SIGSTOP), so it accepts none of them.
    const together = 50; // fewer than the cap, or some would be answered 503 afterwards
    const waiting = [];
    let letIn = 0;
    server.kill("SIGSTOP");
    try {
      for (let i = 0; i < together; i++) waiting.push(quietConn().then((sock) => (letIn++, sock)));
      // A try that finds no room is repeated after a second: later than this looks.
      for (let i = 0; i < 14 && letIn < together; i++) await new Promise((r) => setTimeout(r, 50));
      letIn === together
        ? ok(`${together} connections made while the server is busy are all let in`)
        : fail(`${together} connections made while the server is busy: ${letIn} let in, the rest left to try again`);
    } finally {
      server.kill("SIGCONT");
      for (const w of waiting) (await w).destroy();
      await healthy();
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  A = await device("A");
  B = await device("B");

  // ---- wrong password ----
  const bad = await A.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: USER, password: "nope" } });
  bad && bad.ok === false && bad.error === "Sign in again"
    ? ok("a wrong password is refused with a readable error")
    : fail("wrong password: " + JSON.stringify(bad));

  // ---- /update/ is public, and only for the update files ----
  // A browser's extension updater fetches these and can't send a login.
  mkdirSync(join(dir, "data", "update"), { recursive: true });
  const crxBytes = Buffer.from("Cr24 not really a crx, but bytes that must arrive untouched ".repeat(40));
  writeFileSync(join(dir, "data", "update", "updates.xml"), "<gupdate version='9.9.9'/>");
  writeFileSync(join(dir, "data", "update", "xrntube-9.9.9.crx"), crxBytes);
  writeFileSync(join(dir, "data", "update", "notes.txt"), "not served");
  writeFileSync(join(dir, "data", "downloads", "xrntube.zip"), "zip");
  const xmlRes = await fetch(`${URL_}/update/updates.xml`);
  const crxRes = await fetch(`${URL_}/update/xrntube-9.9.9.crx`, { headers: { "Accept-Encoding": "gzip" } });
  const crxBody = Buffer.from(await crxRes.arrayBuffer());
  const refused = await Promise.all(
    ["/update/notes.txt", "/update/.updates.xml", "/update/%2e%2e%2fdownloads%2fxrntube.zip", "/update/missing.crx"].map((p) =>
      fetch(URL_ + p).then((r) => r.status)
    )
  );
  const zipNoLogin = (await fetch(`${URL_}/download/xrntube.zip`)).status;
  // Zen's half (since it updates itself): updates.json and the .xpi it names.
  const xpiBytes = Buffer.from("PK not really an xpi, but bytes that must arrive untouched ".repeat(40));
  const json = JSON.stringify({ addons: { "xrntube@example.invalid": { updates: [{ version: "9.9.9", update_link: "x", pad: "y".repeat(2000) }] } } });
  writeFileSync(join(dir, "data", "update", "updates.json"), json);
  writeFileSync(join(dir, "data", "update", "xrntube-9.9.9.xpi"), xpiBytes);
  const jsonRes = await fetch(`${URL_}/update/updates.json`);
  const xpiRes = await fetch(`${URL_}/update/xrntube-9.9.9.xpi`, { headers: { "Accept-Encoding": "gzip" } });
  const xpiBody = Buffer.from(await xpiRes.arrayBuffer());
  const xpiRefused = await Promise.all(["/update/.updates.json", "/update/missing.xpi", "/update/updates.json.part"].map((p) => fetch(URL_ + p).then((r) => r.status)));
  jsonRes.status === 200 &&
  /^application\/json/.test(jsonRes.headers.get("content-type")) &&
  (await jsonRes.text()) === json &&
  xpiRes.status === 200 &&
  xpiRes.headers.get("content-type") === "application/x-xpinstall" &&
  !xpiRes.headers.get("content-encoding") &&
  xpiBody.equals(xpiBytes) &&
  xpiRefused.every((s) => s === 404)
    ? ok("/update/ serves Zen's updates.json and the .xpi without a login (the .xpi never gzipped), and no half-written .part")
    : fail(`/update/ for Zen: json ${jsonRes.status} ${jsonRes.headers.get("content-type")}, xpi ${xpiRes.status} ${xpiRes.headers.get("content-type")} ${xpiRes.headers.get("content-encoding")} same=${xpiBody.equals(xpiBytes)}, refused ${xpiRefused}`);
  xmlRes.status === 200 &&
  /xml/.test(xmlRes.headers.get("content-type")) &&
  (await xmlRes.text()) === "<gupdate version='9.9.9'/>" &&
  crxRes.status === 200 &&
  crxRes.headers.get("content-type") === "application/x-chrome-extension" &&
  !crxRes.headers.get("content-encoding") &&
  crxBody.equals(crxBytes) &&
  refused.every((s) => s === 404) &&
  zipNoLogin === 401
    ? ok("/update/ serves updates.xml and the .crx without a login (the .crx never gzipped), nothing else there, and /download/ still needs one")
    : fail(`/update/: xml ${xmlRes.status} ${xmlRes.headers.get("content-type")}, crx ${crxRes.status} ${crxRes.headers.get("content-type")} ${crxRes.headers.get("content-encoding")} same=${crxBody.equals(crxBytes)}, refused ${refused}, /download/ without login ${zipNoLogin}`);

  // ---- A pushes, B pulls ----
  await A.send({ type: "IMPORT_BLOCKLIST", channels: { "@alpha": stamped("Alpha"), "@beta": stamped("Beta") }, videos: { aaaaaaaaaaa: { title: "v" } } });
  await A.p.evaluate(() => chrome.storage.local.set({ bt_keywords: { list: [{ p: "reaction", re: false }], ts: Date.now() } }));
  const conA = await A.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_, user: USER, password: PASS } });
  conA && conA.ok ? ok("device A connects and pushes") : fail("connect A: " + JSON.stringify(conA));
  const conB = await B.send({ type: "SET_SYNC_CONFIG", conn: { url: URL_ + "/", user: USER, password: PASS } });
  const bList = await B.list();
  const bKw = (await B.p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
  conB && conB.ok && bList["@alpha"] && bList["@beta"] && bKw && bKw.list.length === 1
    ? ok("device B connects and pulls A's channels and keywords")
    : fail(`pull on B: ${JSON.stringify(conB)} channels=${Object.keys(bList)} kw=${JSON.stringify(bKw)}`);

  // ---- an unblock travels as a deletion ----
  await B.send({ type: "UNBLOCK_CHANNEL", id: "@beta" });
  await settle(B, A);
  !(await A.list())["@beta"] && (await A.list())["@alpha"]
    ? ok("an unblock on B removes the channel on A (and only that one)")
    : fail("unblock didn't travel: " + Object.keys(await A.list()));

  // ---- both write at once ----
  await A.send({ type: "IMPORT_BLOCKLIST", channels: { "@gamma": stamped("Gamma") }, videos: {} });
  await B.send({ type: "IMPORT_BLOCKLIST", channels: { "@delta": stamped("Delta") }, videos: {} });
  await Promise.all([A.send({ type: "SYNC_NOW" }), B.send({ type: "SYNC_NOW" })]);
  await settle(A, B);
  const a = Object.keys(await A.list()).sort();
  const b = Object.keys(await B.list()).sort();
  JSON.stringify(a) === JSON.stringify(b) && a.includes("@gamma") && a.includes("@delta")
    ? ok(`two devices writing at once both keep their edits (${a.join(", ")})`)
    : fail(`after concurrent writes: A=${a} B=${b}`);

  // ---- what's on the server ----
  const onDisk = JSON.parse(readFileSync(join(dir, "data/users", USER, "state.json"), "utf8"));
  onDisk.version >= 3 && onDisk.data.channels["@alpha"] && onDisk.data.tombstones["channel:@beta"]
    ? ok(`the server holds one versioned document (v${onDisk.version}) with the deletion recorded`)
    : fail("server document: " + JSON.stringify(onDisk).slice(0, 200));

  const st = await A.send({ type: "GET_SYNC_STATUS" });
  st.enabled && st.url === URL_ && !st.lastError && st.remoteChannels === a.length
    ? ok("status reports the server, no error, and the right count")
    : fail("status: " + JSON.stringify(st));

  // ---- the server's clock decides, not the device's ----
  // Entries merge last-write-wins on updated_at, so a device whose clock runs
  // ahead wins every merge until real time catches up. The server's Date
  // header corrects it — but these are CORS requests, a header the server
  // doesn't expose can't be read, and the correction never happened. A's
  // clock an hour fast: after a sync, what it stamps is the server's time.
  const swA = A.ctx.serviceWorkers()[0];
  await swA.evaluate(() => {
    self.btRealNow = Date.now;
    Date.now = () => self.btRealNow() + 3600e3;
  });
  try {
    await A.send({ type: "SYNC_NOW" });
    await A.send({ type: "IMPORT_BLOCKLIST", channels: { "@clockcheck": { name: "Clock check" } }, videos: {} });
  } finally {
    await swA.evaluate(() => (Date.now = self.btRealNow));
  }
  const { bt_sync: cfgA, bt_blocklist: blA } = await A.p.evaluate(() => chrome.storage.local.get(["bt_sync", "bt_blocklist"]));
  const clockStamp = blA.channels["@clockcheck"].updated_at;
  Math.abs(cfgA.clockOffset + 3600e3) < 5000 && Math.abs(clockStamp - Date.now()) < 10000
    ? ok(`a device clock an hour fast is corrected by the server's Date header (offset ${Math.round(cfgA.clockOffset / 1000)} s), and what it stamps is the server's time`)
    : fail(`clock: offset ${cfgA.clockOffset} ms, an entry stamped ${Math.round((clockStamp - Date.now()) / 1000)} s from now`);

  // ---- settings: one shared set, merged switch by switch ----
  const setSwitch = (d, key, on) =>
    d.p.evaluate(
      ([k, v]) =>
        chrome.storage.sync.get("bt_settings").then((r) =>
          chrome.storage.sync.set({ bt_settings: { ...XrnTube.resolveSettings(r.bt_settings), [k]: v } })
        ),
      [key, on]
    );
  const switches = async (d) => d.p.evaluate(() => chrome.storage.sync.get("bt_settings").then((r) => XrnTube.resolveSettings(r.bt_settings)));
  await settle(A, B);
  await setSwitch(A, "sidebarExplore", false);
  await setSwitch(B, "actionClip", false);
  await settle(A, B);
  const sA = await switches(A);
  const sB = await switches(B);
  sA.sidebarExplore === false && sA.actionClip === false && sB.sidebarExplore === false && sB.actionClip === false
    ? ok("a switch flipped on each device reaches the other, and neither undoes the other's")
    : fail(`settings: A=${sA.sidebarExplore}/${sA.actionClip} B=${sB.sidebarExplore}/${sB.actionClip}`);

  // ---- keywords: item by item, deletions included, bounds carried ----
  // { add, drop, set, strip } — data, not code: the options page's CSP forbids eval.
  const editKw = (d, op) =>
    d.p.evaluate(
      ({ add, drop, set, strip }) =>
        chrome.storage.local.get("bt_keywords").then((r) => {
          const k = { ...(r.bt_keywords || { list: [] }) };
          for (const f of [].concat(strip || [])) delete k[f];
          let list = k.list.filter((x) => x.p !== drop);
          if (add) list = [{ p: add, re: false }, ...list];
          return chrome.storage.local.set({ bt_keywords: { ...k, ...(set || {}), list, ts: Date.now() } });
        }),
      op
    );
  const kwOf = async (d) => (await d.p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
  await editKw(A, { add: "from-a" });
  await editKw(B, { add: "from-b" });
  await settle(A, B);
  const kwA = (await kwOf(A)).list.map((k) => k.p).sort();
  const kwB = (await kwOf(B)).list.map((k) => k.p).sort();
  JSON.stringify(kwA) === JSON.stringify(["from-a", "from-b", "reaction"]) && JSON.stringify(kwA) === JSON.stringify(kwB)
    ? ok("a keyword added on each device between syncs: both survive, on both (" + kwA.join(", ") + ")")
    : fail(`keywords after concurrent adds: A=${kwA} B=${kwB}`);
  await editKw(B, { drop: "reaction" });
  await editKw(A, { set: { commentLimit: 12 } });
  await settle(B, A);
  const kwA2 = await kwOf(A);
  const kwB2 = await kwOf(B);
  !kwA2.list.some((k) => k.p === "reaction") && kwA2.list.length === 2 && kwB2.commentLimit === 12 && kwA2.commentLimit === 12
    ? ok("a keyword deleted on B is deleted on A; A's comment limit reaches B")
    : fail(`keyword delete / commentLimit: A=${JSON.stringify(kwA2)} B=${JSON.stringify(kwB2)}`);

  // The Subscriptions rules travel the same way — and survive a device that
  // has never heard of them: an older version writes its record without the
  // fields, and must not take the rules away from everyone else.
  const SUBS = ["subsMaxAgeDays", "subsHideWatched", "subsHideUpcoming"];
  const subsOf = (k) => SUBS.map((f) => k[f]);
  await editKw(A, { set: { subsMaxAgeDays: 7, subsHideWatched: true, subsHideUpcoming: true } });
  await settle(A, B);
  const reached = subsOf(await kwOf(B));
  await editKw(B, { add: "from-older-b", strip: SUBS });
  await settle(B, A);
  const [kwA3, kwB3] = [await kwOf(A), await kwOf(B)];
  const want = JSON.stringify([7, true, true]);
  JSON.stringify(reached) === want && JSON.stringify(subsOf(kwA3)) === want && JSON.stringify(subsOf(kwB3)) === want &&
  kwA3.list.some((k) => k.p === "from-older-b")
    ? ok("A's Subscriptions rules (7 days, hide watched, hide upcoming) reach B, and a record written without them (an older device's) doesn't erase them")
    : fail(`Subscriptions rules: reached B as ${JSON.stringify(reached)}; then A=${JSON.stringify(kwA3)} B=${JSON.stringify(kwB3)}`);

  // ---- never-block list: same ----
  await A.send({ type: "ALLOW_CHANNEL", id: "@keep-a" });
  await B.send({ type: "ALLOW_CHANNEL", id: "@keep-b" });
  await settle(A, B);
  const alOf = async (d) => Object.keys((await d.send({ type: "GET_BLOCKLIST" })).allowlist || {}).sort();
  const alA = await alOf(A);
  JSON.stringify(alA) === JSON.stringify(["@keep-a", "@keep-b"]) && JSON.stringify(alA) === JSON.stringify(await alOf(B))
    ? ok("a never-block entry added on each device: both survive, on both")
    : fail(`allowlist: A=${alA} B=${await alOf(B)}`);
  await A.send({ type: "DISALLOW_CHANNEL", id: "@keep-b" });
  await settle(A, B);
  JSON.stringify(await alOf(B)) === JSON.stringify(["@keep-a"])
    ? ok("removing a never-block entry on A removes it on B")
    : fail("allowlist removal didn't travel: " + (await alOf(B)));

  // ---- agreement is stable: nothing to push means no push ----
  // A merge that never quite matches what the server holds (a field one side
  // normalises and the other doesn't) pushes on every cycle — every 3 minutes
  // per device, forever, each push another history copy.
  await new Promise((r) => setTimeout(r, 5000)); // let the debounced pushes land
  await settle(A, B);
  const versionOnDisk = () => JSON.parse(readFileSync(join(dir, "data/users", USER, "state.json"), "utf8")).version;
  const vBefore = versionOnDisk();
  await settle(A, B);
  const vAfter = versionOnDisk();
  vAfter === vBefore
    ? ok(`once both devices agree, more syncing pushes nothing (still v${vAfter})`)
    : fail(`idle syncing kept pushing: v${vBefore} → v${vAfter}`);

  // ---- …and pulls nothing either: an idle poll is a 304 ----
  // The document is the whole list, and every device polls every 3 minutes:
  // pulling it each time cost a real list ~150MB a day through the server.
  const stateGets = (from) =>
    [...serverLog.slice(from).matchAll(/"GET \/xrntube\/state(?:\?\S*)? HTTP\/1\.1" (\d{3})/g)].map((m) => m[1]);
  const logSettles = () => new Promise((r) => setTimeout(r, 300));
  let mark = serverLog.length;
  await settle(A, B);
  await logSettles();
  let gets = stateGets(mark);
  gets.length >= 8 && gets.every((c) => c === "304")
    ? ok(`an idle round is answered "not modified" — ${gets.length} pulls, no list sent`)
    : fail(`idle pulls answered: ${gets.join(" ") || "none"}`);
  // Each pull is a CORS request with a login, so the browser asks first (OPTIONS) unless it has
  // the answer cached (Access-Control-Max-Age). Sent with cache: "no-store", it never used the
  // cache: every poll was two round trips, as many OPTIONS as GETs in the server's log. Now
  // only a URL it hasn't asked about yet (a new ?since=) costs one, at most one a device here.
  const preflights = [...serverLog.slice(mark).matchAll(/"OPTIONS \/xrntube\/state(?:\?\S*)? HTTP\/1\.1" 204/g)].length;
  preflights <= 2
    ? ok(`an idle round's ${gets.length} pulls cost ${preflights} preflights, not one each`)
    : fail(`an idle round's ${gets.length} pulls cost ${preflights} preflights (want at most 2)`);

  // ---- a poll alongside a pull adds nothing ----
  // The poll alarm mostly finds the worker stopped, and starting it runs
  // init(), which pulls; the alarm's onPoll() then queued a second pull behind
  // that one, and the server's log had every poll fetching the list twice. The
  // same shape without a cold start's timing (which a test can't pin down): a
  // pull under way, and a poll.
  mark = serverLog.length;
  await A.ctx.serviceWorkers()[0].evaluate(async () => {
    const s = self.XrnTube.serverSync;
    await Promise.all([s.syncNow(), s.onPoll()]);
    await new Promise((r) => setTimeout(r, 500)); // a queued rerun would pull in here
  });
  await logSettles();
  gets = stateGets(mark);
  gets.length === 1
    ? ok(`a poll that arrives with a pull under way doesn't pull again (${gets[0]})`)
    : fail(`a pull and a poll together pulled ${gets.length} times: ${gets.join(" ")}`);
  // B has pulled "not modified" all this while; A's change below must still
  // reach it — the version moved, so the server sends the document.

  // ---- the server's history, and restoring from it ----
  const beforeWipe = Object.keys(await A.list()).sort();
  await A.send({ type: "DELETE_DATA", channels: "all", videos: "all" });
  await settle(A, B);
  Object.keys(await B.list()).length === 0
    ? ok("delete everything on A empties B too (the case history exists for)")
    : fail("wipe didn't travel: " + Object.keys(await B.list()));
  // The pushes after the wipe were kept too (empty); the copy to restore is
  // the newest one that still has channels — what a user would pick.
  const hist = await B.send({ type: "SYNC_HISTORY" });
  const items = (hist && hist.ok && hist.items) || [];
  const pick = items.findIndex((it) => it.channels > 0);
  pick >= 0 && items[pick].channels === beforeWipe.length && items.every((it, i) => !i || items[i - 1].name > it.name)
    ? ok(`the server lists ${items.length} earlier copies, newest first; the last one before the wipe has all ${beforeWipe.length} channels`)
    : fail("history: " + JSON.stringify(hist).slice(0, 300));

  await B.p.locator(".page-tab[data-page='sync']").click();
  await B.p.locator("#sync-history").click();
  await B.p.locator("#modal:not([hidden]) .history-list li").first().waitFor({ timeout: 5000 });
  await B.p.locator("#modal:not([hidden]) .history-list li").nth(Math.max(0, pick)).click();
  await B.p.locator("#modal-confirm").click(); // Preview
  await B.p.locator("#modal:not([hidden]) ul.plan:not(.history-list)").waitFor({ timeout: 5000 });
  const previewText = await B.p.locator("#modal-body").innerText();
  await B.p.locator("#modal-confirm").click(); // Import
  await B.p.waitForTimeout(1000);
  await settle(B, A);
  const restoredA = Object.keys(await A.list()).sort();
  const restoredB = Object.keys(await B.list()).sort();
  /server's copy from/.test(previewText) &&
  JSON.stringify(restoredB) === JSON.stringify(beforeWipe) &&
  JSON.stringify(restoredA) === JSON.stringify(beforeWipe)
    ? ok(`restoring that copy on B brings all ${beforeWipe.length} channels back on both devices, past A's tombstones`)
    : fail(`restore: preview=${JSON.stringify(previewText.slice(0, 120))} A=${restoredA} B=${restoredB} want=${beforeWipe}`);

  // ---- a page on another site can't write with the browser's password ----
  // A browser once given the password in its own box sends it with whatever
  // another site's page sends here. The extension's requests come from another
  // origin too (it holds no host permission for the server: the syncing above
  // went out as cross-site, from chrome-extension://), and must still go.
  // If-Match names a version the server isn't at: one let through gets 412.
  const putFrom = (h) =>
    fetch(`${URL_}/state`, {
      method: "PUT",
      headers: {
        Authorization: "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64"),
        "If-Match": '"999999"',
        "Content-Type": "text/plain",
        ...h
      },
      body: '{"channels":{}}'
    }).then((r) => r.status);
  const fromElsewhere = await Promise.all(
    [
      { "Sec-Fetch-Site": "cross-site", Origin: "https://evil.example" },
      { "Sec-Fetch-Site": "same-site", Origin: "https://other.homeserver.example" },
      { Origin: "https://evil.example" } // a browser from before Sec-Fetch-Site
    ].map(putFrom)
  );
  const fromOurs = await Promise.all(
    [
      { "Sec-Fetch-Site": "cross-site", Origin: "chrome-extension://abcdefghijklmnop" },
      { "Sec-Fetch-Site": "cross-site", Origin: "moz-extension://8c2f5e7a-0000-4000-8000-000000000000" },
      { Origin: `http://127.0.0.1:${PORT}` },
      { Origin: "https://homeserver.example", "X-Forwarded-Host": "homeserver.example" },
      {}
    ].map(putFrom)
  );
  fromElsewhere.every((s) => s === 403) && fromOurs.every((s) => s === 412)
    ? ok("a PUT from another site's page is refused (403); the extensions', this host's and an app's go on")
    : fail(`cross-site PUT: from elsewhere ${fromElsewhere} (want 403s), from ours ${fromOurs} (want 412s)`);

  // ---- CORS goes to the extension's origins only ----
  // Every answer said Access-Control-Allow-Origin: *, and the preflight let any
  // origin send Authorization: any web page could have its visitors' browsers
  // try logins here and read which were right (200 or 401), a password guesser
  // spread over every visitor, each a new address to the lockout. The devices
  // above synced from chrome-extension:// all along, and still may.
  {
    const login = { Authorization: "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64") };
    const ours = ["chrome-extension://abcdefghijklmnopabcdefghijklmnop", "moz-extension://8c2f5e7a-1b2c-4d3e-8f9a-0123456789ab"];
    const notOurs = [
      "https://evil.example",
      "null", // a sandboxed frame or a file:// page
      `http://127.0.0.1:${PORT}`,
      "chrome-extension://abcdefghijklmnop", // not an extension ID's shape
      "chrome-extension://abcdefghijklmnopabcdefghijklmnop.evil.example",
      "https://chrome-extension.evil.example"
    ];
    const cors = async (origin) => {
      const o = origin ? { Origin: origin } : {};
      const got = await fetch(`${URL_}/state`, { headers: { ...login, ...o } });
      const unchanged = await fetch(`${URL_}/state?since=${versionOnDisk()}`, { headers: { ...login, ...o } });
      const preflight = await fetch(`${URL_}/state`, {
        method: "OPTIONS",
        headers: { ...o, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "authorization, if-match" }
      });
      const h = (r, name) => r.headers.get(name);
      return {
        statuses: [got.status, unchanged.status, preflight.status].join(),
        allowed: [got, unchanged, preflight].map((r) => h(r, "access-control-allow-origin")),
        varies: [got, unchanged, preflight].every((r) => /\borigin\b/i.test(h(r, "vary") || "")),
        exposed: h(got, "access-control-expose-headers"),
        preflight: [h(preflight, "access-control-allow-methods"), h(preflight, "access-control-allow-headers")]
      };
    };
    const wrong = [];
    for (const origin of ours) {
      const c = await cors(origin);
      if (
        c.statuses !== "200,304,204" ||
        !c.allowed.every((a) => a === origin) ||
        !c.varies ||
        !/ETag/.test(c.exposed || "") ||
        !/PUT/.test(c.preflight[0] || "") ||
        !/Authorization/.test(c.preflight[1] || "")
      )
        wrong.push(`${origin}: ${JSON.stringify(c)}`);
    }
    for (const origin of [...notOurs, null]) {
      const c = await cors(origin);
      if (c.statuses !== "200,304,204" || c.allowed.some((a) => a !== null) || !c.varies || c.exposed || c.preflight.some((p) => p !== null))
        wrong.push(`${origin || "no Origin"}: ${JSON.stringify(c)}`);
    }
    !wrong.length
      ? ok("CORS headers go to an extension's origin only, named, with Vary: Origin; a web page's origin, a lookalike, null or none get none, and its preflight allows nothing")
      : fail(`CORS: ${wrong.join("; ")}`);

    // In a browser: a page on another origin that tries a login here fails its
    // preflight, and the login is never sent.
    const elsewhere = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<!doctype html><title>elsewhere</title>");
    });
    await new Promise((r) => elsewhere.listen(0, "127.0.0.1", r));
    const page = await A.ctx.newPage();
    try {
      await page.goto(`http://127.0.0.1:${elsewhere.address().port}/`);
      mark = serverLog.length;
      const tried = await page.evaluate(
        ([url, auth]) =>
          fetch(url, { headers: { Authorization: auth } }).then(
            (r) => `read ${r.status}`,
            () => "blocked"
          ),
        [`${URL_}/state?from=elsewhere`, login.Authorization]
      );
      await logSettles();
      const asked = serverLog.slice(mark);
      tried === "blocked" && /"OPTIONS \/xrntube\/state\?from=elsewhere /.test(asked) && !/"GET \/xrntube\/state\?from=elsewhere /.test(asked)
        ? ok("a web page that tries a login here is stopped at the preflight: the login never reaches the server")
        : fail(`a page elsewhere sending a login: ${tried}; the server saw ${JSON.stringify(asked.slice(0, 300))}`);
    } finally {
      await page.close();
      elsewhere.close();
    }
  }

  // ---- a connection that goes quiet is let go ----
  // With no socket timeout, a client that stopped half way through its request
  // held a thread for good. Two minutes is too long to wait for here, so the
  // handler's setting is read instead.
  const quietS = Number(
    execFileSync("python3", [
      "-B", // loads the server's code without leaving server/__pycache__ behind
      "-c",
      "import importlib.util as u, sys\ns = u.spec_from_file_location('s', sys.argv[1])\nm = u.module_from_spec(s)\ns.loader.exec_module(m)\nprint(m.Handler.timeout)",
      join(EXT_PATH, "server/xrntube-sync.py")
    ]).toString()
  );
  quietS > 0 && quietS <= 600
    ? ok(`a connection that goes quiet is dropped after ${quietS} s`)
    : fail(`the server's socket timeout is ${quietS}: a stalled client holds a thread for good`);

  // ---- a gzipped PUT is inflated with the same limit as a plain one ----
  // The limit (32 MB) was checked on the compressed length only, so a few KB
  // of gzip inflated to whatever they held, in memory; and a body that wasn't
  // gzip at all raised in the handler, which dropped the connection with no
  // reply. If-Match names a version the server isn't at, so nothing is stored
  // either way: before, both got as far as that check or died on the way.
  const put = (body) =>
    fetch(`${URL_}/state`, {
      method: "PUT",
      headers: {
        Authorization: "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64"),
        "Content-Encoding": "gzip",
        "If-Match": '"999999"'
      },
      body
    }).then((r) => r.status, (e) => "no reply: " + ((e.cause && e.cause.code) || e.message));
  const notGzip = await put(Buffer.from('{"channels":{}}'));
  const bomb = await put(gzipSync(Buffer.from(JSON.stringify({ pad: "x".repeat(33 * 1024 * 1024) }))));
  const fits = await put(gzipSync(Buffer.from('{"channels":{}}')));
  notGzip === 400 && bomb === 413 && fits === 412
    ? ok("a PUT marked gzip that isn't is answered 400, one that inflates past 32 MB is refused (413), and a real one goes on to the version check")
    : fail(`gzipped PUT: not gzip ${notGzip} (want 400), 33 MB inflated ${bomb} (want 413), a real one ${fits} (want 412)`);

  // ---- a request with no password isn't held ----
  // The 2 s hold after a wrong password slows a guesser down. A request that
  // sent no password guessed nothing, and was held, with its thread, all the same.
  const timedState = async (h) => {
    const start = Date.now();
    const status = await fetch(`${URL_}/state`, { headers: { "X-Forwarded-For": "203.0.113.60", ...h } }).then((r) => r.status);
    return [status, Date.now() - start];
  };
  const [bareStatus, bareMs] = await timedState({});
  const [wrongStatus, wrongMs] = await timedState({ Authorization: "Basic " + Buffer.from(`${USER}:nope`).toString("base64") });
  bareStatus === 401 && bareMs < 1000 && wrongStatus === 401 && wrongMs >= 2000
    ? ok(`a request with no password is answered at once (${bareMs} ms); a wrong one is still held (${wrongMs} ms)`)
    : fail(`no password: ${bareStatus} after ${bareMs} ms (want 401 at once); a wrong one: ${wrongStatus} after ${wrongMs} ms (want 401 after 2 s)`);

  // ---- a user name that isn't there takes as long as a wrong password ----
  // bcrypt ran only for a name in the users file, so a 401 for one that isn't
  // came back a bcrypt check sooner, and its time told a stranger which names
  // exist. Counted in the server's own code rather than timed: a cost-4 hash
  // is too quick to tell apart from the 2 s hold.
  const checksFor = (login) =>
    Number(
      execFileSync("python3", [
        "-B",
        "-c",
        [
          "import base64, bcrypt, email.message, importlib.util as u, sys, types",
          "s = u.spec_from_file_location('s', sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)",
          "m.FAIL_DELAY_S = 0",
          "n = [0]; real = bcrypt.checkpw",
          "def counted(*a):\n    n[0] += 1\n    return real(*a)",
          "bcrypt.checkpw = counted",
          "sent = email.message.Message()",
          "sent['Authorization'] = 'Basic ' + base64.b64encode(sys.argv[3].encode()).decode()",
          "asked = types.SimpleNamespace(headers=sent, client_address=('127.0.0.1', 1))",
          "assert m.SharedLogin(sys.argv[2], 'xrntube', cookie=None).check(asked).code == 401",
          "print(n[0])"
        ].join("\n"),
        join(EXT_PATH, "server/xrntube-sync.py"),
        join(dir, "users"),
        login
      ]).toString()
    );
  const knownChecks = checksFor(`${USER}:nope`);
  const unknownChecks = checksFor("nobody:nope");
  knownChecks === 1 && unknownChecks === 1
    ? ok("a user name that isn't there costs one bcrypt check, as a wrong password does")
    : fail(`bcrypt checks: ${knownChecks} for a wrong password, ${unknownChecks} for a name that isn't there (want 1 and 1)`);

  // ---- a request line that doesn't parse gets its 400 ----
  // http.server logs it before any headers are read, and log_message looked
  // them up: AttributeError, no answer, and a traceback in the log.
  const rawReply = (bytes) =>
    new Promise((resolve) => {
      let got = "";
      const sock = connect(PORT, "127.0.0.1", () => sock.write(bytes));
      sock.on("data", (d) => (got += d));
      sock.on("close", () => resolve(got));
      sock.on("error", () => resolve(got));
      sock.setTimeout(5000, () => sock.destroy());
    });
  const garbage = await rawReply("GARBAGE\r\n\r\n");
  /^HTTP\/1\.[01] 400/.test(garbage)
    ? ok("a request line that doesn't parse is answered 400")
    : fail(`a request line that doesn't parse: ${JSON.stringify(garbage.slice(0, 80))} (want a 400)`);

  // ---- the log shows a caller's control characters escaped ----
  // The request line and X-Forwarded-For are the caller's. Written raw, an
  // escape sequence rewrote the terminal, and a \r started a line of its own
  // where xrnhub reads the log (it splits lines on \r too).
  mark = serverLog.length;
  const forgedLine = '2026-11-06_01:09:14.23919 198.51.100.66 "PUT /state HTTP/1.1" 200 -';
  await rawReply("GET /a\x1b[2Jb HTTP/1.1\r\nX-Forwarded-For: 203.0.113.70\x1b]0;hi\x07\r\n\r\n");
  await rawReply(`GET /a\r${forgedLine} HTTP/1.1\r\n\r\n`);
  await logSettles();
  const logged = serverLog.slice(mark);
  const raw = [...logged].filter((c) => c !== "\n" && (c.charCodeAt(0) < 0x20 || (c.charCodeAt(0) >= 0x7f && c.charCodeAt(0) < 0xa0)));
  !raw.length && logged.includes("203.0.113.70\\x1b]0;hi\\x07") && logged.includes("/a\\x0d2026-11-06")
    ? ok("the log shows a caller's control characters escaped, so a \\r can't start a made-up line")
    : fail(`log: ${JSON.stringify(logged.slice(0, 400))}`);

  // ---- no answer names the Python version ----
  // The Server header said "xrntube-sync/1 Python/3.x.y", error pages included.
  const serverHeaders = [
    (await fetch(`${URL_}/health`)).headers.get("server"),
    (await rawReply("PATCH /health HTTP/1.0\r\n\r\n")).match(/^server:(.*)$/im)?.[1] // http.server's own 501
  ];
  serverHeaders.every((h) => h && !/python/i.test(h))
    ? ok(`no answer names the Python version (Server: ${serverHeaders[0].trim()})`)
    : fail(`the Server header: ${JSON.stringify(serverHeaders)}`);

  // ---- a Content-Length that isn't a number gets a 400 ----
  // int() raised in the handler, and the connection closed with no reply.
  const badLength = await rawReply(
    `PUT /xrntube/state HTTP/1.0\r\nAuthorization: Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}\r\n` +
      `If-Match: "999999"\r\nContent-Length: lots\r\n\r\n{}`
  );
  /^HTTP\/1\.[01] 400/.test(badLength)
    ? ok("a Content-Length that isn't a number is answered 400")
    : fail(`a Content-Length that isn't a number: ${JSON.stringify(badLength.slice(0, 80))} (want a 400)`);

  // ---- a document nested too deep to write back gets a 400 ----
  // json.loads takes a few thousand levels (tens of thousands on Python 3.14),
  // json.dump only about a thousand. A document in between was taken, the
  // copy it replaced was kept in history/, and then writing it raised
  // RecursionError: the connection closed with no answer, after a write that
  // never happened. One deeper than json.loads takes raised RecursionError
  // from the parse, which isn't a ValueError: no answer either. Its own user,
  // so the devices' state and the logins counted below are left alone.
  {
    const putDeep = (body, version) =>
      fetch(`${URL_}/state`, {
        method: "PUT",
        headers: { Authorization: "Basic " + Buffer.from(`${DEEP_USER}:deep-pass`).toString("base64"), "If-Match": `"${version}"` },
        body
      }).then(
        async (r) => [r.status, await r.text()],
        (e) => ["no reply: " + ((e.cause && e.cause.code) || e.message), ""]
      );
    // {"channels": {"x": {"tags": [[...]]}}}: the outermost object is level 1
    const nested = (depth) => `{"channels":{"x":{"tags":${"[".repeat(depth - 3)}${"]".repeat(depth - 3)}}}}`;
    const first = await putDeep('{"channels":{}}', 0);
    const [deepStatus, deepText] = await putDeep(nested(2000), 1);
    const [deeperStatus] = await putDeep(`{"channels":${"[".repeat(100000)}${"]".repeat(100000)}}`, 1);
    const etag = (
      await fetch(`${URL_}/state`, { headers: { Authorization: "Basic " + Buffer.from(`${DEEP_USER}:deep-pass`).toString("base64") } })
    ).headers.get("etag");
    const files = readdirSync(join(dir, "data", "users", DEEP_USER));
    first[0] === 200 && deepStatus === 400 && /nested/.test(deepText) && deeperStatus === 400 && etag === '"1"' && files.join() === "state.json"
      ? ok("a document nested 2,000 or 100,000 deep is answered 400; the version stays, and no earlier copy or half-written file is left")
      : fail(
          `over-deep documents: first ${first[0]}, 2,000 deep ${deepStatus} ${JSON.stringify(deepText)}, 100,000 deep ${deeperStatus} (want 400s); ` +
            `then ETag ${etag} (want "1"), files ${files} (want state.json)`
        );

    const maxDepth = Number(
      execFileSync("python3", [
        "-B",
        "-c",
        "import importlib.util as u, sys\ns = u.spec_from_file_location('s', sys.argv[1])\nm = u.module_from_spec(s)\ns.loader.exec_module(m)\nprint(m.MAX_DEPTH)",
        join(EXT_PATH, "server/xrntube-sync.py")
      ]).toString()
    );
    const [atLimit] = await putDeep(nested(maxDepth), 1);
    const [pastLimit] = await putDeep(nested(maxDepth + 1), 2);
    atLimit === 200 && pastLimit === 400
      ? ok(`a document nested ${maxDepth} deep is taken, and one level more is refused`)
      : fail(`nested to the limit (${maxDepth}): ${atLimit} (want 200), one more: ${pastLimit} (want 400)`);

    // ---- a title holding half an emoji ----
    // JSON.stringify writes a lone surrogate as "\ud83d" and json.loads takes
    // it, but UTF-8 can't hold it: the write raised, with no answer, and the
    // same for every later push from the device whose list the title is in.
    const cut = JSON.stringify({ videos: { ANmTVYkEtLw: { title: "Cut here \ud83d", ts: 1 }, whole: { title: "Whole \u{1F600}", ts: 1 } } });
    const [half] = await putDeep(cut, 2);
    const kept = await fetch(`${URL_}/state`, { headers: { Authorization: "Basic " + Buffer.from(`${DEEP_USER}:deep-pass`).toString("base64") } });
    const videos = kept.ok ? (await kept.json()).videos : null;
    half === 200 && videos && videos.ANmTVYkEtLw.title === "Cut here \ufffd" && videos.whole.title === "Whole \u{1F600}"
      ? ok("a title holding half an emoji is taken, with a stand-in for the half; a whole one is kept as it is")
      : fail(`half an emoji in a title: ${half} (want 200), then ${JSON.stringify(videos)}`);
  }

  // ---- a state.json that can't be read ----
  // It read as "version 0, empty", so the next device to sync got an empty
  // list at version 0, took it for a reset server and pushed with If-Match
  // "0" over the damaged file: what it held was gone for good, and the
  // version count started again. Now it is moved aside, the log says so,
  // and the newest copy history/ keeps stands in, older than what the devices
  // have, so they merge with it as with a restored server.
  {
    const auth = { Authorization: "Basic " + Buffer.from(`${DAMAGED_USER}:damaged-pass`).toString("base64") };
    const put = (doc, version) =>
      fetch(`${URL_}/state`, { method: "PUT", headers: { ...auth, "If-Match": `"${version}"` }, body: JSON.stringify(doc) }).then(
        (r) => r.status
      );
    const puts = [];
    for (let v = 0; v < 3; v++) puts.push(await put({ channels: { [`UCdamaged${v}`]: { name: `Channel ${v}` } } }, v));
    const folder = join(dir, "data", "users", DAMAGED_USER);
    writeFileSync(join(folder, "state.json"), '{"version": 3, "updated": "2026-11-20T10:00:00+00:00", "data": {"chan');
    mark = serverLog.length;
    const r = await fetch(`${URL_}/state`, { headers: auth });
    const got = await r.json().catch(() => null);
    await logSettles();
    const aside = readdirSync(folder).filter((n) => n.startsWith("state.json.damaged-"));
    const kept = aside.length === 1 && readFileSync(join(folder, aside[0]), "utf8").includes('"version": 3');
    const after = await put({ channels: { UCagain: { name: "Again" } } }, 2);
    puts.join() === "200,200,200" &&
    r.status === 200 &&
    r.headers.get("etag") === '"2"' &&
    got &&
    Object.keys(got.channels || {}).join() === "UCdamaged1" &&
    kept &&
    serverLog.slice(mark).includes("state.json can't be read") &&
    after === 200
      ? ok("a state.json that can't be read is kept aside, said in the log, and the newest earlier copy (v2) answers in its place")
      : fail(
          `damaged state.json: puts ${puts}, GET ${r.status} ETag ${r.headers.get("etag")} (want "2") ` +
            `channels ${JSON.stringify(got && got.channels)}, aside ${aside} kept=${kept}, next PUT ${after}`
        );
  }

  // ---- a kept copy that can't be read ----
  // GET /history/<name> read the gzip without a net: a damaged copy raised
  // out of the handler, the connection closed with no answer, and the log got
  // a traceback. Options → Sync → Restore said only "Failed to fetch".
  {
    const auth = { Authorization: "Basic " + Buffer.from(`${DAMAGED_USER}:damaged-pass`).toString("base64") };
    const hist = join(dir, "data", "users", DAMAGED_USER, "history");
    const name = readdirSync(hist).filter((n) => n.endsWith(".json.gz")).sort()[0];
    writeFileSync(join(hist, name), "not gzip at all");
    mark = serverLog.length;
    const r = await fetch(`${URL_}/history/${name}`, { headers: auth }).catch((e) => ({ status: "no answer: " + e.message }));
    const text = typeof r.text === "function" ? await r.text() : "";
    await logSettles();
    r.status === 500 && /can't be read/.test(text) && !serverLog.slice(mark).includes("Traceback")
      ? ok("a kept copy that can't be read is answered 500 with a reason, not a dropped connection and a traceback")
      : fail(`damaged history copy: ${r.status} ${JSON.stringify(text.slice(0, 80))}, log ${JSON.stringify(serverLog.slice(mark, mark + 200))}`);
  }

  // ---- HEAD is a GET without its body ----
  // curl -I and monitors got http.server's 501 "Unsupported method", which a
  // log reader that rates every 5xx as an error shows as one. The update and
  // download files are written out by hand, so they must leave the bytes out too.
  {
    const login = `Authorization: Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}\r\n`;
    const heads = {
      "/health": [await rawReply("HEAD /xrntube/health HTTP/1.0\r\n\r\n"), 2],
      "/update/…crx": [await rawReply("HEAD /xrntube/update/xrntube-9.9.9.crx HTTP/1.0\r\n\r\n"), crxBytes.length],
      "/download/…zip": [await rawReply(`HEAD /xrntube/download/xrntube.zip HTTP/1.0\r\n${login}\r\n`), 3],
      "/state": [await rawReply(`HEAD /xrntube/state HTTP/1.0\r\n${login}\r\n`), null]
    };
    const wrong = Object.entries(heads).filter(
      ([, [got, length]]) =>
        !/^HTTP\/1\.[01] 200/.test(got) || !got.endsWith("\r\n\r\n") || (length !== null && !got.includes(`Content-Length: ${length}\r\n`))
    );
    !wrong.length
      ? ok("HEAD is answered like GET, without the body: health, an update file, a download, the state")
      : fail(`HEAD: ${wrong.map(([path, [got]]) => `${path} → ${JSON.stringify(got.slice(-60))}`).join("; ")}`);
  }

  // ---- an upload cut short, and a caller that hangs up ----
  // A device whose connection drops part way through a PUT leaves the body
  // short of its Content-Length, as the reverse proxy in front closes this
  // side too. The half that came was parsed and answered "must be a JSON
  // object", and a reset while reading ended in a traceback in the log.
  {
    const login = `Authorization: Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}\r\n`;
    const body = JSON.stringify({ channels: Array.from({ length: 400 }, (_, i) => ({ name: "cut" + i })) });
    const cutUpload = (reset) =>
      new Promise((resolve) => {
        let got = "";
        const sock = connect(PORT, "127.0.0.1", () => {
          sock.write(
            `PUT /xrntube/state HTTP/1.1\r\nHost: x\r\n${login}If-Match: "999999"\r\nContent-Type: application/json\r\n` +
              `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, body.length / 2)}`
          );
          if (reset) setTimeout(() => sock.resetAndDestroy(), 300);
          else sock.end(); // only this side: the answer can still come back
        });
        sock.on("data", (d) => (got += d));
        sock.on("close", () => resolve(got));
        sock.on("error", () => resolve(got));
        sock.setTimeout(5000, () => sock.destroy());
      });
    mark = serverLog.length;
    const halfClosed = await cutUpload(false);
    await cutUpload(true);
    await logSettles();
    const cutLog = serverLog.slice(mark);
    /^HTTP\/1\.[01] 400/.test(halfClosed) && halfClosed.includes("the upload stopped short")
      ? ok("an upload cut short is answered 400 \"the upload stopped short\", not read as a document")
      : fail(`an upload cut short: ${JSON.stringify(halfClosed.slice(-80))}`);
    !cutLog.includes("Traceback") && cutLog.includes("connection dropped: ConnectionResetError")
      ? ok("a caller that hangs up mid-upload is one line in the log, not a traceback")
      : fail(`log of a hang-up: ${JSON.stringify(cutLog.slice(0, 400))}`);
  }

  // ---- whose wrong passwords a right login clears ----
  // A right login cleared its whole address's count. Behind Funnel every
  // device comes from the same few addresses, so any device signing in, or
  // syncing with its saved password (every round sends it), gave a guesser
  // there its ten guesses back. And each login took its place in the count
  // before it was checked: two devices signing in at once at an address with
  // nine mistakes behind it, one got 429 with the right password.
  {
    const basicOf = (u, pw) => ({ Authorization: "Basic " + Buffer.from(`${u}:${pw}`).toString("base64") });
    const at = (addr, u, pw) => fetch(`${URL_}/state`, { headers: { ...basicOf(u, pw), "X-Forwarded-For": addr } }).then((r) => r.status);
    const nine = (addr, u) => Promise.all(Array.from({ length: 9 }, (_, i) => at(addr, u, "wrong" + i)));
    const z = "203.0.113.30";
    const first = await nine(z, "nobody");
    const both = await Promise.all([at(z, SLOW_USER, "slow-pass"), at(z, THIRD_USER, "third-pass")]);
    const tenth = await at(z, "nobody", "wrong9");
    const eleventh = await at(z, "nobody", "wrong10");
    first.every((s) => s === 401) && both.join() === "200,200"
      ? ok("two right logins checked at the same time, at an address with nine wrong ones behind it, both get in")
      : fail(`right logins in flight: nine wrong ${first}, then two right at once ${both}`);
    tenth === 401 && eleventh === 429
      ? ok("…and neither gave the guesser there its guesses back: the tenth wrong one is checked, the eleventh turned away")
      : fail(`after other names' right logins: tenth ${tenth}, eleventh ${eleventh} (want 401, 429)`);

    // A device syncing with a password already found right is a session, not
    // a sign-in, and clears nothing, its own name's mistakes included.
    const w = "203.0.113.31";
    await nine(w, USER);
    const synced = await at(w, USER, PASS);
    const after = [await at(w, USER, "wrong9"), await at(w, USER, "wrong10")];
    synced === 200 && after.join() === "401,429"
      ? ok("a device syncing with its known password clears nothing: the tenth wrong guess is checked, the eleventh turned away")
      : fail(`session login: ${synced}, then ${after} (want 200, then 401,429)`);

    // Held as a wrong one is, or the time would tell the two apart. The device
    // syncing there goes on at once.
    const start = Date.now();
    const locked = await at(w, USER, "wrong11");
    const lockedMs = Date.now() - start;
    const known = await at(w, USER, PASS);
    const knownMs = Date.now() - start - lockedMs;
    locked === 429 && lockedMs >= 2000 && known === 200 && knownMs < 1000
      ? ok(`a wrong login in a lockout is held like any (${lockedMs} ms), and the device syncing there goes on (${knownMs} ms)`)
      : fail(`in a lockout: ${locked} after ${lockedMs} ms (want 429 after 2 s), the known password ${known} after ${knownMs} ms (want 200 at once)`);

    // Only a few wrong logins are held at a time: each is a thread on the
    // phone, and many connections each sending a bad password parked one
    // apiece for the whole 2 s.
    const times = await Promise.all(
      Array.from({ length: 12 }, async (_, i) => {
        const t0 = Date.now();
        const status = await at(`203.0.113.${100 + i}`, USER, "spread");
        return [status, Date.now() - t0];
      })
    );
    const held = times.filter(([, ms]) => ms >= 2000).length;
    times.every(([status]) => status === 401) && held === 8
      ? ok("twelve wrong logins at once from twelve addresses: eight are held 2 s, the rest answered at once")
      : fail(`held wrong logins: ${JSON.stringify(times)}`);
  }

  // ---- device logins (Bearer xrndev_…) ----
  // The add-on held the calendar's password: the server signs in against
  // Radicale's users file, so a leaked browser profile opened every calendar.
  // A device token reaches this service and nothing else, and is revoked on
  // its own. device-tokens.json sits beside the users file (--device-users
  // names another, the shared one, on the home server).
  {
    const made = (services, user = USER) => {
      const id = randomBytes(4).toString("hex");
      const secret = randomBytes(32).toString("base64url");
      return {
        token: `xrndev_${id}_${secret}`,
        entry: { id, user, device: `test ${id}`, services, sha256: createHash("sha256").update(secret).digest("hex"), created: 1 }
      };
    };
    const tokensFile = (folder, ...ts) => writeFileSync(join(folder, "device-tokens.json"), JSON.stringify({ tokens: ts.map((t) => t.entry) }));
    const bearer = (token, addr, base = URL_) =>
      fetch(`${base}/state`, { headers: { Authorization: `Bearer ${token}`, "X-Forwarded-For": addr } });
    const here = made(["xrntube"]);
    const other = made(["xrnwal", "xrnloop"]);
    tokensFile(dir, here, other);

    const byToken = await bearer(here.token, "198.18.6.1");
    const byPassword = await fetch(`${URL_}/state`, { headers: { Authorization: "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64") } });
    const [tokenBody, passwordBody] = [await byToken.text(), await byPassword.text()];
    byToken.status === 200 && tokenBody === passwordBody && byToken.headers.get("etag") === byPassword.headers.get("etag")
      ? ok("a device token signs in as its user: the same document and version the password gets")
      : fail(`device token: ${byToken.status} ${byToken.headers.get("etag")} vs password ${byPassword.status} ${byPassword.headers.get("etag")}`);

    // Right, but for other services: 403, and never a wrong login.
    const elsewhere = [];
    for (let i = 0; i < 12; i++) elsewhere.push(await bearer(other.token, "198.18.6.2").then((r) => r.status));
    elsewhere.every((s) => s === 403)
      ? ok("a token for other services only gets 403, twelve times over: it guessed nothing, so the address isn't locked out")
      : fail(`token for other services: ${elsewhere} (want twelve 403s)`);

    // Wrong ones count like wrong passwords.
    const wrong = await Promise.all(Array.from({ length: 10 }, () => bearer(made(["xrntube"]).token, "198.18.6.3").then((r) => r.status)));
    const eleventh = await bearer(made(["xrntube"]).token, "198.18.6.3").then((r) => r.status);
    const right = await bearer(here.token, "198.18.6.3").then((r) => r.status);
    wrong.every((s) => s === 401) && eleventh === 429 && right === 200
      ? ok("ten wrong device tokens lock the address out like ten wrong passwords; a right one, which is no guess, goes on")
      : fail(`wrong device tokens: ${wrong}, one more ${eleventh}, the right one ${right} (want ten 401s, 429, 200)`);

    // A revoked token, or an old password, that an app goes on sending: every
    // round counted as another wrong login, and locked out the whole house.
    const again = [];
    const revokedThere = made(["xrntube"]).token;
    for (let i = 0; i < 3; i++) {
      again.push(...(await Promise.all(Array.from({ length: 8 }, () => bearer(revokedThere, "198.18.6.6").then((r) => r.status)))));
    }
    const beside = await fetch(`${URL_}/state`, {
      headers: { Authorization: "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64"), "X-Forwarded-For": "198.18.6.6" }
    }).then((r) => r.status);
    again.every((s) => s === 401) && beside === 200
      ? ok("a revoked token sent twenty-four times counts once: a device beside it still signs in")
      : fail(`the same wrong login again and again: ${again}, then a right one ${beside} (want 401s, then 200)`);

    // A tokens file that can't be read says nothing about a token: a 401 would
    // have the device drop a right one.
    writeFileSync(join(dir, "device-tokens.json"), "{not json");
    const unread = await bearer(here.token, "198.18.6.7").then((r) => r.status);
    tokensFile(dir, here, other);
    const readAgain = await bearer(here.token, "198.18.6.7").then((r) => r.status);
    unread === 503 && readAgain === 200
      ? ok("a token that can't be checked gets 503, not 401, and signs in once the file can be read")
      : fail(`tokens file unreadable: ${unread}, then ${readAgain} (want 503, then 200)`);

    // Revoked: refused from the very next request, no restart.
    const seen = JSON.parse(readFileSync(join(dir, "device-seen", "xrntube.json"), "utf8"));
    tokensFile(dir, other);
    const revoked = await bearer(here.token, "198.18.6.4").then((r) => r.status);
    revoked === 401 && here.entry.id in seen
      ? ok("a revoked token is refused on its next request (401), and when it was last here was written to device-seen/xrntube.json")
      : fail(`revoked token: ${revoked} (want 401); device-seen: ${JSON.stringify(seen)}`);

    // --device-users: the tokens and users of the shared users file, while the
    // password stays the one in --users.
    const shared = join(dir, "xrn-sync");
    mkdirSync(shared);
    writeFileSync(join(shared, "users"), readFileSync(join(dir, "users"), "utf8").split("\n")[0] + "\n");
    const there = made(["xrntube"]);
    tokensFile(shared, there);
    const port2 = PORT + 600;
    const second = spawn("python3", [join(EXT_PATH, "server/xrntube-sync.py"), "--port", String(port2), "--data", join(dir, "data"),
      "--users", join(dir, "users"), "--device-users", join(shared, "users")], { stdio: ["ignore", "ignore", "ignore"] });
    try {
      for (let i = 0; i < 50; i++) {
        if (await fetch(`http://127.0.0.1:${port2}/health`).then((r) => r.ok, () => false)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const base2 = `http://127.0.0.1:${port2}/xrntube`;
      const sharedToken = await bearer(there.token, "198.18.6.5", base2).then((r) => r.status);
      const besideUsers = await bearer(other.token, "198.18.6.5", base2).then((r) => r.status);
      const password2 = await fetch(`${base2}/state`, { headers: { Authorization: "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64") } }).then((r) => r.status);
      sharedToken === 200 && besideUsers === 401 && password2 === 200
        ? ok("with --device-users, the tokens beside that file sign in (not those beside --users), and the password is still --users'")
        : fail(`--device-users: its token ${sharedToken} (want 200), one beside --users ${besideUsers} (want 401), password ${password2} (want 200)`);
    } finally {
      second.kill();
    }

    // The options page: a device login pasted into its own box replaces the
    // saved password, and the device syncs with it.
    const forA = made(["xrntube"]);
    tokensFile(dir, other, forA);
    await A.p.locator(".page-tab[data-page='sync']").click();
    await A.p.locator("#sync-token").fill(forA.token);
    await A.p.locator("#sync-save").click();
    await A.p.waitForFunction(() => document.getElementById("sync-token").placeholder === "Device login (saved)", null, { timeout: 10000 }).catch(() => {});
    const savedA = (await A.p.evaluate(() => chrome.storage.local.get("bt_sync"))).bt_sync;
    const page = await A.p.evaluate(() => ({
      token: document.getElementById("sync-token").value,
      tokenHint: document.getElementById("sync-token").placeholder,
      passwordHint: document.getElementById("sync-password").placeholder,
      status: document.getElementById("sync-status").className
    }));
    mark = serverLog.length;
    const roundA = await A.send({ type: "SYNC_NOW" });
    await logSettles();
    savedA.token === forA.token && !savedA.password && !savedA.lastError && roundA.ok &&
    page.token === "" && page.tokenHint === "Device login (saved)" && page.passwordHint === "Password" && page.status === "sync-status ok" &&
    /"GET \/xrntube\/state\S* HTTP\/1\.1" (200|304)/.test(serverLog.slice(mark))
      ? ok("a device login pasted on the options page is kept instead of the password, and the device syncs with it")
      : fail(`device login from the options page: saved ${JSON.stringify({ ...savedA, token: !!savedA.token, password: !!savedA.password })}, page ${JSON.stringify(page)}, round ${JSON.stringify(roundA)}`);
  }

  // Last, since it locks this address out: ten wrong passwords (sent at once, each held 2 s) and
  // even the right one gets 429 for 15 minutes. Basic auth from a loopback peer with a forwarded
  // address counts against that address, as behind Tailscale Funnel.
  const basic = (u, pw) => ({ Authorization: "Basic " + Buffer.from(`${u}:${pw}`).toString("base64") });
  const state = (h) => fetch(`${URL_}/state`, { headers: h }).then((r) => r.status);
  const fwd = { "X-Forwarded-For": "203.0.113.7" };
  const wrong = await Promise.all(Array.from({ length: 10 }, (_, i) => state({ ...basic(USER, "nope" + i), ...fwd })));
  const lockedRight = await state({ ...basic(USER, PASS), ...fwd });
  const otherAddr = await state({ ...basic(USER, PASS), "X-Forwarded-For": "203.0.113.8" });
  wrong.every((s) => s === 401) && lockedRight === 429 && otherAddr === 200
    ? ok("ten wrong passwords lock that address out (429 even for the right one); other addresses still sign in")
    : fail(`lockout: wrong ${wrong}, then right ${lockedRight}, other address ${otherAddr}`);

  // The count was checked before bcrypt and added to after it, on a server
  // that runs each request in its own thread: thirty guesses sent at once all
  // got past a count of zero, and all thirty were checked.
  const burst = await Promise.all(
    Array.from({ length: 30 }, (_, i) => state({ ...basic(SLOW_USER, "guess" + i), "X-Forwarded-For": "203.0.113.9" }))
  );
  const checked = burst.filter((s) => s === 401).length;
  const turnedAway = burst.filter((s) => s === 429).length;
  checked === 10 && turnedAway === 20
    ? ok("thirty wrong passwords sent at once from one address: ten are checked, the other twenty turned away (429)")
    : fail(`thirty wrong passwords at once: ${checked} checked (401), ${turnedAway} turned away (429)`);

  // The count is kept for the hop the proxy itself added, the last one. A proxy that appends
  // passes the caller's own header on in front, and counted by that, each guess came from a new
  // "address" and none was ever turned away.
  const guessFrom = (forwarded, n) => state({ ...basic(USER, "nope" + n), "X-Forwarded-For": forwarded });
  const madeUp = await Promise.all(Array.from({ length: 11 }, (_, i) => guessFrom(`198.51.100.${i}, 203.0.113.20`, i)));
  madeUp.filter((s) => s === 401).length === 10 && madeUp.filter((s) => s === 429).length === 1
    ? ok("a made-up hop in front of the proxy's own doesn't make each guess a new address")
    : fail(`eleven guesses, each with its own made-up first hop: ${madeUp}`);

  // An IPv6 line has a /64 of addresses to guess from, so it is counted as one.
  const sixes = await Promise.all(Array.from({ length: 11 }, (_, i) => guessFrom(`2001:db8:1:2::${(i + 1).toString(16)}`, i)));
  const nextDoor = await guessFrom("2001:db8:1:3::1", 0);
  sixes.filter((s) => s === 401).length === 10 && sixes.filter((s) => s === 429).length === 1 && nextDoor === 401
    ? ok("an IPv6 guesser is counted as its /64, and the /64 next door isn't held")
    : fail(`eleven guesses from one IPv6 /64: ${sixes}; the /64 next door: ${nextDoor}`);

  // ---- the login block ----
  // Every xrn server carries it. An edit here would be lost at the next copy,
  // or keep a fix from reaching this one.
  const program = readFileSync(join(EXT_PATH, "server/xrntube-sync.py"), "utf8");
  const [, blockHash, block] = /^# >>> xrn shared login, sha256 (\w+) >>>\n([^]*?)^# <<< xrn shared login <<<$/m.exec(program) || [];
  block && createHash("sha256").update(block).digest("hex") === blockHash
    ? ok("the login block is the shared one, unedited")
    : fail("the login block of server/xrntube-sync.py was edited here. Every xrn server carries it: change shared/xrn_login.py in the home-server repo instead, and run its shared/login-sync");

  // The server from before the block, on the same users and tokens: what
  // signs in to one signs in to the other.
  const BEFORE = "3ecbd73";
  const old = spawnSync("git", ["-C", EXT_PATH, "show", `${BEFORE}:server/xrntube-sync.py`], { encoding: "utf8" });
  if (old.status) console.log(`  (skipped: needs commit ${BEFORE}, which a shallow clone leaves out)`);
  else {
    writeFileSync(join(dir, "before.py"), old.stdout);
    const port3 = PORT + 1200;
    const before = spawn("python3", ["-B", join(dir, "before.py"), "--port", String(port3), "--data", join(dir, "data"), "--users", join(dir, "users")], {
      stdio: ["ignore", "ignore", "ignore"]
    });
    try {
      for (let i = 0; i < 50; i++) {
        if (await fetch(`http://127.0.0.1:${port3}/health`).then((r) => r.ok, () => false)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const secret = randomBytes(32).toString("base64url");
      writeFileSync(
        join(dir, "device-tokens.json"),
        JSON.stringify({ tokens: [{ id: "0123abcd", user: USER, device: "phone", services: ["xrntube"], sha256: createHash("sha256").update(secret).digest("hex") }] })
      );
      const ways = [{ Authorization: `Bearer xrndev_0123abcd_${secret}` }, basic(USER, PASS), basic(USER, "never right")];
      const got = await Promise.all(
        [URL_, `http://127.0.0.1:${port3}/xrntube`].map((base) =>
          Promise.all(ways.map((h) => fetch(`${base}/state`, { headers: { ...h, "X-Forwarded-For": "198.18.6.9" } }).then((r) => r.status)))
        )
      );
      got.every((s) => s.join() === "200,200,401")
        ? ok("a token and a password sign in here and on the server from before the login block alike")
        : fail(`this server, then the one from before: ${JSON.stringify(got)} (want 200, 200, 401 from each)`);
    } finally {
      before.kill();
    }
  }

} catch (e) {
  fail(e.stack || String(e));
} finally {
  await A?.ctx.close().catch(() => {});
  await B?.ctx.close().catch(() => {});
  server.kill();
  if (process.exitCode) console.log("server log:\n" + serverLog.slice(-1500));
}
console.log("\nDONE");
