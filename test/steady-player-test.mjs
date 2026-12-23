import { chromium } from "playwright";

// The widened player, offline: a made-up watch page with YouTube's element
// names and the rules of its own that size the player (December 2026). A
// signed-out browser gets no playing video, and both faults needed one: only
// then does YouTube know the video's shape, and draw the glow around it.
//   - a video of any shape is on screen whole, with its title, in the middle
//   - the page can't be moved sideways, whatever is wider than the window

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
  body { margin: 0; overflow-y: scroll; }
  ytd-app { position: absolute; top: 0; left: 0; right: 0; }
  ytd-watch-flexy, ytd-watch-metadata { display: block; }
  ytd-watch-flexy { --ytd-watch-flexy-width-ratio: 16; --ytd-watch-flexy-height-ratio: 9; padding-top: 56px; }
  #columns { display: flex; justify-content: center; }
  #primary { flex: 1; padding-top: 12px; }
  #player { position: relative; }
  #player-container-outer { max-width: 1280px; margin: 0 auto; }
  #player-container-inner { position: relative; padding-top: calc(var(--ytd-watch-flexy-height-ratio) / var(--ytd-watch-flexy-width-ratio) * 100%); }
  #cinematics { position: absolute; inset: 0; pointer-events: none; }
  #title { height: 28px; margin-top: 12px; }
  #below { height: 1500px; }
</style></head><body><ytd-app><ytd-watch-flexy class="ytd-watch-flexy">
  <div id="columns" class="ytd-watch-flexy"><div id="primary" class="ytd-watch-flexy"><div id="primary-inner">
    <div id="player" class="ytd-watch-flexy"><div id="cinematics"><div style="position:absolute;inset:0;transform:scale(1.5,2);background:#246"></div></div>
      <div id="player-container-outer" class="ytd-watch-flexy"><div id="player-container-inner"></div></div></div>
    <ytd-watch-metadata><div id="title">A title</div></ytd-watch-metadata><div id="below"></div>
  </div></div></div>
</ytd-watch-flexy></ytd-app></body></html>`;
await ctx.route(/^https:\/\/www\.youtube\.com\//, (route) =>
  route.request().resourceType() === "document"
    ? route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: PAGE })
    : route.fulfill({ status: 404, body: "" })
);

try {
  if (!ctx.serviceWorkers()[0]) await ctx.waitForEvent("serviceworker", { timeout: 15000 });
  const p = await ctx.newPage();
  await p.goto("https://www.youtube.com/watch?v=madeupvid01");
  await p.waitForTimeout(800);
  const shapes = { "16:9": [16, 9], "1:1": [1, 1], "4:5": [4, 5], "9:16": [9, 16], "4:3": [4, 3], "21:9": [21, 9] };
  for (const [width, height] of [[1885, 960], [1366, 700]]) {
    await p.setViewportSize({ width, height });
    for (const [name, [w, h]] of Object.entries(shapes)) {
      const r = await p.evaluate(([w, h]) => {
        const f = document.querySelector("ytd-watch-flexy");
        f.style.setProperty("--ytd-watch-flexy-width-ratio", w);
        f.style.setProperty("--ytd-watch-flexy-height-ratio", h);
        const b = document.querySelector("#player-container-inner").getBoundingClientRect();
        const t = document.querySelector("#title").getBoundingClientRect();
        return { w: b.width, h: b.height, title: t.bottom, off: Math.abs(b.left + b.right - document.documentElement.clientWidth) / 2, vh: innerHeight };
      }, [w, h]);
      const said = `${Math.round(r.w)}x${Math.round(r.h)}, title ends at ${Math.round(r.title)} of ${r.vh}`;
      check(r.title <= r.vh && Math.abs(r.w / r.h - w / h) < 0.02, `${width}x${height}, ${name}: the whole video and its title are on screen (${said})`);
      check(r.off < 2, `${width}x${height}, ${name}: in the middle`);
      check(r.h > r.vh * 0.6, `${width}x${height}, ${name}: and no smaller than it need be`);
    }
  }

  // Something else of YouTube's outside the app, as wide as it likes.
  await p.evaluate(() => {
    const d = document.createElement("div");
    d.style.cssText = "position:absolute;top:0;left:0;width:2600px;height:10px";
    document.body.append(d);
  });
  await p.mouse.move(600, 300);
  await p.mouse.wheel(0, 300); // first: Chromium drops what follows a swipe that moved nothing
  await p.waitForTimeout(400);
  check((await p.evaluate(() => scrollY)) > 100, "the page scrolls down");
  await p.mouse.wheel(400, 0);
  await p.waitForTimeout(400);
  check((await p.evaluate(() => scrollX)) === 0, "and a sideways swipe doesn't move it");
} finally {
  await ctx.close();
}
