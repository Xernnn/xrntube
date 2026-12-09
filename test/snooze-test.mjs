import { chromium } from "playwright";

// Snoozing a channel ("Block … for 7 days / 30 days"), offline: every
// youtube.com request is answered with a synthetic page, so content.js's ⋮
// rows run on a tile as they would on YouTube, and the background is asked
// through the options page and the worker itself.
//
//   - the ⋮ menu offers the snooze as one row with a button per length,
//     beside the block for good; a length blocks the channel in full with an
//     end date (`until`) and removes the tile, and the alarm is set for it
//   - the options page shows the day it comes back
//   - blocked again for good, the end date goes; snoozed again, it moves; a
//     channel blocked for good isn't made a snooze by the menu
//   - when the end passes, the entry goes with a tombstone, so the removal
//     syncs; with sync on, only once this device has read the server's copy
//     after the end (a device that slept through another making it permanent
//     would otherwise unblock it everywhere)
//   - with sync refused (or failing for an hour past the end), it ends here
//     all the same, without a tombstone, so the server's copy still decides
//
// The menu's live half (YouTube's own popup) is tilemenu-test's.

const EXT_PATH = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const ctx = await chromium.launchPersistentContext(`/tmp/bt-test-${process.pid}-${Math.random().toString(36).slice(2)}`, {
  headless: false,
  viewport: { width: 1200, height: 900 },
  args: [`--disable-extensions-except=${EXT_PATH}`, `--load-extension=${EXT_PATH}`, "--headless=new", "--no-sandbox"]
});
const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);
const DAY = 24 * 3600 * 1000;

const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
const extId = sw.url().split("/")[2];

// A search page with two tiles, each with YouTube's ⋮ button, and a popup
// that opens on it the way YouTube's dropdown does.
const tile = (id, handle, name) => `
  <yt-lockup-view-model>
    <a href="/watch?v=${id}">thumb</a>
    <h3><a href="/watch?v=${id}">Upload ${id}</a></h3>
    <yt-content-metadata-view-model>
      <div><span><a href="/${handle}">${name}</a></span></div>
      <div><span>1K views • 3 days ago</span></div>
    </yt-content-metadata-view-model>
    <button class="ytLockupMetadataViewModelMenuButton" id="menu-${id}">⋮</button>
  </yt-lockup-view-model>`;
const page = `<!doctype html><html><body><ytd-app><div id="contents">
  ${tile("snoozevid01", "@snoozechan", "Snooze Chan")}
  ${tile("keepvideo01", "@keepchan", "Keep Chan")}
</div></ytd-app>
<script>
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".ytLockupMetadataViewModelMenuButton")) return;
    setTimeout(() => {
      document.querySelector("ytd-popup-container")?.remove();
      document.body.insertAdjacentHTML("beforeend",
        '<ytd-popup-container><tp-yt-iron-dropdown style="display:block"><ytd-menu-popup-renderer style="display:block">' +
        '<div id="items"><tp-yt-paper-item style="display:block;height:36px">Save</tp-yt-paper-item></div>' +
        '</ytd-menu-popup-renderer></tp-yt-iron-dropdown></ytd-popup-container>');
    }, 50);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") document.querySelector("ytd-popup-container")?.remove();
  }, true);
</script></body></html>`;
await ctx.route(/^https:\/\/(www|m)\.youtube\.com\//, (route) =>
  route.request().resourceType() === "document" && new URL(route.request().url()).pathname === "/results"
    ? route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: page })
    : route.fulfill({ status: 404, body: "" })
);

const store = () => sw.evaluate(() => chrome.storage.local.get(["bt_blocklist", "bt_tombstones"]));
const setStore = (bl, tomb = {}) => sw.evaluate(([bl, tomb]) => chrome.storage.local.set({ bt_blocklist: bl, bt_tombstones: tomb }), [bl, tomb]);

