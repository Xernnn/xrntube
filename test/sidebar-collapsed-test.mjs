import { chromium } from "playwright";

// "Keep it collapsed", offline: a made-up page whose guide opens and folds on
// its button as YouTube's does, an attribute on ytd-app saying which.

const EXT_PATH = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const ctx = await chromium.launchPersistentContext(`/tmp/bt-test-${process.pid}-${Math.random().toString(36).slice(2)}`, {
  headless: false,
  args: [`--disable-extensions-except=${EXT_PATH}`, `--load-extension=${EXT_PATH}`, "--headless=new", "--no-sandbox"]
});
const check = (good, m) => {
  if (good) return console.log("ok:", m);
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const PAGE = `<!doctype html><html><head><style>
  body { margin: 0 } ytd-app, ytd-masthead, ytd-page-manager, ytd-mini-guide-renderer, tp-yt-app-drawer { display: block }
  ytd-app[guide-persistent-and-visible] ytd-page-manager.ytd-app { margin-left: 240px }
  ytd-app[mini-guide-visible] ytd-page-manager.ytd-app { margin-left: 72px }
  ytd-app:not([mini-guide-visible]) ytd-mini-guide-renderer { display: none }
</style></head><body><ytd-app guide-persistent-and-visible>
  <ytd-masthead><button id="guide-button">Guide</button></ytd-masthead>
  <tp-yt-app-drawer id="guide"><button id="guide-button">Guide</button>Everything</tp-yt-app-drawer>
  <ytd-mini-guide-renderer>Rail</ytd-mini-guide-renderer>
  <ytd-page-manager class="ytd-app">Page</ytd-page-manager>
</ytd-app><script>
  window.clicks = 0;
  document.querySelector("ytd-masthead #guide-button").addEventListener("click", () => {
    window.clicks += 1;
    const app = document.querySelector("ytd-app");
    app.toggleAttribute("mini-guide-visible", !app.toggleAttribute("guide-persistent-and-visible"));
  });
</script></body></html>`;
await ctx.route(/^https:\/\/www\.youtube\.com\//, (route) =>
  route.request().resourceType() === "document"
    ? route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: PAGE })
    : route.fulfill({ status: 404, body: "" })
);

try {
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
  const p = await ctx.newPage();
  const now = () =>
    p.evaluate(() => {
      const seen = (s) => document.querySelector(s).getClientRects().length > 0;
      return [seen("tp-yt-app-drawer"), seen("ytd-mini-guide-renderer"), seen("ytd-masthead #guide-button"), window.clicks, document.querySelector("ytd-page-manager").getBoundingClientRect().left].join();
    });
  const set = async (v) => {
    await sw.evaluate((on) => chrome.storage.sync.set({ bt_settings: { sidebarCollapsed: on } }), v);
    await p.waitForTimeout(700);
  };
  await p.goto("https://www.youtube.com/feed/subscriptions");
  await p.waitForTimeout(900);
  check((await now()) === "true,false,true,0,240", `off by default: the guide is YouTube's (${await now()})`);

  await set(true);
  check((await now()) === "false,true,false,1,72", `on: folded to the rail by one click, with no button to open it (${await now()})`);

  await p.waitForTimeout(1600);
  await p.evaluate(() => {
    const app = document.querySelector("ytd-app"); // as when a window is widened
    app.removeAttribute("mini-guide-visible");
    app.setAttribute("guide-persistent-and-visible", "");
  });
  await p.waitForTimeout(500);
  check((await now()) === "false,true,false,2,72", `opened by YouTube itself, it is folded again (${await now()})`);

  await p.reload();
  await p.waitForTimeout(900);
  check((await now()) === "false,true,false,1,72", `and on the next page (${await now()})`);

  await set(false);
  check((await now()) === "true,true,true,1,72", `off again: the button is back, and nothing opens by itself (${await now()})`);
} finally {
  await ctx.close();
}
