import { readFileSync } from "fs";
import { chromium } from "playwright";

// A change that isn't saved is never said to be, offline: the YouTube page is
// synthetic. Three ways it goes wrong:
//
//   - refused: the browser won't store it, and the background answers ok: false
//   - silent:  the worker gives no answer
//   - failed:  the message itself fails (no worker to take it)
//
// The first is real (the worker's storage.local.set rejects). The other two
// are put in the page's own sendMessage, for changes only.

const EXT_PATH = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const ctx = await chromium.launchPersistentContext(`/tmp/bt-test-${process.pid}-${Math.random().toString(36).slice(2)}`, {
  headless: false,
  viewport: { width: 1200, height: 900 },
  args: [`--disable-extensions-except=${EXT_PATH}`, `--load-extension=${EXT_PATH}`, "--headless=new", "--no-sandbox"]
});
const ok = (m) => console.log("ok:", m);
const fail = (m) => {
  console.error("FAIL:", m);
  process.exitCode = 1;
};
const check = (good, what, got) => (good ? ok(what) : fail(`${what}: ${JSON.stringify(got)}`));

const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
const base = `chrome-extension://${sw.url().split("/")[2]}`;

const watch = `<!doctype html><html><head><title>A fine video - YouTube</title></head><body><ytd-app>
  <ytd-watch-metadata><h1>A fine video</h1><div id="owner"><a href="/@finechan">Uploader</a></div></ytd-watch-metadata>
</ytd-app></body></html>`;
await ctx.route(/^https?:\/\//, (route) => {
  const u = new URL(route.request().url());
  if (u.hostname !== "www.youtube.com" || route.request().resourceType() !== "document") return route.fulfill({ status: 404, body: "" });
  return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: watch });
});

// `how` changes go wrong in from now on; "" puts them right.
const breakSaves = async (page, how) => {
  await sw.evaluate((refuse) => {
    self.realSet = self.realSet || chrome.storage.local.set.bind(chrome.storage.local);
    chrome.storage.local.set = refuse ? () => Promise.reject(new Error("no room")) : self.realSet;
  }, how === "refused");
  await page.evaluate((mode) => {
    self.realSend = self.realSend || chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg) => {
      if (!mode || mode === "refused" || msg.type.startsWith("GET_")) return self.realSend(msg);
      return mode === "silent" ? Promise.resolve(undefined) : Promise.reject(new Error("no receiver"));
    };
  }, how);
};
const WAYS = ["refused", "silent", "failed"];

// ---- the popup ----
const yt = await ctx.newPage();
await yt.goto("https://www.youtube.com/watch?v=finevideo01");
await yt.waitForTimeout(800);
const pop = await ctx.newPage();
const errs = [];
pop.on("pageerror", (e) => errs.push(String(e)));
await pop.goto(`${base}/popup/popup.html`);
await pop.waitForSelector("#channel-rows button", { timeout: 10000 });

const row = (sel) =>
  pop.evaluate((s) => {
    const el = document.querySelector(s);
    return {
      notes: [...el.querySelectorAll(".status")].map((n) => n.textContent),
      usable: [...el.querySelectorAll("button")].filter((b) => !b.disabled).map((b) => b.textContent)
    };
  }, sel);
const press = async (sel, text) => {
  await pop.locator(sel).getByRole("button", { name: text, exact: true }).click({ timeout: 3000 }).catch(() => {});
  await pop.waitForTimeout(300);
};

for (const [sel, buttons, blocked] of [
  ["#video-row", ["Block video"], "Video blocked"],
  ["#channel-rows", ["Block channel", "Block videos only"], "Blocked"]
]) {
  for (const how of WAYS) {
    await breakSaves(pop, how);
    await press(sel, buttons[0]);
    const r = await row(sel);
    check(
      String(r.notes) === "Not saved" && String(r.usable) === String(buttons),
      `popup, ${how}: "${buttons[0]}" says Not saved and can be pressed again`,
      r
    );
  }
  await breakSaves(pop, "");
  await press(sel, buttons[0]);
  let r = await row(sel);
  check(String(r.notes) === blocked && String(r.usable) === "Unblock", `popup: "${buttons[0]}" pressed again blocks`, r);
  for (const how of WAYS) {
    await breakSaves(pop, how);
    await press(sel, "Unblock");
    r = await row(sel);
    check(
      String(r.notes) === `${blocked},Not saved` && String(r.usable) === "Unblock",
      `popup, ${how}: Unblock leaves "${blocked}" and says Not saved`,
      r
    );
  }
  await breakSaves(pop, "");
  await press(sel, "Unblock");
  r = await row(sel);
  check(!r.notes.length && String(r.usable) === String(buttons), "popup: Unblock pressed again unblocks", r);
}
check(!errs.length, "popup: no script errors", errs);
await pop.close();

