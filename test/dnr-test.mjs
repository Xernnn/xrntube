import { chromium } from "playwright";

// The network-level redirect for a blocked channel's own page, offline: what
// rebuildDnrRules() writes, asked of Chrome's own rule matcher
// (declarativeNetRequest.testMatchOutcome, there for unpacked extensions).
//   - a blocked @handle's page redirects on www. and m., with a path or a
//     query after it, in any case
//   - …and no other channel's: the rule was the bare substring
//     "youtube.com/@foo", which also matched @foobar, @foo.tv and @foo-bar
//   - a blocked UC id's page, and its tabs, redirect too
//   - a handle with letters outside ASCII is keyed percent-encoded
//     (@caf%C3%A9; see handle-key-test): its page redirects, and a blocked
//     @foo doesn't take @fooé's with it
//   - nothing off youtube.com does: another host named like it, or a link
//     to the channel inside some other site's URL (a redirect rule acts only
//     where the extension has host access, youtube.com, and the rule's `||`
//     anchor says the same on its own)
//   - one stored id no rule can be made of (a video id with a regex
//     character, a channel key with a letter outside ASCII: the sync server's
//     document is checked by nobody) gets no rule, and every other keeps its
//     own; Chrome refused the whole set over it, and every rule was cleared
//   - changes that land together all get their rules: each one's write picked
//     rule ids the other had just taken, and every rule was cleared
//   - only what changed is written: one more block adds one rule, and a
//     change no rule depends on writes none
//
// Needs the extension but not the network.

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

