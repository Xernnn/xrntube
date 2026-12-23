import { chromium } from "playwright";

// Blocking a playlist or a Mix by its own id, offline: every youtube.com
// request is answered with a synthetic page, so content.js's ⋮ rows, its
// scrub and its pre-paint CSS run on tiles as they would on YouTube.
//
//   - a Mix tile's ⋮ offers "Block this Mix" and no "Block this video" (its
//     video link is only where the Mix starts); a playlist tile's offers
//     "Block this playlist"; either stores the list's id in `videos`
//   - the blocked lists' tiles are gone on the next load, while a video tile
//     for the Mix's first video stays
//   - a row of the list a watch page is playing stays: it is a video in it
//   - the playlist's own page sends you to Subscriptions
//   - the options page lists them as Playlist / Mix, linking the list; the
//     popup's video count leaves them out
//   - the Mixes switch (on by default; off for the part above) hides every
//     Mix tile, and keeps playlists, videos and a playing Mix's queue
//
// The JSON filter's half is datalayer-test's (15b).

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

const MIX = "RDmixseedv01";
const LIST = "PLtestplaylist00000000000000000ab";
const menu = (id) => `<button class="ytLockupMetadataViewModelMenuButton" id="menu-${id}">⋮</button>`;
const lockup = (id, href, title, extra = "") => `
  <yt-lockup-view-model id="tile-${id}">
    <a href="${href}">thumb</a>
    <h3><a href="${href}">${title}</a></h3>
    ${extra}
    ${menu(id)}
  </yt-lockup-view-model>`;
const popupScript = `<script>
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
</script>`;
const search = `<!doctype html><html><body><ytd-app><div id="contents">
  ${lockup("mix", `/watch?v=mixseedv01x&list=${MIX}&start_radio=1`, "Mix – Lofi")}
  ${lockup("list", `/watch?v=firstvid01x&list=${LIST}`, "Season 1", `<a href="/playlist?list=${LIST}">View full playlist</a>`)}
  ${lockup("video", "/watch?v=mixseedv01x", "The first video")}
</div></ytd-app>${popupScript}</body></html>`;
// A watch page playing the blocked playlist: its queue rows link the list.
const watch = `<!doctype html><html><body><ytd-app>
  <ytd-playlist-panel-video-renderer id="row"><a href="/watch?v=secondvid01&list=${LIST}&index=2">Episode 2</a></ytd-playlist-panel-video-renderer>
</ytd-app></body></html>`;
const plain = `<!doctype html><html><body><ytd-app><div id="contents"></div></ytd-app></body></html>`;
await ctx.route(/^https:\/\/(www|m)\.youtube\.com\//, (route) => {
  if (route.request().resourceType() !== "document") return route.fulfill({ status: 404, body: "" });
  const path = new URL(route.request().url()).pathname;
  const body = path === "/results" ? search : path === "/watch" ? watch : plain;
  return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body });
});

const store = () => sw.evaluate(() => chrome.storage.local.get("bt_blocklist").then((r) => r.bt_blocklist || { channels: {}, videos: {} }));
const rowsOf = (p) =>
  p.evaluate(() => [...document.querySelectorAll("bt-tile-menu .bt-menu-row")].map((r) => r.querySelector(".bt-menu-text").firstChild.textContent));
const shown = (p, sel) => p.evaluate((s) => {
  const el = document.querySelector(s);
  return !!el && getComputedStyle(el).display !== "none";
}, sel);

const setSwitch = (on) => sw.evaluate((v) => chrome.storage.sync.set({ bt_settings: { hideMixes: v } }), on);

