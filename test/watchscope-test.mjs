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
//
// A collaboration credits channels its byline doesn't link: the page's own
// JSON names them, and page-hook.js hands them over. On the phone, by their
// handles in the line under the title.
//
// A playlist page is judged by its owner's "by …" line, not by the channels
// its description links.
//
// The age an age rule reads is the video on screen's too: the page's
// publish-date block is written once per document load, and an in-app hop
// to the next video leaves it naming the first one.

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

// A watch page as a fresh load serves it: the microformat block, with the
// video's id and exact publish date, and the visible "views · age" line.
// YouTube writes that block once per document load; an in-app hop to the
// next video changes the byline and the visible line but leaves the block
// as it was (measured live, 2 Dec 2026: after a hop from a Nov 2025 upload to
// a Jan 2026 one, datePublished still said Nov 2025).
const DAY = 86400000;
const agedPage = (id, owner, publishedMsAgo, ageText) => `<!doctype html><html><head><title>Made-up ${id} - YouTube</title></head><body>
  <div id="watch7-content" itemscope itemtype="http://schema.org/VideoObject">
    <meta itemprop="identifier" content="${id}">
    <meta itemprop="datePublished" content="${new Date(Date.now() - publishedMsAgo).toISOString()}">
  </div>
  <ytd-app><ytd-watch-flexy><ytd-watch-metadata>
    <div id="title"><h1>Made-up ${id}</h1></div>
    <div id="above-the-fold">
      <div id="top-row"><div id="owner"><ytd-video-owner-renderer>
        <div id="upload-info"><ytd-channel-name id="channel-name"><a href="/${owner}">${owner}</a></ytd-channel-name></div>
      </ytd-video-owner-renderer></div></div>
      <div id="bottom-row"><ytd-watch-info-text>1K views ${ageText}</ytd-watch-info-text></div>
    </div>
  </ytd-watch-metadata></ytd-watch-flexy></ytd-app></body></html>`;
// A collaboration, as YouTube serves one: the byline is an avatar stack and
// "Lead Chan and Guest Chan" in plain text, the channels are only in the
// dialog that text opens, which is in the page's JSON (videoOwnerRenderer)
// and not in its DOM. page-hook.js reads them from there.
const LEAD_UC = "UCleadchan00000000000000";
const GUEST_UC = "UCguestchan0000000000000";
if (!/^UC[\w-]{22}$/.test(LEAD_UC) || !/^UC[\w-]{22}$/.test(GUEST_UC)) throw new Error("test UC ids are the wrong length");
const listItem = (name, uc, handle) => ({
  listItemViewModel: { title: { content: name, commandRuns: [{ startIndex: 0, length: name.length, onTap: { innertubeCommand: { browseEndpoint: { browseId: uc, canonicalBaseUrl: "/" + handle } } } }] } }
});
const COLLAB_DATA = {
  currentVideoEndpoint: { watchEndpoint: { videoId: "collabvid01" } },
  contents: { twoColumnWatchNextResults: { results: { results: { contents: [
    { videoPrimaryInfoRenderer: { title: { runs: [{ text: "A made-up collaboration" }] } } },
    { videoSecondaryInfoRenderer: { owner: { videoOwnerRenderer: {
      attributedTitle: { content: "Lead Chan and Guest Chan", commandRuns: [{ startIndex: 0, length: 24, onTap: { innertubeCommand: { showDialogCommand: {
        panelLoadingStrategy: { inlineContent: { dialogViewModel: { customContent: { listViewModel: { listItems: [
          listItem("Lead Chan", LEAD_UC, "@leadchan"),
          listItem("Guest Chan", GUEST_UC, "@guestchan")
        ] } } } } }
      } } } }] }
    } } } }
  ] } } } }
};
const COLLAB = `<!doctype html><html><head><title>A made-up collaboration - YouTube</title>
  <script>window.ytInitialData = ${JSON.stringify(COLLAB_DATA)};</script></head><body><ytd-app><ytd-watch-flexy>
  <ytd-watch-metadata>
    <div id="title"><h1>A made-up collaboration</h1></div>
    <div id="above-the-fold">
      <div id="top-row"><div id="owner"><ytd-video-owner-renderer>
        <div id="avatar-stack"><yt-avatar-stack-view-model><avatar-view-model></avatar-view-model><avatar-view-model></avatar-view-model></yt-avatar-stack-view-model></div>
        <div id="upload-info"><yt-attributed-string>Lead Chan and Guest Chan</yt-attributed-string></div>
      </ytd-video-owner-renderer></div></div>
      <div id="bottom-row"><div id="description"><div id="description-inner">
        <ytd-text-inline-expander id="description-inline-expander">
          <div id="expanded"><yt-attributed-string>Thanks to <a href="/@mentionedchan">@mentionedchan</a>.</yt-attributed-string></div>
          <ytd-structured-description-content-renderer id="structured-description"><div id="items">
            <ytd-video-description-infocards-section-renderer>
              <a href="/@leadchan">Lead Chan</a>
              <div id="social-links"><a href="/channel/${LEAD_UC}/videos">Videos</a></div>
            </ytd-video-description-infocards-section-renderer>
          </div></ytd-structured-description-content-renderer>
        </ytd-text-inline-expander>
      </div></div></div>
    </div>
  </ytd-watch-metadata>
</ytd-watch-flexy></ytd-app></body></html>`;