try {
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 15000 }));
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${sw.url().split("/")[2]}/options/options.html`);
  const UC = "UCdnrtest" + "x".repeat(15);
  // An import, not BLOCK_CHANNEL: no lookup on youtube.com afterwards.
  const res = await p.evaluate(
    (uc) => chrome.runtime.sendMessage({ type: "IMPORT_BLOCKLIST", channels: { "@foo": { name: "Foo" }, [uc]: { name: "By id" }, "@caf%C3%A9": { name: "Café" } }, videos: {} }),
    UC
  );
  if (!res || !res.ok) throw new Error("import: " + JSON.stringify(res));

  const redirected = (url) =>
    sw.evaluate(
      (u) => chrome.declarativeNetRequest.testMatchOutcome({ url: u, type: "main_frame" }).then((r) => r.matchedRules.length > 0),
      url
    );
  const sweep = async (urls) => Object.fromEntries(await Promise.all(urls.map(async (u) => [u, await redirected(u)])));

  const blocked = await sweep([
    "https://www.youtube.com/@foo",
    "https://m.youtube.com/@foo",
    "https://youtube.com/@foo",
    "https://www.youtube.com/@foo/videos",
    "https://www.youtube.com/@foo?si=abc",
    "https://www.youtube.com/@FOO",
    `https://www.youtube.com/channel/${UC}`,
    `https://www.youtube.com/channel/${UC}/videos`,
    "https://www.youtube.com/@caf%C3%A9",
    "https://m.youtube.com/@caf%C3%A9/videos"
  ]);
  const missed = Object.keys(blocked).filter((u) => !blocked[u]);
  !missed.length
    ? ok("a blocked channel's page redirects as @handle (www., m., bare, with a path, a query, in capitals) and as /channel/UC…, tabs included")
    : fail("not redirected: " + missed.join(", "));

  const others = await sweep([
    "https://www.youtube.com/@foobar",
    "https://www.youtube.com/@foo.tv",
    "https://www.youtube.com/@foo-bar",
    "https://www.youtube.com/@foo_2",
    "https://www.youtube.com/@foo%C3%A9",
    "https://www.youtube.com/@caf",
    "https://m.youtube.com/@foobar/videos"
  ]);
  const caught = Object.keys(others).filter((u) => others[u]);
  !caught.length
    ? ok("…and no other channel's: @foobar, @foo.tv, @foo-bar and @foo_2 all open")
    : fail("another channel's page redirected: " + caught.join(", "));

  const offsite = await sweep([
    "https://notyoutube.com/@foo",
    "https://www.google.com/url?q=https://www.youtube.com/@foo"
  ]);
  const off = Object.keys(offsite).filter((u) => offsite[u]);
  !off.length
    ? ok("nothing off youtube.com is redirected: a host named like it, or another site's URL that carries the link")
    : fail("redirected off youtube.com: " + off.join(", "));

  const add = (lists) => p.evaluate((l) => chrome.runtime.sendMessage({ type: "IMPORT_BLOCKLIST", channels: {}, videos: {}, ...l }), lists);
  const stillBlocked = ["https://www.youtube.com/@foo", `https://www.youtube.com/channel/${UC}`, "https://www.youtube.com/watch?v=ANmTVYkEtLw"];
  await add({ videos: { ANmTVYkEtLw: { title: "A good one" } } });
  // One at a time, each taken out again before the next.
  for (const [what, lists, drop] of [
    ["a video id with a regex character in it", { videos: { "abcd(efghi": { title: "Bad" } } }, { videos: ["abcd(efghi"] }],
    ["a channel key with a letter outside ASCII", { channels: { "@bé": { name: "Bad" } } }, { channels: ["@bé"] }],
    ["an entry whose other identity has one", { channels: { "@okay": { name: "Okay", ucid: "UCé" + "x".repeat(21) } } }, { channels: ["@okay"] }]
  ]) {
    const r = await add(lists);
    if (!r || !r.ok) throw new Error("import: " + JSON.stringify(r));
    const now = await sweep(stillBlocked);
    const lost = Object.keys(now).filter((u) => !now[u]);
    !lost.length
      ? ok(`with ${what} stored, every other rule stays: @foo, its UC id and a blocked video still redirect`)
      : fail(`with ${what} stored, no longer redirected: ${lost.join(", ")}`);
    await p.evaluate((d) => chrome.runtime.sendMessage({ type: "DELETE_DATA", ...d }), drop);
  }

  // Counts what the worker hands to the browser from here on.
  await sw.evaluate(() => {
    const dnr = chrome.declarativeNetRequest;
    const real = dnr.updateDynamicRules.bind(dnr);
    self.writes = [];
    dnr.updateDynamicRules = (o) => {
      self.writes.push({ added: (o.addRules || []).length, removed: (o.removeRuleIds || []).length });
      return real(o);
    };
  });
  const written = () => sw.evaluate(() => self.writes.splice(0));

  // Several at once, as a few quick blocks and a sync round are.
  const together = Array.from({ length: 6 }, (_, i) => "@together" + i);
  await p.evaluate(
    (keys) => Promise.all(keys.map((k) => chrome.runtime.sendMessage({ type: "IMPORT_BLOCKLIST", channels: { [k]: { name: k } }, videos: {} }))),
    together
  );
  const after = await sweep([...stillBlocked, ...together.map((k) => "https://www.youtube.com/" + k)]);
  const gone = Object.keys(after).filter((u) => !after[u]);
  !gone.length
    ? ok(`${together.length} changes at once all get their rule, and every earlier one keeps its own`)
    : fail("changes made together, no longer redirected: " + gone.join(", "));

  await written();
  await add({ channels: { "@onemore": { name: "One more" } } });
  const one = await written();
  await p.evaluate(() => chrome.runtime.sendMessage({ type: "SET_ENTRY_HIDDEN", kind: "channel", id: "@onemore", hidden: true }));
  const none = await written();
  one.length === 1 && one[0].added === 1 && one[0].removed === 0 && none.length === 0 && (await redirected("https://www.youtube.com/@onemore"))
    ? ok("one more block writes one rule, and hiding its row on the options page writes none")
    : fail("rules written: " + JSON.stringify({ one, none }));
  await p.evaluate(() => chrome.runtime.sendMessage({ type: "UNBLOCK_CHANNEL", id: "@foo" }));
  const undone = await written();
  const now = await sweep(["https://www.youtube.com/@foo", `https://www.youtube.com/channel/${UC}`, "https://www.youtube.com/@onemore"]);
  undone.length === 1 && undone[0].added === 0 && undone[0].removed === 1 && !now["https://www.youtube.com/@foo"] && Object.values(now).filter(Boolean).length === 2
    ? ok("an unblock takes out that one rule")
    : fail("after an unblock: " + JSON.stringify({ undone, now }));
} catch (e) {
  fail(e.stack || String(e));
} finally {
  await ctx.close().catch(() => {});
}
console.log("\nDONE");