// ---- the options page ----
const p = await ctx.newPage();
await p.goto(`${base}/options/options.html`);
await p.evaluate(() => {
  const now = Date.now();
  const seen = { ts: now, subs: "5K", subsAt: now, subsV: self.XrnTube.SUBS_SCRAPE_VERSION, handle: "@soft", ucid: "UCaaaaaaaaaaaaaaaaaaaaaa" };
  return chrome.runtime.sendMessage({
    type: "IMPORT_BLOCKLIST",
    channels: { "@soft": { name: "Soft", mode: "exceptWhitelist", whitelist: {}, ...seen } },
    videos: { vvvvvvvvvv1: { title: "One", ts: now } }
  });
});
await p.reload();
await p.waitForSelector("#video-list .video-row");
await p.click("#channel-list .row-more-btn");
await p.click("#channel-list .whitelist-details summary");

const toasts = async (act) => {
  await p.evaluate(() => document.getElementById("toasts").replaceChildren());
  await act();
  await p.waitForTimeout(350);
  return p.evaluate(() => [...document.querySelectorAll("#toasts .toast")].map((t) => t.firstChild.textContent));
};
const channel = p.locator("#channel-list .channel-row");
const video = p.locator("#video-list .video-row");
const button = (where, name) => where.getByRole("button", { name, exact: true }).click({ timeout: 3000 });
const ACTS = {
  "Delete a channel": () => button(channel, "Delete"),
  "Delete a video": () => button(video, "Delete"),
  "Hide from list": () => button(video, "Hide from list"),
  "Switch to full block": () => button(channel, "Switch to full block"),
  "allow a video": async () => {
    await channel.getByLabel("Video URL or ID").fill("vvvvvvvvvv2");
    await button(channel, "Allow");
  },
  "the age rule": () => channel.locator(".age-rule input[type=checkbox]").click()
};
for (const how of WAYS) {
  await breakSaves(p, how);
  for (const [name, act] of Object.entries(ACTS)) {
    const said = await toasts(act).catch((e) => [String(e).split("\n")[0]]);
    check(said.length === 1 && said[0].startsWith("Not saved: "), `options, ${how}: ${name} says Not saved`, said);
  }
  const left = await p.evaluate(() => document.querySelectorAll(".leaving").length);
  check(left === 0, `options, ${how}: no row is left on its way out`, left);
}
await breakSaves(p, "failed");
await p.click("#select-mode-btn");
await p.click("#bulk-select-all");
const bulk = await toasts(() => p.click("#bulk-hide"));
check(!bulk.some((t) => t.startsWith("Hidden")), "options: a bulk Hide that fails doesn't say Hidden", bulk);
await breakSaves(p, "");
const again = await toasts(() => p.click("#bulk-hide"));
check(String(again) === "Hidden from the list: 2", "options: pressed again, it hides both", again);
await ctx.close();

// ---- Undo on a YouTube page (content.js's own blockAndRemove) ----
const src = readFileSync(new URL("../content/content.js", import.meta.url), "utf8");
const lifted = src.match(/  function blockAndRemove\([\s\S]*?\n  \}\n/);
if (!lifted) fail("blockAndRemove() not found in content.js");
else {
  for (const [answer, good] of [[{ ok: true }, true], [{ ok: false, error: "no room" }, false], [undefined, false]]) {
    const shown = [];
    const run = new Function("askBackground", "findShelfAncestor", "scheduleShelfPrune", "showToast", `${lifted[0]} return blockAndRemove;`)(
      async (msg) => (msg === "unblock" ? answer : { ok: true }),
      () => null,
      () => {},
      (text, action) => shown.push({ text, action })
    );
    run({ remove() {} }, "block", "unblock", "Blocked");
    await shown[0].action.run();
    const last = shown[shown.length - 1].text;
    check(last.startsWith("Unblocked") === good, `Undo answered ${JSON.stringify(answer)} says "${last.slice(0, 9)}"`, last);
  }
}
