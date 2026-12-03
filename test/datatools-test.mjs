import { readFileSync } from "fs";
import { chromium } from "playwright";

// The data tools on the options page and the background messages behind them:
// importing without duplicating a channel stored under its other identity,
// bulk `ids` messages, DELETE_DATA + undo-by-stamp, a full backup round trip
// through the UI (channels, videos, keywords, never-block, switches), the
// per-row Delete + Undo toast, and the typed confirmation that guards
// "Delete everything".
//
// Synthetic data only, and every channel is pre-stamped with the current
// scrape version so the options page never starts a sub-count sweep: this
// file needs the extension but not the network.

const EXT_PATH = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const ctx = await chromium.launchPersistentContext(`/tmp/bt-test-${process.pid}-${Math.random().toString(36).slice(2)}`, {
  headless: false,
  acceptDownloads: true,
  viewport: { width: 1400, height: 1000 },
  args: [`--disable-extensions-except=${EXT_PATH}`, `--load-extension=${EXT_PATH}`, "--headless=new", "--no-sandbox"]
});
const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);

const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
const swErr = [];
sw.on("console", (m) => {
  if (m.type() === "error") swErr.push(m.text());
});
const extId = sw.url().split("/")[2];
const p = await ctx.newPage();
const errs = [];
p.on("pageerror", (e) => errs.push(String(e)));
await p.goto(`chrome-extension://${extId}/options/options.html`);
await p.waitForTimeout(600);

const msg = (m) => p.evaluate((mm) => chrome.runtime.sendMessage(mm), m);
const blocklist = () => msg({ type: "GET_BLOCKLIST" });
const SUBS_V = await p.evaluate(() => self.XrnTube.SUBS_SCRAPE_VERSION);
const LOOKUP_V = await p.evaluate(() => self.XrnTube.RESOLVE_LOOKUP_VERSION);
const now = Date.now();
const stamped = (extra) => ({ ts: now, subsAt: now, subsV: SUBS_V, mode: "full", whitelist: {}, ...extra });

const UC_A = "UCaaaaaaaaaaaaaaaaaaaaaa";
const UC_B = "UCbbbbbbbbbbbbbbbbbbbbbb";
const UC_C = "UCcccccccccccccccccccccc";
await msg({
  type: "IMPORT_BLOCKLIST",
  channels: {
    [UC_A]: stamped({ name: "Chan A", handle: "@ChanA" }),
    "@chanb": stamped({ name: "", ucid: UC_B }),
    [UC_C]: stamped({ name: "Chan C", subs: "3K" })
  },
  videos: { vvvvvvvvvv1: { title: "One", ts: now }, vvvvvvvvvv2: { title: "", ts: now } }
});

// ---- 1. import matches a channel by either identity ----
const r1 = await msg({
  type: "IMPORT_BLOCKLIST",
  channels: {
    "@chana": { name: "Chan A", subs: "5K", subsAt: now, subsV: SUBS_V }, // A, named by its handle
    [UC_B]: { name: "Real B" } // B, named by its UC id
  },
  videos: { vvvvvvvvvv2: { title: "Two" } }
});
let bl = await blocklist();
r1.added.channels === 0 && Object.keys(bl.channels).length === 3
  ? ok("a channel named by its other identity is matched, not duplicated")
  : fail(`import duplicated: ${JSON.stringify(r1)} keys=${Object.keys(bl.channels).join(",")}`);
bl.channels[UC_A].subs === "5K" && bl.channels["@chanb"].name === "Real B" && bl.videos.vvvvvvvvvv2.title === "Two"
  ? ok(`…and fills in what the existing entry lacked (enriched=${r1.enriched})`)
  : fail("enrichment missing: " + JSON.stringify([bl.channels[UC_A], bl.channels["@chanb"], bl.videos.vvvvvvvvvv2]));

