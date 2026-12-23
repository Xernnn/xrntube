const { MSG, CHANNEL_MODE } = self.XrnTube;

const isYouTubeUrl = (url) => !!url && /:\/\/(www|m)\.youtube\.com\//.test(url);

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab && isYouTubeUrl(tab.url)) return tab;
  // A phone browser can open this popup as a tab of its own, which is then the
  // active tab, and the YouTube page you came from is behind it. In a real
  // popup getCurrent() has no tab, and the active one is the answer.
  const own = chrome.tabs.getCurrent ? await chrome.tabs.getCurrent() : null;
  if (!own) return tab;
  const youtube = await chrome.tabs.query({ url: ["*://www.youtube.com/*", "*://m.youtube.com/*"] });
  youtube.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return youtube[0] || tab;
}

// The blocklist key this channel is stored under, by any identity it has —
// a channel blocked as "@foo" is still blocked when this page names it by its
// UC id, and the popup should say so rather than offer to block it twice.
function findChannelKey(blocklist, key) {
  const channels = blocklist.channels || {};
  if (channels[key]) return key;
  const want = key.startsWith("@") ? key.toLowerCase() : key;
  for (const [id, e] of Object.entries(channels)) {
    if ((id.startsWith("@") ? id.toLowerCase() : id) === want) return id;
    if (e.handle && e.handle.toLowerCase() === want) return id;
    if (e.ucid === want) return id;
  }
  return null;
}

// Sends a change and answers whether it was saved. The background answers a
// write the browser refused with ok: false; a worker that didn't start gives
// no answer, or an error here.
async function saved(msg) {
  try {
    const res = await chrome.runtime.sendMessage(msg);
    return !!(res && res.ok);
  } catch {
    return false;
  }
}

// "Not saved" beside the buttons it is about, which can be pressed again.
function showNotSaved(group, on) {
  const old = group.querySelector(".not-saved");
  if (old) old.remove();
  if (!on) return;
  const note = document.createElement("span");
  note.className = "status not-saved";
  note.setAttribute("role", "status");
  note.textContent = "Not saved";
  group.append(note);
}

// Sends `msg` with the group's buttons off, then puts what `next` makes in the
// group's place; when it wasn't saved, the group stays and says so.
async function change(group, msg, next) {
  const buttons = group.querySelectorAll("button");
  buttons.forEach((b) => (b.disabled = true));
  showNotSaved(group, false);
  if (await saved(msg)) {
    group.replaceWith(next());
    refreshCounts();
    return;
  }
  buttons.forEach((b) => (b.disabled = false));
  showNotSaved(group, true);
}

// A "Blocked" label with an Unblock button next to it, which sends
// `unblockMsg` and puts what `controls` makes in its place.
function blockedStatus(text, unblockMsg, controls) {
  const wrap = document.createElement("div");
  wrap.className = "btn-group row-inline";
  const status = document.createElement("span");
  status.className = "status";
  status.textContent = text;
  const undo = document.createElement("button");
  undo.className = "unblock-btn";
  undo.textContent = "Unblock";
  undo.addEventListener("click", () => change(wrap, unblockMsg, controls));
  wrap.append(status, undo);
  return wrap;
}

// Two numbers, not the whole list: it crossed the message channel (about 1 MB
// at 5,000 channels) after every click.
function showCounts(channels, videos) {
  document.getElementById("channel-count").textContent = channels.toLocaleString();
  document.getElementById("video-count").textContent = videos.toLocaleString();
}
async function refreshCounts() {
  const n = await chrome.runtime.sendMessage({ type: MSG.GET_COUNTS });
  if (n && n.ok) showCounts(n.channels, n.videos);
}

const videoBlocked = (target) =>
  blockedStatus("Video blocked", { type: MSG.UNBLOCK_VIDEO, id: target.videoId }, () => videoControls(target));

function videoControls(target) {
  const wrap = document.createElement("div");
  wrap.className = "btn-group row-inline";
  const btn = document.createElement("button");
  btn.className = "block-btn";
  btn.id = "block-video-btn";
  btn.textContent = "Block video";
  btn.addEventListener("click", () =>
    change(wrap, { type: MSG.BLOCK_VIDEO, id: target.videoId, title: target.videoTitle }, () => videoBlocked(target))
  );
  wrap.append(btn);
  return wrap;
}

function channelControls(channel) {
  const btnGroup = document.createElement("div");
  btnGroup.className = "btn-group";

  const block = (mode, label) => () =>
    change(btnGroup, { type: MSG.BLOCK_CHANNEL, id: channel.key, name: channel.name, mode }, () =>
      blockedStatus(label, { type: MSG.UNBLOCK_CHANNEL, id: channel.key }, () => channelControls(channel))
    );

  const fullBtn = document.createElement("button");
  fullBtn.className = "block-btn";
  fullBtn.textContent = "Block channel";
  fullBtn.addEventListener("click", block(CHANNEL_MODE.FULL, "Blocked"));

  const softBtn = document.createElement("button");
  softBtn.className = "block-btn secondary";
  softBtn.textContent = "Block videos only";
  softBtn.addEventListener("click", block(CHANNEL_MODE.EXCEPT_WHITELIST, "Videos blocked (whitelist)"));

  btnGroup.append(fullBtn, softBtn);
  return btnGroup;
}