// A channel's own page on a fresh load: its og:url and schema.org identifier
// name it, and so does its canonical link. An in-app hop to another channel
// rewrites the canonical link and leaves the other two naming the first
// (measured live, 2 Dec 2026: from /@LinusTechTips to /@techquickie, og:url
// still said LTT's UC id).
const SOFT_UC = "UCsoftchan00000000000000";
if (!/^UC[\w-]{22}$/.test(SOFT_UC)) throw new Error("test UC id is the wrong length");
const gridTile = (id) => `<ytd-rich-item-renderer><a href="/watch?v=${id}">Upload ${id}</a></ytd-rich-item-renderer>`;
const CHANNEL_A = `<!doctype html><html><head><title>Soft Chan - YouTube</title>
  <link rel="canonical" href="https://www.youtube.com/channel/${SOFT_UC}">
  <meta property="og:url" content="https://www.youtube.com/channel/${SOFT_UC}">
  </head><body><div itemscope itemtype="http://schema.org/Person"><meta itemprop="identifier" content="${SOFT_UC}"></div>
  <ytd-app><ytd-browse page-subtype="channels">${gridTile("softvid0001")}${gridTile("softvid0002")}</ytd-browse></ytd-app></body></html>`;
// A playlist page, as YouTube draws one on www and m.youtube.com alike
// (measured live, 3 Dec 2026): the page header holds the owner's "by …" line
// in its metadata, and the playlist's description, which links whatever
// channels it mentions.
const PLAYLIST = `<!doctype html><html><head><title>A made-up playlist - YouTube</title></head><body><ytd-app><ytd-browse page-subtype="playlist">
  <yt-page-header-renderer><yt-page-header-view-model>
    <yt-dynamic-text-view-model>A made-up playlist</yt-dynamic-text-view-model>
    <yt-content-metadata-view-model><yt-avatar-stack-view-model><avatar-view-model></avatar-view-model>
      <a href="/@playlistowner">by Playlist Owner</a></yt-avatar-stack-view-model></yt-content-metadata-view-model>
    <yt-description-preview-view-model><truncated-text><truncated-text-content>Songs picked with
      <a href="/@mentionedchan">@mentionedchan</a> and <a href="/channel/${MENTIONED_UC}">a friend</a>.</truncated-text-content></truncated-text></yt-description-preview-view-model>
    <yt-flexible-actions-view-model><button-view-model><a href="/watch?v=listvideo01&list=PLmadeupmadeupmadeup">Play all</a></button-view-model></yt-flexible-actions-view-model>
  </yt-page-header-view-model></yt-page-header-renderer>
</ytd-browse></ytd-app></body></html>`;
const PAGES = { "/@softchan": CHANNEL_A, "/playlist": PLAYLIST };

