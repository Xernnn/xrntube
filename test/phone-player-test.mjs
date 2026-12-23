import { chromium, devices } from "playwright";

// Three things of the phone's (m.youtube.com), offline: every page is a
// made-up one, with the element names and classes YouTube's own scripts use
// (December 2026), so what needs a playing video can be checked without one.
//   - full screen: the tray of recommended videos and the button that opens it
//     are hidden, and a swipe up never reaches the player, while a swipe
//     down, a sideways drag, a swipe on the progress bar and one outside full
//     screen all do
//   - a navigation that heads Home is turned to Subscriptions as it starts, in
//     the object YouTube goes on to follow; with only the logo's switch on,
//     that is the logo's and not the Home tab's
//   - Home and Shorts by address land on m.youtube.com, never through www

const EXT_PATH = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const phone = devices["Pixel 7"];
const ctx = await chromium.launchPersistentContext(`/tmp/bt-test-${process.pid}-${Math.random().toString(36).slice(2)}`, {
  headless: false,
  userAgent: phone.userAgent,
  viewport: { width: 915, height: 412 },
  isMobile: true,
  hasTouch: true,
  args: [`--disable-extensions-except=${EXT_PATH}`, `--load-extension=${EXT_PATH}`, "--headless=new", "--no-sandbox"]
});
const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);

const WATCH = `<!doctype html><html><body style="margin:0">
  <ytm-home-logo><button id="logo">YouTube</button></ytm-home-logo>
  <div role="tab" id="hometab">Home</div>
  <div id="player" style="position:relative;width:900px;height:360px;background:#000">
    <div class="player-control-overlay" id="surface" style="position:absolute;inset:0"></div>
    <div class="ytPlayerProgressBarDragContainer" id="bar" style="position:absolute;left:0;right:0;bottom:0;height:40px"></div>
    <ytm-fullscreen-related-videos-entry-point-view-model><button>More videos</button></ytm-fullscreen-related-videos-entry-point-view-model>
    <player-fullscreen-controls style="display:block">
      <h2 id="title">A title</h2>
      <div class="fullscreen-controls expanded"><div class="ytFullscreenVideoRecommendationsHost"><a href="/watch?v=recommended1">Recommended</a></div></div>
    </player-fullscreen-controls>
  </div>
  <script>
    window.moves = 0;
    document.getElementById("player").addEventListener("touchmove", () => { window.moves += 1; });
    // As YouTube's router does: announce, then follow the announced object.
    window.go = () => {
      const detail = { href: "/", endpoint: { clickTrackingParams: "x", commandMetadata: { webCommandMetadata: { url: "/" } }, browseEndpoint: { browseId: "FEwhat_to_watch" } }, en: new Event("click") };
      Object.defineProperty(detail, "href", { writable: false });
      window.dispatchEvent(new CustomEvent("state-navigatestart", { detail }));
      history.pushState({}, "", detail.href);
      window.went = [location.pathname, detail.endpoint.browseEndpoint.browseId, detail.endpoint.commandMetadata.webCommandMetadata.url].join(" ");
    };
    document.getElementById("logo").addEventListener("click", window.go);
    document.getElementById("hometab").addEventListener("click", window.go);
  </script></body></html>`;
const asked = [];
await ctx.route(/^https:\/\/(www\.|m\.)?youtube\.com\//, (route) => {
  const u = new URL(route.request().url());
  if (route.request().resourceType() !== "document") return route.fulfill({ status: 404, body: "" });
  asked.push(u.host + u.pathname);
  return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: u.pathname === "/watch" ? WATCH : "<!doctype html><title>x</title>" });
});

