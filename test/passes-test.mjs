import { readFileSync } from "fs";
import { chromium } from "playwright";

// What the scrubs cost once a page is long, and that they still catch what
// comes late. They run again several times a second while a page grows, and
// asked every tile on it the same questions each time: on a feed scrolled for
// a while, that was most of what the extension did.
//
//   - a pass asks the page the same number of questions with 400 tiles on it
//     as with 40
//   - a caption coming up over the video starts no pass at all; a tile does
//   - a tile already looked at is still taken when what it needed came late:
//     its channel's name, a members-only badge, a link to a Short; and so is
//     one YouTube fills with another video
//   - a hidden tab keeps nothing alive that YouTube has thrown out, and is
//     swept when it is shown
//   - the stylesheet that hides blocked tiles before they are ever painted
//     looks through a tile once, not once for each of a thousand links, and
//     hides what it should
//
// Offline: content.js as a page script with a stand-in for chrome.*, as in
// switchload-test, so the questions can be counted.

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const scripts = ["shared/constants.js", "shared/block-logic.js", "content/content.js"].map(read);
const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);

const page = `<!doctype html><html><head>${scripts.map((_, i) => `<script src="/test-script-${i}.js"></script>`).join("")}</head><body><ytd-app>
  <div id="movie_player"><div class="ytp-caption-window-container"></div></div>
  <ytd-search><div id="contents"></div></ytd-search></ytd-app></body></html>`;

// Runs in the page, before content.js.
const stub = () => {
  window.asked = 0;
  for (const proto of [Element.prototype, Document.prototype]) {
    for (const f of ["querySelector", "querySelectorAll"]) {
      const real = proto[f];
      proto[f] = function (sel) {
        window.asked++;
        return real.call(this, sel);
      };
    }
  }
  const event = { addListener() {}, removeListener() {} };
  const list = {
    channels: {
      "@badchan": { name: "Bad", ts: 1 },
      ["UC" + "b".repeat(22)]: { name: "By id", ts: 1, handle: "@byid" },
      "@softchan": { name: "Videos only", ts: 1, mode: "exceptWhitelist", whitelist: { softkept000: "Kept" } }
    },
    videos: { badvideo000: { title: "Bad", ts: 1 }, ["PL" + "p".repeat(32)]: { title: "A list", ts: 1 } },
    allowlist: {},
    keywords: null
  };
  Object.defineProperty(window, "chrome", {
    configurable: true,
    value: {
      runtime: { id: "test", lastError: undefined, getURL: (p) => p, onMessage: event, sendMessage: (msg, done) => done && setTimeout(() => done(list), 0) },
      storage: { sync: { get: (q, done) => setTimeout(() => done({ ...q }), 0), onChanged: event } }
    }
  });
  // A search result as YouTube's lockup draws one, and as the older tag did.
  window.tile = (id, { by = "@someone", tag = "yt-lockup-view-model" } = {}) =>
    `<${tag} id="${id}"><a href="/watch?v=${id.padEnd(11, "0")}"><div class="badge-shape">12:34</div></a><h3><a href="/watch?v=${id.padEnd(11, "0")}" id="video-title" title="Video ${id}">Video ${id}</a></h3>` +
    `<yt-content-metadata-view-model>${by ? `<a href="/${by}">${by}</a>` : ""}</yt-content-metadata-view-model></${tag}>`;
  // A tab nobody looks at: no frames, until it is shown.
  const realFrame = window.requestAnimationFrame.bind(window);
  let hidden = false;
  const frames = [];
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  window.requestAnimationFrame = (f) => (hidden ? frames.push(f) : realFrame(f));
  window.hide = (yes) => {
    hidden = yes;
    document.dispatchEvent(new Event("visibilitychange"));
    if (!yes) frames.splice(0).forEach(realFrame);
  };
  window.add = (html) => document.getElementById("contents").insertAdjacentHTML("beforeend", html);
};