// The same on the phone. m.youtube.com's data has no videoOwnerRenderer:
// the byline is a slimOwnerRenderer naming the uploader alone, and a
// collaboration's channels are only in the line under the title, as their
// handles in text (measured live, 3 Dec 2026: "@mkbhd and @TheStudio"; a
// single uploader's says "@RickAstleyYT"). The page writes its data as a
// string and parses it a script later, as m.youtube.com does.
const LEADP_UC = "UCleadphone0000000000000";
if (!/^UC[\w-]{22}$/.test(LEADP_UC)) throw new Error("test UC id is the wrong length");
const phoneWatch = (videoId, title, subtitle, owner) => {
  const data = {
    currentVideoEndpoint: { watchEndpoint: { videoId } },
    contents: { singleColumnWatchNextResults: { results: { results: { contents: [
      { slimVideoMetadataSectionRenderer: { contents: [
        { videoMetadataViewModel: { title: { content: title }, videoSubtitle: { videoSubtitleViewModel: {
          subtitle: { content: subtitle }, viewCount: { content: "4.7M views" }, date: { content: "5d ago" }
        } } } },
        { slimOwnerRenderer: {
          title: { runs: [{ text: owner.name, navigationEndpoint: { browseEndpoint: { browseId: owner.uc, canonicalBaseUrl: "/" + owner.handle } } }] },
          navigationEndpoint: { browseEndpoint: { browseId: owner.uc, canonicalBaseUrl: "/" + owner.handle } }
        } }
      ] } }
    ] } } } }
  };
  return `<!doctype html><html><head><title>YouTube</title>
  <script>var ytInitialData = ${JSON.stringify(JSON.stringify(data))};</script>
  <script>window['ytInitialData'] = JSON.parse(window['ytInitialData']);</script></head><body><ytm-app><ytm-watch>
  <ytm-slim-video-metadata-section-renderer>
    <yt-video-metadata-view-model><h2>${title}</h2><span>${subtitle} · 4.7M views · 5d ago</span></yt-video-metadata-view-model>
    <ytm-slim-owner-renderer><a href="/${owner.handle}">${owner.name}</a></ytm-slim-owner-renderer>
  </ytm-slim-video-metadata-section-renderer>
</ytm-watch></ytm-app></body></html>`;
};
const LEAD_PHONE = { name: "Lead Phone", uc: LEADP_UC, handle: "@leadphone" };

const AGED = {
  phonecolab1: phoneWatch("phonecolab1", "A made-up phone collaboration", "@leadphone and @guestphone", LEAD_PHONE),
  // A line under the title that doesn't name the uploader isn't a list of
  // its channels.
  phonenotcl1: phoneWatch("phonenotcl1", "A made-up phone upload", "@guestphone", LEAD_PHONE),
  collabvid01: COLLAB,
  oldupload01: agedPage("oldupload01", "@otherchan", 700 * DAY, "1y ago"),
  newupload02: agedPage("newupload02", "@otherchan", 1 * DAY, "1d ago")
};

// What YouTube fetches for a channel page reached in-app: the page's data,
// whose metadata names the channel by both identities (shaped like the live
// one, 3 Dec 2026).
const HOPPED_UC = "UChoppedchan000000000000";
if (!/^UC[\w-]{22}$/.test(HOPPED_UC)) throw new Error("test UC id is the wrong length");
const BROWSE = {
  responseContext: { serviceTrackingParams: [{ service: "GFEEDBACK", params: [{ key: "browse_id", value: HOPPED_UC }, { key: "route", value: "channel." }] }] },
  metadata: { channelMetadataRenderer: {
    title: "Hopped Chan",
    externalId: HOPPED_UC,
    ownerUrls: ["http://www.youtube.com/@hoppedchan"],
    channelUrl: `https://www.youtube.com/channel/${HOPPED_UC}`,
    vanityChannelUrl: "http://www.youtube.com/@hoppedchan"
  } }
};

