import { chromium } from "playwright";

// The collapsed guide's "More" entry (Premium, Music, Kids… on hover), offline:
// a made-up page with the element names and links YouTube's rail had in
// December 2026. It goes with the "More from YouTube" switch, in any language,
// and the entries around it stay.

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

const entry = (id, label, href) =>
  `<ytd-mini-guide-entry-renderer id="${id}" style="display:block"><a id="endpoint" aria-label="${label}" href="${href}">${label}</a></ytd-mini-guide-entry-renderer>`;
const page = (more) => `<!doctype html><html><body><ytd-mini-guide-renderer><div id="items">
  ${entry("subs", "Subscriptions", "/feed/subscriptions")}${entry("you", "You", "/feed/you")}${entry("more", more, "#")}
</div></ytd-mini-guide-renderer></body></html>`;
let label = "More";
await ctx.route(/^https:\/\/www\.youtube\.com\//, (route) =>
  route.request().resourceType() === "document"
    ? route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: page(label) })
    : route.fulfill({ status: 404, body: "" })
);

try {
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
  const p = await ctx.newPage();
  const shown = async () =>
    (await p.evaluate(() => ["subs", "you", "more"].filter((id) => document.getElementById(id)?.getClientRects().length))).join();
  const expect = async (want, what) => {
    const got = await shown();
    got === want ? ok(what) : fail(`${what}: showing "${got}", expected "${want}"`);
  };
  for (label of ["More", "Thêm"]) {
    await p.goto("https://www.youtube.com/feed/subscriptions");
    await p.waitForTimeout(800);
    await expect("subs,you", `the collapsed guide has no "${label}", and keeps the rest`);
  }
  await sw.evaluate(() => chrome.storage.sync.set({ bt_settings: { sidebarMoreFromYouTube: false } }));
  await p.waitForTimeout(500);
  await expect("subs,you,more", "with the switch off it is back");
} finally {
  await ctx.close();
}