const browser = await chromium.launch();
try {
  const p = await browser.newPage();
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.route("**/*", (r) => {
    const script = r.request().url().match(/\/test-script-(\d)\.js$/);
    if (script) return r.fulfill({ status: 200, contentType: "text/javascript; charset=utf-8", body: scripts[script[1]] });
    return r.request().resourceType() === "document"
      ? r.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: page })
      : r.fulfill({ status: 404, body: "" });
  });
  await p.addInitScript(stub);
  await p.goto("https://www.youtube.com/results?search_query=x");
  const tiles = (from, n) =>
    p.evaluate(([from, n]) => add(Array.from({ length: n }, (_, i) => tile("t" + (from + i), { tag: i % 2 ? "ytd-video-renderer" : "yt-lockup-view-model" })).join("")), [from, n]);
  const there = (id) => p.evaluate((id) => !!document.getElementById(id), id);
  // Until the heartbeat has stopped: nothing asks anything for 3 s.
  const settled = async () => {
    for (let last = -1; ; ) {
      const now = await p.evaluate(() => asked);
      if (now === last) return;
      last = now;
      await p.waitForTimeout(3000);
    }
  };
  // What one plain element added to a settled page costs, its beats included.
  const onePlain = async () => {
    const from = await p.evaluate(() => asked);
    await p.evaluate(() => add("<div>a line</div>"));
    await p.waitForTimeout(500);
    await settled();
    return (await p.evaluate(() => asked)) - from;
  };

  await tiles(0, 40);
  await settled();
  const few = await onePlain();
  await tiles(40, 360);
  await settled();
  const many = await onePlain();
  const all = await p.evaluate(() => document.querySelectorAll("yt-lockup-view-model, ytd-video-renderer").length);
  few > 0 && all === 400 && many <= few * 1.1
    ? ok(`the passes after a change ask ${few} questions with 40 tiles on the page and ${many} with 400`)
    : fail(`questions asked after a change: ${few} with 40 tiles, ${many} with ${all}`);

  const beforeCaption = await p.evaluate(() => asked);
  await p.evaluate(async () => {
    const box = document.querySelector(".ytp-caption-window-container");
    for (let i = 0; i < 5; i++) {
      box.innerHTML = `<div class="caption-window"><span><span class="ytp-caption-segment">line ${i}</span></span></div>`;
      box.firstChild.append(document.createElement("span"));
      await new Promise((r) => setTimeout(r, 200));
    }
  });
  await p.waitForTimeout(600);
  const captions = (await p.evaluate(() => asked)) - beforeCaption - 1; // the one that found the box
  captions === 0
    ? ok("five captions over the video start no pass")
    : fail(`five captions had the page asked ${captions} questions`);

  // Late, each on a tile that has been looked at and found plain.
  await p.evaluate(() =>
    add(
      tile("byline", { by: "" }) + tile("reused") + tile("members") + tile("membersold", { tag: "ytd-video-renderer" }) + tile("short", { tag: "ytd-video-renderer" }) + tile("stays") + tile("staysold", { tag: "ytd-video-renderer" })
    )
  );
  await settled();
  const lateIds = ["byline", "reused", "members", "membersold", "short", "stays", "staysold"];
  const before = await Promise.all(lateIds.map(there));
  await p.evaluate(() => {
    const $ = (id) => document.getElementById(id);
    $("byline").querySelector("yt-content-metadata-view-model").innerHTML = '<a href="/@badchan">Bad</a>';
    for (const a of $("reused").querySelectorAll('a[href^="/watch"]')) a.setAttribute("href", "/watch?v=badvideo000");
    for (const id of ["members", "membersold"]) $(id).insertAdjacentHTML("beforeend", '<div class="yt-badge-shape">Members only</div>');
    $("short").insertAdjacentHTML("beforeend", '<a href="/shorts/abcdefghijk">A short</a>');
  });
  await p.waitForTimeout(900);
  const after = Object.fromEntries(await Promise.all(lateIds.map(async (id) => [id, await there(id)])));
  before.every(Boolean) && JSON.stringify(after) === JSON.stringify({ byline: false, reused: false, members: false, membersold: false, short: false, stays: true, staysold: true })
    ? ok("tiles already looked at still go when their channel, a members-only badge or a link to a Short comes late, or another video takes their place")
    : fail("late arrivals: " + JSON.stringify({ before, after }));

  // Forty pages of a list being played, one after the other, in a hidden tab.
  await settled();
  const cdp = await p.context().newCDPSession(p);
  await cdp.send("Performance.enable");
  const nodes = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    return (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "Nodes").value;
  };
  const inPage = () => p.evaluate(() => document.querySelectorAll("*").length);
  await p.evaluate(() => {
    document.getElementById("contents").textContent = "";
    hide(true);
  });
  const [keptBefore, sizeBefore] = [await nodes(), await inPage()];
  await p.evaluate(async () => {
    for (let song = 0; song < 40; song++) {
      document.getElementById("contents").textContent = "";
      add(Array.from({ length: 50 }, (_, i) => tile(`s${song}x${i}`)).join("") + tile("hiddenbad" + song, { by: "@badchan" }));
      await new Promise((r) => setTimeout(r, 20));
    }
  });
  await p.waitForTimeout(900);
  const kept = (await nodes()) - keptBefore;
  const onPage = (await inPage()) - sizeBefore;
  kept < onPage * 4
    ? ok(`a hidden tab that went through forty pages keeps ${kept} nodes, with ${onPage} elements on the last`)
    : fail(`a hidden tab that went through forty pages keeps ${kept} nodes alive, with ${onPage} elements on the last`);
  await p.evaluate(() => hide(false));
  await p.waitForTimeout(300);
  !(await there("hiddenbad39")) && (await there("s39x0")) ? ok("...and is swept when it is shown") : fail("a tab shown again still has a blocked channel's tile, or lost another");

  // Read as the tiles go in, before the script has had a turn at them.
  const css = await p.evaluate(() => {
    const uc = "/channel/UC" + "b".repeat(22);
    const list = "/watch?v=anyvideo000&list=PL" + "p".repeat(32);
    const card = (href, more = "") => `<ytd-video-renderer><a href="/watch?v=plainvideo0">x</a><a href="${href}">y</a>${more}</ytd-video-renderer>`;
    const cases = {
      handle: card("/@BadChan"), otherHandle: card("/@byid"), id: card(uc), video: card("/watch?v=badvideo000&t=3s"), short: card("/shorts/badvideo000"), list: card(list + "&index=2"), listLast: card(list),
      soft: card("/@softchan"), softKept: card("/@softchan", '<a href="/watch?v=softkept000">z</a>'),
      plain: card("/@badchannel"), queueRow: card(list).replaceAll("ytd-video-renderer", "ytd-playlist-panel-video-renderer"), softCard: card("/@softchan").replaceAll("ytd-video-renderer", "ytd-channel-renderer")
    };
    const shown = Object.entries(cases).filter(([, html]) => {
      add(html);
      return getComputedStyle(document.getElementById("contents").lastElementChild).display !== "none";
    });
    const rule = [...document.getElementById("bt-instant-hide").sheet.cssRules].find((r) => /badvideo000/.test(r.selectorText || ""));
    return { shown: shown.map(([name]) => name).join(" "), links: (rule.selectorText.match(/\ba\[href/g) || []).length };
  });
  css.shown === "softKept plain queueRow softCard" ? ok("a blocked channel's, video's and playlist's tile is hidden before it is painted, under either name of the channel; a kept video, a queue row and a videos-only channel's card aren't") : fail("hidden before paint: " + JSON.stringify(css));
  css.links === 0 ? ok("…by a rule that looks through a tile once for all of them") : fail(`the hiding rule looks through a tile for each of ${css.links} links`);
  !errors.length || fail("errors on the page: " + errors.join("; "));
} catch (e) {
  fail(e.stack || String(e));
} finally {
  await browser.close();
}
console.log("\nDONE");