await ctx.route(/^https:\/\/(www|m)\.youtube\.com\//, (route) => {
  const u = new URL(route.request().url());
  if (u.pathname === "/youtubei/v1/browse") return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(BROWSE) });
  if (route.request().resourceType() !== "document") return route.fulfill({ status: 404, body: "" });
  if (u.pathname === "/watch") {
    const body = AGED[u.searchParams.get("v")] || WATCH;
    return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body });
  }
  if (PAGES[u.pathname]) return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: PAGES[u.pathname] });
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

// ---- a collaboration: every channel it credits, from YouTube's JSON ----
const popupTarget = async () => {
  const o = await ctx.newPage();
  await o.goto(`chrome-extension://${new URL(sw.url()).host}/options/options.html`);
  const t = await o.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: "*://www.youtube.com/watch*" });
    return tab ? chrome.tabs.sendMessage(tab.id, { type: "GET_PAGE_TARGET" }) : null;
  });
  await o.close();
  return t;
};
const collab = async () => {
  await page.goto("https://www.youtube.com/watch?v=collabvid01");
  await page.waitForTimeout(3500);
  return new URL(page.url()).pathname;
};
await block({ "@guestchan": entry() });
at = await collab();
at === "/feed/subscriptions"
  ? ok("a collaboration bounces when the channel credited second is blocked, though the page links it nowhere")
  : fail(`a collaboration with a blocked collaborator stayed on ${at}`);

await block({ [LEAD_UC]: entry() });
at = await collab();
at === "/feed/subscriptions"
  ? ok("…and when the first is blocked by its UC id alone")
  : fail(`a collaboration whose first channel is blocked by UC id stayed on ${at}`);

await block({ "@mentionedchan": entry() });
at = await collab();
at === "/watch"
  ? ok("…but not for a channel its description only mentions")
  : fail(`a collaboration bounced to ${at} for a channel its description mentions`);
const collabTarget = await popupTarget();
const rows = collabTarget ? collabTarget.channels.map((c) => `${c.key}=${c.name}`) : null;
JSON.stringify(rows) === JSON.stringify(["@leadchan=Lead Chan", "@guestchan=Guest Chan"])
  ? ok("the popup offers both channels of a collaboration, one row each, by name")
  : fail("popup target on a collaboration: " + JSON.stringify(collabTarget));

// ---- a collaboration on the phone ----
const phoneLanding = async (id) => {
  await page.goto("https://m.youtube.com/watch?v=" + id);
  await page.waitForTimeout(3500);
  return new URL(page.url()).pathname;
};
await block({ "@guestphone": entry() });
at = await phoneLanding("phonecolab1");
at === "/feed/subscriptions"
  ? ok("m.youtube.com: a collaboration bounces when the channel credited second is blocked, named only in the line under the title")
  : fail(`a phone collaboration with a blocked collaborator stayed on ${at}`);
at = await phoneLanding("phonenotcl1");
at === "/watch"
  ? ok("…but a line under the title that doesn't name the uploader isn't read as its channels")
  : fail(`a phone video bounced to ${at} for a handle its subtitle names without the uploader's`);