// ---- 2. bulk `ids` messages ----
await msg({ type: "SET_CHANNEL_MODE", ids: [UC_A, "@chanb"], mode: "exceptWhitelist" });
await msg({ type: "SET_ENTRY_HIDDEN", kind: "video", ids: ["vvvvvvvvvv1", "vvvvvvvvvv2"], hidden: true });
await msg({ type: "ALLOW_CHANNEL", ids: ["@allowx", "@allowy"] });
bl = await blocklist();
bl.channels[UC_A].mode === "exceptWhitelist" && bl.channels["@chanb"].mode === "exceptWhitelist" && bl.channels[UC_C].mode === "full"
  ? ok("SET_CHANNEL_MODE takes ids and touches only those")
  : fail("bulk mode: " + JSON.stringify(Object.values(bl.channels).map((e) => e.mode)));
bl.videos.vvvvvvvvvv1.hidden && bl.videos.vvvvvvvvvv2.hidden
  ? ok("SET_ENTRY_HIDDEN takes ids")
  : fail("bulk hide: " + JSON.stringify(bl.videos));
bl.allowlist["@allowx"] && bl.allowlist["@allowy"]
  ? ok("ALLOW_CHANNEL takes ids in one write")
  : fail("bulk allow: " + JSON.stringify(bl.allowlist));
await msg({ type: "SET_ENTRY_HIDDEN", kind: "video", ids: ["vvvvvvvvvv1", "vvvvvvvvvv2"], hidden: false });

// ---- 3. DELETE_DATA + restore by stamp ----
const d1 = await msg({ type: "DELETE_DATA", channels: [UC_A], videos: ["vvvvvvvvvv1"] });
bl = await blocklist();
!bl.channels[UC_A] && !bl.videos.vvvvvvvvvv1 && d1.removed.channels === 1 && d1.removed.videos === 1
  ? ok("DELETE_DATA removes exactly the listed entries")
  : fail("delete listed: " + JSON.stringify(d1));
const tombs = (await p.evaluate(() => chrome.storage.local.get("bt_tombstones"))).bt_tombstones || {};
tombs["channel:" + UC_A] && tombs["video:vvvvvvvvvv1"]
  ? ok("…and tombstones them so the sync merge propagates it")
  : fail("no tombstones: " + JSON.stringify(tombs));
// Another removal lands on top, so restoring by index 0 would undo the wrong one.
const d2 = await msg({ type: "UNBLOCK_VIDEO", id: "vvvvvvvvvv2" });
await msg({ type: "RESTORE_UNBLOCK", ts: d1.undoTs });
bl = await blocklist();
bl.channels[UC_A] && bl.channels[UC_A].mode === "exceptWhitelist" && bl.videos.vvvvvvvvvv1 && !bl.videos.vvvvvvvvvv2
  ? ok("RESTORE_UNBLOCK {ts} restores that record (mode intact), not the newest one")
  : fail("restore by ts: " + JSON.stringify({ ch: bl.channels[UC_A], v: Object.keys(bl.videos) }));
await msg({ type: "RESTORE_UNBLOCK", ts: d2.undoTs });