try {
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
  const p = await ctx.newPage();
  const cdp = await ctx.newCDPSession(p);
  const set = async (s) => {
    await sw.evaluate((v) => chrome.storage.sync.set({ bt_settings: v }), s);
    await p.waitForTimeout(500);
  };
  await p.goto("https://m.youtube.com/watch?v=madeupvid01");
  await p.waitForTimeout(800);

  // ---- 1. full screen ----
  const shown = () =>
    p.evaluate(() =>
      ["ytm-fullscreen-related-videos-entry-point-view-model", ".fullscreen-controls", ".ytFullscreenVideoRecommendationsHost", "#title"].map(
        (s) => document.querySelector(s).getClientRects().length > 0
      ).join()
    );
  const drag = async (from, dx, dy) => {
    const box = await p.locator(from).boundingBox();
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await p.evaluate(() => (window.moves = 0));
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 1; i <= 6; i += 1) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + (dx * i) / 6, y: y + (dy * i) / 6 }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await p.waitForTimeout(100);
    return p.evaluate(() => window.moves);
  };
  const vis = await shown();
  vis === "false,false,false,true"
    ? ok("full screen's recommended videos, their tray and the button to it are hidden, the player's own title isn't")
    : fail("tray hidden: " + vis);

  const inPage = await drag("#surface", 0, -120);
  await p.evaluate(() => document.body.setAttribute("faux-fullscreen", "true"));
  const faux = await drag("#surface", 0, -120);
  await p.evaluate(() => document.body.removeAttribute("faux-fullscreen"));
  await p.evaluate(() => document.addEventListener("click", () => document.getElementById("player").requestFullscreen(), { once: true }));
  await p.touchscreen.tap(400, 200);
  await p.waitForFunction(() => document.fullscreenElement, null, { timeout: 4000 });
  const up = await drag("#surface", 10, -120);
  const others = { down: await drag("#surface", 0, 120), sideways: await drag("#surface", 150, -30), bar: await drag("#bar", 0, -80) };
  up === 0 && faux === 0
    ? ok("in full screen a swipe up never reaches the player")
    : fail(`swipe up: the player saw ${up} moves (${faux} in the page's own full screen)`);
  inPage > 0 && Object.values(others).every((n) => n > 0)
    ? ok("a swipe down, a sideways drag, one on the progress bar and one outside full screen still do")
    : fail("other drags: " + JSON.stringify({ inPage, ...others }));

  await set({ removeEndScreen: false });
  const offUp = await drag("#surface", 0, -120);
  const offVis = await shown();
  offUp > 0 && offVis === "true,true,true,true" ? ok("with End-screen suggestions off, the tray is YouTube's again") : fail(`switch off: ${offUp} ${offVis}`);
  await p.evaluate(() => document.exitFullscreen());

  // ---- 2. Home, in the app ----
  const tapped = async (id) => {
    await p.evaluate(() => {
      window.went = "";
      history.pushState({}, "", "/watch?v=madeupvid01");
    });
    await p.evaluate((i) => document.getElementById(i).click(), id);
    return p.evaluate(() => window.went);
  };
  const SUBS = "/feed/subscriptions FEsubscriptions /feed/subscriptions";
  const HOME = "/ FEwhat_to_watch /";
  await set({});
  const both = [await tapped("logo"), await tapped("logo"), await tapped("hometab")];
  both.every((w) => w === SUBS) ? ok("a tap that heads Home goes to Subscriptions, the second time too") : fail("both on: " + JSON.stringify(both));
  await set({ redirectHomepage: false });
  const logoOnly = [await tapped("logo"), await p.waitForTimeout(1100).then(() => tapped("hometab"))];
  logoOnly[0] === SUBS && logoOnly[1] === HOME ? ok("with only the logo's switch on, the Home tab still goes Home") : fail("logo only: " + JSON.stringify(logoOnly));
  await set({ redirectHomepage: false, logoToSubscriptions: false });
  await p.waitForTimeout(1100);
  const off = await tapped("logo");
  off === HOME ? ok("with both off, the logo goes Home") : fail("both off: " + off);

  // ---- 3. Home and Shorts, by address ----
  await set({});
  const land = async (url) => {
    asked.length = 0;
    await p.goto(url).catch(() => {});
    await p.waitForTimeout(300);
    return [p.url(), ...asked].join(" ");
  };
  const at = (h) => `https://${h}.youtube.com/feed/subscriptions ${h}.youtube.com/feed/subscriptions`;
  const got = {
    m: await land("https://m.youtube.com/"),
    mShorts: await land("https://m.youtube.com/shorts/madeupvid02"),
    www: await land("https://www.youtube.com/"),
    wwwShorts: await land("https://www.youtube.com/shorts/madeupvid02")
  };
  got.m === at("m") && got.mShorts === at("m") && got.www === at("www") && got.wwwShorts === at("www")
    ? ok("Home and Shorts by address go to Subscriptions in one load, each on its own site")
    : fail("by address: " + JSON.stringify(got));
} finally {
  await ctx.close();
}
console.log("\nDONE");