await block({ "@mentionedchan": entry() });
await phoneLanding("phonecolab1");
const phoneTarget = await (async () => {
  const o = await ctx.newPage();
  await o.goto(`chrome-extension://${new URL(sw.url()).host}/options/options.html`);
  const t = await o.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: "*://m.youtube.com/watch*" });
    return tab ? chrome.tabs.sendMessage(tab.id, { type: "GET_PAGE_TARGET" }) : null;
  });
  await o.close();
  return t;
})();
const phoneRows = phoneTarget ? phoneTarget.channels.map((c) => `${c.key}=${c.name}`) : null;
JSON.stringify(phoneRows) === JSON.stringify(["@leadphone=Lead Phone", "@guestphone="])
  ? ok("…and the popup on the phone offers both channels of the collaboration, one row each")
  : fail("popup target on a phone collaboration: " + JSON.stringify(phoneTarget));

// ---- whose playlist this is ----
const playlistLanding = async () => {
  await page.goto("https://www.youtube.com/playlist?list=PLmadeupmadeupmadeup");
  await page.waitForTimeout(3500);
  return new URL(page.url()).pathname;
};
await block({ "@mentionedchan": entry(), [MENTIONED_UC]: entry() });
at = await playlistLanding();
at === "/playlist"
  ? ok("a playlist whose description mentions blocked channels (by @handle and by UC id) stays")
  : fail(`a playlist was bounced to ${at} for channels its description only mentions`);
const listTarget = await (async () => {
  const o = await ctx.newPage();
  await o.goto(`chrome-extension://${new URL(sw.url()).host}/options/options.html`);
  const t = await o.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: "*://www.youtube.com/playlist*" });
    return tab ? chrome.tabs.sendMessage(tab.id, { type: "GET_PAGE_TARGET" }) : null;
  });
  await o.close();
  return t;
})();
listTarget && JSON.stringify(listTarget.channels.map((c) => c.key)) === '["@playlistowner"]'
  ? ok("…and the popup offers its owner alone")
  : fail("popup target on a playlist: " + JSON.stringify(listTarget));
await block({ "@playlistowner": entry() });
at = await playlistLanding();
at === "/feed/subscriptions"
  ? ok("a blocked channel's playlist still bounces to Subscriptions")
  : fail(`a blocked channel's playlist stayed on ${at}`);

// ---- whose channel page this is, after an in-app hop ----
// Soft Chan is blocked video-only by its UC id alone, so its own page shows
// no videos. A hop from there to Other Chan's page must show Other Chan's.
await block({ [SOFT_UC]: entry("exceptWhitelist") });
await page.goto("https://www.youtube.com/@softchan");
await page.waitForTimeout(2500);
const shown = () =>
  page.evaluate(() => [...document.querySelectorAll("ytd-rich-item-renderer")].filter((t) => t.isConnected && t.getClientRects().length).length);
const onA = await shown();
await page.evaluate(() => {
  window.dispatchEvent(new CustomEvent("yt-navigate-start"));
  history.pushState({}, "", "/@otherchan");
  document.title = "Other Chan - YouTube";
  document.querySelector('link[rel="canonical"]').href = "https://www.youtube.com/@otherchan";
  document.querySelector("ytd-browse").innerHTML = ["othervid001", "othervid002", "othervid003"]
    .map((id) => `<ytd-rich-item-renderer><a href="/watch?v=${id}">Upload ${id}</a></ytd-rich-item-renderer>`)
    .join("");
  window.dispatchEvent(new CustomEvent("yt-navigate-finish"));
});
await page.waitForTimeout(3000);
const onB = await shown();
onA === 0 && onB === 3
  ? ok("a video-only channel's page hides its videos, and the next channel's page, reached in-app, shows all of its own")
  : fail(`channel pages: ${onA} shown on the blocked one (want 0), ${onB} of 3 on the next one, reached in-app (judged as the first)`);