// keywords + never-block go in the same undo record
await p.evaluate(() =>
  chrome.storage.local.set({ bt_keywords: { list: [{ p: "foo", re: false }, { p: "ba+r", re: true }], ts: Date.now(), durMinSec: 30, durMaxSec: 0, commentLimit: 20, subsMaxAgeDays: 5 } })
);
const d3 = await msg({ type: "DELETE_DATA", keywords: true, allowlist: true });
let kw = (await p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
bl = await blocklist();
kw.list.length === 0 && kw.durMinSec === 30 && kw.subsMaxAgeDays === 5 && Object.keys(bl.allowlist).length === 0
  ? ok("DELETE_DATA clears keywords (length rule and Subscriptions limit kept) and the never-block list")
  : fail("keyword/allow delete: " + JSON.stringify({ kw, allow: bl.allowlist }));
await msg({ type: "RESTORE_UNBLOCK", ts: d3.undoTs });
kw = (await p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
bl = await blocklist();
kw.list.length === 2 && bl.allowlist["@allowx"]
  ? ok("…and the undo brings both back")
  : fail("keyword/allow restore: " + JSON.stringify({ kw, allow: bl.allowlist }));

// ---- 4. backup round trip through the UI ----
await p.reload();
await p.waitForTimeout(800);
// flip one switch so the backup has something non-default to restore
await p.evaluate(() => chrome.storage.sync.set({ bt_settings: { removeRelated: false } }));
const before = await blocklist();
await p.locator('.page-tab[data-page="data"]').click();
const [download] = await Promise.all([p.waitForEvent("download", { timeout: 5000 }), p.click("#export-btn")]);
const backup = JSON.parse(readFileSync(await download.path(), "utf8"));
backup.format === "xrntube-backup" &&
Object.keys(backup.channels).length === Object.keys(before.channels).length &&
backup.keywords.list.length === 2 &&
backup.keywords.subsMaxAgeDays === 5 &&
backup.allowlist["@allowx"] &&
backup.settings.removeRelated === false
  ? ok(`backup holds channels, videos, keywords, never-block and switches (${download.suggestedFilename()})`)
  : fail("backup contents: " + JSON.stringify(Object.keys(backup)));

// wipe, via the guarded button
await p.click("#danger-all");
await p.waitForSelector("#modal:not([hidden])");
(await p.locator("#modal-confirm").isDisabled())
  ? ok("“Delete everything” stays disabled until the word is typed")
  : fail("Delete everything confirm was enabled without typing");
await p.fill("#modal-body input", "delete");
await p.click("#modal-confirm");
await p.waitForTimeout(800);
await p.evaluate(() => chrome.storage.sync.set({ bt_settings: {} }));
// the wipe keeps the limits, so take one away to see the import bring it back
await p.evaluate(() =>
  chrome.storage.local.get("bt_keywords").then((r) => chrome.storage.local.set({ bt_keywords: { ...r.bt_keywords, subsMaxAgeDays: 0 } }))
);
bl = await blocklist();
kw = (await p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
Object.keys(bl.channels).length === 0 && Object.keys(bl.videos).length === 0 && kw.list.length === 0 && Object.keys(bl.allowlist).length === 0
  ? ok("Delete everything empties channels, videos, keywords and never-block")
  : fail("wipe left things behind");

// restore from the file
await p.setInputFiles("#import-input", { name: "backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backup)) });
await p.waitForSelector("#modal:not([hidden])");
const planRows = await p.locator("#modal-body .plan > li").count();
planRows >= 5
  ? ok(`import preview lists ${planRows} parts to choose from`)
  : fail("import preview rows: " + planRows);
await p.click("#modal-confirm");
await p.waitForTimeout(1500);
bl = await blocklist();
kw = (await p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
const settings = (await p.evaluate(() => chrome.storage.sync.get("bt_settings"))).bt_settings;
Object.keys(bl.channels).length === Object.keys(before.channels).length &&
Object.keys(bl.videos).length === Object.keys(before.videos).length &&
bl.channels["@chanb"].ucid === UC_B &&
bl.channels[UC_A].mode === "exceptWhitelist" &&
kw.list.length === 2 &&
kw.commentLimit === 20 &&
kw.subsMaxAgeDays === 5 &&
bl.allowlist["@allowx"] &&
settings.removeRelated === false
  ? ok("importing the backup restores all of it — identities, modes, keywords, limits, never-block, switches")
  : fail("round trip lost something: " + JSON.stringify({ ch: Object.keys(bl.channels), kw, settings }));

// ---- 4b. the Subscriptions age limit, set on the Keywords page ----
await p.locator('.page-tab[data-page="keywords"]').click();
await p.fill("#subs-age", "3");
await p.click("#subs-age-save");
await p.waitForTimeout(400);
const subsSet = (await p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
await p.fill("#subs-age", "");
await p.click("#subs-age-save");
await p.waitForTimeout(400);
const subsOff = (await p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
subsSet.subsMaxAgeDays === 3 && subsOff.subsMaxAgeDays === 0 && subsOff.list.length === 2 && subsOff.commentLimit === 20
  ? ok("the Subscriptions age limit saves from its own field (3 days, then blank = off), leaving the rest of the record alone")
  : fail(`Subscriptions limit field: set=${JSON.stringify(subsSet)} off=${JSON.stringify(subsOff)}`);
await p.check("#subs-watched");
await p.check("#subs-upcoming");
await p.waitForTimeout(400);
const subsBoxes = (await p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
await p.uncheck("#subs-upcoming");
await p.waitForTimeout(400);
const subsBoxOff = (await p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
await p.reload();
await p.locator('.page-tab[data-page="keywords"]').click();
const shown = await p.evaluate(() => [document.getElementById("subs-watched").checked, document.getElementById("subs-upcoming").checked]);
subsBoxes.subsHideWatched === true && subsBoxes.subsHideUpcoming === true && subsBoxOff.subsHideUpcoming === false &&
subsBoxOff.subsHideWatched === true && JSON.stringify(shown) === "[true,false]" && subsBoxOff.list.length === 2
  ? ok("hide watched / hide upcoming save as they're ticked, untick on their own, and show as saved after a reload")
  : fail(`Subscriptions boxes: on=${JSON.stringify(subsBoxes)} off=${JSON.stringify(subsBoxOff)} shown=${JSON.stringify(shown)}`);

// ---- 4c. a keyword save the browser refuses ----
// The write was never caught: a paste still toasted "Added 2 keywords", the
// page kept the unsaved items, and every later save of the length, comment or
// Subscriptions rules carried them into the same refusal until a reload.
await p.locator('.page-tab[data-page="keywords"]').click();
await p.evaluate(() => {
  for (const area of [chrome.storage.local, chrome.storage.sync]) {
    const real = area.set.bind(area);
    area.__realSet = real;
    area.set = (items, ...rest) => (items && "bt_keywords" in items ? Promise.reject(new Error("QUOTA_BYTES quota exceeded")) : real(items, ...rest));
  }
});
const toastTexts = () => p.locator(".toast span").allTextContents();
await p.evaluate(() => {
  const dt = new DataTransfer();
  dt.setData("text", "unsaved one\nunsaved two");
  document.getElementById("kw-input").dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
});
await p.waitForTimeout(400);
const afterPaste = await toastTexts();
const rowsShown = await p.locator("#kw-list > li").count();
await p.fill("#dur-min", "45");
await p.click("#dur-save");
await p.waitForTimeout(400);
const afterLength = await toastTexts();
await p.evaluate(() => {
  for (const area of [chrome.storage.local, chrome.storage.sync]) area.set = area.__realSet;
});
await p.fill("#dur-min", "45");
await p.click("#dur-save");
await p.waitForTimeout(400);
const savedAfter = (await p.evaluate(() => chrome.storage.local.get("bt_keywords"))).bt_keywords;
afterPaste.some((t) => t.startsWith("Not saved")) && !afterPaste.some((t) => /^Added/.test(t)) && rowsShown === 2
  ? ok("a paste the browser refuses says it wasn't saved, not \"Added\", and the list shows what's stored")
  : fail("refused paste: " + JSON.stringify({ afterPaste, rowsShown }));
afterLength.filter((t) => t.startsWith("Not saved")).length >= 2 && !afterLength.includes("Length rule saved.")
  ? ok("…a length save refused the same way says so too")
  : fail("refused length save: " + JSON.stringify(afterLength));
savedAfter.durMinSec === 45 && savedAfter.list.length === 2 && !savedAfter.list.some((k) => /unsaved/.test(k.p))
  ? ok("…and once the browser takes writes again, the next save stores the length alone, without the refused keywords")
  : fail("save after the refusals: " + JSON.stringify(savedAfter));
await p.fill("#dur-min", "30");
await p.click("#dur-save");
await p.waitForTimeout(300);

// ---- 5. per-row Delete + Undo toast ----
await p.locator('.page-tab[data-page="blocklist"]').click();
await p.waitForTimeout(300);
const row = p.locator(`#channel-list .channel-row[data-id="${UC_C}"]`);
await row.locator(".unblock-btn").click();
await p.waitForTimeout(800);
bl = await blocklist();
const goneNow = !bl.channels[UC_C];
await p.locator(".toast button", { hasText: "Undo" }).first().click();
await p.waitForTimeout(800);
bl = await blocklist();
goneNow && bl.channels[UC_C] && bl.channels[UC_C].subs === "3K"
  ? ok("row Delete removes the channel and the toast's Undo puts it back whole")
  : fail(`row delete/undo: deleted=${goneNow} back=${JSON.stringify(bl.channels[UC_C])}`);

// ---- 6. what pasted text is read as ----
const parsed = await p.evaluate(() =>
  parseTargets(
    "@SomeOne https://www.youtube.com/@Other/videos UCdddddddddddddddddddddd, https://youtu.be/abcdefghijk " +
      "https://www.youtube.com/watch?v=zzzzzzzzzzz&ab_channel=X https://www.youtube.com/c/Legacy what"
  )
);
JSON.stringify(parsed.channels) === JSON.stringify(["@someone", "@other", "UCdddddddddddddddddddddd"]) &&
JSON.stringify(parsed.videos) === JSON.stringify(["abcdefghijk", "zzzzzzzzzzz"]) &&
parsed.unknown.length === 2
  ? ok("pasted text: handles, channel links, UC ids, video links — /c/ links and junk reported, never guessed")
  : fail("parseTargets: " + JSON.stringify(parsed));

// ---- 7. the age rule saves as you go ----
// It used to need a separate Save click after ticking the box; a rule ticked
// and never saved looked set while blocking nothing.
await p.locator('.page-tab[data-page="blocklist"]').click();
const rowA = () => p.locator(`#channel-list .channel-row[data-id="${UC_A}"]`);
await rowA().locator(".row-more-btn").click();
await rowA().locator("details.whitelist-details > summary").click();
await rowA().locator(".age-rule input[type=checkbox]").check();
await p.waitForTimeout(600);
const ageAfterTick = (await blocklist()).channels[UC_A].blockOlderThanDays;
await rowA().locator(".age-days").fill("1");
await rowA().locator(".age-days").press("Tab");
await p.waitForTimeout(600);
const ageAfterEdit = (await blocklist()).channels[UC_A].blockOlderThanDays;
await rowA().locator(".age-rule input[type=checkbox]").uncheck();
await p.waitForTimeout(600);
const ageAfterUntick = (await blocklist()).channels[UC_A].blockOlderThanDays;
ageAfterTick === 7 && ageAfterEdit === 1 && !ageAfterUntick
  ? ok("age rule: ticking saves it (7), editing the days saves (1), unticking clears it")
  : fail(`age rule saves: tick=${ageAfterTick} edit=${ageAfterEdit} untick=${ageAfterUntick}`);

// ---- 8. delete the channels the lookup couldn't use ----
// One of each: gone, looked up with one identity found, identified with no
// count, live but hiding its count, not looked up yet, and healthy. Only the
// gone one is pre-selected — the rest still block, and the one-identity group
// is mostly lookups YouTube was throttling, which get retried; the
// not-yet-looked-up one must never be offered at all.
await msg({ type: "DELETE_DATA", channels: "all", videos: "all" });
const C = (n) => "UC" + String(n).padStart(22, "c");
await msg({
  type: "IMPORT_BLOCKLIST",
  channels: {
    [C(1)]: stamped({ name: "Gone one", gone: true, subs: "n/a" }),
    [C(2)]: stamped({ name: "One-ID one" }), // looked up: no count, no @handle
    [C(3)]: stamped({ name: "Hidden one", subs: "hidden", handle: "@hiddenone" }),
    [C(4)]: { name: "Pending one", ts: now, mode: "full", whitelist: {} }, // never looked up
    [C(5)]: stamped({ name: "Healthy one", subs: "1.2M", handle: "@healthyone" }),
    [C(6)]: stamped({ name: "Uncounted one", handle: "@uncounted" }) // both IDs, no count
  },
  videos: {}
});
await p.waitForTimeout(600);
await p.locator('.page-tab[data-page="data"]').click();
await p.click("#danger-failed");
await p.waitForSelector("#modal:not([hidden])");
const offered = await p.evaluate(() =>
  [...document.querySelectorAll("#modal-body .plan > li")].map((li) => ({
    title: li.querySelector(".plan-title").textContent,
    checked: li.querySelector("input").checked
  }))
);
JSON.stringify(offered) ===
JSON.stringify([
  { title: "Gone — 1", checked: true },
  { title: "Only one ID found — 1", checked: false },
  { title: "No sub count — 1", checked: false },
  { title: "Hide their sub count — 1", checked: false }
])
  ? ok("cleanup offers gone (pre-selected), one-ID, no-count and hidden-count (opt-in), never a not-yet-looked-up one")
  : fail("cleanup groups: " + JSON.stringify(offered));
const retryNote = await p.locator("#modal-body .plan > li", { hasText: "Only one ID found" }).textContent();
/being looked up again/.test(retryNote)
  ? ok("…and says the one-ID channels are being looked up again, so wait rather than delete")
  : fail("one-ID group note: " + retryNote);
await p.click("#modal-confirm");
await p.waitForTimeout(800);
bl = await blocklist();
const left = Object.keys(bl.channels).sort();
JSON.stringify(left) === JSON.stringify([C(2), C(3), C(4), C(5), C(6)].sort())
  ? ok("…and deletes exactly the selected group")
  : fail("left after cleanup: " + JSON.stringify(left));
await p.locator(".toast button", { hasText: "Undo" }).first().click();
await p.waitForTimeout(800);
Object.keys((await blocklist()).channels).length === 6
  ? ok("…and Undo brings them back")
  : fail("undo after cleanup didn't restore");
await p.locator('.page-tab[data-page="blocklist"]').click();

// ---- 8b. a channel left with one identity is looked up again ----
// YouTube is faked: every channel page this profile's worker asks for is a
// synthetic one — a full header for the channel that now resolves, and a page
// with no header at all (what a throttled sweep got) for the other.
const R = (n) => "UC" + String(n).padStart(22, "r");
const DAY = 864e5;
const channelPage = (ucid, handle) =>
  `<html><head><link rel="canonical" href="https://www.youtube.com/channel/${ucid}"></head><body><script>var ytInitialData = ` +
  `{"header":{"pageHeaderRenderer":{"pageTitle":"Resolved","content":{"pageHeaderViewModel":{"metadata":{"contentMetadataViewModel":{` +
  `"metadataRows":[{"metadataParts":[{"text":{"content":"${handle}"}}]},{"metadataParts":[{"text":{"content":"1.2M subscribers"}},` +
  `{"text":{"content":"300 videos"}}]}],"delimiter":" • "}}}}}}};</script>` + " ".repeat(13000) + "</body></html>";
const asked = [];
await ctx.route("https://www.youtube.com/**", (route) => {
  const url = route.request().url();
  asked.push(url);
  if (url.includes(R(1))) return route.fulfill({ status: 200, contentType: "text/html", body: channelPage(R(1), "@retriedone") });
  if (url.includes(R(5))) return route.fulfill({ status: 200, contentType: "text/html", body: channelPage(R(5), "@retriedfive") });
  return route.fulfill({ status: 200, contentType: "text/html", body: "<html><body>nothing here</body></html>" });
});
await msg({ type: "DELETE_DATA", channels: "all", videos: "all" });
await msg({
  type: "IMPORT_BLOCKLIST",
  channels: {
    [R(1)]: stamped({ name: "Due", subsAt: now - 4 * DAY }), // one ID, looked up days ago: due
    [R(2)]: stamped({ name: "Out of tries", subsAt: now - 4 * DAY, idTries: 3, idTriesV: LOOKUP_V }),
    [R(3)]: stamped({ name: "Just tried", subsAt: now - 3600e3 }), // one ID, but tried an hour ago
    [R(4)]: { name: "Never looked up", ts: now, mode: "full", whitelist: {} }, // gets a headerless page
    // Out of tries, all of them made by the lookup before it read handles
    // with letters outside ASCII (no `idTriesV`): those tries don't count.
    [R(5)]: stamped({ name: "Out of tries before the handle fix", subsAt: now - 4 * DAY, idTries: 3 })
  },
  videos: {}
});
await p.reload(); // opening the page is what queues lookups
for (let i = 0; i < 60; i++) {
  const { sweep } = await msg({ type: "GET_SWEEP" });
  if (!sweep.queued && sweep.finishedAt) break;
  await p.waitForTimeout(500);
}
const after = (await blocklist()).channels;
const askedFor = (id) => asked.some((u) => u.includes(id));
after[R(1)].handle === "@retriedone" && after[R(1)].subs === "1.2M" && after[R(1)].idTries === undefined
  ? ok("a one-ID channel looked up days ago is asked again on opening the page — and pairs up (handle, count, no tries left to count)")
  : fail("retry of a due one-ID channel: " + JSON.stringify(after[R(1)]));
!askedFor(R(2)) && !askedFor(R(3)) && after[R(2)].subsAt === now - 4 * DAY && after[R(3)].subsAt === now - 3600e3
  ? ok("…but not one out of tries, nor one tried an hour ago")
  : fail(`retry gate: asked R2=${askedFor(R(2))} R3=${askedFor(R(3))}`);
askedFor(R(4)) && !after[R(4)].subsAt && !after[R(4)].idTries
  ? ok("a page with no channel header that yielded nothing is not recorded as a lookup (it's asked again later)")
  : fail("headerless page recorded: " + JSON.stringify(after[R(4)]));
askedFor(R(5)) && after[R(5)].handle === "@retriedfive" && after[R(5)].idTries === undefined
  ? ok("a one-ID channel that ran out of tries before the lookup read every handle is asked again, and pairs up")
  : fail(`out of tries before the handle fix: asked=${askedFor(R(5))} ` + JSON.stringify(after[R(5)]));
await ctx.unroute("https://www.youtube.com/**");

// ---- 9. one channel stored twice is folded into one once it's paired ----
// "@dupchan" (video-only, blocked first) and its UC id (a full block, with a
// newer sub count) sit side by side until something links them. An import that
// reveals @dupchan's UC id must fold them: the earlier entry survives, the
// stricter mode wins, the newer count and both identities are kept, and the
// folded key gets a tombstone so other devices drop it too.
await msg({ type: "DELETE_DATA", channels: "all", videos: "all" });
const DUP_UC = "UCdup" + "x".repeat(19);
await msg({
  type: "IMPORT_BLOCKLIST",
  channels: {
    "@dupchan": { name: "Dup", ts: 1000, mode: "exceptWhitelist", whitelist: { vvvvvvvvvv1: "kept" }, subs: "1K", subsAt: 1000, subsV: SUBS_V },
    [DUP_UC]: { name: "", ts: 2000, mode: "full", subs: "5K", subsAt: 2000, subsV: SUBS_V }
  },
  videos: {}
});
const beforeFold = Object.keys((await blocklist()).channels).length;
const foldRes = await msg({ type: "IMPORT_BLOCKLIST", channels: { "@dupchan": { ucid: DUP_UC } }, videos: {} });
const folded = (await blocklist()).channels;
const dupTombs = (await p.evaluate(() => chrome.storage.local.get("bt_tombstones"))).bt_tombstones || {};
const f = folded["@dupchan"];
beforeFold === 2 && foldRes.folded === 1 && Object.keys(folded).length === 1 && f && f.ucid === DUP_UC
  ? ok("two entries for one channel fold into the earlier one once their identities are paired")
  : fail(`fold: before=${beforeFold} res=${JSON.stringify(foldRes)} left=${JSON.stringify(folded)}`);
f && f.mode === "full" && f.subs === "5K" && f.name === "Dup" && dupTombs["channel:" + DUP_UC]
  ? ok("…the stricter mode and newer sub count win, the name is kept, the folded key is tombstoned")
  : fail("fold result: " + JSON.stringify(f) + " tomb=" + !!dupTombs["channel:" + DUP_UC]);

// ---- 10. handles with letters outside ASCII, read whole and cut off ----
// A handle key is percent-encoded (@caf%C3%A9), and the page showed it that
// way wherever it had no name to show. And a version before 2.1.9 stored such
// a handle cut at its first letter outside ASCII: "@Tr" for @Trần…, which no
// handle can be, and which blocks someone else. Nothing on the page said so.
await msg({ type: "DELETE_DATA", channels: "all", videos: "all", allowlist: true });
await msg({
  type: "IMPORT_BLOCKLIST",
  channels: { "@caf%C3%A9": stamped({ name: "" }), "@Tr": stamped({ name: "Trần Văn B" }), "@okchan": stamped({ name: "Ok" }) },
  videos: {},
  allowlist: { "@ph%E1%BB%9F": { note: "" } }
});
await p.reload();
await p.waitForTimeout(600);
const rowOf = (id) => p.locator(`#channel-list .channel-row[data-id="${id}"]`);
const cafeName = await rowOf("@caf%C3%A9").locator(".item-name").textContent();
const cafeTip = await rowOf("@caf%C3%A9").locator(".item-name").getAttribute("title");
cafeName === "@café" && cafeTip === "@café"
  ? ok("a channel with no name shows its handle as it reads, @café, not @caf%C3%A9")
  : fail(`encoded handle shown as ${JSON.stringify(cafeName)} (title ${JSON.stringify(cafeTip)})`);
await p.fill("#search", "café");
await p.waitForTimeout(400);
const found = await p.locator("#channel-list .channel-row").evaluateAll((rows) => rows.map((r) => r.dataset.id));
await p.fill("#search", "");
await p.waitForTimeout(400);
JSON.stringify(found) === JSON.stringify(["@caf%C3%A9"])
  ? ok("…and a search for café finds it")
  : fail("search for café found " + JSON.stringify(found));
const tagged = await p.locator("#channel-list .channel-row:has(.cut-tag)").evaluateAll((rows) => rows.map((r) => r.dataset.id));
const note = (await p.locator("#cut-note").isVisible()) ? await p.locator("#cut-note").textContent() : null;
JSON.stringify(tagged) === JSON.stringify(["@Tr"]) && note && note.includes("1 channel (Trần Văn B)")
  ? ok("a key cut off before 2.1.9 is marked on its row, and a note above the list names it")
  : fail(`cut-off marks: rows ${JSON.stringify(tagged)}, note ${JSON.stringify(note)}`);
await p.locator("#cut-note button", { hasText: "Show them" }).click();
await p.waitForTimeout(300);
const listed = await p.locator("#channel-list .channel-row").evaluateAll((rows) => rows.map((r) => r.dataset.id));
JSON.stringify(listed) === JSON.stringify(["@Tr"]) && (await p.locator("#filter-by").inputValue()) === "cut"
  ? ok("…whose Show them lists just those")
  : fail("Show them listed " + JSON.stringify(listed));
await p.selectOption("#filter-by", "all");
await p.locator('.page-tab[data-page="allowlist"]').click();
await p.waitForTimeout(300);
const allowShown = await p.locator("#allow-list .item-name").allTextContents();
JSON.stringify(allowShown) === JSON.stringify(["@phở"])
  ? ok("a never-block handle shows as it reads too")
  : fail("never-block list shows " + JSON.stringify(allowShown));
await p.locator('.page-tab[data-page="blocklist"]').click();

errs.length === 0 ? ok("no options-page errors") : fail("page errors: " + errs.join(" | "));
swErr.length === 0 ? ok("no service worker errors") : fail("SW errors: " + swErr.join(" | "));
await ctx.close();
console.log("\nDONE");