try {
  const p = await ctx.newPage();
  await p.goto("https://www.youtube.com/results?search_query=x");
  await p.waitForTimeout(1500);

  // ---- the ⋮ rows ----
  await p.click("#menu-snoozevid01");
  await p.waitForSelector("bt-tile-menu", { timeout: 4000 });
  const rows = await p.evaluate(() =>
    [...document.querySelectorAll("bt-tile-menu .bt-menu-row")].map((r) => ({
      text: r.querySelector(".bt-menu-text").firstChild.textContent,
      chips: [...r.querySelectorAll(".bt-menu-chip")].map((c) => c.textContent),
      button: r.tagName === "BUTTON"
    }))
  );
  const snoozeRow = rows.find((r) => r.chips.length);
  rows.some((r) => r.text === "Block channel: Snooze Chan" && r.button) &&
  snoozeRow &&
  snoozeRow.text === "Block Snooze Chan for" &&
  JSON.stringify(snoozeRow.chips) === JSON.stringify(["7 days", "30 days"]) &&
  !snoozeRow.button
    ? ok('the ⋮ menu offers "Block Snooze Chan for [7 days] [30 days]" as one row beside the block for good')
    : fail("menu rows: " + JSON.stringify(rows));

  const before = Date.now();
  await p.click("bt-tile-menu .bt-menu-chip >> text=7 days");
  await p.waitForTimeout(800);
  const after = Date.now();
  const s1 = await store();
  const e1 = s1.bt_blocklist && s1.bt_blocklist.channels["@snoozechan"];
  const tileGone = await p.evaluate(() => !document.querySelector('a[href="/watch?v=snoozevid01"]'));
  const alarm = await sw.evaluate(() => chrome.alarms.get("bt-snooze-end"));
  e1 &&
  e1.mode === "full" &&
  e1.until >= before + 7 * DAY - 5000 &&
  e1.until <= after + 7 * DAY + 5000 &&
  tileGone &&
  alarm &&
  Math.abs(alarm.scheduledTime - e1.until) < 60000
    ? ok("7 days blocks the channel in full until a week from now, removes the tile, and sets the alarm for that end")
    : fail("snooze 7 days: " + JSON.stringify({ e1, tileGone, alarm, before }));
  const toast = await p.evaluate(() => (document.querySelector("bt-toast") || {}).textContent || "");
  /Blocked Snooze Chan for 7 days\./.test(toast) && /Undo/.test(toast)
    ? ok(`…and says so, with an Undo: "${toast}"`)
    : fail("toast: " + toast);

  // ---- the options page ----
  const opt = await ctx.newPage();
  await opt.goto(`chrome-extension://${extId}/options/options.html`);
  await opt.waitForTimeout(1200);
  const tag = await opt.evaluate(() => {
    const row = document.querySelector('li.channel-row[data-id="@snoozechan"]');
    const t = row && row.querySelector(".snooze-tag");
    return t ? t.textContent : null;
  });
  const want = "until " + new Date(e1 ? e1.until : 0).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  tag === want ? ok(`the options page shows the day it comes back: "${tag}"`) : fail(`options tag: ${tag}, want ${want}`);

  // ---- blocked again ----
  const send = (msg) => opt.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  await send({ type: "BLOCK_CHANNEL", id: "@snoozechan", name: "Snooze Chan", mode: "full", days: 30 });
  const e2 = (await store()).bt_blocklist.channels["@snoozechan"];
  await send({ type: "BLOCK_CHANNEL", id: "@snoozechan", name: "Snooze Chan", mode: "full" });
  const e3 = (await store()).bt_blocklist.channels["@snoozechan"];
  await send({ type: "BLOCK_CHANNEL", id: "@snoozechan", name: "Snooze Chan", mode: "full", days: 7 });
  const e4 = (await store()).bt_blocklist.channels["@snoozechan"];
  e2.until > e1.until + 22 * DAY &&
  e2.updated_at > e1.updated_at &&
  !("until" in e3) &&
  e3.updated_at > e2.updated_at &&
  !("until" in e4)
    ? ok("snoozed again it moves to the new end; blocked for good the end goes; and a block for good isn't made a snooze")
    : fail("re-block: " + JSON.stringify({ e2, e3, e4 }));

  // ---- the end ----
  const now = Date.now();
  await setStore({
    channels: {
      "@ended": { name: "Ended", ts: now - 8 * DAY, updated_at: now - 8 * DAY, mode: "full", whitelist: {}, until: now - 60000 },
      "@later": { name: "Later", ts: now, updated_at: now, mode: "full", whitelist: {}, until: now + 3 * DAY },
      "@forgood": { name: "For good", ts: now, updated_at: now, mode: "full", whitelist: {} }
    },
    videos: {}
  });
  // With sync on, the server's copy must have been read after the end.
  await sw.evaluate(
    (t) => chrome.storage.local.set({ bt_sync: { url: "https://sync.example.invalid/xrntube", user: "alex", lastPulledAt: t } }),
    now - 10 * 60000
  );
  const heldBack = await sw.evaluate(() => endSnoozes());
  const s2 = await store();
  await sw.evaluate(() => chrome.storage.local.get("bt_sync").then((r) => chrome.storage.local.set({ bt_sync: { ...r.bt_sync, lastPulledAt: Date.now() } })));
  const ended = await sw.evaluate(() => endSnoozes());
  const s3 = await store();
  const alarm2 = await sw.evaluate(() => chrome.alarms.get("bt-snooze-end"));
  JSON.stringify(heldBack) === "[]" && s2.bt_blocklist.channels["@ended"]
    ? ok("with sync on, a snooze that ended after this device last read the server stays until it has")
    : fail("held back: " + JSON.stringify({ heldBack, channels: Object.keys(s2.bt_blocklist.channels) }));
  JSON.stringify(ended) === '["@ended"]' &&
  !s3.bt_blocklist.channels["@ended"] &&
  s3.bt_blocklist.channels["@later"] &&
  s3.bt_blocklist.channels["@forgood"] &&
  s3.bt_tombstones["channel:@ended"] > now - 8 * DAY &&
  alarm2 &&
  Math.abs(alarm2.scheduledTime - (now + 3 * DAY)) < 60000
    ? ok("once it has, the ended snooze goes with a tombstone (so it syncs); the later one and the one for good stay, and the alarm moves to the next end")
    : fail("ended: " + JSON.stringify({ ended, channels: Object.keys(s3.bt_blocklist.channels), tomb: s3.bt_tombstones, alarm2 }));

  // Sync refused (a revoked device login's 401 or 403) holds every pull back
  // until the person signs in again, and a failing one may not pull for
  // days: the snooze ends here at its end all the same, without a tombstone,
  // so the server's copy still decides once a pull gets through (made
  // permanent elsewhere, it comes back; ended, the pull ends it here).
  const syncAs = (extra) =>
    sw.evaluate(
      ([t, extra]) => chrome.storage.local.set({ bt_sync: { url: "https://sync.example.invalid/xrntube", user: "alex", lastPulledAt: t, ...extra } }),
      [now - 3 * DAY, extra]
    );
  const snoozedTill = (ago) => ({ name: "Snoozed", ts: now - 8 * DAY, updated_at: now - 8 * DAY, mode: "full", whitelist: {}, until: Date.now() - ago });
  await syncAs({ refused: { code: 401, until: 0 }, lastError: "HTTP 401" });
  await setStore({ channels: { "@refused": snoozedTill(60000) }, videos: {} });
  const endedRefused = await sw.evaluate(() => endSnoozes());
  const s4 = await store();
  JSON.stringify(endedRefused) === '["@refused"]' && !s4.bt_blocklist.channels["@refused"] && !("channel:@refused" in (s4.bt_tombstones || {}))
    ? ok("with sync refused, a snooze ends at its end, with no tombstone to outrank the server's copy")
    : fail("refused: " + JSON.stringify({ endedRefused, channels: Object.keys(s4.bt_blocklist.channels), tomb: s4.bt_tombstones }));

  await syncAs({ refused: null, lastError: "Failed to fetch" });
  await setStore({ channels: { "@failing": snoozedTill(2 * 3600 * 1000), "@justnow": snoozedTill(60000) }, videos: {} });
  const endedFailing = await sw.evaluate(() => endSnoozes());
  const s5 = await store();
  JSON.stringify(endedFailing) === '["@failing"]' &&
  !s5.bt_blocklist.channels["@failing"] &&
  s5.bt_blocklist.channels["@justnow"] &&
  !("channel:@failing" in (s5.bt_tombstones || {}))
    ? ok("with pulls failing, it ends an hour past its end, again without a tombstone; one just ended waits for a pull")
    : fail("failing: " + JSON.stringify({ endedFailing, channels: Object.keys(s5.bt_blocklist.channels), tomb: s5.bt_tombstones }));

  await syncAs({ refused: null, lastError: null });
  await setStore({ channels: { "@working": snoozedTill(2 * 3600 * 1000) }, videos: {} });
  const endedWorking = await sw.evaluate(() => endSnoozes());
  JSON.stringify(endedWorking) === "[]"
    ? ok("while pulls work, a snooze still waits for one, however long past its end")
    : fail("working: " + JSON.stringify(endedWorking));

  // Without sync, the end is enough.
  await sw.evaluate(() => chrome.storage.local.remove("bt_sync"));
  await setStore({ channels: { "@ended2": { name: "Ended 2", ts: now, updated_at: now, mode: "full", whitelist: {}, until: Date.now() - 1000 } }, videos: {} });
  const ended2 = await sw.evaluate(() => endSnoozes());
  const alarm3 = await sw.evaluate(() => chrome.alarms.get("bt-snooze-end"));
  JSON.stringify(ended2) === '["@ended2"]' && !alarm3
    ? ok("without sync, a snooze ends at its end, and with none left there is no alarm")
    : fail("no sync: " + JSON.stringify({ ended2, alarm3 }));
} catch (e) {
  fail(e.stack || String(e));
} finally {
  await ctx.close();
}

console.log("\nDONE");
