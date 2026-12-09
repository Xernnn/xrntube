import { chromium } from "playwright";

// "Why was I sent here?", offline: every youtube.com page is synthetic, so
// both ways of being sent to Subscriptions run as they would on YouTube.
//
//   - a blocked video's or channel's address, stopped by background.js's
//     network rule, lands with the reason in the fragment: Subscriptions
//     names the video or channel for a few seconds, and the fragment is gone
//     from the address
//   - a page content.js bounces off (a channel in the byline, a keyword in
//     the title) hands the reason over in the tab's sessionStorage, and the
//     line names that channel or keyword
//   - an address naming something the list doesn't hold shows nothing
//   - the network rules carry the fragment (dnr-test checks they still match)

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

const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
const extId = sw.url().split("/")[2];

// A watch page: its title, and the uploader's byline.
const watch = (title, handle) => `<!doctype html><html><head><title>${title} - YouTube</title></head><body><ytd-app>
  <ytd-watch-metadata><h1>${title}</h1><div id="owner"><a href="/${handle}">Uploader</a></div></ytd-watch-metadata>
</ytd-app></body></html>`;
const plain = `<!doctype html><html><body><ytd-app><div id="contents"></div></ytd-app></body></html>`;
const pages = {
  "/watch?v=bylinevid01": watch("A fine video", "@sentchan"),
  "/watch?v=spoilervid1": watch("The big SPOILER inside", "@someoneelse")
};
await ctx.route(/^https:\/\/(www|m)\.youtube\.com\//, (route) => {
  if (route.request().resourceType() !== "document") return route.fulfill({ status: 404, body: "" });
  const u = new URL(route.request().url());
  return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: pages[u.pathname + u.search] || plain });
});

const opt = await ctx.newPage();
await opt.goto(`chrome-extension://${extId}/options/options.html`);
const res = await opt.evaluate(() =>
  chrome.runtime.sendMessage({
    type: "IMPORT_BLOCKLIST",
    channels: {
      "@sentchan": { name: "Sent Chan" },
      "@softchan": { name: "Soft Chan", mode: "exceptWhitelist" }
    },
    videos: { sentvideo01: { title: "Sent Video" } }
  })
);
if (!res || !res.ok) throw new Error("import: " + JSON.stringify(res));
await sw.evaluate(() => chrome.storage.local.set({ bt_keywords: { list: [{ p: "spoiler", re: false }], ts: 1 } }));

// Where a load ends up, and the line it shows within a couple of seconds.
async function land(p, url) {
  await p.goto("about:blank"); // a fresh load each time, never a fragment-only hop
  await p.goto(url).catch(() => {});
  await p.waitForURL(/\/feed\/subscriptions/, { timeout: 6000 }).catch(() => {});
  await p.waitForFunction(() => document.querySelector("bt-toast"), null, { timeout: 3000 }).catch(() => {});
  return {
    url: p.url(),
    line: await p.evaluate(() => (document.querySelector("bt-toast") || {}).textContent || "")
  };
}

try {
  const p = await ctx.newPage();

  // ---- the network rules ----
  const rules = await sw.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  const urlOf = (pred) => (rules.find((r) => pred(r.condition)) || { action: { redirect: {} } }).action.redirect.url;
  const vUrl = urlOf((c) => (c.regexFilter || "").includes("sentvideo01"));
  const cUrl = urlOf((c) => (c.urlFilter || "").includes("/@sentchan"));
  vUrl === "https://www.youtube.com/feed/subscriptions#xrntube-sent=v.sentvideo01" &&
  cUrl === "https://www.youtube.com/feed/subscriptions#xrntube-sent=c.%40sentchan"
    ? ok("the network rules send a blocked video and channel to Subscriptions with what sent them in the fragment")
    : fail("rule targets: " + JSON.stringify({ vUrl, cUrl }));

  const v = await land(p, "https://www.youtube.com/watch?v=sentvideo01");
  /\/feed\/subscriptions$/.test(v.url) && v.line === "Blocked video: Sent Video"
    ? ok(`a blocked video's address lands on Subscriptions, which says "${v.line}", and the fragment is gone (${v.url})`)
    : fail("video: " + JSON.stringify(v));

  const c = await land(p, "https://www.youtube.com/@sentchan/videos");
  /\/feed\/subscriptions$/.test(c.url) && c.line === "Blocked channel: Sent Chan"
    ? ok(`a blocked channel's page: "${c.line}"`)
    : fail("channel: " + JSON.stringify(c));

  // ---- content.js's own bounces ----
  const b = await land(p, "https://www.youtube.com/watch?v=bylinevid01");
  /\/feed\/subscriptions$/.test(b.url) && b.line === "Blocked channel: Sent Chan"
    ? ok(`a video whose uploader is blocked (bounced by the page, not the network): "${b.line}"`)
    : fail("byline bounce: " + JSON.stringify(b));

  const k = await land(p, "https://www.youtube.com/watch?v=spoilervid1");
  /\/feed\/subscriptions$/.test(k.url) && k.line === "Keyword: spoiler"
    ? ok(`a title keyword: "${k.line}"`)
    : fail("keyword bounce: " + JSON.stringify(k));

  // The line goes after a few seconds.
  await p.waitForTimeout(6000);
  const after = await p.evaluate(() => {
    const t = document.querySelector("bt-toast");
    return t ? getComputedStyle(t).opacity : "gone";
  });
  after === "gone" || after === "0" ? ok("…and it goes after a few seconds") : fail("line still showing: " + after);

  // ---- nothing the list doesn't hold ----
  const forged = await land(p, "https://www.youtube.com/feed/subscriptions#xrntube-sent=c.%40nobodyblocked");
  const forgedV = await land(p, "https://www.youtube.com/feed/subscriptions#xrntube-sent=v.notblocked1");
  forged.line === "" && forgedV.line === "" && /\/feed\/subscriptions$/.test(forged.url)
    ? ok("an address naming a channel or video the list doesn't hold shows nothing, and its fragment is taken off too")
    : fail("forged: " + JSON.stringify({ forged, forgedV }));

  // A plain visit to Subscriptions says nothing.
  const plainVisit = await land(p, "https://www.youtube.com/feed/subscriptions");
  plainVisit.line === "" ? ok("a plain visit to Subscriptions shows no line") : fail("plain visit: " + JSON.stringify(plainVisit));
} catch (e) {
  fail(e.stack || String(e));
} finally {
  await ctx.close();
}

console.log("\nDONE");