// The other way round: a channel blocked video-only by its UC id alone,
// reached in-app. The document then names it only by its @handle (the
// address and the canonical link; og:url and the schema.org block still name
// the page the tab opened on), and its UC id is only in the data YouTube
// fetched for the page, which page-hook.js reads.
await block({ [HOPPED_UC]: entry("exceptWhitelist") });
await page.goto("https://www.youtube.com/@softchan");
await page.waitForTimeout(2500);
const onSoft = await shown();
await page.evaluate(async () => {
  window.dispatchEvent(new CustomEvent("yt-navigate-start"));
  await (await fetch("/youtubei/v1/browse?prettyPrint=false", { method: "POST", body: "{}" })).json();
  history.pushState({}, "", "/@hoppedchan");
  document.title = "Hopped Chan - YouTube";
  document.querySelector('link[rel="canonical"]').href = "https://www.youtube.com/@hoppedchan";
  document.querySelector("ytd-browse").innerHTML = ["hoppedvid01", "hoppedvid02", "hoppedvid03"]
    .map((id) => `<ytd-rich-item-renderer><a href="/watch?v=${id}">Upload ${id}</a></ytd-rich-item-renderer>`)
    .join("");
  window.dispatchEvent(new CustomEvent("yt-navigate-finish"));
});
await page.waitForTimeout(3000);
const onHopped = await shown();
onSoft === 2 && onHopped === 0
  ? ok("a channel blocked video-only by its UC id alone, its page reached in-app by its @handle, hides its videos")
  : fail(`channel page reached in-app: ${onSoft} of 2 on the page before (want 2), ${onHopped} shown on the blocked one (want 0)`);

// ---- the age the guard reads is the video on screen's ----
// A video-only block of @agedchan, hiding its uploads older than 30 days. An
// in-app hop is what YouTube does on a click: the address and the byline and
// the visible line change, the document (and its microformat block) stays.
async function hop(page, toId, owner, ageText) {
  await page.evaluate(
    ({ toId, owner, ageText }) => {
      window.dispatchEvent(new CustomEvent("yt-navigate-start", { detail: { endpoint: { watchEndpoint: { videoId: toId } } } }));
      history.pushState({}, "", "/watch?v=" + toId);
      document.title = `Made-up ${toId} - YouTube`;
      document.querySelector("ytd-channel-name").innerHTML = `<a href="/${owner}">${owner}</a>`;
      document.querySelector("ytd-watch-info-text").textContent = `1K views ${ageText}`;
      window.dispatchEvent(new CustomEvent("yt-navigate-finish"));
    },
    { toId, owner, ageText }
  );
  await page.waitForTimeout(3000);
  return new URL(page.url()).pathname + new URL(page.url()).search;
}
await block({ "@agedchan": { ...entry("exceptWhitelist"), blockOlderThanDays: 30 } });

await page.goto("https://www.youtube.com/watch?v=oldupload01");
await page.waitForTimeout(2500);
at = await hop(page, "newupload01", "@agedchan", "3d ago");
at === "/watch?v=newupload01"
  ? ok("an age-ruled channel's 3-day-old video, reached in-app from a two-year-old one, stays")
  : fail(`an age-ruled channel's recent video, reached in-app from an old one, went to ${at} (judged by the old one's date)`);

await page.goto("https://www.youtube.com/watch?v=newupload02");
await page.waitForTimeout(2500);
at = await hop(page, "oldupload02", "@agedchan", "2y ago");
at === "/feed/subscriptions"
  ? ok("…and its two-year-old video, reached in-app from a day-old one, bounces")
  : fail(`an age-ruled channel's old video, reached in-app from a new one, stayed on ${at} (judged by the new one's date)`);

// A fresh load still uses the exact date the page carries.
AGED.oldupload03 = agedPage("oldupload03", "@agedchan", 400 * DAY, "");
await page.goto("https://www.youtube.com/watch?v=oldupload03");
await page.waitForTimeout(3000);
new URL(page.url()).pathname === "/feed/subscriptions"
  ? ok("…and a fresh load of an old one bounces on the page's own publish date, with no visible line yet")
  : fail(`a fresh load of an age-ruled channel's old video stayed on ${page.url()}`);

await ctx.close();
console.log("\nDONE");
