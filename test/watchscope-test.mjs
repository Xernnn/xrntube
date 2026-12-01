import { chromium } from "playwright";

// Whose video is this? The nav guard (checkCurrentPageAndRedirect) answers it
// on every watch page, and must read the uploader, not every channel the page
// happens to link.
//
// ytd-watch-metadata holds the uploader's byline AND the description, and the
// description links every channel it mentions ("thanks to @sponsor", a
// creator's other channels). The guard read the channels off the whole of
// ytd-watch-metadata, so a video by someone you never blocked threw you out
// to Subscriptions the moment its description mentioned a channel you had —
// on expanding "...more", or straight away when the mention was in its first
// lines. Measured live on 2 Dec 2026: a MrBeast upload, with only a channel
// his description links blocked, bounced as soon as "...more" was clicked.
//
// Offline, like subsfeed-test: every youtube.com request this profile makes is
// answered with a synthetic page shaped like the live one, and the real
// content.js runs on it. The uploader's own creator card under the
// description (its Videos / About buttons) is the uploader, and still gives
// the guard the uploader's other identity, so one blocked by its UC id alone
// still bounces.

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

const UPLOADER_UC = "UCuploaderchan0000000000";
const MENTIONED_UC = "UCmentionedchan000000000";
if (!/^UC[\w-]{22}$/.test(UPLOADER_UC) || !/^UC[\w-]{22}$/.test(MENTIONED_UC)) throw new Error("test UC ids are the wrong length");

const WATCH = `<!doctype html><html><head><title>A made-up upload - YouTube</title></head><body><ytd-app><ytd-watch-flexy>
  <ytd-watch-metadata>
    <div id="title"><h1>A made-up upload</h1></div>
    <div id="above-the-fold">
      <div id="top-row"><div id="owner"><ytd-video-owner-renderer>
        <a id="avatar-link" href="/@uploaderchan"></a>
        <div id="upload-info"><ytd-channel-name id="channel-name"><a href="/@uploaderchan">Uploader Chan</a></ytd-channel-name></div>
      </ytd-video-owner-renderer></div></div>
      <div id="bottom-row"><div id="description"><div id="description-inner">
        <ytd-text-inline-expander id="description-inline-expander">
          <div id="expanded"><yt-attributed-string>Thanks to <a href="/@mentionedchan">@mentionedchan</a>,
            and see <a href="/channel/${MENTIONED_UC}">my friend's channel</a>.</yt-attributed-string></div>
          <ytd-structured-description-content-renderer id="structured-description"><div id="items">
            <ytd-video-description-infocards-section-renderer>
              <a href="/@uploaderchan">Uploader Chan</a>
              <div id="social-links"><a href="/channel/${UPLOADER_UC}/videos">Videos</a><a href="/channel/${UPLOADER_UC}/about">About</a></div>
            </ytd-video-description-infocards-section-renderer>
          </div></ytd-structured-description-content-renderer>
        </ytd-text-inline-expander>
      </div></div></div>
    </div>
  </ytd-watch-metadata>
</ytd-watch-flexy></ytd-app></body></html>`;
const SUBS = "<!doctype html><html><body>Subscriptions</body></html>";

await ctx.route(/^https:\/\/(www|m)\.youtube\.com\//, (route) => {
  const u = new URL(route.request().url());
  if (route.request().resourceType() !== "document") return route.fulfill({ status: 404, body: "" });
  if (u.pathname === "/watch") return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: WATCH });
  if (u.pathname === "/feed/subscriptions") return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: SUBS });
  return route.fulfill({ status: 404, body: "" });
});

const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
const block = (channels) =>
  sw.evaluate(
    (channels) => chrome.storage.local.set({ bt_blocklist: { channels, videos: {} }, bt_allowlist: { list: {}, ts: 0 } }),
    channels
  );
const entry = (mode = "full") => ({ name: "", ts: Date.now(), updated_at: Date.now(), mode, whitelist: {} });

const page = await ctx.newPage();
// Loads the watch page and says where it ended up after the guard has had
// time to run (it repeats on a 2 s heartbeat while the page settles).
async function landing() {
  await page.goto("https://www.youtube.com/watch?v=madeupvid01");
  await page.waitForTimeout(3500);
  return new URL(page.url()).pathname;
}

await block({ "@mentionedchan": entry(), [MENTIONED_UC]: entry() });
let at = await landing();
at === "/watch"
  ? ok("a video whose description mentions blocked channels (by @handle and by UC id) stays")
  : fail(`a video was bounced to ${at} for channels its description only mentions`);

// What the popup asks the page for.
const opt = await ctx.newPage();
await opt.goto(`chrome-extension://${new URL(sw.url()).host}/options/options.html`);
const target = await opt.evaluate(async () => {
  const [tab] = await chrome.tabs.query({ url: "*://www.youtube.com/watch*" });
  return tab ? chrome.tabs.sendMessage(tab.id, { type: "GET_PAGE_TARGET" }) : null;
});
await opt.close();
target && target.videoId === "madeupvid01" && JSON.stringify(target.channels.map((c) => c.key)) === '["@uploaderchan"]'
  ? ok("…and the popup offers the uploader alone")
  : fail("popup target: " + JSON.stringify(target));

await block({ "@mentionedchan": entry("exceptWhitelist") });
at = await landing();
at === "/watch"
  ? ok("…nor does a video-only block of a mentioned channel bounce it")
  : fail(`a video-only block of a mentioned channel bounced the video to ${at}`);

await block({ "@uploaderchan": entry() });
at = await landing();
at === "/feed/subscriptions"
  ? ok("a video by a blocked uploader still bounces to Subscriptions")
  : fail(`a blocked uploader's video stayed on ${at}`);

// Blocked by UC id alone, with no @handle paired yet: the byline shows only
// the handle, and the uploader's creator card under the description supplies
// the UC id.
await block({ [UPLOADER_UC]: entry() });
at = await landing();
at === "/feed/subscriptions"
  ? ok("…and so does one blocked by its UC id alone, read off the uploader's own creator card")
  : fail(`an uploader blocked by UC id alone stayed on ${at}`);

await ctx.close();
console.log("\nDONE");
