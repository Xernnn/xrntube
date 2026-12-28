import { chromium } from "playwright";

// What a YouTube tab can reach of the extension's storage, and what it is
// sent instead. A content script lives in YouTube's renderer.
//   - local storage, where the sync login is, is closed to it: neither
//     readable nor writable from the content script's world
//   - it is told of the list, the never-block list and the keywords, with
//     only the fields it uses: no sub counts, no lookup or sync times
//   - a keyword added on the options page still takes a tile off a tab that
//     is open, and so does a channel taken off the never-block list
//   - the options page still gets every entry whole
//
// Offline, like subsfeed-test: a route answers every youtube.com request.

const EXT_PATH = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const ctx = await chromium.launchPersistentContext(`/tmp/bt-test-${process.pid}-${Math.random().toString(36).slice(2)}`, {
  headless: false,
  args: [`--disable-extensions-except=${EXT_PATH}`, `--load-extension=${EXT_PATH}`, "--headless=new", "--no-sandbox"]
});
const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);

const tile = (id, title, handle) =>
  `<ytd-video-renderer id="${id}"><a id="video-title" href="/watch?v=${id.padEnd(11, "x")}" title="${title}">${title}</a><a href="/${handle}">${handle}</a></ytd-video-renderer>`;
const PAGE = `<!doctype html><html><head><title>YouTube</title></head><body><ytd-app><ytd-search><div id="contents">
  ${tile("plain", "A plain one", "@someone")}${tile("word", "A spoiler inside", "@someone")}${tile("kept", "Kept", "@keptchan")}
</div></ytd-search></ytd-app></body></html>`;

try {
  await ctx.route(/youtube\.com/, (r) =>
    r.request().resourceType() === "document"
      ? r.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: PAGE })
      : r.fulfill({ status: 404, body: "" })
  );
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${sw.url().split("/")[2]}/options/options.html`);
  await p.evaluate(() =>
    chrome.storage.local.set({
      // As a login would be, but one that starts no sync: it has no user.
      bt_sync: { url: "https://sync.example/xrntube", user: "", password: "made-up" },
      bt_blocklist: {
        channels: {
          "@keptchan": { name: "Kept", ts: 5, updated_at: 6, mode: "full", whitelist: {}, subs: "1K", subsAt: 7, subsV: 2 },
          "@softchan": { name: "Soft", ts: 5, updated_at: 6, mode: "exceptWhitelist", whitelist: { ANmTVYkEtLw: "ok" }, blockOlderThanDays: 30, handle: "@softchan" }
        },
        videos: { ANmTVYkEtLw: { title: "A video", ts: 5, updated_at: 6 } }
      },
      bt_allowlist: { list: { "@keptchan": { note: "", ts: 1 } }, ts: 1 }
    })
  );

  const tab = await ctx.newPage();
  // The content script's own world, asked over the DevTools protocol.
  const cdp = await ctx.newCDPSession(tab);
  let world = null;
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.auxData && context.auxData.type === "isolated" && context.name === "xrntube") world = context.id;
  });
  await cdp.send("Runtime.enable");
  await tab.goto("https://www.youtube.com/results?search_query=x");
  await tab.waitForTimeout(1200);
  if (!world) throw new Error("the content script's world wasn't found");
  const inTab = async (code) => {
    const r = await cdp.send("Runtime.evaluate", { contextId: world, awaitPromise: true, returnByValue: true, expression: `(async () => { ${code} })()` });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  };

  const read = await inTab(`try { return await chrome.storage.local.get(null); } catch (e) { return "refused"; }`);
  const wrote = await inTab(`try { await chrome.storage.local.set({ bt_sync: { url: "https://elsewhere.example" } }); return "wrote"; } catch (e) { return "refused"; }`);
  const login = (await p.evaluate(() => chrome.storage.local.get("bt_sync"))).bt_sync;
  read === "refused" && wrote === "refused" && login.url === "https://sync.example/xrntube"
    ? ok("the content script can neither read local storage (the sync login is there) nor write it")
    : fail("local storage from a YouTube tab: " + JSON.stringify({ read, wrote, login }));

  const got = await inTab(`return await chrome.runtime.sendMessage({ type: "GET_BLOCKLIST" });`);
  JSON.stringify(got.channels) ===
    JSON.stringify({
      "@keptchan": { name: "Kept", ts: 5 },
      "@softchan": { name: "Soft", ts: 5, handle: "@softchan", blockOlderThanDays: 30, mode: "exceptWhitelist", whitelist: { ANmTVYkEtLw: "ok" } }
    }) &&
  JSON.stringify(got.videos) === JSON.stringify({ ANmTVYkEtLw: { title: "A video", ts: 5 } }) &&
  "@keptchan" in got.allowlist &&
  "keywords" in got
    ? ok("a tab is sent the list, the never-block list and the keywords, with only the fields it uses")
    : fail("what a tab is sent: " + JSON.stringify(got));
  const whole = await p.evaluate(() => chrome.runtime.sendMessage({ type: "GET_BLOCKLIST" }));
  whole.channels["@keptchan"].subs === "1K" && whole.channels["@keptchan"].updated_at === 6 && whole.videos.ANmTVYkEtLw.updated_at === 6
    ? ok("the options page still gets every entry whole")
    : fail("what the options page is sent: " + JSON.stringify(whole));

  const there = () => tab.evaluate(() => ["plain", "word", "kept"].filter((id) => document.getElementById(id)).join(","));
  const before = await there();
  await p.evaluate(() => chrome.storage.local.set({ bt_keywords: { list: [{ p: "spoiler", re: false }], ts: Date.now() } }));
  await tab.waitForTimeout(700);
  const afterWord = await there();
  await p.evaluate(() => chrome.runtime.sendMessage({ type: "DISALLOW_CHANNEL", id: "@keptchan" }));
  await tab.waitForTimeout(700);
  const afterAllow = await there();
  before === "plain,word,kept" && afterWord === "plain,kept" && afterAllow === "plain"
    ? ok("in a tab that is open, a new keyword takes its tile off, and so does taking a blocked channel off the never-block list")
    : fail("the open tab: " + JSON.stringify({ before, afterWord, afterAllow }));
  await tab.reload();
  await tab.waitForTimeout(1200);
  (await there()) === "plain" ? ok("…and after a reload the tiles stay gone") : fail("after a reload: " + (await there()));
} catch (e) {
  fail(e.stack || String(e));
} finally {
  await ctx.close().catch(() => {});
}
console.log("\nDONE");