try {
  // The Mixes switch is on by default, and would take the Mix tile away
  // before its ⋮ could be tapped.
  await setSwitch(false);
  const p = await ctx.newPage();
  await p.goto("https://www.youtube.com/results?search_query=x");
  await p.waitForTimeout(1500);

  // ---- the Mix ----
  await p.click("#menu-mix");
  await p.waitForSelector("bt-tile-menu", { timeout: 4000 });
  const mixRows = await rowsOf(p);
  mixRows[0] === "Block this Mix" && !mixRows.includes("Block this video")
    ? ok(`a Mix tile's ⋮ offers "Block this Mix", and not its first video: ${JSON.stringify(mixRows)}`)
    : fail("Mix rows: " + JSON.stringify(mixRows));
  await p.click("bt-tile-menu .bt-menu-row >> text=Block this Mix");
  await p.waitForTimeout(800);
  const s1 = await store();
  const toast = await p.evaluate(() => (document.querySelector("bt-toast") || {}).textContent || "");
  s1.videos[MIX] && s1.videos[MIX].title === "Mix – Lofi" && !(await p.$("#tile-mix")) && /Mix blocked\./.test(toast) && /Undo/.test(toast)
    ? ok(`…which stores the Mix's id with its title, removes the tile and says "${toast}"`)
    : fail("Mix block: " + JSON.stringify({ entry: s1.videos[MIX], toast }));

  // ---- the playlist ----
  await p.click("#menu-list");
  await p.waitForSelector("bt-tile-menu", { timeout: 4000 });
  const listRows = await rowsOf(p);
  listRows[0] === "Block this playlist"
    ? ok(`a playlist tile's ⋮ starts with "Block this playlist": ${JSON.stringify(listRows)}`)
    : fail("playlist rows: " + JSON.stringify(listRows));
  await p.click("bt-tile-menu .bt-menu-row >> text=Block this playlist");
  await p.waitForTimeout(800);
  const s2 = await store();
  s2.videos[LIST] && !(await p.$("#tile-list")) && !s2.videos.mixseedv01x && !s2.videos.firstvid01x
    ? ok("…which stores the playlist's id and no video's")
    : fail("playlist block: " + JSON.stringify(Object.keys(s2.videos)));

  // ---- the next load ----
  await p.reload();
  await p.waitForTimeout(1500);
  const after = { mix: await shown(p, "#tile-mix"), list: await shown(p, "#tile-list"), video: await shown(p, "#tile-video") };
  !after.mix && !after.list && after.video
    ? ok("on the next load both lists' tiles are gone, and the Mix's first video, as a video tile, stays")
    : fail("after reload: " + JSON.stringify(after));

  // ---- a row of the list being played ----
  await p.goto(`https://www.youtube.com/watch?v=firstvid01x&list=${LIST}`);
  await p.waitForTimeout(1500);
  (await shown(p, "#row")) && /\/watch/.test(p.url())
    ? ok("a watch page playing the blocked playlist keeps its queue rows (videos in it, not the list)")
    : fail("queue row: " + JSON.stringify({ shown: await shown(p, "#row"), url: p.url() }));

  // ---- the playlist's own page ----
  await p.goto(`https://www.youtube.com/playlist?list=${LIST}`);
  await p.waitForURL(/\/feed\/subscriptions/, { timeout: 6000 }).catch(() => {});
  /\/feed\/subscriptions/.test(p.url())
    ? ok("the blocked playlist's own page sends you to Subscriptions")
    : fail("playlist page stayed: " + p.url());

  // ---- options and popup ----
  const opt = await ctx.newPage();
  await opt.goto(`chrome-extension://${extId}/options/options.html`);
  await opt.waitForTimeout(1200);
  const rows = await opt.evaluate((ids) =>
    ids.map((id) => {
      const row = document.querySelector(`li.video-row[data-id="${id}"]`);
      if (!row) return null;
      return {
        tag: [...row.querySelectorAll(".local-tag")].map((t) => t.textContent).join(","),
        thumb: !!row.querySelector("img.thumb")
      };
    }),
    [MIX, LIST]
  );
  rows[0] && rows[0].tag === "Mix" && rows[1] && rows[1].tag === "Playlist" && !rows[0].thumb && !rows[1].thumb
    ? ok("the options page lists them as Mix and Playlist, without a video thumbnail")
    : fail("options rows: " + JSON.stringify(rows));
  const counts = await opt.evaluate(() => chrome.runtime.sendMessage({ type: "GET_COUNTS" }));
  counts.videos === 0 && counts.playlists === 2
    ? ok("the counts keep them apart from videos (0 videos, 2 playlists)")
    : fail("counts: " + JSON.stringify(counts));

  const refused = await sw.evaluate(async () => {
    const s = await chrome.storage.local.get("bt_blocklist");
    return Object.keys(s.bt_blocklist.videos).length;
  });
  refused === 2 ? ok("nothing else was stored") : fail("stored: " + refused);

  // ---- the Mixes switch ----
  await sw.evaluate(() => chrome.storage.local.set({ bt_blocklist: { channels: {}, videos: {} }, bt_tombstones: {} }));
  await setSwitch(true);
  const page = `<!doctype html><html><body><ytd-app><div id="contents">
    <ytd-rich-item-renderer id="m1"><yt-lockup-view-model><a href="/watch?v=aaaaaaaaaaa&list=RDaaaaaaaaaaa&start_radio=1">Mix – A</a></yt-lockup-view-model></ytd-rich-item-renderer>
    <yt-lockup-view-model id="m2"><a href="/watch?v=bbbbbbbbbbb&list=RDCLAK5uy_radio000000000000000000000&index=1">Radio</a></yt-lockup-view-model>
    <ytd-compact-radio-renderer id="m3"><a href="/watch?v=ccccccccccc&list=RDccccccccccc">Mix – C</a></ytd-compact-radio-renderer>
    <yt-lockup-view-model id="pl"><a href="/watch?v=ddddddddddd&list=PLkeptplaylist00000000000000000ab">Season 2</a></yt-lockup-view-model>
    <yt-lockup-view-model id="v"><a href="/watch?v=eeeeeeeeeee">A video</a></yt-lockup-view-model>
    <ytd-video-renderer id="song"><a href="/watch?v=ggggggggggg&list=RDggggggggggg&start_radio=1&pp=ygUFbXVzaWM%3D">A song</a></ytd-video-renderer>
  </div>
  <ytd-playlist-panel-video-renderer id="row"><a href="/watch?v=fffffffffff&list=RDaaaaaaaaaaa&index=2">Song 2</a></ytd-playlist-panel-video-renderer>
  </ytd-app></body></html>`;
  await ctx.unroute(/^https:\/\/(www|m)\.youtube\.com\//);
  await ctx.route(/^https:\/\/(www|m)\.youtube\.com\//, (route) =>
    route.request().resourceType() === "document"
      ? route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: page })
      : route.fulfill({ status: 404, body: "" })
  );
  await p.goto("https://www.youtube.com/watch?v=aaaaaaaaaaa&list=RDaaaaaaaaaaa");
  await p.waitForTimeout(1500);
  const seen = {};
  for (const id of ["m1", "m2", "m3", "pl", "v", "song", "row"]) seen[id] = await shown(p, "#" + id);
  !seen.m1 && !seen.m2 && !seen.m3 && seen.pl && seen.v && seen.song && seen.row
    ? ok("the Mixes switch hides Mix and radio tiles (lockup, grid cell, radio renderer), and keeps a playlist, a video, a song whose link starts a Mix and the playing Mix's queue")
    : fail("Mixes switch: " + JSON.stringify(seen));
  await setSwitch(false);
  await p.reload();
  await p.waitForTimeout(1500);
  const off = [];
  for (const id of ["m1", "m2", "m3"]) if (await shown(p, "#" + id)) off.push(id);
  off.length === 3 ? ok("switched off, they stay") : fail("switched off, shown: " + JSON.stringify(off));
} catch (e) {
  fail(e.stack || String(e));
} finally {
  await ctx.close();
}

console.log("\nDONE");