// One line on how blocking is going on this tab. The early filter (layer 0,
// page-hook.js) is the part that breaks silently when YouTube renames a
// field: the DOM scrub still removes everything, just after it appears. On a
// phone there is no console to read the content script's warning in, so this
// is where that shows.
function renderHealth(hp) {
  const el = document.getElementById("page-health");
  if (!hp || !hp.blocklist) return; // nothing blocked → nothing to report
  let text;
  let warn = false;
  if (!hp.hook) {
    warn = true;
    text = "⚠ Early filter off: reload the tab";
  } else if (hp.degraded) {
    warn = true;
    text = `⚠ ${hp.late} removed late`;
  } else {
    const total = hp.early + hp.dom;
    if (!total) text = "0 removed";
    else if (!hp.dom) text = `${total} removed`;
    else text = `${total} removed · ${hp.dom} late`;
  }
  el.textContent = text;
  el.classList.toggle("warn", warn);
  el.hidden = false;
}

async function init() {
  const [blocklist, tab] = await Promise.all([chrome.runtime.sendMessage({ type: MSG.GET_BLOCKLIST }), getActiveTab()]);
  showCounts(Object.keys(blocklist.channels || {}).length, Object.keys(blocklist.videos || {}).length);

  if (!isYouTubeUrl(tab?.url)) {
    document.getElementById("no-target").hidden = false;
    return;
  }

  // Asked of the top frame only: an embed's content script doesn't answer.
  chrome.tabs
    .sendMessage(tab.id, { type: MSG.GET_PAGE_HEALTH }, { frameId: 0 })
    .then(renderHealth, () => {});

  let target;
  try {
    target = await chrome.tabs.sendMessage(tab.id, { type: MSG.GET_PAGE_TARGET });
  } catch {
    target = null;
  }

  const channels = target?.channels || [];
  if (!target || (!target.videoId && channels.length === 0)) {
    document.getElementById("no-target").hidden = false;
    return;
  }

  document.getElementById("current-page").hidden = false;

  if (target.videoId) {
    const row = document.getElementById("video-row");
    row.hidden = false;
    document.getElementById("video-title").textContent = target.videoTitle || target.videoId;
    const placeholder = document.getElementById("block-video-btn");
    placeholder.replaceWith(
      blocklist.videos?.[target.videoId]
        ? videoBlocked(target)
        : videoControls(target)
    );
  }

  // Usually one channel, but a video can list several via YouTube's
  // channel-collaboration feature — show a block button for each.
  const channelRows = document.getElementById("channel-rows");
  channels.forEach((channel) => {
    const row = document.createElement("div");
    row.className = "row";

    const label = document.createElement("span");
    label.className = "label";
    label.textContent = channels.length > 1 ? "Channel (collab)" : "This channel";
    row.appendChild(label);

    const title = document.createElement("span");
    title.className = "title";
    title.textContent = channel.name || channel.key;
    row.appendChild(title);

    const storedKey = findChannelKey(blocklist, channel.key);
    if (storedKey) {
      const existing = blocklist.channels[storedKey];
      row.appendChild(
        blockedStatus(
          existing.mode === CHANNEL_MODE.EXCEPT_WHITELIST ? "Videos blocked (whitelist)" : "Blocked",
          { type: MSG.UNBLOCK_CHANNEL, id: storedKey },
          () => channelControls(channel)
        )
      );
    } else {
      row.appendChild(channelControls(channel));
    }

    channelRows.appendChild(row);
  });
}

// Firefox (Zen) treats an MV3 extension's host permissions as optional: they
// can be withheld at install or switched off later in about:addons, and then
// the content scripts never run. Chromium always grants them, so this stays
// hidden there. The request has to come from the click itself.
const YOUTUBE_ORIGINS = ["*://*.youtube.com/*"];
async function checkHostAccess() {
  const box = document.getElementById("host-access");
  if (!chrome.permissions || !chrome.permissions.contains) return;
  let granted = true;
  try {
    granted = await chrome.permissions.contains({ origins: YOUTUBE_ORIGINS });
  } catch {}
  box.hidden = granted;
}
document.getElementById("grant-btn").addEventListener("click", () => {
  chrome.permissions.request({ origins: YOUTUBE_ORIGINS }).then(
    (ok) => {
      if (ok) document.getElementById("host-access").hidden = true;
    },
    () => {}
  );
});
checkHostAccess();

document.getElementById("manage-btn").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});
document.getElementById("backup-btn").addEventListener("click", () => {
  // The options page reopens on the page it last showed; point it at Backup.
  chrome.tabs.create({ url: chrome.runtime.getURL("options/options.html#data") });
});

init();
