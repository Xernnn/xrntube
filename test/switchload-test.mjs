import { readFileSync } from "fs";
import { chromium } from "playwright";

// A tile can be on the page before the switches and keywords have been read
// from storage, and content.js must not judge it on the defaults: a removed
// tile can't come back, and a tile marked checked is never looked at again.
//
// The real storage answers in a few milliseconds, and late only on a busy
// machine, so here content.js runs as a page script with a stand-in for
// chrome.*: the blocklist answers at once, and storage when the test says.
//
//   - Mixes and Members-only videos switched off: their tiles stay
//   - left on: they go, once the switches are read
//   - a keyword takes a tile that was there before the keywords were read

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const scripts = ["shared/constants.js", "shared/block-logic.js", "content/content.js"].map(read);
const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const ok = (m) => console.log("ok:", m);

// In the head, so that <html> is there when they run, as at document_start.
const page = `<!doctype html><html><head>${scripts.map((_, i) => `<script src="/test-script-${i}.js"></script>`).join("")}</head><body><ytd-app><div id="contents">
  <yt-lockup-view-model id="mix"><a href="/watch?v=bbbbbbbbbbb&list=RDbbbbbbbbbbb">Mix – B</a></yt-lockup-view-model>
  <ytd-compact-radio-renderer id="radio"><a href="/watch?v=ccccccccccc&list=RDccccccccccc">Mix – C</a></ytd-compact-radio-renderer>
  <ytd-video-renderer id="members"><a id="video-title" href="/watch?v=ddddddddddd" title="Members video">Members video</a>
    <div class="badge badge-style-type-members-only">Members only</div></ytd-video-renderer>
  <ytd-video-renderer id="word"><a id="video-title" href="/watch?v=eeeeeeeeeee" title="A spoiler inside">A spoiler inside</a></ytd-video-renderer>
  <ytd-video-renderer id="plain"><a id="video-title" href="/watch?v=fffffffffff" title="A video">A video</a></ytd-video-renderer>
</div></ytd-app></body></html>`;

// Runs in the page, before content.js.
const stub = () => {
  const waiting = [];
  window.answerStorage = (stored) => waiting.splice(0).forEach(({ area, query, done }) => {
    const out = {};
    for (const [k, v] of Object.entries(query || {})) out[k] = stored[area]?.[k] ?? v;
    done(out);
  });
  const area = (name) => ({
    get: (query, done) => waiting.push({ area: name, query: typeof query === "string" ? { [query]: undefined } : query, done: done || (() => {}) }),
    set: (_, done) => done && done(),
    remove: (_, done) => done && done()
  });
  const event = { addListener() {}, removeListener() {} };
  Object.defineProperty(window, "chrome", {
    configurable: true,
    value: {
      runtime: {
        id: "test",
        lastError: undefined,
        getURL: (p) => p,
        onMessage: event,
        sendMessage: (msg, done) => done && setTimeout(() => done({ channels: {}, videos: {}, allowlist: {} }), 0)
      },
      storage: { sync: area("sync"), local: area("local"), onChanged: event }
    }
  });
};

const browser = await chromium.launch();
try {
  async function load(stored) {
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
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
    await p.waitForTimeout(700); // the blocklist has come, and the tiles have had their first look
    await p.evaluate((s) => window.answerStorage(s), stored);
    await p.waitForTimeout(700);
    const there = await p.evaluate(() =>
      Object.fromEntries(
        ["mix", "radio", "members", "word", "plain"].map((id) => {
          const el = document.getElementById(id);
          return [id, !!el && getComputedStyle(el).display !== "none"];
        })
      )
    );
    await ctx.close();
    return { there, errors };
  }
  const want = (what, { there, errors }, expected) =>
    JSON.stringify(there) === JSON.stringify(expected) && !errors.length
      ? ok(what)
      : fail(`${what}: ${JSON.stringify(there)} ${errors.join("; ")}`);

  want("Mixes and Members-only videos switched off: tiles there before the switches were read stay",
    await load({ sync: { bt_settings: { hideMixes: false, membersOnlyTiles: false } } }),
    { mix: true, radio: true, members: true, word: true, plain: true });
  want("left on, they go",
    await load({}),
    { mix: false, radio: false, members: false, word: true, plain: true });
  want("a keyword takes a tile that was there before the keywords were read",
    await load({
      sync: { bt_settings: { hideMixes: false, membersOnlyTiles: false } },
      local: { bt_keywords: { list: [{ p: "spoiler" }] } }
    }),
    { mix: true, radio: true, members: true, word: false, plain: true });
} catch (e) {
  fail(e.stack || String(e));
} finally {
  await browser.close();
}
console.log("\nDONE");
