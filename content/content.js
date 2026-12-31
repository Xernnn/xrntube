(() => {
  const { MSG, CHANNEL_MODE, DEFAULT_SETTINGS, SETTINGS_KEY, resolveSettings } = self.XrnTube;
  // The verdict itself lives in shared/block-logic.js, because the MAIN-world
  // page hook has to reach the same one. Nothing below may re-implement any of
  // these — see that file's header.
  const {
    plausibleAgeDays,
    parseAgeDays,
    parseDurationSec,
    ageForRule,
    normalizeChannelKey,
    channelBlocks,
    buildBlockIndex,
    EMPTY_INDEX,
    isAllowedKey,
    lookupEntry,
    compileFilters,
    EMPTY_FILTERS,
    anyFilterActive,
    subsRulesOn,
    blockReasonFor
  } = self.XrnTube;

  // ---------- embedded players (manifest all_frames) ----------
  // The manifest injects into frames so a youtube.com/embed/<id> player on
  // someone else's page can be guarded. That means this file now runs in every
  // YouTube iframe, so the frame path must stay cheap: bail out here, before
  // any of the observers, stylesheets and timers below are set up. Only a real
  // /embed/ player does any work, and only when the opt-in switch is on.
  //
  // An embed can only be neutered from the inside — the extension has no
  // content script on the host page, so it cannot remove the <iframe> element
  // itself. Blanking the frame is the honest most we can do.
  //
  // youtube-nocookie.com is the same player under the "privacy-enhanced" name
  // the embedding site may pick (the manifest injects there for /embed/ only).
  // Nothing on that host is YouTube's site, so a player there opened as a page
  // of its own takes this path too — guarded like youtube.com's /embed/ opened
  // directly, whatever the switch — and never the full setup below.
  const nocookie = /(^|\.)youtube-nocookie\.com$/.test(location.hostname);
  if (window.top !== window || nocookie) {
    const inFrame = window.top !== window;
    const em = location.pathname.match(/^\/embed\/([\w-]{11})/);
    if (!em) return;
    const embedVideoId = em[1];
    chrome.storage.sync.get({ [SETTINGS_KEY]: null }, (sres) => {
      if (chrome.runtime.lastError) return;
      if (inFrame && !resolveSettings(sres[SETTINGS_KEY]).blockInEmbeds) return;
      // One question for the background, which has the list: the video, or
      // its channel (nothing on an embed page names the uploader, so oEmbed,
      // cached — the same lookup the top-level /embed/ guard uses), with the
      // never-block list and a video-only channel's exceptions applied. Each
      // embed asked for the whole list instead, once per player.
      chrome.runtime.sendMessage({ type: MSG.EMBED_BLOCKED, videoId: embedVideoId }, (res) => {
        if (chrome.runtime.lastError || !res || !res.blocked) return;
        document.documentElement.innerHTML =
          '<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;' +
          'background:#0f0f0f;color:#888;font:13px system-ui,-apple-system,sans-serif">Blocked by xrntube</body>';
        try {
          document.querySelectorAll("video").forEach((v) => v.pause());
        } catch {}
      });
    });
    return;
  }

  // Where blocked content — and now Home and Shorts entirely — get sent
  // instead. One definition, in shared/constants.js, shared with the DNR
  // rules background.js builds against the same URL.
  const { SNOOZE_DAYS, PLAYLIST_ID_RE, isMixId, handleText } = self.XrnTube;
  // Where a bounce lands: on the site this page is on, so a phone isn't sent
  // through www first.
  const SAFE_LANDING_URL = location.hostname === "m.youtube.com" ? self.XrnTube.PHONE_LANDING_URL : self.XrnTube.SAFE_LANDING_URL;

  // ---------- "why was I sent here?" ----------
  // A bounce off blocked content lands on Subscriptions, which then names what
  // sent you for a few seconds (showSentLine()). What it was travels two ways:
  //   - background.js's network rules can only put it in the address they
  //     redirect to: the fragment sentHash() makes;
  //   - this script's own bounces keep it in the tab's sessionStorage, for
  //     the next page: a fragment can't carry these, since setting one on
  //     the page you're already on (Subscriptions, when a tile there leads
  //     to a blocked video) only changes the fragment and reloads nothing.
  // Both are read and taken away here, at document_start, before YouTube's
  // own scripts run. Each names only a key; the line says what the user's
  // own list holds for it, or nothing, so an address someone else wrote can't
  // put words of its own on the page.
  const SENT_KEY = "xrntube-sent";
  const SENT_MAX_AGE_MS = 20000;
  let sentHere = null; // { kind, id }
  {
    const m = location.hash.match(/^#xrntube-sent=([vpc])\.(.{1,400})$/);
    if (m) {
      try {
        sentHere = { kind: m[1], id: decodeURIComponent(m[2]) };
      } catch {}
      try {
        history.replaceState(history.state, "", location.pathname + location.search);
      } catch {}
    }
    try {
      const raw = sessionStorage.getItem(SENT_KEY);
      if (raw) {
        sessionStorage.removeItem(SENT_KEY);
        const s = JSON.parse(raw);
        const fresh = s && Date.now() - Number(s.at) < SENT_MAX_AGE_MS;
        if (!sentHere && fresh && /^[vpckl]$/.test(s.kind) && typeof s.id === "string") sentHere = { kind: s.kind, id: s.id };
      }
    } catch {}
    if (location.pathname !== new URL(SAFE_LANDING_URL).pathname) sentHere = null;
  }
  // Before one of this script's bounces: what it bounces off.
  function noteSent(why) {
    if (!why || !why.kind) return;
    try {
      sessionStorage.setItem(SENT_KEY, JSON.stringify({ kind: why.kind, id: String(why.id), at: Date.now() }));
    } catch {}
  }

  // User-configurable feature toggles (options page). Every non-blocklist
  // behaviour — Shorts removal, homepage redirect, sidebar/masthead cleanup,
  // related-videos & end-screen removal — is gated on one of these. Blocklist
  // enforcement itself is NOT toggleable (it's the point of the extension).
  // Defaults are all-on, so an install with no saved settings behaves exactly
  // as before; the real values arrive async from chrome.storage.sync just after
  // document_start (see the loader near the bottom).
  let settings = { ...DEFAULT_SETTINGS };
  // Whether the switches have been read. Until then `settings` is the
  // defaults, and nothing may be removed on them: remove() can't be undone.
  let settingsLoaded = false;
  // Every removable thing has its own switch (see SETTING_GROUPS). These are
  // the groups a scrub covers: the scrub bails early only when *nothing* in
  // its group is on, then checks each key where it acts.
  const SIDEBAR_KEYS = ["sidebarHome", "sidebarShorts", "sidebarExplore", "sidebarMoreFromYouTube", "sidebarReportHistory", "sidebarFooter"];
  const ACTION_KEYS = ["actionShare", "actionSave", "actionDownload", "actionClip", "actionThanks", "actionMore"];
  const MEMBERSHIP_KEYS = ["joinButton", "membershipPrices", "membersOnlyTiles", "membershipTab"];
  const CHANNEL_TAB_KEYS = ["tabPosts", "tabShows", "tabPodcasts", "tabStore", "shortsChannelTab", "membershipTab"];
  const anyOn = (keys) => keys.some((k) => settings[k]);

  // ---------- debug mode ----------
  // Enable with ?bt-debug in the URL or localStorage.setItem("bt_debug","1").
  // Logs every removal with a reason, and exposes window.__xrnTube for
  // "why isn't this blocking?" — the recurring failure mode being a channel
  // whose key format on the tile doesn't match how it's stored.
  const DEBUG = (() => {
    try {
      return /[?&]bt-debug\b/.test(location.search) || localStorage.getItem("bt_debug") === "1";
    } catch {
      return /[?&]bt-debug\b/.test(location.search);
    }
  })();
  function dbg(...a) {
    if (DEBUG) console.debug("%c[xrntube]", "color:#c00;font-weight:bold", ...a);
  }

  // ---------- UI-language labels ----------
  // Almost all of YouTube's chrome is matched here by tag name, href, or a
  // stable id/class — all locale-proof. A few things have no such handle and
  // can only be matched by their visible text: the watch-page action buttons
  // (Share / Save / Clip / Thanks / Download / More), the masthead Create and
  // voice-search buttons, the "Join" membership button + "Members only" badge,
  // and the guide's Explore / "More from YouTube" / "Report history" entries.
  // Those read from LABELS[lang] below, with the English terms always merged in
  // (YouTube frequently leaves some controls in English on a partly-localised
  // UI). A language that isn't listed just gets the English set. To add one,
  // copy the `en` block and translate the strings — all lowercase, and include
  // every wording variant you see (comma-separated is fine as separate array
  // items). The relative-date parser (parseAgeDays) is separate and already
  // language-independent (see AGE_UNITS).
  const UI_LANG = (() => {
    const primary = (s) => (s || "").toLowerCase().split(/[-_]/)[0];
    try {
      return (
        primary(document.documentElement.getAttribute("lang")) ||
        primary(navigator.language) ||
        "en"
      );
    } catch {
      return "en";
    }
  })();
  const LABELS_BY_LANG = {
    en: {
      share: ["share"],
      save: ["save", "save to playlist"],
      clip: ["clip"],
      thanks: ["thanks"],
      download: ["download"],
      more: ["more actions"],
      report: ["report"],
      create: ["create"],
      voice: ["search with your voice", "voice search"],
      // The AI chat entry point beside the search box. Ships as two variants
      // ("Ask YouTube" and a bare "Ask"), so both are listed. This is only
      // the fallback — `.you-chat-entrypoint-button` below is the real hook
      // and needs no translation, which is why no other language table
      // carries this key.
      askAi: ["ask youtube", "ask", "ask questions"],
      join: ["join"],
      membersOnly: ["members only", "member only"],
      membership: ["membership", "memberships", "members-only content", "members only content"],
      explore: ["explore"],
      moreFromYouTube: ["more from youtube"],
      reportHistory: ["report history"],
      shorts: ["shorts"],
      shows: ["shows"],
      store: ["store", "shop"],
      posts: ["posts", "community"],
      podcasts: ["podcasts"]
    },
    vi: {
      share: ["chia sẻ"],
      save: ["lưu", "lưu vào danh sách phát"],
      clip: ["đoạn video", "clip"],
      thanks: ["cảm ơn"],
      download: ["tải xuống"],
      more: ["thao tác khác"],
      report: ["báo cáo"],
      create: ["tạo"],
      voice: ["tìm kiếm bằng giọng nói"],
      join: ["tham gia"],
      membersOnly: ["chỉ dành cho thành viên"],
      membership: ["tư cách thành viên", "nội dung chỉ dành cho thành viên"],
      explore: ["khám phá"],
      moreFromYouTube: ["thêm từ youtube"],
      reportHistory: ["nhật ký báo cáo", "lịch sử báo cáo"],
      shorts: ["shorts"],
      shows: ["chương trình"],
      store: ["cửa hàng"],
      posts: ["bài đăng", "cộng đồng"],
      podcasts: ["podcast"]
    },
    es: {
      share: ["compartir"],
      save: ["guardar", "guardar en lista de reproducción"],
      clip: ["recortar", "clip"],
      thanks: ["gracias"],
      download: ["descargar"],
      more: ["más acciones"],
      report: ["denunciar"],
      create: ["crear"],
      voice: ["buscar con la voz", "búsqueda por voz"],
      join: ["unirse"],
      membersOnly: ["solo para miembros", "sólo para miembros"],
      membership: ["membresía", "membresías", "contenido solo para miembros"],
      explore: ["explorar"],
      moreFromYouTube: ["más de youtube"],
      reportHistory: ["historial de denuncias"],
      shorts: ["shorts"],
      shows: ["programas", "series"],
      store: ["tienda"],
      posts: ["publicaciones", "comunidad"],
      podcasts: ["podcasts"]
    },
    pt: {
      share: ["compartilhar", "partilhar"],
      save: ["salvar", "guardar", "salvar na playlist"],
      clip: ["clipe", "clip"],
      thanks: ["agradecer", "obrigado"],
      download: ["fazer o download", "transferir", "baixar"],
      more: ["mais ações"],
      report: ["denunciar"],
      create: ["criar"],
      voice: ["pesquisar com a voz", "pesquisa por voz"],
      join: ["participar", "tornar-se membro"],
      membersOnly: ["apenas para membros", "só para membros"],
      membership: ["assinatura do canal", "associação", "conteúdo exclusivo para membros"],
      explore: ["explorar"],
      moreFromYouTube: ["mais do youtube"],
      reportHistory: ["histórico de denúncias"],
      shorts: ["shorts"],
      shows: ["programas", "séries"],
      store: ["loja"],
      posts: ["publicações", "comunidade"],
      podcasts: ["podcasts"]
    },
    fr: {
      share: ["partager"],
      save: ["enregistrer", "enregistrer dans une playlist"],
      clip: ["extrait", "clip"],
      thanks: ["merci"],
      download: ["télécharger"],
      more: ["plus d'actions"],
      report: ["signaler"],
      create: ["créer"],
      voice: ["recherche vocale", "effectuer une recherche vocale"],
      join: ["adhérer", "rejoindre"],
      membersOnly: ["réservé aux membres"],
      membership: ["abonnement à la chaîne", "adhésion", "contenu réservé aux membres"],
      explore: ["explorer"],
      moreFromYouTube: ["plus de youtube"],
      reportHistory: ["historique des signalements"],
      shorts: ["shorts"],
      shows: ["émissions", "séries"],
      store: ["boutique"],
      posts: ["posts", "publications", "communauté"],
      podcasts: ["podcasts"]
    },
    de: {
      share: ["teilen"],
      save: ["speichern", "in playlist speichern"],
      clip: ["clip"],
      thanks: ["danke", "danken"],
      download: ["herunterladen", "download"],
      more: ["weitere aktionen"],
      report: ["melden"],
      create: ["erstellen"],
      voice: ["sprachsuche", "mit der stimme suchen"],
      join: ["beitreten"],
      membersOnly: ["nur für mitglieder"],
      membership: ["mitgliedschaft", "mitgliedschaften", "nur für mitglieder verfügbare inhalte"],
      explore: ["entdecken"],
      moreFromYouTube: ["mehr von youtube"],
      reportHistory: ["meldeverlauf"],
      shorts: ["shorts"],
      shows: ["sendungen", "serien"],
      store: ["shop", "store"],
      posts: ["beiträge", "community"],
      podcasts: ["podcasts"]
    }
  };
  const L = (() => {
    const en = LABELS_BY_LANG.en;
    const loc = LABELS_BY_LANG[UI_LANG];
    if (!loc || loc === en) return en;
    const out = {};
    for (const k of Object.keys(en)) {
      out[k] = Array.from(new Set([...(loc[k] || []), ...en[k]]));
    }
    return out;
  })();
  if (DEBUG) dbg("UI language:", UI_LANG, LABELS_BY_LANG[UI_LANG] ? "(table found)" : "(English fallback)");

  // CSS attribute-selector list matching aria-label against any of `labels`.
  // exact: [aria-label="x" i]  ·  substring: [aria-label*="x" i]
  const cssEsc = (s) => s.replace(/["\\]/g, "\\$&");
  function ariaSel(prefix, labels, { substring = false } = {}) {
    const op = substring ? "*=" : "=";
    return labels.map((l) => `${prefix}[aria-label${op}"${cssEsc(l)}" i]`).join(",\n      ");
  }

  // ---------- instant, pre-paint hiding via CSS (not just MutationObserver + remove()) ----------
  // A MutationObserver callback always runs at least one animation frame
  // after YouTube inserts a node — usually imperceptible, but during a big
  // burst of search-result insertions a blocked tile can still flash for a
  // frame before JS catches up to it. `:has()` is matched continuously by
  // the browser's own style engine as part of the same layout pass that
  // inserts the node, so a rule built from it hides the tile before it's
  // ever painted — no JS turn required at all. Injected as the very first
  // thing this script does. The JS-based scrub elsewhere still runs after —
  // it's what actually deletes the node (this only hides it), and it's the
  // only thing that works at all in a browser without :has() support.
  const instantHideStyle = document.createElement("style");
  instantHideStyle.id = "bt-instant-hide";
  (document.documentElement || document).appendChild(instantHideStyle);

  // A button in the phone's row under a video (Like, Share, Save, Report…).
  // The newer row is bare button-view-models, the older one ytm-*-renderer
  // wrappers; either way the label is on the <button> inside. Like and
  // Dislike sit in their own view models and never match a label here.
  // The row itself was renamed in December 2026: both names are live.
  const phoneAction = (labels) =>
    `:is(ytm-slim-video-action-bar-renderer, yt-compactify-video-action-bar-view-model) :is(button-view-model, ytm-button-renderer, ytm-slim-metadata-button-renderer):has(:is(${ariaSel("", labels)}))`;

  // Static instant-hide rules — don't depend on the blocklist, but DO depend on
  // the feature toggles, so this is rebuilt whenever settings change. Each
  // block is emitted only if its toggle is on.
  const STATIC_CSS_PARTS = {
    // The phone's guide is the bottom bar, whose items are bare tabs with no
    // link — each says what it is only by its class (pivot-w2w is Home,
    // "what to watch").
    sidebarHome: `
      ytd-mini-guide-entry-renderer:has(> a[href="/"]),
      ytd-guide-entry-renderer:has(> a[href="/"]),
      ytm-pivot-bar-item-renderer:has(a[href="/"]),
      ytm-pivot-bar-item-renderer:has(> .pivot-w2w),
      ytm-guide-entry-renderer:has(a[href="/"])
        { display: none !important; }`,
    sidebarShorts: `
      ytd-mini-guide-entry-renderer:has(> a[href="/shorts/"]),
      ytd-guide-entry-renderer:has(> a[href="/shorts/"]),
      ytd-guide-entry-renderer:has(> a[title="Shorts" i]),
      ytm-pivot-bar-item-renderer:has(a[href="/shorts/"]),
      ytm-pivot-bar-item-renderer:has(> .pivot-shorts),
      ytm-guide-entry-renderer:has(a[href="/shorts/"])
        { display: none !important; }`,
    // The collapsed guide keeps the same list (Premium, Music, Kids…) behind a
    // "More" entry that opens on hover. It leads nowhere itself, so its link
    // is a bare "#", in every language, and it is always the last one. Hidden
    // and never removed: with it gone, another entry would be the last.
    sidebarMoreFromYouTube: `
      ytd-mini-guide-entry-renderer:last-of-type:has(> a[href="#"])
        { display: none !important; }`,
    // The guide itself (a drawer) and the button that opens it. keepGuideShut()
    // has YouTube fold an open one to its narrow rail; until it has, the page
    // already stands where it will beside the rail.
    sidebarCollapsed: `
      ytd-masthead #guide-button,
      ytd-app tp-yt-app-drawer#guide
        { display: none !important; }
      ytd-app[guide-persistent-and-visible] ytd-page-manager.ytd-app
        { margin-left: var(--ytd-mini-guide-width, 72px) !important; }`,
    sidebarReportHistory: `
      ytd-guide-entry-renderer:has(> a[title="Report history" i])
        { display: none !important; }`,
    // On the phone, Create is a tab in the bottom bar and the bell sits in
    // the top bar.
    mastheadCreate: `
      ${ariaSel("ytd-masthead ", L.create)},
      ytm-pivot-bar-item-renderer:has(> .pivot-create),
      ytm-pivot-bar-item-renderer:has(${ariaSel("", L.create)})
        { display: none !important; }`,
    mastheadNotifications: `
      ytd-masthead [aria-label*="notification" i],
      ytd-notification-topbar-button-renderer,
      .mobile-topbar-header [aria-label*="notification" i],
      ytm-notification-topbar-button-renderer
        { display: none !important; }`,
    hideVoiceSearch: `
      #voice-search-button,
      ${ariaSel("ytd-masthead ", L.voice)},
      .mobile-topbar-header [aria-label*="voice" i]
        { display: none !important; }`,
    hideAskYouTube: `
      /* YouTube's AI chat entry point, beside the search box once it has
         focus. \`you-chat-entrypoint-button\` is YouTube's own semantic class
         for it and is the hook that matters: the button's other classes are
         the generic \`ytSpecButtonShapeNext*\` set that every button on the
         site carries, so matching those would hide half the chrome. The
         wrapper goes too, not just the <button>, so no empty slot is left
         holding space next to the search field. */
      .you-chat-entrypoint-button,
      button-view-model:has(> .you-chat-entrypoint-button),
      /* The same feature's second surface: an "Ask" block inside a video's
         description, with its own heading and blurb above the button. The
         button alone is already covered above, but removing only that would
         leave the heading and "Get answers, explore topics, and more"
         sitting there, so the whole section goes by its own element name. */
      yt-video-description-youchat-section-view-model,
      .ytVideoDescriptionYouchatSectionViewModelHost,
      /* Label fallback, in case that class gets renamed. Scoped to the top
         bar because "Ask" on its own is too generic to match page-wide. */
      ytd-masthead button-view-model:has(${ariaSel("", L.askAi)}),
      ${ariaSel("ytd-masthead ", L.askAi)}
        { display: none !important; }`,
    hideVideoSummaries: `
      /* YouTube's AI-written summary of a video, folded into the search
         result as a collapsible card above the description snippet. The
         host element is the same \`ytd-expandable-metadata-renderer\` that
         carries a watch page's chapter list, so the rule must key off what
         makes this one a summary \u2014 the \`has-video-summary\` attribute, or
         the summary view model inside it \u2014 and never the tag alone, or
         chapters go with it. The inner view model is listed too, in case
         YouTube reparents it under some other host. */
      ytd-expandable-metadata-renderer[has-video-summary],
      ytd-expandable-metadata-renderer:has(video-summary-content-view-model),
      video-summary-content-view-model
        { display: none !important; }`,
    hideAutoChapters: `
      /* The real work is in page-hook.js, which drops YouTube's generated
         chapters from the watch JSON before anything renders. This only
         backs up the one surface whose element says which kind it is: the
         side panel's target-id names the auto panel, never the creator's. */
      ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-macro-markers-auto-chapters"]
        { display: none !important; }`,
    commentsTwoColumn: `
      /* Comments in two columns. Only the thread list is laid out \u2014 the
         header ("1,234 Comments" + the sort control) is a sibling of
         #contents, not inside it, so it keeps the full width on its own.
         Not CSS columns: those balance the whole list, so every batch that
         loaded moved the split point and the top of the right column slid
         into the bottom of the left. layoutCommentColumns() places each
         thread instead, once, in whichever column was shorter, and it stays
         there; [bt-cols] marks a list it manages. Until then (and if it ever
         can't) a plain two-column grid stands in, which never moves a
         thread either. Anything that isn't a thread \u2014 the continuation
         sentinel, the cap notice \u2014 takes the full width below. */
      ytd-comments#comments ytd-item-section-renderer#sections > #contents {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        column-gap: 32px;
        align-items: start;
      }
      ytd-comments#comments ytd-item-section-renderer#sections > #contents > ytd-comment-thread-renderer {
        display: block;
        min-width: 0;
        margin-bottom: 8px;
      }
      ytd-comments#comments ytd-item-section-renderer#sections > #contents > :not(ytd-comment-thread-renderer) {
        grid-column: 1 / -1;
      }
      ytd-comments#comments ytd-item-section-renderer#sections > #contents[bt-cols] {
        display: block;
        position: relative;
        padding-top: var(--bt-cols-h, 0px);
      }
      ytd-comments#comments ytd-item-section-renderer#sections > #contents[bt-cols] > ytd-comment-thread-renderer {
        position: absolute;
        top: var(--bt-y, 0px);
        left: calc(var(--bt-x, 0) * (50% + 16px));
        width: calc(50% - 16px);
        margin: 0;
      }`,
    descriptionInfocards: `
      /* The creator's channel card under a video's description \u2014 avatar,
         subscriber count, Videos/About buttons, and their outbound social
         links. Its own element name, so no label matching is needed. If
         YouTube migrates it to a view model (as it did the "Ask" block just
         above), the successor tag has to be added here; nothing else in the
         rule would keep working on its own. */
      ytd-video-description-infocards-section-renderer,
      ytm-video-description-infocards-section-renderer
        { display: none !important; }`,
    // YouTube ships a working picture-in-picture button in every player and
    // hides it; this only un-hides it — the click, icon and tooltip are its
    // own. Watch page only (embeds on other sites are left alone), and only
    // where the browser has the picture-in-picture API, so no dead button.
    pipButton: document.pictureInPictureEnabled
      ? `ytd-watch-flexy #movie_player .ytp-pip-button { display: inline-block !important; }`
      : "",
    accountButtonOnHover: `
      ytd-masthead ytd-topbar-menu-button-renderer:has(#avatar-btn),
      ytd-masthead #avatar-btn {
        opacity: 0 !important;
        transition: opacity 0.12s ease;
      }
      ytd-masthead #end:hover ytd-topbar-menu-button-renderer:has(#avatar-btn),
      ytd-masthead #end:hover #avatar-btn,
      ytd-masthead ytd-topbar-menu-button-renderer:has(#avatar-btn):hover,
      ytd-masthead #avatar-btn:hover {
        opacity: 1 !important;
      }`,
    actionShare: `
      ytd-watch-metadata #actions yt-button-view-model:has(:is(${ariaSel("", L.share)})),
      ${phoneAction(L.share)}
        { display: none !important; }`,
    actionSave: `
      ytd-watch-metadata #actions yt-button-view-model:has(:is(${ariaSel("", L.save)})),
      ${phoneAction(L.save)}
        { display: none !important; }`,
    actionClip: `
      ytd-watch-metadata #actions yt-button-view-model:has(:is(${ariaSel("", L.clip)})),
      ${phoneAction(L.clip)}
        { display: none !important; }`,
    actionThanks: `
      ytd-watch-metadata #actions yt-button-view-model:has(:is(${ariaSel("", L.thanks)})),
      ${phoneAction(L.thanks)}
        { display: none !important; }`,
    actionDownload: `
      ytd-watch-metadata #actions ytd-download-button-renderer,
      ${phoneAction(L.download)}
        { display: none !important; }`,
    // The phone has no overflow menu under a video: Report sits in the row
    // itself, so it goes with this switch, the one that exists to take
    // Report out of reach.
    actionMore: `
      ytd-watch-metadata #actions yt-icon-button:has(:is(${ariaSel("", L.more)})),
      ${phoneAction([...L.more, ...L.report])}
        { display: none !important; }`,
    joinButton: `
      /* the legacy "Join" (channel membership) button, watch + channel page.
         The modern channel header's Join is a bare button-view-model with no
         membership-specific hook — scrubJoinButtons() matches that by label. */
      #sponsor-button,
      ytd-sponsor-button-renderer,
      yt-sponsor-button-view-model
        { display: none !important; }`,
    membersOnlyTiles: `
      /* legacy members-only tile badge (the new badge-shape one is matched by
         text in scrubMembersOnly since its class is shared with other badges) */
      :is(${["ytd-rich-item-renderer", "ytd-video-renderer", "ytd-grid-video-renderer", "ytd-compact-video-renderer", "yt-lockup-view-model"].join(",")}):has(.badge-style-type-members-only)
        { display: none !important; }`,
    // On the phone the related videos are a list under the video rather than
    // a column beside it, and nothing needs reflowing once it's gone. Hidden,
    // not removed: it is YouTube's own lazy-list, and the comments teaser and
    // the description live in sibling sections that must stay.
    removeRelated: `
      #secondary, #secondary-inner,
      ytd-watch-next-secondary-results-renderer { display: none !important; }
      ytm-single-column-watch-next-results-renderer .related-items-container,
      ytm-single-column-watch-next-results-renderer ytm-item-section-renderer:has(> lazy-list > :is(ytm-video-with-context-renderer, ytm-compact-video-renderer, yt-lockup-view-model))
        { display: none !important; }
      /* Reclaim the space the related column left (was content.css). Rather
         than going full-width — which on a wide screen makes a 16:9 player
         taller than the viewport, pushing the title below the fold — cap the
         column so the player's height is at most (viewport - masthead - room
         for the title). Width follows from that. Also: YouTube's JS had sized
         the player from the OLD 2-column layout (leaving a right gap and, at
         some widths, a horizontal scrollbar that made arrow keys pan the
         page), so force the inner chain to fill the (capped) column and clip
         sideways scroll on the app. Theater mode is already handled by
         YouTube — leave it alone. */
      ytd-watch-flexy:not([theater]) #columns.ytd-watch-flexy {
        max-width: 100% !important;
        padding-right: 0 !important;
      }
      ytd-watch-flexy:not([theater]) #primary.ytd-watch-flexy {
        max-width: min(100%, max(426px, calc((100vh - 144px) * 16 / 9))) !important;
        width: 100% !important;
        min-width: 0 !important;
        margin-right: 0 !important;
        padding-right: 0 !important;
      }
      ytd-watch-flexy:not([theater]) #primary-inner,
      ytd-watch-flexy:not([theater]) #player-container-outer,
      ytd-watch-flexy:not([theater]) #player-container,
      ytd-watch-flexy:not([theater]) #player.ytd-watch-flexy,
      ytd-watch-flexy:not([theater]) #player-wide-container {
        max-width: 100% !important;
        width: 100% !important;
      }
      /* The player's height is its width by the video's shape, so a video
         squarer than 16:9 needs a narrower player to stay on screen. Only the
         player: the title and comments keep the column. YouTube puts the
         shape on ytd-watch-flexy, and 16:9 until it knows. */
      ytd-watch-flexy:not([theater]) #player-container-outer {
        max-width: min(100%, max(calc(240px * var(--ytd-watch-flexy-width-ratio, 16) / var(--ytd-watch-flexy-height-ratio, 9)), calc((100vh - 144px) * var(--ytd-watch-flexy-width-ratio, 16) / var(--ytd-watch-flexy-height-ratio, 9)))) !important;
        margin-left: auto !important;
        margin-right: auto !important;
      }
      /* Nothing to pan to sideways. The glow around a playing video (dark
         theme) is wider than the window once the player is widened. The clip
         cuts it; the body's rule, which is the window's, keeps a touchpad
         from moving the page whatever else sticks out. */
      ytd-app { overflow-x: clip !important; }
      body:has(> ytd-app) { overflow-x: hidden !important; }`,
    hideSearchSuggestions: `
      /* the autocomplete dropdown under the search box */
      .ytSearchboxComponentSuggestionsContainer,
      ytd-search-suggestions-section,
      tp-yt-paper-listbox#suggestions,
      #suggestions.ytd-searchbox,
      ytmusic-search-suggestions-section,
      .mobile-topbar-searchbox-suggestions
        { display: none !important; }`,
    removeEndScreen: `
      /* modern end screen (ytp-delhi / "fullscreen grid" player revision) */
      .ytp-fullscreen-grid,
      .ytp-modern-videowall-still,
      /* legacy end screen + in-player cards / teaser */
      .html5-endscreen,
      .ytp-endscreen-content,
      .ytp-videowall-still,
      .ytp-ce-element,
      .ytp-ce-covering-overlay,
      .ytp-ce-covering-image,
      .ytp-ce-expanding-image,
      .ytp-cards-teaser,
      /* the phone's full screen: the tray of videos a swipe up brings, and the
         "More videos" button that opens it (swallowTraySwipe() stops the swipe) */
      player-fullscreen-controls .fullscreen-controls,
      .ytFullscreenVideoRecommendationsHost,
      ytm-fullscreen-related-videos-entry-point-view-model
        { display: none !important; }`,
    // A Mix tile's own link is /watch?v=<first>&list=RD…&start_radio=1. Not
    // a row of a list (the queue beside a playing Mix): those tags aren't
    // here. The scrub below catches a Mix tile this misses, by its RD… id.
    // An ordinary song's link starts a Mix as well (since December 2026), but
    // carries a `pp=` that a Mix's own never has: see isSongStartingAMix().
    hideMixes: `
      ytd-radio-renderer,
      ytd-compact-radio-renderer,
      ytm-radio-renderer,
      ytm-compact-radio-renderer,
      :is(ytd-rich-item-renderer, ytm-rich-item-renderer, yt-lockup-view-model, ytd-video-renderer, ytd-compact-video-renderer, ytm-video-with-context-renderer, ytm-compact-video-renderer):has(a[href*="list=RD"][href*="start_radio=1"]:not([href*="pp="]))
        { display: none !important; }`,
    shortsFeedTiles: `
      ytd-reel-shelf-renderer,
      ytm-reel-shelf-renderer,
      ytd-reel-item-renderer,
      ytd-reel-video-renderer,
      ytm-shorts-lockup-view-model,
      ytm-shorts-lockup-view-model-v2,
      ytm-reel-item-renderer,
      grid-shelf-view-model:has(ytm-shorts-lockup-view-model-v2, ytm-shorts-lockup-view-model, a[href*="/shorts/"]),
      ytd-rich-shelf-renderer:has(ytd-reel-item-renderer, a[href*="/shorts/"]),
      ytm-rich-shelf-renderer:has(ytd-reel-item-renderer, a[href*="/shorts/"])
        { display: none !important; }`
  };
  function buildStaticCSS() {
    return Object.keys(STATIC_CSS_PARTS)
      .filter((k) => settings[k])
      .map((k) => STATIC_CSS_PARTS[k])
      .join("\n");
  }
  let staticInstantHideCSS = buildStaticCSS();
  instantHideStyle.textContent = staticInstantHideCSS;

  // Renderer tags that represent "one video/short/playlist tile" across every
  // surface: home grid, search results, watch-page sidebar, channel pages,
  // playlists (both the playlist tile itself and videos inside an open
  // playlist/queue), shorts shelves. m.youtube.com (phone browsers) uses
  // ytm- prefixed equivalents with a similar shape.
  const RENDERER_SELECTOR = [
    "ytd-rich-item-renderer",
    "ytd-video-renderer",
    "ytd-compact-video-renderer",
    "ytd-grid-video-renderer",
    "ytd-playlist-video-renderer",
    "ytd-playlist-panel-video-renderer",
    "ytd-reel-item-renderer",
    "ytd-playlist-renderer",
    "ytd-grid-playlist-renderer",
    "ytd-compact-playlist-renderer",
    "ytd-radio-renderer",
    "ytd-compact-radio-renderer",
    // Channel tiles themselves (search results' "channel" card, sidebar
    // "people also watch" cards, a channel's own "Channels" tab) — without
    // these, a searched-for blocked channel's card just sat there until you
    // clicked into it and got bounced.
    "ytd-channel-renderer",
    "ytd-compact-channel-renderer",
    "ytd-grid-channel-renderer",
    // Surfaces that only ever appear on a search page or a channel page, and
    // so were never reachable from the home-feed tags above. Each is a tile
    // upstream BlockTube filters at the data layer and we had no handle on:
    //   - the "watch card" search shows when a query names a channel — one
    //     big card carrying that channel's avatar, links and a video list.
    //     The card and its rows are separate tags, so both are needed;
    //   - movie/show results, which use their own renderer entirely;
    //   - a channel page's featured video (the "trailer"), in both its card
    //     and inline-player forms;
    //   - the related-channel rails ("mini" tiles and the watch page's
    //     "recommended channel" card).
    "ytd-universal-watch-card-renderer",
    "ytd-watch-card-compact-video-renderer",
    "ytd-video-card-renderer",
    "ytd-movie-renderer",
    "ytd-compact-movie-renderer",
    "ytd-channel-featured-video-renderer",
    "ytd-channel-video-player-renderer",
    "ytd-mini-channel-renderer",
    "ytd-compact-channel-recommendation-card-renderer",
    "ytm-rich-item-renderer",
    "ytm-compact-video-renderer",
    "ytm-video-with-context-renderer",
    "ytm-shorts-lockup-view-model",
    "ytm-playlist-video-renderer",
    "ytm-compact-playlist-renderer",
    "ytm-channel-renderer",
    "ytm-compact-channel-renderer"
  ].join(",");

  // YouTube is migrating tiles to a new component family ("view models")
  // that shares nothing with the ytd-*/ytm-* custom elements above — spot
  // checked live: a channel's own "Playlists" tab and playlist results in
  // search now render *only* `yt-lockup-view-model`, no ytd-playlist-renderer
  // at all, which is exactly why a blocked channel's playlists were still
  // getting through. Other surfaces (e.g. a channel's "Videos" tab) still
  // wrap it *inside* one of the old tags above as a transitional shim — in
  // that case the outer tag already gets swept correctly, so a bare
  // `yt-lockup-view-model` is only ever processed on its own when nothing
  // above already claims one of its ancestors (see queryTiles() below).
  const LOCKUP_SELECTOR = "yt-lockup-view-model";
  const TILE_SEL = RENDERER_SELECTOR + "," + LOCKUP_SELECTOR;

  // Playlist / mix cards (their own tags, plus a lockup that carries a
  // real playlist link — PL… user playlists, UU… uploads, OL… official,
  // FL… favourites; RD… "mixes" are auto-generated and belong to nobody).
  const PLAYLIST_TILE_TAGS = [
    "ytd-playlist-renderer",
    "ytd-grid-playlist-renderer",
    "ytd-compact-playlist-renderer",
    "ytd-radio-renderer",
    "ytd-compact-radio-renderer",
    "ytm-playlist-renderer",
    "ytm-compact-playlist-renderer"
  ].join(",");
  const PLAYLIST_LINK_SEL =
    'a[href*="/playlist?list="], a[href*="&list=PL"], a[href*="?list=PL"], a[href*="&list=UU"], a[href*="?list=UU"], a[href*="&list=OL"], a[href*="&list=FL"]';

  // A tile's own playlist: the `list=` id its links carry (a Mix's is RD…).
  // A row of a list — the queue beside a playing playlist or Mix, or a
  // /playlist page's rows — carries that list's id too, and is a video in
  // it, never the list: so not those tags, and never the list this page is
  // playing. A Mix tile is told apart by this alone: its links are
  // `/watch?v=<first>&list=RD…&start_radio=1`, a video link like any other.
  const LIST_ID_RE = /[?&]list=([\w-]+)/;
  // Playing a song from search or beside a video now starts a Mix, so the
  // tile of an ordinary video links `/watch?v=<it>&list=RD…&start_radio=1&pp=…`.
  // Taken for Mixes, every song of a music search was hidden. A Mix's own link
  // stops at `start_radio=1`, on www and on the phone alike.
  const isSongStartingAMix = (el) => !!el.querySelector('a[href*="list=RD"][href*="start_radio=1"][href*="pp="]');
  const PLAYLIST_ROW_TAGS =
    "ytd-playlist-panel-video-renderer, ytm-playlist-panel-video-renderer, ytd-playlist-video-renderer, ytm-playlist-video-renderer";
  const pageListId = () => (location.search.match(LIST_ID_RE) || [])[1] || null;
  function tileListId(el) {
    if (el.matches && el.matches(PLAYLIST_ROW_TAGS)) return null;
    const playing = pageListId();
    for (const a of el.querySelectorAll('a[href*="list="]')) {
      const m = (a.getAttribute("href") || "").match(LIST_ID_RE);
      if (m && PLAYLIST_ID_RE.test(m[1]) && m[1] !== playing) return m[1];
    }
    return null;
  }

  // Tiles that are *about a channel* rather than about a video that has an
  // uploader. Two things key off this:
  //   - their whole subtree is the byline (see tileChannels());
  //   - CHANNEL_MODE.EXCEPT_WHITELIST ("block their videos, keep the
  //     channel") must never hide one. The instant-hide rules used to tell a
  //     channel card apart by "has no video link", which held for
  //     ytd-channel-renderer but NOT for search's watch card — that card
  //     lists the channel's videos inside itself, so it looked like a video
  //     tile and a video-only block would have hidden the channel outright.
  const CHANNEL_CARD_TAGS = [
    "ytd-channel-renderer",
    "ytd-compact-channel-renderer",
    "ytd-grid-channel-renderer",
    "ytd-mini-channel-renderer",
    "ytd-compact-channel-recommendation-card-renderer",
    "ytd-universal-watch-card-renderer",
    "ytm-channel-renderer",
    "ytm-compact-channel-renderer"
  ].join(",");

  // Community / "Posts" tab entries (and reshares). Handled on their own
  // path, not via RENDERER_SELECTOR — a post isn't a video tile.
  const POST_SELECTOR = [
    "ytd-backstage-post-thread-renderer",
    "ytd-post-renderer",
    "ytd-backstage-post-renderer",
    "ytd-shared-post-renderer",
    "ytm-post-renderer",
    "ytm-backstage-post-renderer"
  ].join(",");

  // Every tile-like element in `root`, whether it's one of the legacy
  // ytd-*/ytm-* tags or a standalone `yt-lockup-view-model` — but not a
  // `yt-lockup-view-model` nested inside a legacy tag, since that tag
  // already covers it (avoids double block-buttons / double removal).
  function queryTiles(root) {
    if (!root.querySelectorAll) return [];
    const tiles = Array.from(root.querySelectorAll(RENDERER_SELECTOR));
    root.querySelectorAll(LOCKUP_SELECTOR).forEach((el) => {
      if (!el.closest(RENDERER_SELECTOR)) tiles.push(el);
    });
    return tiles;
  }

  // The tile `node` is in, the outermost where one tile holds another.
  function outermostTile(node, sel) {
    let tile = null;
    for (let t = node.closest(sel); t; t = t.parentElement && t.parentElement.closest(sel)) tile = t;
    return tile;
  }

  function cssStringEscape(s) {
    return String(s).replace(/["\\]/g, "\\$&");
  }

  // Last blocklist maps handed to updateInstantHideBlocklistCSS — stashed so
  // applySettings() can rebuild the stylesheet (static + blocklist halves)
  // when a toggle changes, without waiting for the next BLOCKLIST_UPDATED.
  let lastAppliedChannels = {};
  let lastAppliedVideos = {};

  // Rebuilds the blocklist-driven half of the instant-hide stylesheet (see
  // top of file) so a blocked channel/video is hidden the instant a matching
  // tile appears anywhere, via :has(), rather than waiting for the next
  // MutationObserver-driven pass. Large blocklists mean a large selector —
  // :has() isn't free, so this is worth keeping an eye on if it's ever
  // measurably slow with a few hundred entries blocked.
  // The instant-hide CSS is a pre-paint optimisation; the JS MutationObserver
  // scrub is the actual enforcement. A blocklist of a few thousand entries
  // would put thousands of `a[href=…]` selectors into one `:has()` that the
  // style engine re-checks on every recalc — measurable jank. So the CSS only
  // covers the most-recently-blocked N (newest = most likely to be scrolling
  // past right now); the rest are caught by the JS scrub one frame later.
  // How many blocked entries get a pre-paint `:has()` rule. This is a pure
  // anti-flash optimisation — the JS scrub removes everything regardless — and
  // it is not free: the browser re-evaluates the whole selector list on every
  // style recalc, so the cost scales with the cap and is paid on every page,
  // continuously, whether or not any of those channels is present.
  //
  // Measured while scrolling a search page for ~11s (style recalc time, and
  // total CPU as a share of wall):
  //   no extension   0.05s / 15%
  //   150 channels   0.14s / 15%
  //   400 channels   0.21s / 13%
  //   800 channels   0.42s / 17%
  //   1500 channels  0.86s / 23%   <- the old cap
  // At 400 the extension is indistinguishable from not running; at 1500 it is
  // the single largest thing it costs a normal page. Entries past the cap lose
  // only the pre-paint hide (a possible one-frame flash), never the block —
  // and they are the *least* recently blocked, so the ones you are least
  // likely to meet. Raising this back up is a real, measurable tax.
  const INSTANT_HIDE_MAX_CHANNELS = 400;
  const INSTANT_HIDE_MAX_VIDEOS = 250;
  function newestFirst(obj, cap) {
    return Object.entries(obj || {})
      .sort((a, b) => (b[1] && b[1].ts ? b[1].ts : 0) - (a[1] && a[1].ts ? a[1].ts : 0))
      .slice(0, cap);
  }

  function updateInstantHideBlocklistCSS(channels, videos) {
    // FULL-blocked channels + individually-blocked videos: hide the tile
    // outright, same rule for all of them. Each is the part of a selector a
    // link is matched by, and all go into one `:has(a:is(…))`: as a thousand
    // `a[…]` side by side in the `:has()`, the browser looked through every
    // tile a thousand times, 2.5 times the work.
    const inner = [];
    // EXCEPT_WHITELIST channels each need their own rule, since each has a
    // different whitelist — "hide any tile that (a) links to this channel,
    // (b) looks like an actual video/short (not a bare channel card, which
    // must stay visible per CHANNEL_MODE), and (c) isn't one of the
    // whitelisted video IDs". Soft channels also get playlist/post clauses
    // here (FULL channels' playlists/posts are already covered by the shared
    // `inner` rule below, which now includes POST_SELECTOR — no per-channel
    // cost). Soft channels are few, so a couple of extra clauses each is fine.
    const exceptRules = [];

    for (const [key, entry] of newestFirst(channels, INSTANT_HIDE_MAX_CHANNELS)) {
      // Allow-listed channels are never hidden — skip their pre-paint rule too
      // (also covers the entry's scraped handle/ucid, which isAllowlisted sees
      // only via the storage key; check those explicitly).
      if (
        isAllowlisted(key) ||
        (entry && entry.handle && isAllowlisted(entry.handle)) ||
        (entry && entry.ucid && isAllowlisted(entry.ucid))
      ) {
        continue;
      }
      // Modern YouTube tiles link the channel byline via /@handle, not
      // /channel/UC…. An imported list is keyed by UC… ids, so prefer the
      // entry's scraped `handle` for matching; fall back to /channel/UC…
      // (still used on channel cards and by direct navigation) when there's
      // no handle yet. `i` so /@MKBHD matches a stored @mkbhd.
      const links = [];
      if (entry && entry.handle) {
        links.push(`[href="${cssStringEscape("/" + entry.handle)}" i]`);
      }
      if (entry && entry.ucid) {
        links.push(`[href="${cssStringEscape("/channel/" + entry.ucid)}"]`);
      }
      links.push(`[href="${cssStringEscape(key.startsWith("@") ? "/" + key : "/channel/" + key)}"${key.startsWith("@") ? " i" : ""}]`);
      const channelLink = `a:is(${links.join(",")})`;
      if (entry && entry.mode === CHANNEL_MODE.EXCEPT_WHITELIST) {
        // Playlists + community posts by a soft-blocked channel go regardless
        // of the age rule (a playlist has no single date). FULL channels get
        // this for free from the shared `inner` rule below.
        exceptRules.push(
          `:is(${PLAYLIST_TILE_TAGS}):has(${channelLink})`,
          `:is(${RENDERER_SELECTOR},${LOCKUP_SELECTOR}):not(${CHANNEL_CARD_TAGS}):has(${channelLink}):has(${PLAYLIST_LINK_SEL})`,
          `:is(${POST_SELECTOR}):has(${channelLink})`
        );
        // An age-ruled channel keeps its recent uploads visible, and CSS
        // can't tell a tile's publish date — so don't emit a blanket
        // "hide all this channel's videos" rule for it. The JS scrub
        // (processRenderer -> channelBlocks with the parsed age) handles it.
        if (entry.blockOlderThanDays > 0) continue;
        const whitelistIds = Object.keys(entry.whitelist || {});
        const notClause = whitelistIds.length
          ? `:not(${whitelistIds
              .map((id) => `:has(a[href*="v=${cssStringEscape(id)}"], a[href*="/shorts/${cssStringEscape(id)}"])`)
              .join(",")})`
          : "";
        exceptRules.push(
          `:is(${RENDERER_SELECTOR},${LOCKUP_SELECTOR}):not(${CHANNEL_CARD_TAGS}):has(${channelLink}):has(a[href*="v="],a[href*="/shorts/"])${notClause}`
        );
      } else {
        inner.push(...links);
      }
    }
    const lists = [];
    for (const [id] of newestFirst(videos, INSTANT_HIDE_MAX_VIDEOS)) {
      const esc = cssStringEscape(id);
      // A playlist or Mix blocked by its id: a tile linking that list, but
      // not a row of it (see tileListId()).
      if (PLAYLIST_ID_RE.test(id)) lists.push(`[href*="list=${esc}&"]`, `[href$="list=${esc}"]`);
      else inner.push(`[href*="v=${esc}"]`, `[href*="/shorts/${esc}"]`);
    }

    const rules = [];
    if (inner.length) {
      // POST_SELECTOR in the :is() so a FULL-blocked channel's community
      // posts are hidden by the same rule (a post carries the author link).
      rules.push(
        `:is(${RENDERER_SELECTOR},${LOCKUP_SELECTOR},${POST_SELECTOR}):has(a:is(${inner.join(",")})) { display: none !important; }`
      );
    }
    exceptRules.forEach((sel) => rules.push(`${sel} { display: none !important; }`));
    if (lists.length) {
      rules.push(`:is(${RENDERER_SELECTOR},${LOCKUP_SELECTOR}):not(${PLAYLIST_ROW_TAGS}):has(a:is(${lists.join(",")})) { display: none !important; }`);
    }

    lastAppliedChannels = channels;
    lastAppliedVideos = videos;
    instantHideStyle.textContent = staticInstantHideCSS + "\n" + rules.join("\n");
  }

  // Shelf/shelf-like containers that wrap a horizontal row of the tiles
  // above with their own header ("Latest from [channel]", a Shorts shelf,
  // "Latest posts", etc.). Scrubbing every tile inside one of these can
  // leave an empty header behind with nothing under it — these get pruned
  // once they run dry, see scheduleShelfPrune() below.
  const SHELF_SELECTOR = [
    "ytd-shelf-renderer",
    "ytd-reel-shelf-renderer",
    "ytd-rich-shelf-renderer",
    "ytd-horizontal-card-list-renderer",
    "ytm-shelf-renderer",
    "ytm-reel-shelf-renderer",
    "grid-shelf-view-model"
  ].join(",");

  function findShelfAncestor(el) {
    return el.closest ? el.closest(SHELF_SELECTOR) : null;
  }

  // Delayed so a shelf that's still lazily loading more (unblocked) tiles
  // isn't yanked out from under YouTube mid-render — only removed if it's
  // still empty a moment later.
  const shelvesPendingPrune = new Set();
  function scheduleShelfPrune(shelf) {
    if (!shelf || shelvesPendingPrune.has(shelf)) return;
    shelvesPendingPrune.add(shelf);
    setTimeout(() => {
      shelvesPendingPrune.delete(shelf);
      if (shelf.isConnected && !shelf.querySelector(RENDERER_SELECTOR) && !shelf.querySelector(LOCKUP_SELECTOR)) {
        shelf.remove();
      }
    }, 1000);
  }

  // A shelf's header names its owner ("Latest from X", "From your search").
  // Until now a shelf only ever went away by running dry — every tile inside
  // it removed, then scheduleShelfPrune() a second later. That leaves the
  // blocked channel's name, avatar and "View full channel" button on screen
  // for a beat, and leaves them there *permanently* whenever even one tile
  // survives: an EXCEPT_WHITELIST channel with a whitelisted video in the
  // shelf keeps a full header advertising the channel you blocked.
  //
  // Reading the owner off the header is upstream BlockTube's `shelfRenderer`
  // rule (`endpoint.browseEndpoint.browseId`) done through the DOM.
  //
  // FULL blocks only — `channelBlocks(entry, null, null)` is the same "is the
  // channel itself blocked" question the nav guard asks. A video-only channel
  // legitimately may show whitelisted or recent videos in a shelf, so those
  // shelves stay and their tiles are judged one by one as before.
  const SHELF_HEADER_SEL =
    "#title-container, #rich-shelf-header, #header, .shelf-header, ytd-watch-card-rich-header-renderer";
  function scrubShelfOwners(root) {
    if (!blocklistLoaded || !blockIndex.channels.size || !root.querySelectorAll) return;
    root.querySelectorAll(SHELF_SELECTOR).forEach((shelf) => {
      if (shelf.dataset.btShelf === "1") return;
      // Only the shelf's OWN header. `#header` is a common id and this walks
      // the whole subtree, so anything sitting inside one of the shelf's
      // tiles is a tile's header, not the shelf's — and attributing a tile's
      // channel to the shelf would take the whole row out for one video.
      const headers = Array.from(shelf.querySelectorAll(SHELF_HEADER_SEL)).filter(
        (h) => !h.closest(`${RENDERER_SELECTOR},${LOCKUP_SELECTOR}`)
      );
      if (!headers.length) return; // header not hydrated yet — come back next pass
      const channels = collectChannelsIn(headers);
      if (!channels.size) {
        // Plenty of shelves genuinely name no channel ("Shorts", "For you"),
        // and those must stop being rescanned — but a header can also mount
        // before the byline inside it. Give it a few passes before locking in,
        // same bargain as REHYDRATE_MAX_TRIES makes for tiles.
        const tries = Number(shelf.dataset.btShelfTry || 0) + 1;
        if (tries >= 3) shelf.dataset.btShelf = "1";
        else shelf.dataset.btShelfTry = String(tries);
        return;
      }
      for (const key of channels.keys()) {
        if (isAllowlisted(key)) {
          shelf.dataset.btShelf = "1"; // allow-list wins, and won't change under us
          return;
        }
      }
      for (const key of channels.keys()) {
        if (channelBlocks(blockedEntryFor(key), null, null)) {
          dbg("removed shelf —", shelf.tagName.toLowerCase(), "owned by", key);
          // Count the tiles, not the shelf: curbRunawayFeed() weighs
          // CURB_MIN_SUPPRESSED against how much of the page we took away,
          // and a shelf is worth however much it was holding.
          notePageSuppressed(Math.max(1, queryTiles(shelf).length));
          shelf.remove();
          return;
        }
      }
      shelf.dataset.btShelf = "1";
    });
  }

  // ---------- Shorts: removed unconditionally, not just from blocked channels ----------
  const SHORTS_SHELF_SELECTOR = ["ytd-reel-shelf-renderer", "ytm-reel-shelf-renderer"].join(",");
  const SHORTS_ITEM_SELECTOR = [
    "ytd-reel-item-renderer",
    "ytd-reel-video-renderer",
    "ytm-shorts-lockup-view-model",
    // Confirmed live: search results' Shorts shelf renders each tile as this
    // "-v2" tag specifically, not the plain ytm-shorts-lockup-view-model above
    // (that name is still used elsewhere) — easy to miss since it looks like
    // a typo of the tag right next to it.
    "ytm-shorts-lockup-view-model-v2",
    "ytm-reel-item-renderer"
  ].join(",");
  // "Rich shelf" and "grid shelf" are both reused for lots of non-Shorts
  // shelf types (uploads, mixes, "for you"…), so they're only removed when
  // they actually contain Shorts. grid-shelf-view-model is the new
  // "view model" component confirmed live wrapping search's Shorts shelf.
  const AMBIGUOUS_SHELF_SELECTOR = "ytd-rich-shelf-renderer, ytm-rich-shelf-renderer, grid-shelf-view-model";

  function scrubShorts(root) {
    if (!settings.shortsFeedTiles) return;
    if (!root.querySelectorAll) return;
    // Checked first, before the more specific removals below, so it can
    // still see nested Shorts content as evidence before that evidence is
    // itself removed.
    root.querySelectorAll(AMBIGUOUS_SHELF_SELECTOR).forEach((shelf) => {
      if (
        shelf.isConnected &&
        shelf.querySelector(
          'ytd-reel-item-renderer, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, a[href*="/shorts/"]'
        )
      ) {
        noteSwitchHidden(Math.max(1, shelf.querySelectorAll(SHORTS_ITEM_SELECTOR).length), "Shorts");
        shelf.remove();
      }
    });
    root.querySelectorAll(SHORTS_SHELF_SELECTOR).forEach((el) => {
      if (!el.isConnected) return;
      noteSwitchHidden(Math.max(1, el.querySelectorAll(SHORTS_ITEM_SELECTOR).length), "Shorts");
      el.remove();
    });
    root.querySelectorAll(SHORTS_ITEM_SELECTOR).forEach((el) => {
      if (!el.isConnected) return;
      const shelf = findShelfAncestor(el);
      // Take the grid wrapper with it when nothing else is inside. A
      // channel's Shorts tab renders every short as
      // `ytd-rich-item-renderer > ytm-shorts-lockup-view-model-v2`, and
      // removing only the inner tile left 50 empty wrappers standing
      // (measured on /@…/shorts) — they render as nothing, but they are
      // still tiles as far as everything downstream is concerned.
      const wrapper = el.closest("ytd-rich-item-renderer, ytm-rich-item-renderer");
      noteSwitchHidden(1, "Shorts");
      el.remove();
      if (
        wrapper &&
        wrapper.isConnected &&
        !wrapper.querySelector(`${SHORTS_ITEM_SELECTOR},${RENDERER_SELECTOR},${LOCKUP_SELECTOR}`)
      ) {
        wrapper.remove();
      }
      if (shelf) scheduleShelfPrune(shelf);
    });
    // Shorts occasionally surface as a plain-looking video tile (e.g. mixed
    // into search results) instead of one of the tags above — catch those
    // by their link. From the link up: asking every tile on the page for one
    // cost more the longer the feed got, several times a second.
    root.querySelectorAll('a[href*="/shorts/"]').forEach((a) => {
      const el = a.isConnected && outermostTile(a, RENDERER_SELECTOR);
      if (!el) return;
      const shelf = findShelfAncestor(el);
      noteSwitchHidden(1, "Shorts");
      el.remove();
      if (shelf) scheduleShelfPrune(shelf);
    });
  }

  // ---------- guide sidebar: strip Home/Shorts/Explore/etc. and its footer ----------
  // "Explore"/"More from YouTube"/"Report history" don't have one single
  // stable link to key off, so those are matched by their visible label
  // (localised via LABELS_BY_LANG, English merged in). "Shorts" is also
  // matched here as a backup — confirmed live that the full guide drawer's
  // Shorts entry (unlike the always-visible mini guide) has no href on its
  // anchor at all. Compared case-insensitively.
  // Built per call now, because each guide entry has its own switch.
  function activeNavLabels() {
    const out = new Set();
    const add = (list) => { for (const s of list) out.add(s.toLowerCase()); };
    if (settings.sidebarShorts) add(L.shorts);
    if (settings.sidebarExplore) add(L.explore);
    if (settings.sidebarMoreFromYouTube) add(L.moreFromYouTube);
    if (settings.sidebarReportHistory) { add(L.reportHistory); add(L.report); }
    return out;
  }
  const GUIDE_FOOTER_SIGNAL_RE = /Test new features|How YouTube works|Policy\s*&\s*Safety/i;
  const GUIDE_CONTAINER_SELECTOR = [
    "ytd-mini-guide-renderer",
    "ytd-guide-renderer",
    "tp-yt-app-drawer#guide",
    "ytm-pivot-bar-renderer"
  ].join(",");
  const NAV_ITEM_WRAPPER_SELECTOR = [
    "ytd-guide-entry-renderer",
    "ytd-mini-guide-entry-renderer",
    "ytm-pivot-bar-item-renderer",
    "ytm-guide-entry-renderer",
    "tp-yt-paper-item",
    "li"
  ].join(",");

  function navLabelOf(el) {
    // YouTube puts the accessible label on the entry's inner <a> (as
    // title/aria-label), not the outer custom element — checked first.
    // Falling back to a generic span/yt-formatted-string search here used to
    // grab an icon's empty wrapper <span> (which always comes first in an
    // entry's markup) instead of the actual label, so entries never matched;
    // that generic fallback now only runs for section headers, which have
    // no inner <a> and a real #guide-section-title.
    // ":scope > a" (direct child only) matters here: a *section* has no
    // anchor of its own, but a plain "a" search would still find the first
    // nested entry's anchor several levels down and wrongly use that.
    const a = el.querySelector(":scope > a");
    const fromAnchor = a && (a.getAttribute("title") || a.getAttribute("aria-label"));
    return (fromAnchor || el.getAttribute("title") || el.getAttribute("aria-label") || el.querySelector("#guide-section-title")?.textContent || "").trim();
  }

  function scrubGuide(root) {
    if (!anyOn(SIDEBAR_KEYS)) return;
    if (!root.querySelectorAll) return;
    root.querySelectorAll(GUIDE_CONTAINER_SELECTOR).forEach((guide) => {
      // Home and Shorts: matched by their link, not their tag/label — far
      // less likely to break if YouTube renames the wrapper element again
      // or the UI is in another language. YouTube's actual Shorts link is
      // "/shorts/" (trailing slash) — confirmed against the live site.
      const linkSel = [settings.sidebarHome && 'a[href="/"]', settings.sidebarShorts && 'a[href="/shorts/"]']
        .filter(Boolean)
        .join(",");
      if (!linkSel) return;
      guide.querySelectorAll(linkSel).forEach((a) => {
        const item = a.closest(NAV_ITEM_WRAPPER_SELECTOR) || a;
        item.remove();
      });
    });
    const labels = activeNavLabels();
    root
      .querySelectorAll(
        "ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer, ytd-guide-section-renderer, ytm-pivot-bar-item-renderer, ytm-guide-entry-renderer"
      )
      .forEach((el) => {
        if (labels.has(navLabelOf(el).toLowerCase())) el.remove();
      });
    // The little-print link list + copyright line at the bottom of the guide.
    // Scoped to ytd-guide-renderer and gated on its distinctive text so this
    // never touches an unrelated #footer elsewhere on the page.
    if (!settings.sidebarFooter) return;
    root.querySelectorAll("#footer").forEach((el) => {
      if (el.isConnected && el.closest("ytd-guide-renderer") && GUIDE_FOOTER_SIGNAL_RE.test(el.textContent || "")) {
        el.remove();
      }
    });
  }

  // ---------- guide sidebar: kept folded to its rail ----------
  // YouTube folds it on a click of its own (now hidden) button, lays the page
  // out again and remembers it, so this is one click on one page. An open
  // guide is an attribute on ytd-app, which also comes back when a window is
  // widened: that alone adds no element, so the attribute is watched.
  let guideWatched = null;
  let guideShutAt = 0;
  function keepGuideShut() {
    if (!settings.sidebarCollapsed) return;
    const app = document.querySelector("ytd-app");
    if (!app) return;
    if (guideWatched !== app) {
      guideWatched = app;
      new MutationObserver(keepGuideShut).observe(app, { attributes: true, attributeFilter: ["guide-persistent-and-visible"] });
    }
    if (!app.hasAttribute("guide-persistent-and-visible")) return;
    const button = app.querySelector("ytd-masthead #guide-button");
    // A click that didn't take isn't repeated at once: a second one that did
    // would open it again.
    if (!button || Date.now() - guideShutAt < 1500) return;
    guideShutAt = Date.now();
    button.click();
  }

  // ---------- masthead: strip Create and Notifications ----------
  // "Create" is localised (LABELS_BY_LANG, English merged); the notification
  // button is also removed by tag name above, so its text match staying
  // English-only is only a fallback.
  const MASTHEAD_CREATE_LABELS = new Set(L.create.map((s) => s.toLowerCase()));
  const MASTHEAD_HIDE_NOTIF_RE = /notification/i;
  function scrubMasthead(root) {
    if (!settings.mastheadCreate && !settings.mastheadNotifications) return;
    const masthead = root.querySelector ? root.querySelector("ytd-masthead, ytm-app-bar-renderer") : null;
    if (!masthead) return;
    if (settings.mastheadNotifications) {
      masthead.querySelectorAll("ytd-notification-topbar-button-renderer").forEach((el) => el.remove());
    }
    masthead
      .querySelectorAll("button, a, yt-icon-button, ytd-button-renderer, tp-yt-paper-icon-button, ytd-topbar-menu-button-renderer")
      .forEach((el) => {
        const label = (el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
        const isCreate = settings.mastheadCreate && MASTHEAD_CREATE_LABELS.has(label.toLowerCase());
        const isNotif = settings.mastheadNotifications && MASTHEAD_HIDE_NOTIF_RE.test(label);
        if (isCreate || isNotif) {
          const wrapper =
            el.closest(
              "ytd-button-renderer, ytd-notification-topbar-button-renderer, ytd-topbar-menu-button-renderer, yt-icon-button, tp-yt-paper-icon-button"
            ) || el;
          wrapper.remove();
        }
      });
  }

  // ---------- point the masthead YouTube logo at Subscriptions ----------
  // The click itself is retargeted in page-hook.js, by swapping the logo's
  // endpoint in YouTube's JSON — the only thing a click actually follows.
  // This is the backstop for when that misses: the href, so a middle-click /
  // open-in-new-tab lands right, while the yt-navigate-start handler below
  // turns a plain click that still heads home into a reload. Scoped to the
  // masthead so it never touches the guide's own Home link (already removed
  // by scrubGuide).
  function retargetLogo(root) {
    if (!settings.logoToSubscriptions) return;
    const bar = root.querySelector
      ? root.querySelector("ytd-masthead, #masthead, ytm-masthead, .mobile-topbar-header, ytm-app-bar-renderer")
      : null;
    if (!bar) return;
    bar.querySelectorAll('a#logo, ytd-topbar-logo-renderer a, ytd-logo a, a[href="/"]').forEach((a) => {
      if (a.getAttribute("href") !== SAFE_LANDING_URL) a.setAttribute("href", SAFE_LANDING_URL);
    });
  }

  // ---------- the "up next" / related list beside the video ----------
  // Removes the whole column, not just the list inside it, so content.css's
  // layout rule can safely give the freed width back to the player column.
  function scrubSideRecommendations(root) {
    if (!settings.removeRelated) return;
    if (!root.querySelectorAll) return;
    root
      .querySelectorAll("ytd-watch-next-secondary-results-renderer, ytm-watch-next-secondary-results-renderer")
      .forEach((el) => el.remove());
    const secondary = root.querySelector ? root.querySelector("#secondary") : null;
    if (secondary) secondary.remove();
  }

  // ---------- the phone's full screen: no swipe up to more videos ----------
  // In full screen on m.youtube.com a swipe up over the player slides in a tray
  // of recommended videos. The CSS above hides the tray, but the player would
  // still go into its "tray open" state, with its controls gone and a title and
  // a Close button over the video. So the swipe never reaches it. Only a drag
  // that starts upwards on the surfaces the player reads that swipe from:
  // a swipe down (leaves full screen), a tap, and the progress bar are its own.
  const TRAY_SWIPE_FROM = [
    "player-control-overlay",
    "player-controls-middle",
    "player-controls-bottom",
    "player-controls-background",
    "fullscreen-controls",
    "top-full-screen-controls"
  ];
  const inFullScreen = () =>
    !!(document.fullscreenElement || document.webkitFullscreenElement) ||
    (!!document.body && document.body.getAttribute("faux-fullscreen") === "true");
  function swallowTraySwipe(start) {
    if (!settings.removeEndScreen || start.touches.length !== 1 || !inFullScreen()) return;
    const el = start.target;
    if (!el || !el.classList || !TRAY_SWIPE_FROM.some((c) => el.id === c || el.classList.contains(c))) return;
    const { clientX: x0, clientY: y0 } = start.touches[0];
    let up = null; // unknown until the finger has moved
    const move = (e) => {
      if (up === null) {
        const dx = e.touches[0].clientX - x0;
        const dy = e.touches[0].clientY - y0;
        if (!dx && !dy) return;
        up = e.touches.length === 1 && dy < 0 && -dy >= Math.abs(dx);
      }
      if (!up) return;
      e.stopImmediatePropagation();
      if (e.cancelable) e.preventDefault();
    };
    const done = () => {
      window.removeEventListener("touchmove", move, true);
      window.removeEventListener("touchend", done, true);
      window.removeEventListener("touchcancel", done, true);
    };
    window.addEventListener("touchmove", move, { capture: true, passive: false });
    window.addEventListener("touchend", done, true);
    window.addEventListener("touchcancel", done, true);
  }
  if (location.hostname === "m.youtube.com") {
    window.addEventListener("touchstart", swallowTraySwipe, { capture: true, passive: true });
  }

  // ---------- end-screen "up next" grid + in-player suggestion cards ----------
  // Rendered directly by the player as plain divs (not custom elements), so
  // matched by class, not tag name. YouTube's current player ("ytp-delhi" /
  // fullscreen-grid revision) shows the end-of-video suggestions as
  // `.ytp-fullscreen-grid` full of `.ytp-modern-videowall-still` tiles — the
  // old `.html5-endscreen` / `.ytp-videowall-still` names are gone (confirmed
  // live, Sept 2026). The CSS instant-hide block above `display:none`s both
  // the modern and legacy names (safe/reversible on player-owned nodes); this
  // pass also deletes the pieces that are just content — the legacy overlay,
  // in-player cards, the teaser, and the individual `<a>` still-tiles — but
  // deliberately leaves the `.ytp-fullscreen-grid` container itself to CSS,
  // since the player manages it.
  function scrubEndScreen(root) {
    if (!settings.removeEndScreen) return;
    if (!root.querySelectorAll) return;
    root
      .querySelectorAll(
        ".html5-endscreen, .ytp-endscreen-content, .ytp-ce-element, .ytp-cards-teaser, " +
          ".ytp-videowall-still, .ytp-modern-videowall-still"
      )
      .forEach((el) => el.remove());
  }

  // ---------- watch-page action row: Share / Save / Download / Clip / "..." ----------
  // Matched by aria-label (localised via LABELS_BY_LANG, English always merged
  // in) inside ytd-watch-metadata's #actions container. Removing "More actions"
  // also takes Report out of reach (it only lives in that popup). Like/Dislike
  // are left alone — their labels aren't in the list, and we never remove the
  // row's shared ytd-menu-renderer wrapper.
  // Built per call: each button under a video is its own switch. "Report"
  // rides with More, because removing the overflow menu is what puts it out of
  // reach in the first place.
  function activeActionLabels() {
    const out = new Set();
    const add = (list) => { for (const s of list) out.add(s.toLowerCase()); };
    if (settings.actionShare) add(L.share);
    if (settings.actionSave) add(L.save);
    if (settings.actionClip) add(L.clip);
    if (settings.actionThanks) add(L.thanks);
    if (settings.actionDownload) add(L.download);
    if (settings.actionMore) { add(L.more); add(L.report); }
    return out;
  }
  function scrubVideoActions(root) {
    if (!anyOn(ACTION_KEYS)) return;
    if (!root.querySelectorAll) return;
    const labels = activeActionLabels();
    root.querySelectorAll("ytd-watch-metadata #actions").forEach((actions) => {
      actions.querySelectorAll("[aria-label]").forEach((el) => {
        const label = (el.getAttribute("aria-label") || "").trim().toLowerCase();
        if (!labels.has(label) || label.includes("like")) return;
        const wrap =
          el.closest(
            "yt-button-view-model, ytd-button-renderer, ytd-download-button-renderer, ytd-toggle-button-renderer"
          ) ||
          el.closest("yt-icon-button") ||
          el;
        if (wrap && wrap.isConnected && !wrap.matches("ytd-menu-renderer")) wrap.remove();
      });
    });
  }

  // Runs the "always on" scrubs above (plus the playlist re-check further
  // down) at most a few times a second instead of on every single mutation —
  // YouTube's initial page hydration fires a very large burst of DOM writes,
  // and re-running several full-document querySelectorAll passes on every
  // one of them was making that first load noticeably slower.
  let extrasScheduled = false;
  function scheduleExtrasScrub() {
    if (extrasScheduled) return;
    extrasScheduled = true;
    setTimeout(() => {
      extrasScheduled = false;
      // Must go through runExtras() rather than repeating its list here — this
      // is the path the 2s heartbeat drives, so anything listed only in one of
      // the two copies silently never runs on a normal page load.
      runExtras();
      recheckHydratingTiles(document.documentElement);
    }, 400);
  }
  // Heartbeat: the scrubs again every 2s, for what changes without adding an
  // element the observer sees (a tile's date arriving as text, an href set on
  // a link already there). Only while there's reason to: for a few beats after
  // the page last grew or navigated, and while a tile or a shelf still waits
  // for its title, length, date or byline (each has its own bound on tries).
  // Never on a hidden tab. It used to beat for as long as a YouTube tab stayed
  // open, some 16 whole-document passes every 2s, a video playing for an hour
  // or a background tab playing music included: steady CPU and battery on the
  // phone. The observer, a navigation, and the tab coming back into view
  // start it again.
  const HEARTBEAT_MS = 2000;
  const HEARTBEAT_QUIET_BEATS = 5;
  const HEARTBEAT_WAITING_SEL = "[data-bt-pending], [data-bt-shelf-try]:not([data-bt-shelf])";
  let heartbeat = null;
  let quietBeats = 0;
  function wakeHeartbeat() {
    quietBeats = 0;
    if (heartbeat || document.hidden) return;
    heartbeat = setInterval(heartbeatBeat, HEARTBEAT_MS);
  }
  function heartbeatBeat() {
    if (document.querySelector(HEARTBEAT_WAITING_SEL)) quietBeats = 0;
    else quietBeats++;
    if (document.hidden || quietBeats > HEARTBEAT_QUIET_BEATS) {
      clearInterval(heartbeat);
      heartbeat = null;
      return;
    }
    scheduleExtrasScrub();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (addedUnseen) {
      addedUnseen = false;
      sweep(document.documentElement);
    }
    wakeHeartbeat();
    scheduleExtrasScrub();
  });
  wakeHeartbeat();

  // A channel page whose URL names NEITHER identity format. CHANNEL_HREF_RE
  // returns null for these, so anything that keys off the path alone silently
  // decides "no channel here" — see scrubOwnChannelPage().
  const LEGACY_CHANNEL_PATH_RE = /^\/(?:c|user)\//;
  const VIDEO_ID_FROM_QUERY_RE = /[?&]v=([\w-]{11})/;
  const VIDEO_ID_FROM_SHORTS_RE = /\/shorts\/([\w-]{11})/;
  // YouTube serves the same video under several path shapes. /live/<id> and
  // /embed/<id> render a real player but carry no "?v=" — without these the
  // nav guard reads "no video on this page" and lets a blocked video play.
  const VIDEO_ID_FROM_PATH_RE = /^\/(?:live|embed|v)\/([\w-]{11})/;

  // The one blocklist index, built by shared/block-logic.js and shared —
  // identically — with the MAIN-world page hook. It carries the channel map,
  // the two identity side-indexes (@handle / UC…), the blocked video ids, the
  // allow-list, and whether any entry has an age rule. Read through it rather
  // than caching pieces of it: separate copies of this state drifting apart
  // is how a channel ended up blocked on one code path and not another.
  let blockIndex = EMPTY_INDEX;
  let blocklistLoaded = false;

  // The compiled title-keyword + duration filters, likewise shared.
  let filterRec = EMPTY_FILTERS;
  // ---------- answering the MAIN-world page hook ----------
  // content/page-hook.js filters YouTube's JSON before Polymer renders it. It
  // runs in the page's own world and deliberately contains no decision logic
  // at all: it describes each renderer it finds (raw channel URLs, raw
  // duration text, raw "3 days ago" text) and asks us. We answer with the
  // indices to drop, using the same blockReasonFor() the DOM scrub uses, so
  // the two layers cannot disagree about what "blocked" means.
  //
  // The reason it works this way rather than loading shared/block-logic.js
  // itself: Chrome injects a given script PATH once per document, even across
  // content_scripts entries in different worlds, so a shared file listed in
  // both entries reaches only one of them — and the isolated one losing it
  // means this file dies on startup. See page-hook.js's header.
  //
  // Entirely best-effort. If the hook never loads (a browser without
  // `world: "MAIN"`, or the file failing for any reason) no messages arrive,
  // nothing here runs, and every layer below — instant-hide CSS, DOM scrub,
  // nav guards — works exactly as it did before.
  function postHookConfig() {
    try {
      window.postMessage(
        // Deliberately not gated on `blocklistLoaded`: applyBlocklist() runs
        // before that flag is set, so gating on it sent `active: false` on the
        // one call that mattered and left layer 0 switched off for the tab.
        {
          __xrntube: "config",
          active: blockIndex.channels.size > 0 || blockIndex.videos.size > 0 || anyFilter(),
          // Set once this page view has paged in nothing but blocked videos
          // several times over: the hook then takes the continuation token
          // out of every further response, which is the only way to stop
          // YouTube re-creating the sentinel we removed.
          exhausted: feedExhausted,
          // Only the JSON says which chapters YouTube generated (see
          // page-hook.js), so this switch is applied there, not here.
          hideAutoChapters: !!settings.hideAutoChapters,
          // The logo's click target lives in the JSON too (see page-hook.js).
          logoToSubscriptions: !!settings.logoToSubscriptions,
          // On the phone a tap that heads Home is turned there as well.
          redirectHomepage: !!settings.redirectHomepage
        },
        location.origin
      );
    } catch {}
  }

  // One renderer the hook found, judged exactly as a DOM tile would be.
  function judgeHookItem(it) {
    const keys = [];
    for (const ref of it.channelRefs || []) {
      const key = normalizeChannelKey(ref);
      if (key) keys.push(key);
    }
    // page-hook.js marks what came from the Subscriptions feed (by the
    // response's own browse id); where a thing is matters only while one of
    // that feed's rules is on, and its date only while the age limit is.
    const onSubsFeed = !!it.onSubsFeed && subsRulesOn(filterRec);
    let ageDays = null;
    if ((blockIndex.anyAgeRule || onSubsFeed) && it.publishedText) {
      const d = parseAgeDays(it.publishedText);
      if (plausibleAgeDays(d)) ageDays = d;
    }
    return blockReasonFor(
      {
        videoId: it.videoId || null,
        videoTitle: it.videoTitle || "",
        durationSec: it.lengthText ? parseDurationSec(it.lengthText) : null,
        ageDays,
        isPlaylist: !!it.isPlaylist,
        playlistId: it.isPlaylist && PLAYLIST_ID_RE.test(it.playlistId || "") ? it.playlistId : null,
        isShort: !!it.isShort,
        channelKeys: keys,
        onSubsFeed,
        watchedPct: onSubsFeed && Number.isFinite(it.watchedPct) ? it.watchedPct : null,
        isUpcoming: onSubsFeed && !!it.isUpcoming
      },
      blockIndex,
      filterRec
    );
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d) return;
    if (d.__xrntube === "hello") {
      pageHookPresent = true;
      postHookConfig();
      return;
    }
    if (d.__xrntube === "owners") {
      rememberHookOwners(d);
      return;
    }
    if (d.__xrntube === "channel") {
      rememberHookChannel(d);
      return;
    }
    if (d.__xrntube !== "judge" || !Array.isArray(d.items)) return;
    pageHookPresent = true; // a judge is proof too, if the hello was missed
    const blocked = [];
    for (let i = 0; i < d.items.length; i += 1) {
      let reason = null;
      try {
        reason = judgeHookItem(d.items[i]);
        if (!reason) rememberHookUploader(d.items[i]);
      } catch {
        reason = null; // never let one odd renderer stall the response
      }
      if (reason) {
        blocked.push(i);
        dbg("data layer removed —", reason);
      }
    }
    // These count as suppressed-on-this-page just like a DOM removal does.
    // curbRunawayFeed() weighs `suppressedOnPage` to decide whether a short
    // feed is short *because of us* — and a tile layer 0 deleted never
    // reaches the DOM to be counted there. Without this the curb waits for
    // YouTube to deliver 12 tiles the data layer didn't catch, which on a
    // fully-blocked feed means extra continuation fetches before the loop is
    // broken (measured: 2 instead of 0).
    if (blocked.length) notePageSuppressed(blocked.length);
    health.early += blocked.length;
    // ...and one response is one round, for the "this search is only ever
    // going to page in blocked videos" check (noteJudgedRound).
    noteJudgedRound(d.items, blocked);
    try {
      window.postMessage({ __xrntube: "verdict", id: d.id, blocked }, location.origin);
    } catch {}
  });
  // page-hook.js announces itself once, at document_start; if it got there
  // before this listener existed, ask again.
  try {
    window.postMessage({ __xrntube: "ping" }, location.origin);
  } catch {}

  // Resolve a channel key seen in the DOM ("UC…" or "@handle") to a blocked
  // entry, matching the storage key, a scraped @handle, or a scraped UC id.
  // Returns undefined for an allow-listed channel.
  function blockedEntryFor(key) {
    return lookupEntry(blockIndex, key);
  }
  function isAllowlisted(key) {
    return isAllowedKey(blockIndex, key);
  }

  // A tile can list more than one channel — YouTube's "channel collaborations"
  // feature shows co-authors alongside the primary uploader. Collect every
  // distinct channel link found in scope so blocking a collaborator works
  // exactly like blocking the primary channel.
  function collectChannelsIn(roots) {
    const found = new Map(); // key -> display name
    const take = (a) => {
      const key = normalizeChannelKey(a.getAttribute("href") || "");
      if (key && !found.has(key)) found.set(key, (a.textContent || "").trim());
    };
    for (const root of roots) {
      if (!root || !root.querySelectorAll) continue;
      // A scope can itself be the anchor (#avatar-link is an <a>), and
      // querySelectorAll never returns its own root.
      if (root.matches && root.matches("a[href]")) take(root);
      for (const a of root.querySelectorAll("a[href]")) take(a);
    }
    return found;
  }
  function collectChannels(root) {
    return collectChannelsIn([root]);
  }

  // Where a video/playlist tile names its uploader. This matters because the
  // rest of a tile names channels that are NOT the uploader: a search result
  // carries a description snippet, and YouTube linkifies the @mentions in it.
  // Scanning the whole tile therefore deleted a video for *talking about* a
  // blocked channel, and offered that channel in the tile's block menu as
  // though it were the uploader — the false-positive class that "never guess
  // a channel" exists to prevent. Upstream BlockTube can't hit this at all,
  // because its rules name one exact field per renderer
  // (`shortBylineText.runs.navigationEndpoint.browseEndpoint.browseId`)
  // rather than searching a region.
  const BYLINE_SEL = [
    "ytd-channel-name",
    "#channel-name",
    "#channel-info",
    "#byline-container",
    "#avatar-link",
    "#channel-thumbnail",
    "ytm-badge-and-byline-renderer",
    // "view model" tiles (search results, a channel's Playlists tab)
    "yt-content-metadata-view-model",
    ".yt-lockup-metadata-view-model-wiz__metadata",
    ".yt-decorated-avatar-view-model-wiz"
  ].join(",");

  // Where a tile keeps its "2.1M views • 3 weeks ago" line. The age rule reads
  // ONLY from here, for the same reason `currentPageAgeDays()` never touches
  // `document.body`: a title is text too, and "Apple Silicon Explained in 56
  // seconds" parses as an age of 56 seconds. Measured live — that one short
  // was the single tile to survive a 2-day rule on a channel's Shorts tab,
  // because its own title dated it. Titles like "24 hours with the iPhone" or
  // "5 minutes of…" do the same thing to ordinary videos, in both directions.
  //
  // A Shorts tile's subhead is listed deliberately: it holds a view count and
  // never a date, so it resolves to "no date" rather than falling through to
  // the wide read — which is what `isShort` then answers (ageForRule()).
  const AGE_SCOPE_SEL = [
    "yt-content-metadata-view-model",
    ".yt-content-metadata-view-model-wiz__metadata-text",
    "#metadata-line",
    "ytd-video-meta-block",
    ".shortsLockupViewModelHostMetadataSubhead"
  ].join(",");

  // The scopes to read a tile's channels from, widest-correct first. Falls
  // back to the whole tile whenever the narrow scopes name no channel at all,
  // so this can only ever *remove* false positives: a tile shape we don't
  // have a byline selector for, or one whose byline hasn't hydrated, behaves
  // exactly as it did before.
  function tileChannels(el) {
    if (el.matches && el.matches(CHANNEL_CARD_TAGS)) return collectChannels(el);
    const scopes = el.querySelectorAll ? el.querySelectorAll(BYLINE_SEL) : [];
    if (scopes.length) {
      const found = collectChannelsIn(scopes);
      if (found.size) return found;
    }
    return collectChannels(el);
  }

  // The text the age rule is allowed to look at. The metadata line when the
  // tile has one; otherwise the tile minus its own title, which is the part
  // that lies. An unknown tile shape therefore still gets a wide read — just
  // never one that includes the words the uploader chose.
  //
  // Inside the metadata, a channel link is a name, never the date — and a
  // name is the other part that lies: a lockup's metadata leads with its
  // byline, and "1 Year Challenge" reads as a year old (the unit table
  // matches anywhere, years first). So its text is left out, as page-hook.js
  // leaves out the same part of the JSON.
  const CHANNEL_NAME_LINK = 'a[href^="/@"], a[href^="/channel/"]';
  function tileAgeText(el, videoTitle) {
    const scopes = el.querySelectorAll ? el.querySelectorAll(AGE_SCOPE_SEL) : [];
    if (scopes.length) {
      // The link's own text is skipped, not cut out of the rest by value: a
      // channel called "a" would take every "a" out of "2 days ago". (No
      // cloneNode either — a clone of a YouTube element runs its component.)
      return Array.from(scopes, (n) => {
        if (!n.querySelector(CHANNEL_NAME_LINK)) return n.textContent || "";
        const walk = document.createTreeWalker(n, NodeFilter.SHOW_TEXT);
        let t = "";
        for (let x = walk.nextNode(); x; x = walk.nextNode()) {
          const a = x.parentElement && x.parentElement.closest(CHANNEL_NAME_LINK);
          t += a && n.contains(a) ? " " : x.nodeValue;
        }
        return t;
      }).join(" ");
    }
    const all = el.textContent || "";
    return videoTitle ? all.split(videoTitle).join(" ") : all;
  }

  // The desktop Subscriptions page. The desktop keeps the pages you came from
  // in the DOM, each in its own ytd-browse, so a tile's own page says where it
  // is: the address bar is wrong for a hidden page's tile, and for a moment
  // during every navigation between two pages.
  const SUBS_FEED_PAGE_SEL = 'ytd-browse[page-subtype="subscriptions"]';
  // Whether a tile is on the Subscriptions feed, for that feed's own rules —
  // asked only while one is on. m.youtube.com has no ytd-browse and shows one
  // page at a time, so there the address is all there is to go on.
  function onSubsFeed(el) {
    if (!subsRulesOn(filterRec)) return false;
    const page = el.closest ? el.closest("ytd-browse") : null;
    if (page) return page.matches(SUBS_FEED_PAGE_SEL);
    return location.hostname.startsWith("m.") && location.pathname === "/feed/subscriptions";
  }

  // How much of a tile's video you've watched, off its progress bar: the
  // older renderers' resume overlay, a lockup's progress-bar view model and
  // the phone's resume overlay. The bar's inline width is the number; no bar
  // means none watched (null). The JSON layer reads the same number from
  // the response and is the one that normally decides.
  const WATCHED_BAR_SEL = [
    "ytd-thumbnail-overlay-resume-playback-renderer #progress",
    "yt-thumbnail-overlay-progress-bar-view-model [class*='WatchedProgressBarSegment']",
    "ytm-thumbnail-overlay-resume-playback-renderer .thumbnail-overlay-resume-playback-progress"
  ].join(",");
  function tileWatchedPct(el) {
    const bar = el.querySelector(WATCHED_BAR_SEL);
    const m = bar && /(?:^|;)\s*width:\s*([\d.]+)%/.exec(bar.getAttribute("style") || ""); // not max-/min-width
    return m ? Math.min(100, Number(m[1])) : null;
  }
  // A premiere or scheduled stream that hasn't started. The older renderers'
  // time-status overlay says so by attribute (desktop `overlay-style`, the
  // phone's `data-style`, measured live); a lockup only by its thumbnail
  // badge's text, "Upcoming" in English (see upcomingOf() in page-hook.js).
  const UPCOMING_SEL = [
    'ytd-thumbnail-overlay-time-status-renderer[overlay-style="UPCOMING"]',
    'ytm-thumbnail-overlay-time-status-renderer[data-style="UPCOMING"]'
  ].join(",");
  function tileUpcoming(el) {
    if (el.querySelector(UPCOMING_SEL)) return true;
    const badge = el.querySelector("yt-thumbnail-bottom-overlay-view-model badge-shape");
    return !!badge && /^\s*upcoming\s*$/i.test(badge.textContent || "");
  }

  function extractInfo(el) {
    let videoId = null;
    let videoTitle = "";

    // A channel card is judged as a channel, never as a video. The search
    // "watch card" is the one that matters: it *contains* a list of that
    // channel's videos, so reading a videoId off it would attribute the
    // first row's id and title to the whole card — one individually-blocked
    // video, or one keyword hit, and the entire card goes. Its rows are
    // tiles in their own right (ytd-watch-card-compact-video-renderer) and
    // get judged separately.
    const isChannelCard = !!(el.matches && el.matches(CHANNEL_CARD_TAGS));

    for (const a of isChannelCard ? [] : el.querySelectorAll("a[href]")) {
      const href = a.getAttribute("href") || "";
      if (videoId) break;
      const qm = href.match(VIDEO_ID_FROM_QUERY_RE);
      const sm = href.match(VIDEO_ID_FROM_SHORTS_RE);
      if (qm) videoId = qm[1];
      else if (sm) videoId = sm[1];
      if (videoId) {
        videoTitle = (a.getAttribute("title") || a.textContent || "").trim();
      }
    }

    // The videoId link is usually the title-less thumbnail anchor whose text
    // is just a duration + "Now playing" — for keyword matching we need the
    // real title from the dedicated element. If that hasn't hydrated yet,
    // clear the junk so `videoTitle` stays falsy and processRenderer knows to
    // re-check the tile later.
    if (videoId) {
      const t = el.querySelector(
        "#video-title, #video-title-link, h3 a[href*='watch'], a.yt-lockup-metadata-view-model-wiz__title, .yt-lockup-metadata-view-model-wiz__title"
      );
      const real = t && (t.getAttribute("title") || t.textContent || "").trim();
      if (real) videoTitle = real;
      else if (/^[\d:]+(\s|$)|now playing/i.test(videoTitle) || videoTitle.length < 4) videoTitle = "";
    }

    const channels = tileChannels(el);
    // A channel card is not a playlist either, for the same reason it is not
    // a video: search's watch card carries a "play all" link to the channel's
    // uploads playlist, and blockReasonFor() removes a playlist by a blocked
    // channel in EVERY mode — whitelist and age rule included, because a
    // playlist has no single publish date. So a video-only block, whose whole
    // point is that the channel itself stays on screen, deleted the one card
    // on the search page that IS the channel. Confirmed live: the card went
    // with "playlist by blocked channel UC…", while the JSON filter (where
    // `universalWatchCardRenderer` is a channel card and can carry no
    // playlist flag at all) kept it — the two layers disagreeing about the
    // same tile.
    //
    // A `&list=` link, on the other hand, DOES mean playlist here, even
    // though the tile also names a video. Measured live on a search for a
    // channel whose seasons are playlists: every playlist card is a
    // `yt-lockup-view-model` whose every anchor is
    // `/watch?v=<first episode>&list=PL…` — there is no `/playlist?list=`
    // link and no type attribute anywhere in the DOM, while a plain video
    // lockup carries no `list=` at all. Reading "it names a video, so it is a
    // video" therefore let a blocked channel's playlist cards through, and an
    // age rule then kept them for good (a playlist has no date). The JSON
    // filter tells the two apart properly, by `contentType`; this is the
    // DOM's best available signal and it agrees with it on every shape seen
    // live.
    //
    // A Mix is a playlist too, and no video: its first video's link is only
    // where a click starts it. The JSON filter, which reads a Mix lockup's
    // `contentId` as an RD… playlist id, judges it the same way.
    const listId = isChannelCard ? null : tileListId(el);
    const isMix = isMixId(listId) && !isSongStartingAMix(el);
    if (isMix) {
      videoId = null;
      videoTitle = "";
    }
    const isPlaylist =
      !isChannelCard && (isMix || (el.matches && el.matches(PLAYLIST_TILE_TAGS)) || !!el.querySelector(PLAYLIST_LINK_SEL));
    const playlistId = isPlaylist ? listId : null;
    if (!videoId && channels.size === 0 && !isPlaylist) return null;
    // Only bother reading the tile's publish text / duration when a blocked
    // channel has an age rule (or this is the Subscriptions feed and it has
    // one) / a duration filter is active — parsing every tile otherwise is
    // wasted work.
    const subsFeed = !!videoId && onSubsFeed(el);
    const subsAge = subsFeed && filterRec.subsMaxAgeDays > 0;
    let ageDays = (blockIndex.anyAgeRule || subsAge) && videoId ? parseAgeDays(tileAgeText(el, videoTitle)) : null;
    if (!plausibleAgeDays(ageDays)) ageDays = null;
    const durationSec =
      videoId && (filterRec.durMinSec > 0 || filterRec.durMaxSec > 0) ? readDurationSec(el) : null;
    // Whether this is a Short matters only to the age rule, and only because
    // a Short never carries a date — see ageForRule() in shared/block-logic.js.
    const isShort = !!videoId && !!(el.querySelector('a[href*="/shorts/"]') || (el.matches && el.matches(SHORTS_ITEM_SELECTOR)));
    const watchedPct = subsFeed && filterRec.subsHideWatched ? tileWatchedPct(el) : null;
    const isUpcoming = subsFeed && filterRec.subsHideUpcoming && tileUpcoming(el);
    return { videoId, videoTitle, channels, ageDays, durationSec, isPlaylist, playlistId, isMix, isShort, onSubsFeed: subsFeed, watchedPct, isUpcoming };
  }

  // What the ⋮ row and the Undo toast call a playlist tile: its title line.
  function tilePlaylistTitle(el) {
    const t = el.querySelector(
      "#video-title, h3 a, h3, .yt-lockup-metadata-view-model-wiz__title, [class*='LockupMetadataViewModelTitle'], .compact-media-item-headline"
    );
    return t ? (t.getAttribute("title") || t.textContent || "").trim().slice(0, 300) : "";
  }

  // Why a tile is blocked, as a short string — null if it isn't. "Blocked"
  // is just "reason != null"; keeping them one function means the debug log
  // and the real decision can never disagree.
  //
  // The decision itself is blockReasonFor() in shared/block-logic.js, which
  // the MAIN-world page hook calls with the same arguments read out of
  // YouTube's JSON instead of out of the DOM. This function's whole job is
  // the translation: an `info` from extractInfo() into the shape that takes.
  // Do not re-implement any of the rules here — a tile the JSON filter kept
  // and the DOM scrub removed (or the reverse) is the bug that costs the most
  // to find.
  function blockReason(info) {
    if (!info) return null;
    const reason = blockReasonFor(
      {
        videoId: info.videoId,
        videoTitle: info.videoTitle,
        durationSec: info.durationSec,
        ageDays: info.ageDays,
        isPlaylist: info.isPlaylist,
        playlistId: info.playlistId,
        isShort: info.isShort,
        channelKeys: info.channels.keys(),
        onSubsFeed: info.onSubsFeed,
        watchedPct: info.watchedPct,
        isUpcoming: info.isUpcoming
      },
      blockIndex,
      filterRec
    );
    // Which index the channel matched through is only ever wanted while
    // debugging a "why isn't this blocking?" report, so it's appended here
    // rather than threaded through the shared decision. `?bt-debug`'s
    // window.__xrnTube.explain() reports it independently too.
    if (reason && DEBUG && reason.startsWith("channel ")) {
      for (const key of info.channels.keys()) {
        if (!blockedEntryFor(key)) continue;
        const via = blockIndex.channels.has(key) ? "key" : key.charAt(0) === "@" ? "@handle index" : "ucid index";
        return `${reason} via ${via}`;
      }
    }
    return reason;
  }
  // ---------- xrntube's options, inside YouTube's own ⋮ menu ----------
  // A tile used to carry a second button of ours, a 🚫 in its corner beside
  // YouTube's ⋮ — two menus per video, and on a phone (no hover) both always
  // showing. Now the block options are rows in YouTube's menu: a tap on a
  // tile's ⋮ is noted on its way down (capture phase, before YouTube's own
  // handler opens anything), and once YouTube's popup is up our rows are
  // added under its own.
  //
  // The popup is never ours, and it comes in four shapes (all measured live):
  //   desktop  ytd-popup-container > tp-yt-iron-dropdown > ytd-menu-popup-renderer
  //              (search's ytd-video-renderer, the playlist panel)
  //            ytd-popup-container > tp-yt-iron-dropdown > yt-sheet-view-model
  //              (every lockup: the related column, channel tabs, the home grid)
  //   phone    bottom-sheet-container > bottom-sheet-layout        (ytm-* tiles)
  //            bottom-sheet-container > yt-sheet-view-model > …    (lockups)
  // Both sized themselves when they opened, before our rows existed: the
  // dropdown fits itself to its content (an `iron-resize` makes it refit,
  // or the rows sit clipped under a scrollbar), and the sheet writes its
  // content height into an inline max-height (which is raised by ours).
  // And desktop reuses the one dropdown for every menu on the page — the
  // watch page's own "…" included — so our rows go the moment it closes, or
  // they would turn up in the next menu it shows.
  const TILE_MENU_TAG = "bt-tile-menu";
  const MENU_TRIGGER_SEL = [
    "ytd-menu-renderer #button",
    "ytd-menu-renderer #button-shape",
    "ytd-menu-renderer .dropdown-trigger",
    "ytm-menu-renderer",
    "ytm-bottom-sheet-renderer",
    ".ytLockupMetadataViewModelMenuButton",
    ".yt-lockup-metadata-view-model-wiz__menu-button",
    "[class*='shortsLockupViewModelHost'][class*='Menu']"
  ].join(",");
  const MENU_TILE_SEL = [RENDERER_SELECTOR, LOCKUP_SELECTOR, SHORTS_ITEM_SELECTOR].join(",");
  const MENU_OPEN_WAIT_MS = 2000; // YouTube's popup renders a frame or two after the tap
  let tileMenuFor = null; // { tile, info, at, sec, host } — the tile whose ⋮ was just tapped, and its rows
  let tileMenuTimer = 0;

  // The block rows only exist in the moment between a tap and the popup, so
  // the uploader layer 0 read for a video is kept here: a tile in the watch
  // page's related column names its uploader only as plain text (see
  // page-hook.js on `/next`), so without this the menu there could offer
  // "Block this video" alone. Only an item naming one channel counts — which
  // of two collaborators uploaded a video is exactly the guess we never make.
  const hookUploaders = new Map(); // videoId -> channel key
  const HOOK_UPLOADERS_MAX = 3000;
  function rememberHookUploader(it) {
    if (!it || !it.videoId || it.isPlaylist) return;
    let ucid = null;
    let handle = null;
    for (const ref of it.channelRefs || []) {
      const key = normalizeChannelKey(ref);
      if (!key) continue;
      if (key.charAt(0) === "@") {
        if (handle && handle !== key) return;
        handle = key;
      } else {
        if (ucid && ucid !== key) return;
        ucid = key;
      }
    }
    const key = handle || ucid;
    if (!key) return;
    hookUploaders.delete(it.videoId);
    hookUploaders.set(it.videoId, key);
    if (hookUploaders.size > HOOK_UPLOADERS_MAX) hookUploaders.delete(hookUploaders.keys().next().value);
  }

  // Who a watch page's video belongs to, as page-hook.js read it off the
  // video's owner renderer: the uploader, or every channel of a
  // collaboration, whose byline in the page is an avatar stack and plain
  // text (see noteOwners() there). Keyed by video id, so an in-app hop never
  // reads the last video's owners. Each is { ucid, handle, name }, checked
  // here: the message comes from the page.
  const hookOwners = new Map(); // videoId -> [{ ucid, handle, name }]
  const HOOK_OWNERS_MAX = 50;
  function rememberHookOwners(d) {
    if (typeof d.videoId !== "string" || !/^[\w-]{11}$/.test(d.videoId) || !Array.isArray(d.owners)) return;
    const owners = [];
    for (const o of d.owners.slice(0, 20)) {
      if (!o || typeof o !== "object") continue;
      const ucid = typeof o.ucid === "string" && /^UC[\w-]{22}$/.test(o.ucid) ? o.ucid : null;
      const handle = typeof o.handle === "string" ? normalizeChannelKey(o.handle) : null;
      if (!ucid && !(handle && handle.charAt(0) === "@")) continue;
      owners.push({ ucid, handle: handle && handle.charAt(0) === "@" ? handle : null, name: typeof o.name === "string" ? o.name.slice(0, 200) : "" });
    }
    if (!owners.length) return;
    hookOwners.delete(d.videoId);
    hookOwners.set(d.videoId, owners);
    if (hookOwners.size > HOOK_OWNERS_MAX) hookOwners.delete(hookOwners.keys().next().value);
    // Arriving after the page was checked, they get a check of their own.
    if (blocklistLoaded && location.search.includes(d.videoId)) scheduleExtrasScrub();
  }

  // Both identities of each channel whose page YouTube sent this tab, as
  // page-hook.js read them off the page's own data (see noteChannel() there).
  // A channel page reached in-app names its channel by the @handle alone, so
  // one blocked by its UC id and not yet paired with its handle showed its
  // videos as anyone's (a fresh load reads the UC id off og:url). Kept by
  // identity, both ways, not by page: a handle names one channel, so a pair
  // never goes stale the way a page's metadata does. Checked here: the
  // message comes from the page.
  const hookChannelPairs = new Map(); // "UC…" or lowercased "@handle" -> the other
  const HOOK_CHANNELS_MAX = 100;
  function rememberHookChannel(d) {
    const ucid = typeof d.ucid === "string" && /^UC[\w-]{22}$/.test(d.ucid) ? d.ucid : null;
    let handle = null;
    if (typeof d.handleUrl === "string") {
      try {
        handle = normalizeChannelKey(new URL(d.handleUrl, location.origin).pathname);
      } catch {}
    }
    if (!ucid || !handle || handle.charAt(0) !== "@") return;
    const known = hookChannelPairs.get(ucid) === handle;
    for (const [k, v] of [[ucid, handle], [handle.toLowerCase(), ucid]]) {
      hookChannelPairs.delete(k);
      hookChannelPairs.set(k, v);
    }
    while (hookChannelPairs.size > HOOK_CHANNELS_MAX) hookChannelPairs.delete(hookChannelPairs.keys().next().value);
    // Arriving after the page was checked, it gets a check of its own.
    if (!known && blocklistLoaded) scheduleExtrasScrub();
  }
  const pairedIdentity = (key) => hookChannelPairs.get(key.charAt(0) === "@" ? key.toLowerCase() : key) || null;

  // False in a tab whose extension was updated or reloaded since it loaded:
  // its content script stays on the page, cut off from everything else.
  const extensionAlive = () => {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  };
  // chrome.runtime.sendMessage without its two ways of putting errors in the
  // extension's error list: an unchecked lastError (no receiver yet — a phone
  // starts the service worker cold), and the "Extension context invalidated"
  // a tab left open across an update or reload throws from every call. Either
  // way the answer is undefined.
  function sendToBackground(msg, done) {
    try {
      if (!extensionAlive()) {
        if (done) done(undefined);
        return;
      }
      chrome.runtime.sendMessage(msg, (res) => {
        const failed = chrome.runtime.lastError;
        if (done) done(failed ? undefined : res);
      });
    } catch {
      if (done) done(undefined);
    }
  }
  const askBackground = (msg) => new Promise((resolve) => sendToBackground(msg, resolve));

  // The tile is gone the instant you pick a row, so every block here confirms
  // on the page with an Undo — otherwise a mis-tap means a trip to the options
  // page to find and delete it. Undo waits for the block to land first, or
  // the unblock could run ahead of it and leave the entry in place.
  function blockAndRemove(tile, blockMsg, unblockMsg, label) {
    const sent = askBackground(blockMsg);
    sent.then((res) => {
      if (!res || res.ok === false) showToast("xrntube couldn't save that block. Reload the page and try again.");
    });
    const shelf = findShelfAncestor(tile);
    tile.remove();
    if (shelf) scheduleShelfPrune(shelf);
    showToast(label, {
      label: "Undo",
      run: async () => {
        await sent;
        const res = await askBackground(unblockMsg);
        showToast(res && res.ok ? "Unblocked — it'll be back the next time YouTube loads this list." : "Not saved. Reload the page and try again.");
      }
    });
  }

  // The rows for one tile: the video, then both block modes for every channel
  // it names (a tile can list several, via YouTube's channel collaborations,
  // and either mode can be applied to any one of them).
  function tileMenuRows(info) {
    const rows = [];
    // A playlist or Mix by its own id: a Mix has no owner to block, and a
    // playlist's owner may be someone you otherwise watch.
    if (info.playlistId) {
      const what = info.isMix ? "Mix" : "playlist";
      rows.push({
        text: `Block this ${what}`,
        block: { type: MSG.BLOCK_PLAYLIST, id: info.playlistId, title: info.playlistTitle || "" },
        unblock: { type: MSG.UNBLOCK_PLAYLIST, id: info.playlistId },
        done: info.isMix ? "Mix blocked." : "Playlist blocked."
      });
    }
    if (info.videoId) {
      rows.push({
        text: "Block this video",
        block: { type: MSG.BLOCK_VIDEO, id: info.videoId, title: info.videoTitle },
        unblock: { type: MSG.UNBLOCK_VIDEO, id: info.videoId },
        done: "Video blocked."
      });
    }
    for (const [key, name] of info.channels) {
      // A UC… id means nothing to read; a handle does.
      const shown = name || (key.charAt(0) === "@" ? key : "");
      rows.push({
        text: shown ? `Block channel: ${shown}` : "Block this channel",
        block: { type: MSG.BLOCK_CHANNEL, id: key, name, mode: CHANNEL_MODE.FULL },
        unblock: { type: MSG.UNBLOCK_CHANNEL, id: key },
        done: `Blocked ${name || key}.`
      });
      // A snooze: blocked in full for so many days, then back by itself
      // (background.js → snoozed channels). One row, a button per length.
      rows.push({
        text: `Block ${shown || "this channel"} for`,
        icon: "clock",
        choices: SNOOZE_DAYS.map((days) => ({
          label: `${days} days`,
          block: { type: MSG.BLOCK_CHANNEL, id: key, name, mode: CHANNEL_MODE.FULL, days },
          unblock: { type: MSG.UNBLOCK_CHANNEL, id: key },
          done: `Blocked ${name || key} for ${days} days.`
        }))
      });
      // The softer mode: the channel itself stays reachable, only its videos
      // get blocked (with a whitelist manageable later from the options
      // page) — see CHANNEL_MODE.EXCEPT_WHITELIST in shared/constants.js.
      rows.push({
        text: `Block all videos from ${shown || "this channel"}`,
        sub: "Their channel stays; allow some later",
        block: { type: MSG.BLOCK_CHANNEL, id: key, name, mode: CHANNEL_MODE.EXCEPT_WHITELIST },
        unblock: { type: MSG.UNBLOCK_CHANNEL, id: key },
        done: `Blocked videos from ${name || key}.`
      });
    }
    return rows;
  }

  const SVG_NS = "http://www.w3.org/2000/svg";
  const ICON_PATHS = {
    block:
      "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 1a8 8 0 0 1 6.32 12.9L7.1 5.68A7.96 7.96 0 0 1 12 4ZM4 12c0-1.85.63-3.55 1.68-4.9l11.22 11.22A8 8 0 0 1 4 12Z",
    clock: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 1a8 8 0 1 1 0 16 8 8 0 0 1 0-16Zm-.5 3v5.7l4.15 2.49.52-.86-3.67-2.2V7h-1Z"
  };
  function blockIcon(kind) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", ICON_PATHS[kind] || ICON_PATHS.block);
    svg.appendChild(path);
    return svg;
  }

  // YouTube's popup that is open right now, and where in it our rows go.
  function openTileMenuHost() {
    for (const dd of document.querySelectorAll("ytd-popup-container tp-yt-iron-dropdown")) {
      if (!isRendered(dd)) continue;
      const legacy = dd.querySelector("ytd-menu-popup-renderer");
      if (legacy && isRendered(legacy) && legacy.querySelector("#items > *")) return { kind: "dropdown", host: legacy, overlay: dd };
      const list = dd.querySelector("yt-list-view-model");
      if (list && isRendered(list) && list.firstElementChild) return { kind: "dropdown", host: list.parentElement, overlay: dd };
    }
    for (const sheet of document.querySelectorAll("bottom-sheet-container")) {
      const wrap = sheet.querySelector("#content-wrapper");
      const host = wrap && (wrap.firstElementChild || wrap);
      if (host && isRendered(host) && host.querySelector("button, a")) return { kind: "sheet", host, overlay: sheet, wrap };
    }
    return null;
  }

  function closeTileMenu(open) {
    if (open.kind === "sheet") {
      const close = open.overlay.querySelector("button.close-button, ytw-scrim button");
      if (close) close.click();
      return;
    }
    // YouTube's overlay manager closes the top overlay on Escape; a click
    // outside it is the fallback.
    open.overlay.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true, composed: true }));
    setTimeout(() => {
      if (isRendered(open.overlay) && document.body) document.body.click();
    }, 150);
  }

  // Each popup shape has its own row height and icon inset (36px rows on the
  // dropdown, 40px on the lockup sheet, 48px on the phone), so read them off
  // the first row YouTube put there instead of keeping a table per shape.
  function matchNativeRows(sec, host) {
    const row = host.querySelector("tp-yt-paper-item, yt-list-item-view-model, ytm-menu-item");
    if (!row || !isRendered(row)) return;
    const box = row.getBoundingClientRect();
    if (box.height >= 32 && box.height <= 64) sec.style.setProperty("--bt-row-h", `${Math.round(box.height)}px`);
    const icon = row.querySelector("yt-icon, c3-icon, .ytIconWrapperHost, svg");
    if (icon && isRendered(icon)) {
      const inset = icon.getBoundingClientRect().left - host.getBoundingClientRect().left;
      if (inset >= 0 && inset <= 40) sec.style.setProperty("--bt-row-inset", `${Math.round(inset)}px`);
    }
  }

  function addTileMenuRows(open, tile, info) {
    const sec = document.createElement(TILE_MENU_TAG);
    sec.dataset.kind = open.kind;
    const pick = (e, r) => {
      e.preventDefault();
      e.stopPropagation();
      dropTileMenu();
      closeTileMenu(open);
      // A block from here would go nowhere, and the tile coming back on the
      // next load would be the first anyone heard of it.
      if (!extensionAlive()) {
        showToast("xrntube was updated since this page loaded. Reload the page to block from it.");
        return;
      }
      blockAndRemove(tile, r.block, r.unblock, r.done);
    };
    for (const r of tileMenuRows(info)) {
      if (r.choices) {
        // One row, one button per choice (the snooze lengths).
        const row = document.createElement("div");
        row.className = "bt-menu-row bt-menu-split";
        row.appendChild(blockIcon(r.icon));
        const text = document.createElement("span");
        text.className = "bt-menu-text";
        text.textContent = r.text;
        row.appendChild(text);
        for (const c of r.choices) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "bt-menu-chip";
          b.textContent = c.label;
          b.title = `${r.text} ${c.label}`;
          b.addEventListener("click", (e) => pick(e, c));
          row.appendChild(b);
        }
        sec.appendChild(row);
        continue;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.className = "bt-menu-row";
      b.title = r.sub ? `${r.text} — ${r.sub}` : r.text;
      b.appendChild(blockIcon(r.icon));
      const text = document.createElement("span");
      text.className = "bt-menu-text";
      text.textContent = r.text;
      if (r.sub) {
        const sub = document.createElement("span");
        sub.className = "bt-menu-sub";
        sub.textContent = r.sub;
        text.appendChild(sub);
      }
      b.appendChild(text);
      b.addEventListener("click", (e) => pick(e, r));
      sec.appendChild(b);
    }
    matchNativeRows(sec, open.host);
    open.host.appendChild(sec);
    if (open.kind === "dropdown") {
      open.overlay.dispatchEvent(new CustomEvent("iron-resize"));
    } else if (open.wrap && open.wrap.style.maxHeight) {
      const fits = Math.min(open.wrap.scrollHeight, Math.round(window.innerHeight * 0.7));
      if (fits > open.wrap.clientHeight) open.wrap.style.maxHeight = `${fits}px`;
    }
    return sec;
  }

  // From the tap until the popup opens (or MENU_OPEN_WAIT_MS passes with
  // none), the rows are pending; once placed, they're tended until the popup
  // closes, and then removed. The same popup re-rendering and dropping them
  // while still open gets them back — only the same one: on a phone, picking
  // YouTube's "Save to playlist" swaps in a new sheet, and that is not a
  // tile's menu.
  function tendTileMenu() {
    tileMenuTimer = 0;
    const cur = tileMenuFor;
    if (!cur) return;
    let open = null;
    if (cur.sec) {
      if (cur.sec.isConnected && isRendered(cur.sec)) {
        tileMenuTimer = setTimeout(tendTileMenu, 250);
        return;
      }
      open = !cur.sec.isConnected && cur.tile.isConnected ? openTileMenuHost() : null;
      cur.sec.remove();
      cur.sec = null;
      if (!open || open.host !== cur.host) {
        tileMenuFor = null;
        return;
      }
    } else if (performance.now() - cur.at > MENU_OPEN_WAIT_MS || !cur.tile.isConnected) {
      tileMenuFor = null;
      return;
    } else {
      open = openTileMenuHost();
    }
    if (open) {
      cur.sec = addTileMenuRows(open, cur.tile, cur.info);
      cur.host = open.host;
    }
    tileMenuTimer = setTimeout(tendTileMenu, cur.sec ? 250 : 50);
  }

  function dropTileMenu() {
    if (tileMenuFor && tileMenuFor.sec) tileMenuFor.sec.remove();
    for (const sec of document.querySelectorAll(TILE_MENU_TAG)) sec.remove();
    tileMenuFor = null;
    clearTimeout(tileMenuTimer);
    tileMenuTimer = 0;
  }

  function onTileMenuTap(e) {
    const t = e.target;
    if (!t || !t.closest || t.closest(TILE_MENU_TAG)) return;
    const trigger = t.closest(MENU_TRIGGER_SEL);
    let tile = trigger && trigger.closest(MENU_TILE_SEL);
    if (!tile) {
      // Anything else outside YouTube's popups closes the one that's open,
      // and so does picking one of YouTube's own items in it; neither may be
      // where a pending tap's rows land.
      const inPopup = t.closest("ytd-popup-container, bottom-sheet-container");
      if (!inPopup || t.closest("[role='menuitem'], tp-yt-paper-item, yt-list-item-view-model, ytm-menu-item")) dropTileMenu();
      return;
    }
    // A grid cell is `*-rich-item-renderer > <tile>`, and both tags are tiles
    // here. The wrapper is what goes — removing it takes the whole cell.
    const cell = tile.parentElement && tile.parentElement.closest("ytd-rich-item-renderer, ytm-rich-item-renderer");
    if (cell) tile = cell;
    dropTileMenu();
    const info = extractInfo(tile);
    if (info && info.videoId && !info.channels.size && !info.isPlaylist) {
      const key = hookUploaders.get(info.videoId);
      if (key) info.channels.set(key, "");
    }
    if (!info || (!info.videoId && !info.channels.size && !info.playlistId)) return;
    if (info.playlistId) info.playlistTitle = tilePlaylistTitle(tile);
    tileMenuFor = { tile, info, at: performance.now(), sec: null };
    tendTileMenu();
  }
  document.addEventListener("click", onTileMenuTap, true);

  // A tile counts as "members only" if it carries a badge whose text is
  // exactly the localised "Members only" phrase — covers the new `badge-shape`
  // view-model badge and the legacy `.badge-style-type-members-only`. Text
  // match because the new badge's class (`ytBadgeShapeCommerce`) is shared
  // with other paid badges.
  const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Compare on a squashed form (spaces/hyphens removed) so "Members only",
  // "members-only" and "membersonly" all match the same entry.
  const squash = (s) => s.toLowerCase().replace(/[\s\-]+/g, "");
  const MEMBERS_ONLY_SET = new Set([...L.membersOnly, "members only", "member only"].map(squash));
  const membersOnlyText = (s) => MEMBERS_ONLY_SET.has(squash(s));
  // Looser: matches a "Members only" / "Membership" shelf title anywhere in it.
  const MEMBERSHIP_ANY_RE = new RegExp(
    [...new Set([...L.membersOnly, ...L.membership])].map(reEscape).join("|"),
    "i"
  );
  const BADGE_SEL = "badge-shape, ytd-badge-supported-renderer .badge, .badge, [class*='badge' i]";
  const isMembersBadge = (b) =>
    b.classList.contains("badge-style-type-members-only") || membersOnlyText((b.textContent || "").trim());
  function isMembersOnlyTile(el) {
    return Array.from(el.querySelectorAll(BADGE_SEL)).some(isMembersBadge);
  }

  // Whether any channel on the tile resolves to a blocked entry with an age
  // rule — i.e. whether this tile's verdict still depends on its date.
  function ageRuledChannelOn(info) {
    if (!blockIndex.anyAgeRule || !info.channels) return false;
    for (const key of info.channels.keys()) {
      const e = blockedEntryFor(key);
      if (e && e.blockOlderThanDays > 0) return true;
    }
    return false;
  }

  function processRenderer(el) {
    if (el.dataset.btChecked === "1") return;
    if (settingsLoaded && settings.membersOnlyTiles && isMembersOnlyTile(el)) {
      const shelf = findShelfAncestor(el);
      dbg("removed", el.tagName.toLowerCase(), "— members-only");
      noteSwitchHidden(1, "members-only videos");
      el.remove();
      if (shelf) scheduleShelfPrune(shelf);
      return;
    }
    const info = extractInfo(el);
    if (settingsLoaded && settings.hideMixes && info && info.isMix) {
      const shelf = findShelfAncestor(el);
      dbg("removed", el.tagName.toLowerCase(), "— Mix");
      noteSwitchHidden(1, "Mixes");
      el.remove();
      if (shelf) scheduleShelfPrune(shelf);
      return;
    }
    const reason = blockReason(info);
    if (reason) {
      const shelf = findShelfAncestor(el);
      dbg("removed", el.tagName.toLowerCase(), "—", reason);
      notePageSuppressed(1);
      health.dom += 1;
      noteLayer0Miss();
      el.remove();
      if (shelf) scheduleShelfPrune(shelf);
      return;
    }
    // Not before the switches are read either: the sweep that
    // follows them (see the loader) skips a tile already marked.
    if (blocklistLoaded && settingsLoaded) {
      // Don't lock in "checked" while a filter is active and the thing it
      // needs hasn't hydrated yet — recheckHydratingTiles() comes back for
      // these. A tile marked checked is never looked at again, so getting this
      // wrong doesn't delay a filter, it disables it: the duration badge
      // mounts a beat after the tile, and duration was missing from this test
      // entirely, which silently switched the whole length filter off on a
      // normal page load.
      const titlePending = filterRec.matchers.length && info && info.videoId && !info.videoTitle;
      const durPending = (filterRec.durMinSec > 0 || filterRec.durMaxSec > 0) && info && info.videoId && info.durationSec == null;
      // Same trap for the age rule: a feed tile mounts before its "3 weeks
      // ago" line, an unknown age reads as recent, and a tile checked in that
      // window kept an old video of an age-ruled channel on screen for good.
      // A Short never gets a date (ageForRule() already answers for it), so
      // it is not pending. The Subscriptions feed's age limit has the same
      // trap on every tile of that feed.
      const agePending = !!(
        info &&
        info.videoId &&
        info.ageDays == null &&
        !info.isShort &&
        (ageRuledChannelOn(info) || (info.onSubsFeed && filterRec.subsMaxAgeDays > 0))
      );
      // A live stream has no duration and never will, so bound the retries
      // rather than re-processing it on every pass forever.
      const tries = Number(el.dataset.btPending || 0);
      if ((titlePending || durPending || agePending) && tries < REHYDRATE_MAX_TRIES) {
        el.dataset.btPending = String(tries + 1);
      } else {
        delete el.dataset.btPending;
        el.dataset.btChecked = "1";
      }
    }
  }

  // Community / "Posts" tab entries. A post isn't a video tile, so it gets
  // its own tiny path: if any channel it links to (its author, or a channel
  // it reshares/mentions) is blocked — and none is allow-listed — it's gone.
  function processPost(el) {
    if (!blocklistLoaded || el.dataset.btPost === "1") return;
    let hit = null;
    for (const a of el.querySelectorAll('a[href^="/@"], a[href^="/channel/UC"]')) {
      const key = normalizeChannelKey(a.getAttribute("href") || "");
      if (!key) continue;
      if (isAllowlisted(key)) return; // allow-list wins, leave it and don't re-check
      if (!hit && blockedEntryFor(key)) hit = key;
    }
    if (!hit) {
      el.dataset.btPost = "1";
      return;
    }
    const shelf = findShelfAncestor(el);
    dbg("removed post —", hit);
    el.remove();
    if (shelf) scheduleShelfPrune(shelf);
  }
  function scrubPosts(root) {
    if (!blocklistLoaded || !root.querySelectorAll) return;
    if (root.matches && root.matches(POST_SELECTOR)) processPost(root);
    root.querySelectorAll(POST_SELECTOR).forEach(processPost);
  }

  // ---------- comments by a blocked channel ----------
  // Blocking someone and then meeting their comments under every video you
  // watch is the most visible way "blocked" stops meaning blocked. Comments
  // are not tiles and not posts — they get their own path.
  //
  // Only the AUTHOR link decides. A comment that merely @mentions a blocked
  // channel must survive: it is someone else talking, and removing it is the
  // same class of false positive as matching `@mkbhd` against `@mkbhd508`.
  //
  // FULL blocks only, via `channelBlocks(entry, null)` — the same "does this
  // mode block the channel itself" question the nav guard asks. Video-only
  // mode means "keep the channel, drop its videos", so their comments stay.
  const COMMENT_THREAD_SELECTOR = "ytd-comment-thread-renderer, ytm-comment-thread-renderer";
  const COMMENT_SELECTOR = "ytd-comment-view-model, ytd-comment-renderer, ytm-comment-renderer";
  const COMMENT_AUTHOR_SEL = "#author-text, a#author-text, #header-author a[href]";

  function commentAuthorBlocked(comment) {
    const a = comment.querySelector(COMMENT_AUTHOR_SEL);
    if (!a) return null; // header hasn't hydrated — caller leaves it unmarked
    const key = normalizeChannelKey(a.getAttribute("href") || "");
    if (!key) return null;
    const entry = blockedEntryFor(key); // allow-list short-circuits in here
    return entry && channelBlocks(entry, null) ? key : false;
  }

  function scrubComments(root) {
    if (!blocklistLoaded || !root.querySelectorAll) return;
    if (!blockIndex.channels.size) return;

    // A thread goes as a unit when its top-level comment's author is blocked.
    // querySelector is document-order, so the first comment inside a thread is
    // the top-level one; replies sit deeper, inside ytd-comment-replies-renderer.
    root.querySelectorAll(COMMENT_THREAD_SELECTOR).forEach((thread) => {
      if (thread.dataset.btComment === "1" || !thread.isConnected) return;
      const top = thread.querySelector(COMMENT_SELECTOR);
      if (!top) return; // not hydrated yet; a later pass will catch it
      const verdict = commentAuthorBlocked(top);
      if (verdict === null) return; // author not readable yet
      if (verdict) {
        dbg("removed comment thread —", verdict);
        thread.remove();
        return;
      }
      thread.dataset.btComment = "1";
    });

    // Replies are individually authored, so they are judged individually.
    root.querySelectorAll("ytd-comment-replies-renderer " + COMMENT_SELECTOR).forEach((reply) => {
      if (reply.dataset.btComment === "1" || !reply.isConnected) return;
      const verdict = commentAuthorBlocked(reply);
      if (verdict === null) return;
      if (verdict) {
        dbg("removed comment reply —", verdict);
        reply.remove();
        return;
      }
      reply.dataset.btComment = "1";
    });
  }

  // Throttled backup for members-only content: catches tiles whose badge
  // hydrated after processRenderer already marked them checked, plus the
  // "Membership" / "Members-only content" shelf and the channel Membership
  // tab (neither is a tile). Gated on hideMemberships.
  // ---------- cap how many comments load ----------
  // YouTube pages comments in forever. `commentLimit` (0 = no cap) keeps the
  // first N top-level threads and then takes out the continuation sentinel,
  // which is the thing that makes YouTube ask for more as you scroll —
  // removing the excess threads alone just makes it fetch again to refill.
  //
  // Replies are left alone: the cap is about how far the comment section
  // scrolls, not about hiding parts of a conversation you chose to open.
  const COMMENT_CAP_TAG = "bt-comment-cap";
  function capComments(root) {
    const limit = filterRec.commentLimit;
    if (!limit || !root.querySelectorAll) return;
    const contents = root.querySelector("ytd-comments#comments ytd-item-section-renderer#sections > #contents");
    if (!contents) return;
    const threads = contents.querySelectorAll(":scope > ytd-comment-thread-renderer");
    if (threads.length <= limit) return;
    for (let i = limit; i < threads.length; i += 1) threads[i].remove();
    contents.querySelectorAll(":scope > " + CONTINUATION_SEL).forEach((el) => el.remove());
    if (!contents.querySelector(COMMENT_CAP_TAG)) {
      const note = document.createElement(COMMENT_CAP_TAG);
      // Inline styles so neither YouTube's stylesheets nor our own touch it,
      // and so it matches none of our scrub selectors.
      note.style.cssText = [
        "display:block",
        "padding:16px 0",
        "color:#888",
        "font:500 13px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif"
      ].join(";");
      note.textContent = `Comments limited to ${limit} by xrntube.`;
      contents.appendChild(note);
    }
    dbg("comments capped at", limit);
  }

  // ---------- two comment columns that only ever grow ----------
  // `commentsTwoColumn`. Each thread is put in whichever column is shorter
  // when it first appears, and never changes column after: a batch that loads
  // lands under both columns, and what you were reading stays where it was.
  // (CSS columns rebalanced the whole list on every batch; see the
  // commentsTwoColumn rule.) A thread that grows — replies opened, "Read
  // more" — pushes down only the threads below it in its own column.
  //
  // The observers watch this one list, not the document, so they are no
  // exception to the per-mutation rule: a new batch has to be placed before
  // it paints, or it shows for a frame stacked at the top. The MutationObserver
  // callback runs before paint as a microtask, the ResizeObserver one after
  // layout and before paint.
  const COMMENT_LIST_SEL = "ytd-comments#comments ytd-item-section-renderer#sections > #contents";
  const COMMENT_ROW_GAP = 8; // px between threads in a column, as the grid fallback has
  let commentCols = null; // { list, mo, ro, col: WeakMap<thread, 0|1> }

  function syncCommentColumns() {
    const list = settings.commentsTwoColumn ? document.querySelector(COMMENT_LIST_SEL) : null;
    if (commentCols && commentCols.list === list) return;
    if (commentCols) {
      const old = commentCols;
      commentCols = null;
      old.mo.disconnect();
      old.ro.disconnect();
      old.list.removeAttribute("bt-cols");
      old.list.style.removeProperty("--bt-cols-h");
      for (const el of old.list.children) {
        el.style.removeProperty("--bt-x");
        el.style.removeProperty("--bt-y");
      }
    }
    if (!list) return;
    const state = { list, col: new WeakMap() };
    state.ro = new ResizeObserver(() => layoutCommentColumns(state));
    state.mo = new MutationObserver((muts) => {
      for (const m of muts) {
        m.addedNodes.forEach((n) => n.tagName === "YTD-COMMENT-THREAD-RENDERER" && state.ro.observe(n));
        m.removedNodes.forEach((n) => n.tagName === "YTD-COMMENT-THREAD-RENDERER" && state.ro.unobserve(n));
      }
      layoutCommentColumns(state);
    });
    state.mo.observe(list, { childList: true });
    for (const el of list.children) if (el.tagName === "YTD-COMMENT-THREAD-RENDERER") state.ro.observe(el);
    commentCols = state;
    list.setAttribute("bt-cols", "");
    layoutCommentColumns(state);
  }

  function layoutCommentColumns(state) {
    if (commentCols !== state) return; // detached; a late observer callback
    const threads = [];
    for (const el of state.list.children) if (el.tagName === "YTD-COMMENT-THREAD-RENDERER") threads.push(el);
    // An emptied list is a new one (another video): YouTube re-uses thread
    // elements for the next set, and they shouldn't inherit columns chosen
    // for the comments they used to show.
    if (!threads.length) state.col = new WeakMap();
    // Every read before any write: one layout, not one per thread.
    const heights = threads.map((el) => el.offsetHeight);
    const colH = [0, 0];
    for (let i = 0; i < threads.length; i += 1) {
      const el = threads[i];
      let c = state.col.get(el);
      if (c === undefined) {
        c = colH[1] < colH[0] ? 1 : 0;
        state.col.set(el, c);
      }
      el.style.setProperty("--bt-x", String(c));
      el.style.setProperty("--bt-y", colH[c] + "px");
      if (heights[i]) colH[c] += heights[i] + COMMENT_ROW_GAP; // a hidden thread takes no gap either
    }
    state.list.style.setProperty("--bt-cols-h", Math.max(colH[0], colH[1]) + "px");
  }

  function scrubMembersOnly(root) {
    if (!anyOn(MEMBERSHIP_KEYS)) return;
    if (!root.querySelectorAll) return;
    if (settings.membersOnlyTiles) {
      // From the badges up, not tile by tile: see the Shorts links above.
      root.querySelectorAll(BADGE_SEL).forEach((b) => {
        if (!isMembersBadge(b) || !b.isConnected) return;
        const el = outermostTile(b, TILE_SEL);
        if (!el) return;
        const shelf = findShelfAncestor(el);
        noteSwitchHidden(1, "members-only videos");
        el.remove();
        if (shelf) scheduleShelfPrune(shelf);
      });
      root.querySelectorAll(SHELF_SELECTOR).forEach((sh) => {
        if (!sh.isConnected) return;
        const title = (sh.querySelector("#title, .title, h2, yt-formatted-string#title, span.title") || {}).textContent || "";
        if (MEMBERSHIP_ANY_RE.test(title.trim())) sh.remove();
      });
    }
    if (settings.membershipTab) {
      const membershipTabSet = new Set([...L.membership, ...L.membersOnly, "members", "membership"].map((s) => s.toLowerCase()));
      root.querySelectorAll(CHANNEL_TAB_SEL).forEach((t) => {
        if (t.isConnected && membershipTabSet.has((t.textContent || "").trim().toLowerCase())) t.remove();
      });
    }
    if (settings.joinButton) scrubJoinButtons(root);
    if (settings.membershipPrices) scrubMembershipPrices(root);
  }

  // The Join button is hidden by CSS, but YouTube renders its *price offer*
  // as separate text beside it ("A$0 for 1st month", "A$7.49/mo") — hiding the
  // button alone leaves a bare price floating in the channel header.
  //
  // Text-matched, so it is scoped hard: only leaf elements, only inside the
  // channel/watch owner header, and only short strings that are essentially
  // nothing but a price. A channel page is full of video titles containing
  // "$5,000" (confirmed live), and those must not be touched — hence the
  // anchored patterns rather than a loose currency search.
  const MEMBERSHIP_PRICE_RE = [
    // "A$7.49/mo", "$4.99 / month", "€3,99/Monat" — anywhere in a short string,
    // since YouTube renders the offer as "Join  A$7.49/mo" and splits it
    // across spans.
    /\d[\d.,]*\s*\/\s*(mo|month|mois|monat|mês|mes|tháng)\b/i,
    // "A$0 for 1st month", "$0 for first month"
    /\d[\d.,]*\s+(for|pour|für|por|para|cho)\b.*\b(1st|first|premier|erste[rn]?|primeiro|primer|đầu)\b/i
  ];
  // Scope: the whole channel header (plus the watch page's owner row), MINUS
  // the description blurb. Scoping to just the action row was too tight — the
  // offer line is not necessarily a child of the button row — but the
  // description is free text that can legitimately contain "$5/mo", so it is
  // excluded explicitly rather than by hoping the pattern never matches it.
  const PRICE_SCOPE_SEL =
    "yt-flexible-actions-view-model, yt-page-header-renderer, yt-page-header-view-model, #channel-header, #channel-header-container, ytd-video-owner-renderer, #owner, #sponsor-button, ytd-sponsor-button-renderer, yt-sponsor-button-view-model";
  // Description-specific ONLY. Generic containers (`#content`, `#contents`)
  // must never appear here: they wrap the header itself on a channel page, so
  // excluding them silently disables the whole scrub.
  const PRICE_EXCLUDE_SEL =
    "#description, #description-container, .ytPageHeaderViewModelDescription, yt-description-preview-view-model, #channel-tagline, ytd-channel-tagline-renderer";
  function scrubMembershipPrices(root) {
    if (!root.querySelectorAll) return;
    for (const scope of root.querySelectorAll(PRICE_SCOPE_SEL)) {
      if (!scope.isConnected) continue;
      const hits = [];
      for (const el of scope.querySelectorAll("*")) {
        if (!el.isConnected) continue;
        if (el.closest(PRICE_EXCLUDE_SEL)) continue; // channel description etc.
        const t = (el.textContent || "").trim();
        // Bounded strings only: an offer is a line, not a paragraph. Matching
        // on textContent rather than leaf nodes is what catches "A$7.49/mo"
        // when YouTube splits it into per-token spans (a leaf-only pass sees
        // "A$7.49" and "/mo" separately and matches neither). The bound is
        // generous enough for a whole offer line ("A$0 for 1st month, then
        // A$7.49/mo") — the filter below takes the OUTERMOST match, so the
        // line goes as a unit rather than leaving its other half behind. The
        // bound is what stops that from walking up into the whole header.
        if (!t || t.length > 90) continue;
        if (MEMBERSHIP_PRICE_RE.some((re) => re.test(t))) hits.push(el);
      }
      // Keep only the outermost matches, then climb to the smallest wrapper
      // holding nothing but the price so the row doesn't collapse to an empty
      // padded box.
      for (const el of hits) {
        if (!el.isConnected) continue;
        if (hits.some((other) => other !== el && other.contains(el))) continue;
        let node = el;
        const t = (node.textContent || "").trim();
        while (node.parentElement && node.parentElement !== scope && (node.parentElement.textContent || "").trim() === t) {
          node = node.parentElement;
        }
        node.remove();
      }
    }
  }

  // The "Join" button. The CSS layer covers the old components
  // (`#sponsor-button` and friends), but the modern channel header renders it
  // as a plain `button-view-model` inside `yt-flexible-actions-view-model`
  // with NO membership-specific tag or id — confirmed live — so nothing in
  // that selector list matched and the button (and the price offer beside it)
  // stayed on the page. Match it the only way that's left: by its label.
  // `aria-label` is "Join this channel", so this is a prefix test, not equality.
  const JOIN_SCOPE_SEL =
    "yt-flexible-actions-view-model, yt-page-header-renderer, #channel-header, ytd-video-owner-renderer, #owner";
  const JOIN_BTN_SEL = "button, button-view-model, ytd-button-renderer, yt-button-shape, a[role='button']";
  function scrubJoinButtons(root) {
    if (!root.querySelectorAll) return;
    const joinRe = new RegExp("^(?:" + L.join.map(reEscape).join("|") + ")\\b", "i");
    for (const scope of root.querySelectorAll(JOIN_SCOPE_SEL)) {
      if (!scope.isConnected) continue;
      for (const btn of scope.querySelectorAll(JOIN_BTN_SEL)) {
        if (!btn.isConnected) continue;
        const label = (btn.getAttribute("aria-label") || btn.textContent || "").trim();
        if (!label || !joinRe.test(label)) continue;
        // Remove the flexible-actions slot rather than the bare button, so the
        // row doesn't keep its gap — and so an offer rendered inside the same
        // slot goes with it.
        const slot =
          btn.closest(".ytFlexibleActionsViewModelAction, button-view-model, ytd-button-renderer, #sponsor-button") || btn;
        slot.remove();
      }
    }
  }

  // ---------- channel-page tabs (Shorts / Shows / Store / Posts) ----------
  // Tabs are `yt-tab-shape` elements identified only by their visible label,
  // so this reads from LABELS_BY_LANG like the other text-matched chrome.
  // The Shorts tab also goes when `removeShorts` is on — that toggle's job is
  // to make Shorts unreachable, and a tab straight into them contradicts it.
  const CHANNEL_TAB_SEL = "yt-tab-shape, tp-yt-paper-tab, [role='tab']";
  function scrubChannelTabs(root) {
    if (!root.querySelectorAll) return;
    if (!anyOn(CHANNEL_TAB_KEYS)) return;
    const wanted = new Set();
    const addAll = (list) => { for (const s of list) wanted.add(s.toLowerCase()); };
    if (settings.tabShows) addAll(L.shows);
    if (settings.tabStore) addAll(L.store);
    if (settings.tabPosts) addAll(L.posts);
    if (settings.tabPodcasts) addAll(L.podcasts);
    if (settings.shortsChannelTab) addAll(L.shorts);
    if (settings.membershipTab) addAll([...L.membership, ...L.membersOnly]);
    if (!wanted.size) return;
    // The phone's bottom bar is tabs too (role="tab", labelled "Shorts"), and
    // emptying its Shorts tab left a blank half-width button there. That one
    // belongs to the sidebar switches, which hide the whole item.
    root.querySelectorAll(CHANNEL_TAB_SEL).forEach((t) => {
      if (t.closest("ytm-pivot-bar-renderer")) return;
      if (t.isConnected && wanted.has((t.textContent || "").trim().toLowerCase())) t.remove();
    });

    // Same targets rendered as a BUTTON rather than a tab. YouTube's channel
    // header uses generic `ytSpecButtonShapeNext*` buttons with no
    // tab semantics, so the tab selectors above never see them. Matched on the
    // exact label and scoped to the header, because those button classes are
    // shared site-wide (Subscribe is the same family) — anything looser would
    // strip unrelated buttons.
    for (const scope of root.querySelectorAll(CHANNEL_TAB_LINK_SCOPE)) {
      if (!scope.isConnected) continue;
      for (const b of scope.querySelectorAll("button, button-view-model, ytd-button-renderer, yt-button-shape")) {
        if (!b.isConnected) continue;
        const label = (b.getAttribute("aria-label") || b.textContent || "").trim().toLowerCase();
        if (!label || !wanted.has(label)) continue;
        (b.closest(".ytFlexibleActionsViewModelAction, button-view-model, ytd-button-renderer") || b).remove();
      }
    }

    // Same targets, matched by URL instead of label. Tabs themselves carry no
    // href (confirmed live), but the header also renders these as plain links
    // in some layouts — and a link's path is locale-proof, so this catches a
    // "Community" entry on a UI language whose label isn't in the table.
    const paths = [];
    if (settings.tabShows) paths.push("shows");
    if (settings.tabStore) paths.push("store");
    if (settings.tabPodcasts) paths.push("podcasts");
    if (settings.tabPosts) paths.push("community", "posts", "releases");
    if (settings.shortsChannelTab) paths.push("shorts");
    if (!paths.length) return;
    const pathRe = new RegExp("/(?:" + paths.join("|") + ")/?$", "i");
    for (const a of root.querySelectorAll(CHANNEL_TAB_LINK_SCOPE + " a[href]")) {
      if (!a.isConnected) continue;
      const href = a.getAttribute("href") || "";
      // Only a channel's own sub-tab, i.e. /@handle/community or
      // /channel/UC…/community — never a bare /shorts feed link elsewhere.
      if (!/^\/(?:@|channel\/UC|c\/|user\/)/.test(href) || !pathRe.test(href.split("?")[0])) continue;
      (a.closest(CHANNEL_TAB_SEL) || a).remove();
    }
  }
  // Where such a link may legitimately be treated as a channel tab. Scoped so
  // a link in a description or a video tile can never be mistaken for one.
  const CHANNEL_TAB_LINK_SCOPE =
    "yt-page-header-renderer, yt-page-header-view-model, #channel-header, #channel-header-container, yt-tab-group-shape, tp-yt-paper-tabs, #tabsContent";

  // ---------- stop a fully-blocked feed loading forever ----------
  // YouTube's infinite feeds load more whenever a continuation sentinel is in
  // view. That assumes what it just added made the page taller. When the
  // blocklist suppresses *everything* — a blocked channel's own grid, or a
  // search where every result is blocked — the page height never changes, so
  // the sentinel stays on screen and YouTube fetches the next page
  // immediately, forever.
  //
  // Measured on a video-only-blocked channel's /videos tab, sitting still and
  // never scrolling: tiles 210 -> 510 -> 690 while document height stayed at
  // 1388px, node count 12k -> 35k in 24s, 77% CPU, and long tasks up to 1.5s —
  // which is what makes the whole browser (and the machine) stop responding to
  // typing. It does not settle on its own; it ends when the tab dies.
  //
  // So: when a feed has tiles but *none* of them are visible, drop the
  // sentinel. YouTube's observer then has nothing to trigger on and the loop
  // stops. The accumulated hidden tiles get removed too, in bounded batches, so
  // the DOM doesn't keep the memory.
  const CONTINUATION_SEL = "ytd-continuation-item-renderer, ytm-continuation-item-renderer";
  const CURB_MIN_SUPPRESSED = 12; // don't act on a feed that merely hasn't filled yet
  const CURB_REMOVE_BUDGET = 150; // per pass, so cleanup never becomes a long task
  const NOTICE_TAG = "bt-blocked-notice";

  // YouTube keeps the pages you came from in the DOM, hidden (`ytd-browse
  // [hidden]`), so the document's first sentinel or feed is often not the one
  // on screen. Arriving at a search from a channel's Videos tab, a
  // document-wide querySelector found the channel grid's sentinel, removed
  // it, and put the notice inside that hidden page, where nobody saw it — the
  // search just stopped. Everything below reads the feed that is rendered.
  const isRendered = (el) => el.getClientRects().length > 0;
  // The list a feed's tiles and its sentinel live in, desktop and phone. The
  // child combinators keep a section's own `#contents` (search nests them)
  // from matching.
  const FEED_LIST_SEL = [
    "ytd-section-list-renderer > #contents",
    "ytd-rich-grid-renderer > #contents",
    "ytm-section-list-renderer > lazy-list",
    "ytm-rich-grid-renderer > .rich-grid-renderer-contents"
  ].join(",");
  const FEED_PAGE_SEL = "ytd-search, ytd-browse, ytm-search, ytm-browse";
  // Never the comments' sentinel (desktop's lives in ytd-comments, the
  // phone's in an engagement panel like every other panel's). On a watch page
  // it is the document's first, and a dozen blocked related videos were
  // enough for the curb to stop the comments loading.
  const NOT_A_FEED_SEL =
    "ytd-comments, ytd-engagement-panel-section-list-renderer, ytm-engagement-panel-section-list-renderer, ytm-engagement-panel";
  const activeSentinels = () =>
    Array.from(document.querySelectorAll(CONTINUATION_SEL)).filter((el) => isRendered(el) && !el.closest(NOT_A_FEED_SEL));
  const activeFeedList = () => Array.from(document.querySelectorAll(FEED_LIST_SEL)).find(isRendered) || null;
  const activeNotice = () => Array.from(document.querySelectorAll(NOTICE_TAG)).find(isRendered) || null;

  // ---------- the same loop, counted in pages instead of pixels ----------
  // The curb below reads the page: is the sentinel on screen, did we take
  // enough away. That is exactly right for a grid whose height stops growing,
  // and it cannot see the case a *search* produces. A results page is tall on
  // its own — masthead, filter chips, a channel card, a shelf — so the
  // sentinel can sit below the fold while every video in each arriving batch
  // is blocked, and each fetch quietly makes room for the next. From the
  // outside it reads as "it keeps loading until one gets through".
  //
  // So count rounds as well. Layer 0 describes every renderer in a response
  // before it renders, so one judged batch IS one fetch: a batch that carried
  // videos and had none survive is an empty round, and a single surviving
  // video resets the count. After EXHAUST_ROUNDS of those the surface is
  // declared exhausted — the page stops asking for more (the hook strips the
  // continuation out of what arrives, so YouTube cannot just re-create the
  // sentinel) and says why.
  //
  // This needs layer 0; with the hook absent nothing calls noteJudgedRound()
  // and the pixel-based curb below is the whole story, exactly as before.
  const EXHAUST_ROUNDS = 3;
  // A batch smaller than this proves nothing either way — a shelf-only
  // response, or the tail of a page — so it neither counts nor resets.
  const EXHAUST_MIN_VIDEOS = 3;
  let emptyRounds = 0;
  let feedExhausted = false;

  // One response's worth of verdicts, from the judge handler above.
  function noteJudgedRound(items, blockedIdx) {
    if (feedExhausted) return;
    // Only the surfaces that page results in forever. A watch page judges its
    // related column through the same path, and cutting continuations there
    // would also cut the one that loads more comments.
    if (!onLayer0Surface()) return;
    let videos = 0;
    let survived = 0;
    const gone = new Set(blockedIdx);
    for (let i = 0; i < items.length; i += 1) {
      if (!items[i] || !items[i].videoId) continue; // a channel card is not a result
      videos += 1;
      // A Short the Shorts switch takes away is as gone as a blocked video:
      // a search can be nothing but Shorts (measured: 19 results of 19), and
      // counting them as survivors kept it paging until YouTube ran out.
      if (gone.has(i) || (items[i].isShort && settings.shortsFeedTiles)) continue;
      survived += 1;
    }
    if (survived > 0) {
      emptyRounds = 0;
      return;
    }
    if (videos < EXHAUST_MIN_VIDEOS) return;
    if ((emptyRounds += 1) < EXHAUST_ROUNDS) return;
    feedExhausted = true;
    dbg("nothing survived", EXHAUST_ROUNDS, "responses in a row — stopping the continuations");
    postHookConfig(); // tell the hook to stop letting continuations through
    scheduleExtrasScrub(); // curbRunawayFeed() puts the notice up
  }

  // How many tiles this page view has had taken away. Counting removals — not
  // surviving tiles — is what makes the check below survive its own cleanup:
  // once the curb has removed everything there is nothing left to count, and a
  // tile-based test would stop recognising the very state it created.
  //
  // Two windows. `suppressedOnPage`, the curb's trigger, counts from when the
  // page has rendered (pageViewRendered()): a first page that came back mostly
  // blocked is short, its sentinel in range, and YouTube fetching the next
  // page is exactly right — the curb is for the pages after that, when
  // nothing that arrives survives. Counting the first page as well stopped a
  // search for a blocked channel's name after its first two results.
  // `blockedOnPage`, which the "nothing more to load" line reports, counts
  // the whole page view from navigation start, first page included.
  let suppressedOnPage = 0;
  let blockedOnPage = 0;
  function notePageSuppressed(n) {
    suppressedOnPage += n;
    blockedOnPage += n;
  }
  // Tiles a switch took away — Shorts, members-only — rather than the
  // blocklist, in the same window as `suppressedOnPage` but counted apart:
  // every Home feed loses a Shorts shelf or two, so these weigh in on the
  // curb only once nothing is left showing (see curbRunawayFeed()), and the
  // notices name them instead of calling them blocked. `hiddenKinds` says
  // which, for the whole page view.
  let hiddenOnPage = 0;
  const hiddenKinds = new Set();
  function noteSwitchHidden(n, kind) {
    if (!(n > 0)) return;
    hiddenOnPage += n;
    hiddenKinds.add(kind);
  }
  // The sentinel the curb last saw in range, the page's height then, and how
  // many batches in a row have arrived without moving it out (curbRunawayFeed()).
  const STUCK_BATCHES = 2;
  let stuckSentinel = null;
  let stuckHeight = 0;
  let stuckBatches = 0;
  // What the curb's notice says was taken away.
  function goneWhat() {
    const kinds = [...hiddenKinds].join(" or ");
    if (!kinds) return "blocked";
    return blockedOnPage ? `blocked or ${kinds}` : `${kinds}, which xrntube's switches hide`;
  }
  // ---------- is layer 0 still doing its job? ----------
  // The JSON filter failing is invisible from the outside: the DOM scrub
  // quietly covers for it and the only symptom is tiles flashing before they
  // disappear. Every test in the suite still passes with it completely dead,
  // which is why datalayer-live-test exists — but that only runs here, not on
  // the user's machine when YouTube renames a field next month.
  //
  // So: count the tiles the DOM scrub removes on a surface layer 0 claims to
  // cover, and say something once the count is clearly not a rounding error.
  // The grace period matters — layer 0 races YouTube for the first paint and
  // deliberately loses sometimes, so early removals are expected and only
  // what arrives later (via the fetches it definitely hooks) is evidence.
  let pageHookPresent = false;
  let pageStartedAt = Date.now();
  let layer0Misses = 0;
  let layer0Warned = false;
  const LAYER0_GRACE_MS = 10000;
  const LAYER0_WARN_AT = 10;
  // The surfaces page-hook.js hooks: /youtubei/v1/search and .../browse.
  // The surfaces layer 0 hooks AND that page results in: search, the feeds,
  // a channel's tabs. `/watch` is hooked too (the related column, via
  // `/youtubei/v1/next`) but is deliberately not here — its sidebar is a
  // fixed-length rail, not an infinite feed, so neither the miss warning nor
  // the exhaustion count applies to it.
  function onLayer0Surface() {
    const p = location.pathname;
    return p === "/results" || p === "/" || p.startsWith("/feed/") || !!normalizeChannelKey(p) || LEGACY_CHANNEL_PATH_RE.test(p);
  }
  function noteLayer0Miss() {
    if (!pageHookPresent) return;
    if (Date.now() - pageStartedAt < LAYER0_GRACE_MS) return;
    if (!onLayer0Surface()) return;
    // Counted past the warning too: the popup shows this page's number.
    if ((layer0Misses += 1) < LAYER0_WARN_AT || layer0Warned) return;
    layer0Warned = true;
    // Info, not a warning: an extension's warnings land in its Errors list on
    // the extensions page, and nothing here is broken — the DOM scrub caught
    // every one. The popup's health line is where this shows on a phone.
    console.info(
      "[xrntube] The JSON filter let " + layer0Misses + " tiles through on " + location.pathname +
        " — the DOM scrub caught them, so nothing is unblocked, but layer 0 looks degraded. " +
        "Reload with ?bt-debug and check window.__btDataLayer: candidates at 0 means the rule table " +
        "matches no renderers; candidates climbing with removed at 0 means their byline paths moved. " +
        "See docs/fragility.md."
    );
  }

  // ---------- this page's health, for the popup ----------
  // The console warning above is invisible on a phone, where there is no
  // console — so the same evidence is kept per page view and the popup shows
  // it (GET_PAGE_HEALTH). `early`: tiles layer 0 took out of YouTube's JSON;
  // `dom`: tiles the DOM scrub removed after they rendered. Reset when a
  // navigation starts, before the next page's responses arrive.
  const health = { early: 0, dom: 0 };
  function pageHealth() {
    return {
      hook: pageHookPresent,
      surface: onLayer0Surface(),
      blocklist: blockIndex.channels.size + blockIndex.videos.size,
      early: health.early,
      dom: health.dom,
      late: layer0Misses,
      degraded: pageHookPresent && layer0Misses >= LAYER0_WARN_AT
    };
  }

  // A page view is starting. Called when the navigation STARTS, not when it
  // finishes: the new page's first response arrives in between, and a reset
  // at finish wiped what it had counted. Measured: a search reached from a
  // channel page used up its rounds on that first response, had its
  // continuation cut, and then lost the exhausted flag (and the tally the
  // notice needs) to the reset — the feed stopped with nothing saying so.
  function startPageView() {
    forgetJudged();
    suppressedOnPage = 0;
    blockedOnPage = 0;
    hiddenOnPage = 0;
    hiddenKinds.clear();
    stuckSentinel = null;
    stuckBatches = 0;
    health.early = 0;
    health.dom = 0;
    // A new page view is a new search / a new feed: it gets its own rounds,
    // and the hook has to start letting continuations through again — before
    // the new page's `/next` or `/browse` goes out, or it could cut the
    // comments (a watch page's `/next` carries their continuation) or the
    // first page of the feed you just opened.
    const was = feedExhausted;
    emptyRounds = 0;
    feedExhausted = false;
    feedEndSince = 0;
    if (was) postHookConfig();
    document.querySelectorAll(NOTICE_TAG).forEach((el) => el.remove());
  }

  // ...and has rendered. The curb's count starts over here (see
  // notePageSuppressed()), and so do the grace periods measured from it.
  function pageViewRendered() {
    suppressedOnPage = 0;
    hiddenOnPage = 0;
    pageStartedAt = Date.now();
    layer0Misses = 0;
  }

  // YouTube's infinite feeds fetch the next page whenever a continuation
  // sentinel is in the viewport. That assumes what it just added made the page
  // taller. When the blocklist suppresses *everything* — a blocked channel's
  // own grid, or a search where every result is blocked — the height never
  // changes, the sentinel never leaves the screen, and YouTube fetches forever.
  //
  // Measured on a video-only-blocked channel's /videos tab, sitting still:
  // 22 continuation requests in 30s (0 with the extension off), tiles
  // 210 -> 510 -> 690 against a document height pinned at 1388px, 12k -> 35k
  // nodes in 24s, 77% CPU, long tasks up to 1.5s. That last number is why the
  // machine stops responding to typing. It does not settle; it ends when the
  // tab dies.
  //
  // Removing the sentinel alone does NOT fix it — YouTube re-creates it and
  // asks again. The page has to become taller than the viewport, so the notice
  // is the load-bearing part, not decoration. It also answers the question a
  // silently blank page raises.
  function curbRunawayFeed() {
    const sentinels = activeSentinels();
    const sentinel = sentinels[0] || null;
    // `feedExhausted` is the other way in: several whole responses in a row
    // carried videos and not one of them survived. That is a fact about what
    // YouTube is sending, not about where the sentinel happens to be, so it
    // skips the geometry tests below — on a search page they are exactly what
    // the loop slips past.
    if (!feedExhausted) {
      if (!sentinel) {
        // Only the surfaces that page results in: a watch page's related
        // rail is fixed-length, and its end is no news.
        if (onLayer0Surface()) noteFeedEnd();
        return;
      }
      // More is coming after all (a filter chip, a late response): whatever
      // "that's everything" line went up is no longer true.
      feedEndSince = 0;
      const ended = activeNotice();
      if (ended && ended.getAttribute("kind") === "end") ended.remove();
      if (suppressedOnPage + hiddenOnPage < CURB_MIN_SUPPRESSED) return; // short, but not by us
      // Match YouTube's own trigger: it fetches while the sentinel is in (or
      // near) the viewport. Testing "can the page scroll at all" is NOT the same
      // thing and gets this wrong — a blocked channel page still scrolls by the
      // height of its masthead and header (measured 1388px against a 1000px
      // viewport), so that test passed while the feed underneath was looping.
      const rect = sentinel.getBoundingClientRect();
      if (rect.top > window.innerHeight * 1.5) {
        stuckSentinel = null;
        stuckBatches = 0;
        return; // out of range; loading normally
      }
      // Tiles a switch hid (Shorts, members-only) curb only a page that has
      // stopped growing. Every Home feed loses a Shorts shelf or two, so
      // their count alone would leave the curb one scroll from firing on a
      // feed that works; but a search whose results are all Shorts loops
      // exactly like a blocked one (measured: 7 more pages in 9s, the page
      // pinned at the viewport's height). Each batch YouTube adds brings a new
      // sentinel (measured on search, a channel grid and the phone), so a new
      // one still in range, the page less than a screen taller, is a batch
      // that changed nothing — and STUCK_BATCHES of those in a row is the loop.
      if (sentinel !== stuckSentinel) {
        const h = document.documentElement.scrollHeight;
        stuckBatches = stuckSentinel && h - stuckHeight < window.innerHeight ? stuckBatches + 1 : 0;
        stuckSentinel = sentinel;
        stuckHeight = h;
      }
      if (suppressedOnPage < CURB_MIN_SUPPRESSED && stuckBatches < STUCK_BATCHES) return;
    } else if (!sentinel && activeNotice()) {
      return; // already curbed, and nothing new has been asked for since
    }

    // Insert *where the sentinel was* — inside the feed's own contents — so
    // the height lands above any sentinel YouTube re-creates. Appending after
    // the grid leaves the sentinel at the top of the viewport and changes
    // nothing (measured: still 21 requests in 30s).
    const host = (sentinel && sentinel.parentNode) || activeFeedList();
    sentinels.forEach((el) => el.remove());

    // Reclaim whatever is still sitting hidden in this page, in bounded
    // batches. Only this page: the hidden ones behind it are what Back
    // restores, tiles and all.
    const page = (host && host.closest(FEED_PAGE_SEL)) || host;
    let budget = CURB_REMOVE_BUDGET;
    for (const el of page ? queryTiles(page) : []) {
      if (budget-- <= 0) break;
      if (el.offsetParent === null) el.remove();
    }

    const existing = activeNotice();
    if (existing && existing.getAttribute("kind") === "stop") return;
    if (existing) existing.remove(); // an "end" line, now superseded
    if (!host) return;
    // Three different situations reach this point, and saying "everything
    // here is blocked" while a couple of videos are plainly on screen —
    // which is exactly what an age rule leaves behind — reads as a bug in the
    // extension.
    const anythingLeft = queryTiles(page).some((el) => el.offsetParent !== null);
    // On the Subscriptions feed with its age limit on, what ran out is almost
    // always the limit's window (the feed is newest first): name it, and where
    // to change it, rather than "reload to look further", which finds the
    // same. "Or blocked" because a blocked channel's run can stop it too.
    const subsDays = page && onSubsFeed(page) ? filterRec.subsMaxAgeDays : 0;
    host.appendChild(
      feedNotice(
        "stop",
        subsDays
          ? `xrntube stopped loading more: everything further down is blocked or older than ${subsDays} ` +
              `day${subsDays === 1 ? "" : "s"}, the Subscriptions limit set in Keywords & length.`
          : feedExhausted
            ? "xrntube stopped loading more: the last " +
                EXHAUST_ROUNDS +
                ` pages of results were all ${goneWhat()}, so nothing else is coming. Reload to look further.`
            : anythingLeft
              ? `xrntube stopped loading more: everything further down is ${goneWhat()}, so nothing else is coming.`
              : `xrntube stopped loading more: everything here is ${goneWhat()}.`
      )
    );
    dbg(
      "runaway feed curbed —",
      feedExhausted ? EXHAUST_ROUNDS + " empty rounds" : `${suppressedOnPage} tiles suppressed, ${hiddenOnPage} hidden by a switch`,
      "; continuation stopped"
    );
  }

  // ---------- the feed ended on its own ----------
  // Not every stop is ours. YouTube ends a feed too: a search that has run
  // out, a channel's last video, and — measured on m.youtube.com — a phone
  // feed after one batch that came back entirely blocked, which leaves no
  // sentinel and sends no further request. The page just stops, and with
  // nothing saying so a half-empty feed reads as "still loading". So once the
  // feed on screen has had no sentinel for a moment, and something on it was
  // blocked, say that nothing more is coming. A feed we took nothing from
  // ends however YouTube ends it.
  const FEED_END_GRACE_MS = 3000; // a page still hydrating has no sentinel yet either
  const FEED_END_STABLE_MS = 1500; // ...nor, briefly, one trading its sentinel for the next
  let feedEndSince = 0;
  function noteFeedEnd() {
    if (!blockedOnPage) return;
    const now = Date.now();
    if (now - pageStartedAt < FEED_END_GRACE_MS) return;
    if (!feedEndSince) {
      feedEndSince = now;
      return;
    }
    if (now - feedEndSince < FEED_END_STABLE_MS || activeNotice()) return;
    const host = activeFeedList();
    if (!host) return;
    const n = blockedOnPage;
    host.appendChild(feedNotice("end", `Nothing more to load. xrntube blocked ${n} result${n === 1 ? "" : "s"} on this page.`));
    dbg("feed ended with", n, "suppressed — said so");
  }

  // The line itself. Inline styles so neither YouTube's stylesheets nor our
  // own can touch it, and so it matches none of our scrub selectors. It sits
  // right where the next tiles would have appeared. A stop we made also
  // carries min-height, and that is what actually breaks the loop: the page
  // gets taller than the viewport, so a sentinel YouTube re-creates lands out
  // of range. flex-basis / grid-column make it a full row in the rich grid,
  // which is a wrapping flex container.
  function feedNotice(kind, text) {
    const note = document.createElement(NOTICE_TAG);
    note.setAttribute("kind", kind);
    note.style.cssText = [
      "display:block",
      "box-sizing:border-box",
      "width:100%",
      "flex:0 0 100%",
      "grid-column:1/-1",
      kind === "stop" ? "min-height:90vh" : "",
      "margin:8px 0 0",
      "padding:18px 16px 24px",
      "border-top:1px solid rgba(128,128,128,.35)",
      "color:#888",
      "font:500 14px/1.6 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif",
      "text-align:center"
    ]
      .filter(Boolean)
      .join(";");
    note.textContent = text;
    return note;
  }

  // ---------- a blocked channel's OWN page (Videos / Streams / Home tabs) ----------
  // On a channel's own page the video tiles carry no channel byline (you're
  // already there), so the per-tile scrub never links them to the blocklist.
  // If the page belongs to a channel we block *videos* for — EXCEPT_WHITELIST,
  // or FULL if its redirect hasn't fired yet — treat every video tile on the
  // page as that channel's and apply channelBlocks() (whitelist + age rule
  // still honoured). A pre-paint CSS layer (channelPageHideStyle) hides the
  // grid for the no-age-rule case; the JS pass does the rest and handles the
  // age rule (which CSS can't).
  const channelPageHideStyle = document.createElement("style");
  channelPageHideStyle.id = "bt-channel-page-hide";
  (document.documentElement || document).appendChild(channelPageHideStyle);
  const CHANNEL_PAGE_TILE_SEL = [
    "ytd-rich-item-renderer",
    "ytd-grid-video-renderer",
    "ytd-video-renderer",
    "ytd-grid-playlist-renderer",
    "ytd-playlist-renderer",
    "ytm-rich-item-renderer",
    "yt-lockup-view-model"
  ].join(",");

  function updateChannelPageHideCSS(entry) {
    if (!entry) {
      if (channelPageHideStyle.textContent) channelPageHideStyle.textContent = "";
      return;
    }
    const scope = 'ytd-browse[page-subtype="channels"] ';
    const parts = [];
    // Videos / Shorts grid — CSS can't do date math, so an age-ruled channel
    // leaves this to the JS pass. Scoped to the channel-page browse container
    // so it can never touch the home feed (also a ytd-browse).
    if (!(entry.blockOlderThanDays > 0)) {
      const wl = Object.keys(entry.whitelist || {});
      const notWl = wl.length
        ? `:not(:has(${wl.map((id) => `a[href*="v=${cssStringEscape(id)}"]`).join(",")}))`
        : "";
      parts.push(`${scope}:is(${CHANNEL_PAGE_TILE_SEL}):has(a[href*="watch?v="], a[href*="/shorts/"])${notWl}`);
    }
    // The Playlists tab — a playlist has no publish date, so it's hidden for
    // any blocked mode (including age-ruled).
    parts.push(`${scope}:is(${CHANNEL_PAGE_TILE_SEL}):has(${PLAYLIST_LINK_SEL})`);
    channelPageHideStyle.textContent = parts.join(",\n") + " { display: none !important; }";
  }

  // Which blocked channel, if any, this page BELONGS to. The path is the
  // cheap answer and usually the right one, but `/c/Name` and `/user/Name`
  // name neither identity format, so keying off the path alone made this
  // whole function (and its pre-paint CSS) a no-op on those URLs: a FULL
  // block was still saved by the nav guard's bounce, but an EXCEPT_WHITELIST
  // or age-ruled channel reached by a legacy URL showed its entire grid.
  // pageIdentityKeys() is what the nav guard already uses to resolve exactly
  // this, off the page's own canonical metadata.
  //
  // Only ever called for a real channel page. On a watch page
  // `meta[itemprop="channelId"]` names the *video's* uploader, and treating
  // that as "whose page is this" would clear the watch page's every tile.
  function ownChannelPageEntry() {
    const path = location.pathname;
    const pathKey = normalizeChannelKey(path);
    if (!pathKey && !LEGACY_CHANNEL_PATH_RE.test(path)) return null;
    if (pathKey) {
      if (isAllowlisted(pathKey)) return null;
      const e = blockedEntryFor(pathKey);
      if (e) return e;
    }
    const keys = pageIdentityKeys();
    for (const key of keys) if (isAllowlisted(key)) return null; // allow-list wins
    for (const key of keys) {
      const e = blockedEntryFor(key);
      if (e) return e;
    }
    return null;
  }

  function scrubOwnChannelPage(root) {
    if (!blocklistLoaded || !root.querySelectorAll) return;
    const entry = ownChannelPageEntry();
    updateChannelPageHideCSS(entry);
    if (!entry) return; // any blocked channel blocks its videos in some form
    queryTiles(root).forEach((el) => {
      if (!el.isConnected) return;
      const info = extractInfo(el);
      if (!info) return;
      // Playlists on the Playlists tab: gone for any blocked mode.
      // Videos on the Videos/Streams grid: whitelist + age rule still apply.
      const remove = info.isPlaylist
        ? true
        : info.videoId && channelBlocks(entry, info.videoId, ageForRule(info.ageDays, info.isShort));
      if (remove) {
        const shelf = findShelfAncestor(el);
        notePageSuppressed(1);
        el.remove();
        if (shelf) scheduleShelfPrune(shelf);
      }
    });
  }

  function sweep(root) {
    if (root.matches) {
      if (root.matches(RENDERER_SELECTOR)) processRenderer(root);
      else if (root.matches(LOCKUP_SELECTOR) && (!root.closest || !root.closest(RENDERER_SELECTOR))) {
        processRenderer(root);
      }
    }
    queryTiles(root).forEach(processRenderer);
    scrubPosts(root);
  }

  // Playlist tiles in particular can mount their channel byline a moment
  // *after* the tile itself, so the very first check can run before there's
  // anything to see yet and the tile gets wrongly marked "safe" forever.
  // Walking every mutated node with .closest() to catch that turned out too
  // costly to do on every single DOM write, so instead this narrow set of
  // tags gets a cheap periodic re-check instead (see scheduleExtrasScrub()).
  const REHYDRATE_RECHECK_SELECTOR = [
    "ytd-playlist-renderer",
    "ytd-grid-playlist-renderer",
    "ytd-compact-playlist-renderer",
    "ytm-compact-playlist-renderer",
    LOCKUP_SELECTOR
  ].join(",");
  // How many passes a tile gets to hydrate its title/duration before we stop
  // asking. The bound exists for a live stream, which has no duration and
  // never will — without it such a tile is re-examined every pass for the life
  // of the page.
  //
  // Size it off the SLOW path, not the fast one. The throttle is ~400ms, but
  // it only fires on DOM mutation; once a page goes quiet the 2s heartbeat is
  // what drives it (and keeps beating while such a tile waits). At 8 tries that was ~16s, and a late-hydrating tile on a
  // settled page was still being locked in before its badge arrived (one
  // 2½-hour video survived a length bound in exactly that way). 25 gives ~50s
  // on the heartbeat, and the cost of being wrong the other way is only a few
  // cheap re-reads of a handful of tiles.
  const REHYDRATE_MAX_TRIES = 25;
  // The video tiles that can be left pending, on both sites. LOCKUP_SELECTOR
  // belongs here: search results are `yt-lockup-view-model` now, and leaving
  // it out meant the modern tiles were never re-examined at all. So do the
  // phone's tags: without them a phone tile was judged once, on first render,
  // and a title, length or date that arrived after that was never read — so
  // keyword, length and age rules (the Subscriptions limit's too) passed it.
  const VIDEO_RECHECK_SELECTOR = [
    "ytd-video-renderer",
    "ytd-rich-item-renderer",
    "ytd-compact-video-renderer",
    "ytd-grid-video-renderer",
    "ytm-rich-item-renderer",
    "ytm-video-with-context-renderer",
    "ytm-compact-video-renderer",
    LOCKUP_SELECTOR
  ].join(",");
  // What such a tile held when it was last judged here. Judging it again finds
  // nothing new until something in it changes, and on a long search page every
  // tile was judged again on every pass. Emptied when the rules change, or the
  // page does (a tile of the list being played is a video of it, not the list).
  let judgedAs = new WeakMap();
  const forgetJudged = () => {
    judgedAs = new WeakMap();
  };
  function tileState(el) {
    let s = el.getElementsByTagName("*").length + " ";
    for (const a of el.getElementsByTagName("a")) s += a.getAttribute("href") + " ";
    return s + el.textContent;
  }
  function recheckHydratingTiles(root) {
    if (!root.querySelectorAll) return;
    root.querySelectorAll(REHYDRATE_RECHECK_SELECTOR).forEach((el) => {
      if (el.matches(LOCKUP_SELECTOR) && el.closest(RENDERER_SELECTOR)) return; // already covered by its wrapper
      if (el.dataset.btChecked === "1") {
        const state = tileState(el);
        if (judgedAs.get(el) === state) return;
        judgedAs.set(el, state);
        delete el.dataset.btChecked;
      }
      processRenderer(el);
    });
    // Video tiles processRenderer left un-checked because a title, duration
    // badge or publish date hadn't hydrated — re-process just those.
    if (anyFilter() || blockIndex.anyAgeRule) {
      root
        .querySelectorAll(VIDEO_RECHECK_SELECTOR)
        .forEach((el) => {
          if (el.dataset.btChecked !== "1") processRenderer(el);
        });
    }
  }

  // ---------- batch DOM mutations to one pass per frame ----------
  const pending = new Set();
  let scheduled = false;
  // A hidden tab has no frames, so what YouTube adds there waited in `pending`
  // until the tab was looked at, and was kept alive by it long after YouTube
  // had thrown it out: every page a background tab playing music had been
  // through. Only that there was something is kept, and the page is swept once
  // it is shown.
  let addedUnseen = false;
  function scheduleFlush() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      const nodes = Array.from(pending);
      // One that is gone again, or is inside another that came with it (YouTube
      // fills a tile in once it is in the page), has nothing of its own to sweep.
      const inside = (node) => {
        for (let p = node.parentElement; p; p = p.parentElement) if (pending.has(p)) return true;
        return false;
      };
      const outer = nodes.filter((node) => node.isConnected && !inside(node));
      pending.clear();
      outer.forEach(sweep);
    });
  }

  // Also watches the `is-active` attribute: YouTube's vertical Shorts feed
  // keeps several ytd-reel-video-renderer elements mounted at once and just
  // flips which one carries is-active as you scroll, so a plain childList
  // observer never sees the new short arrive.
  const CAPTIONS_SEL = ".ytp-caption-window-container";
  const observer = new MutationObserver((mutations) => {
    let activeShortChanged = false;
    let added = false;
    for (const m of mutations) {
      if (m.type === "attributes") {
        if (m.attributeName === "is-active" && m.target.hasAttribute("is-active")) {
          activeShortChanged = true;
        }
        continue;
      }
      // Captions: a new line is a new element, every second or two for as long
      // as a video plays, and nothing in them is ever ours to take out.
      if (m.addedNodes.length && m.target.closest && m.target.closest(CAPTIONS_SEL)) continue;
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        added = true;
        if (!document.hidden) pending.add(node);
      }
    }
    if (added) {
      if (document.hidden) addedUnseen = true;
      else scheduleFlush();
      scheduleExtrasScrub();
      wakeHeartbeat();
    }
    if (activeShortChanged) checkCurrentPageAndRedirect();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["is-active"]
  });

  // Run the always-on scrubs once at startup. Deferred to runExtras() so it
  // waits for the feature toggles to load (settingsLoaded) — otherwise a
  // Shorts/related/etc. removal a user has *turned off* would still fire once
  // before their settings arrive, and remove() can't be undone.
  // The observer and the heartbeat ask for it too, so the wait is here.
  function runExtras() {
    if (!settingsLoaded) return;
    scrubShorts(document.documentElement);
    scrubGuide(document.documentElement);
    keepGuideShut();
    scrubMasthead(document.documentElement);
    retargetLogo(document.documentElement);
    scrubSideRecommendations(document.documentElement);
    scrubEndScreen(document.documentElement);
    scrubVideoActions(document.documentElement);
    scrubMembersOnly(document.documentElement);
    scrubChannelTabs(document.documentElement);
    scrubShelfOwners(document.documentElement);
    scrubOwnChannelPage(document.documentElement);
    scrubPosts(document.documentElement);
    scrubComments(document.documentElement);
    capComments(document.documentElement);
    syncCommentColumns();
    curbRunawayFeed();
    // A fresh (non-SPA) load renders its metadata long after the blocklist
    // arrives, and "yt-navigate-finish" is not guaranteed to fire for it — so
    // the one-shot checks at load time can both run against an empty page and
    // miss. Re-checking here (throttled, plus the 2s heartbeat) is what
    // actually catches a blocked channel's video opened by URL.
    checkCurrentPageAndRedirect();
  }

  // ---------- feature toggles (chrome.storage.sync: bt_settings) ----------
  function applySettings(next) {
    settings = resolveSettings(next); // expands legacy coarse keys too
    forgetJudged();
    staticInstantHideCSS = buildStaticCSS();
    // rebuild the whole stylesheet (static + blocklist halves)
    updateInstantHideBlocklistCSS(lastAppliedChannels, lastAppliedVideos);
    // The hook carries switches too (hideAutoChapters, logoToSubscriptions);
    // without this it only heard them when the blocklist or keywords changed.
    postHookConfig();
    if (settingsLoaded) runExtras(); // a live toggle change — re-apply now
  }
  // ---------- title-keyword filters (bt_keywords, from the background) ----------
  // A video whose title matches any pattern is scrubbed. JS-scrub only — CSS
  // can't match text — so there's a one-frame window vs. the :has() layer.
  let keywordRec = null; // as stored, for naming the keyword that sent you
  function applyKeywords(rec) {
    forgetJudged();
    keywordRec = rec || null;
    filterRec = compileFilters(rec);
    postHookConfig();
  }
  function anyFilter() {
    return anyFilterActive(filterRec);
  }
  // Pull a video's length off its tile. Scans the duration/time-status badges
  // specifically (a tile can carry other badges like "4K"/"New", and a title
  // can contain a stray "12:30"), taking the first that parses as a time.
  function readDurationSec(el) {
    const nodes = el.querySelectorAll(
      "ytd-thumbnail-overlay-time-status-renderer, #time-status, .badge-shape-wiz__text, badge-shape .badge-shape-wiz__text, .ytp-time-duration"
    );
    for (const n of nodes) {
      const s = parseDurationSec(n.textContent || "");
      if (s != null) return s;
    }
    return null;
  }
  // Which keyword or length rule a page's video falls under: { kind, id }
  // for the line on Subscriptions ({} when no one keyword can be named), or
  // null for none.
  function filterWhy(info) {
    if (!info || !info.videoId) return null;
    if (info.videoTitle && filterRec.matchers.some((r) => r.test(info.videoTitle))) {
      const hit = ((keywordRec && keywordRec.list) || []).find((k) => {
        const r = compileFilters({ list: [k] }).matchers[0];
        return r && r.test(info.videoTitle);
      });
      return hit ? { kind: "k", id: String(hit.p).trim() } : {};
    }
    const d = info.durationSec;
    if (d != null && d > 0) {
      if ((filterRec.durMinSec > 0 && d < filterRec.durMinSec) || (filterRec.durMaxSec > 0 && d > filterRec.durMaxSec)) {
        return { kind: "l", id: String(d) };
      }
    }
    return null;
  }
  const matchesFilter = (info) => !!filterWhy(info);

  // The switches are in synced storage, which a tab reads itself; the scrubs
  // start once they are here. A failed read still has to start them, on the
  // defaults. The keywords come with the blocklist (loadBlocklist()).
  chrome.storage.sync.get({ [SETTINGS_KEY]: null }, (res) => {
    applySettings(chrome.runtime.lastError || !res ? null : res[SETTINGS_KEY]);
    settingsLoaded = true;
    // Tiles that came before the switches were judged without them.
    sweep(document.documentElement);
    runExtras();
    showSentLine();
  });
  // Synced storage's own event, not chrome.storage.onChanged: with that one
  // the browser hands this tab the whole blocklist, twice over, on every write.
  chrome.storage.sync.onChanged.addListener((changes) => {
    if (changes[SETTINGS_KEY]) applySettings(changes[SETTINGS_KEY].newValue);
  });

  // Every tile, post and comment judged again, against rules that changed.
  function rejudge() {
    queryTiles(document).forEach((el) => delete el.dataset.btChecked);
    document.querySelectorAll(POST_SELECTOR).forEach((el) => delete el.dataset.btPost);
    document.querySelectorAll("[data-bt-comment]").forEach((el) => delete el.dataset.btComment);
    sweep(document.documentElement);
    scrubComments(document.documentElement);
  }

  // ---------- load blocklist from background, stay live-updated ----------
  // Channels the user has put on the allow-list are a hard "never hide
  // anything from this channel", overriding every block path (direct,
  // collaborator, title keyword, duration, age rule). The matching lives in
  // shared/block-logic.js; this is just the raw record as last received, kept
  // so a blocklist push that doesn't carry one can rebuild the index without
  // silently dropping it.
  let lastAllowlist = {};

  function applyBlocklist(channels, videos, allowlist) {
    forgetJudged();
    blockIndex = buildBlockIndex({
      channels,
      videos,
      // A blocklist push may omit the allow-list; keep whatever we had rather
      // than silently un-allow-listing everything.
      allowlist: allowlist && typeof allowlist === "object" ? allowlist : lastAllowlist
    });
    lastAllowlist = allowlist && typeof allowlist === "object" ? allowlist : lastAllowlist;
    updateInstantHideBlocklistCSS(channels, videos);
    postHookConfig();
    dbg(
      "blocklist applied \u2014",
      blockIndex.channels.size,
      "channels,",
      blockIndex.byHandle.size,
      "handle-indexed,",
      blockIndex.byUcid.size,
      "ucid-indexed,",
      blockIndex.videos.size,
      "videos,",
      filterRec.matchers.length,
      "keywords"
    );
  }

  // Asked for until it comes. A first request that failed (the service
  // worker not up yet, as on a phone that starts it cold) used to leave the
  // tab with no blocklist for good: every layer that needs one quietly off,
  // until a reload.
  function loadBlocklist(attempt) {
    sendToBackground({ type: MSG.GET_BLOCKLIST }, (res) => {
      if (!res || !res.channels) {
        if (attempt < 6) setTimeout(() => loadBlocklist(attempt + 1), 250 * 2 ** attempt);
        return;
      }
      applyKeywords(res.keywords);
      applyBlocklist(res.channels, res.videos, res.allowlist);
      blocklistLoaded = true;
      showSentLine();
      // catch anything YouTube already inserted before the blocklist arrived
      sweep(document.documentElement);
      scrubOwnChannelPage(document.documentElement);
      // and catch a fresh/direct load landing straight on a blocked video/playlist
      checkCurrentPageAndRedirect();
    });
  }
  loadBlocklist(0);

  // The container that represents "whose page is this" — scoped narrowly so we
  // never pick up unrelated channels (e.g. from sidebar recommendations, or
  // from other people's videos inside a playlist we're just viewing).
  const SCOPE_CHANNEL_LINK_SEL = 'a[href^="/@"], a[href^="/channel/UC"]';
  const CHANNEL_LINK_SEL = SCOPE_CHANNEL_LINK_SEL;
  // The uploader byline on a watch page — the owner and any collaborators,
  // without the description's links to the same channel's other URL form.
  // m.youtube.com's is the owner icon in the action bar under the player.
  const OWNER_BYLINE_SEL = "#owner, ytd-video-owner-renderer, ytm-slim-owner-renderer, ytm-slim-video-action-bar-renderer";
  // The uploader's own card under the description: its name, and Videos /
  // About buttons that link its /channel/UC… form. The one place below the
  // byline that names the uploader and nobody else.
  const CREATOR_CARD_SEL = "ytd-video-description-infocards-section-renderer, ytm-video-description-infocards-section-renderer";
  // A playlist's owner: the "by …" line in its page header's metadata, on www
  // and m.youtube.com alike (measured live, 3 Dec 2026), or the legacy
  // header's owner text. The same header holds the playlist's description,
  // which links whatever channels it mentions.
  const PLAYLIST_OWNER_SEL = "yt-content-metadata-view-model, #owner-text, ytd-video-owner-renderer";
  function findScopeForCurrentPage() {
    // The currently-visible Shorts player wins outright: several
    // ytd-reel-video-renderer elements are mounted at once for the vertical
    // feed's neighbours and only one carries is-active.
    const activeReel = document.querySelector("ytd-reel-video-renderer[is-active]");
    if (activeReel) return activeReel;

    // Candidates for THIS page type only. A flat "first selector that matches
    // anything" chain is wrong, for two compounding reasons:
    //   1. after an SPA navigation YouTube leaves the *other* page types'
    //      components mounted as empty shells — a /playlist page still has a
    //      childless `ytd-watch-metadata`, which used to win the chain and
    //      answer "no channel here", so a blocked channel's playlist pages
    //      stayed reachable;
    //   2. even within one page type the first match can be the empty one
    //      (a /playlist page has two `yt-page-header-renderer`s; only one
    //      carries the owner byline).
    // So: restrict by path, then prefer the first candidate that actually
    // names a channel, falling back to a bare match only if none do.
    const path = location.pathname;
    let selectors;
    if (path === "/playlist") {
      // The owner byline moved into the shared `yt-page-header-renderer`;
      // the two legacy tags still render, but empty.
      selectors = [
        "yt-page-header-renderer",
        "ytd-playlist-header-renderer",
        "ytd-playlist-sidebar-primary-info-renderer"
      ];
    } else if (path.startsWith("/post/")) {
      // A standalone community-post permalink: the post itself is the scope,
      // so its author gets picked up by the channel check.
      selectors = ["ytd-backstage-post-renderer", "ytd-post-renderer"];
    } else {
      // m.youtube.com: the slim metadata section under the player holds the
      // title, the owner icon and the date.
      selectors = ["ytd-watch-metadata", "#above-the-fold", "#owner", "ytm-slim-video-metadata-section-renderer"];
    }

    let fallback = null;
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.querySelector(SCOPE_CHANNEL_LINK_SEL)) return el;
        if (!fallback) fallback = el;
      }
    }
    return fallback;
  }

  // Every channel key the CURRENT PAGE claims as its own identity, from the
  // page's canonical metadata rather than from arbitrary links in the body (a
  // channel page also links plenty of *other* channels — featured channels,
  // collaborators — and those must not be treated as "whose page is this").
  // Used to bridge the two identity formats: the URL carries one, the entry may
  // be keyed by the other. Header selectors are best-effort; canonical/meta are
  // the reliable ones.
  const CHANNEL_HEADER_SEL =
    "ytd-channel-name, #channel-header, #channel-header-container, yt-page-header-renderer, .page-header-view-model-wiz";
  // og:url and the schema.org itemprops are written once per document load;
  // an in-app hop rewrites the canonical link and leaves them naming the page
  // the tab was opened on. Measured live, 2 Dec 2026: from /@LinusTechTips to
  // /@techquickie, og:url and itemprop="identifier" still gave LTT's UC id.
  // Read regardless, a video-only channel's page opened first made every
  // channel page after it in that tab its page too, and their videos went.
  // So those two count only on the path the document was loaded at.
  const LOADED_PATH = location.pathname;
  function pageIdentityKeys() {
    const keys = new Set();
    const add = (raw) => {
      if (!raw) return;
      let path = raw;
      if (/^https?:\/\//i.test(raw)) {
        try {
          path = new URL(raw).pathname;
        } catch {
          return;
        }
      }
      const key = normalizeChannelKey(path);
      if (key) keys.add(key);
    };

    add(document.querySelector('link[rel="canonical"]')?.getAttribute("href"));
    if (location.pathname === LOADED_PATH) {
      add(document.querySelector('meta[property="og:url"]')?.getAttribute("content"));
      // itemprop="identifier" is the VIDEO id on a watch page, so only take a
      // value that actually looks like a channel id.
      for (const m of document.querySelectorAll('meta[itemprop="channelId"], meta[itemprop="identifier"]')) {
        const v = m.getAttribute("content") || "";
        if (/^UC[\w-]{22}$/.test(v)) keys.add(v);
      }
    }
    // The channel header itself carries the other format (a /channel/UC… page
    // shows the @handle and vice versa) — scoped to the header so featured
    // channels elsewhere on the page can't leak in.
    for (const header of document.querySelectorAll(CHANNEL_HEADER_SEL)) {
      for (const a of header.querySelectorAll('a[href^="/@"], a[href^="/channel/UC"]')) {
        const key = normalizeChannelKey(a.getAttribute("href") || "");
        if (key) keys.add(key);
      }
    }
    // The other identity of the channel the address names, from the page's
    // own data: after an in-app hop the document gives the @handle alone.
    const pathKey = normalizeChannelKey(location.pathname);
    for (const key of pathKey ? [pathKey, ...keys] : keys) {
      const other = pairedIdentity(key);
      if (other) keys.add(other);
    }
    return keys;
  }

  // Info about whatever video/channel(s) the user is currently looking at —
  // used both by the popup's quick-block buttons and by the direct-navigation
  // safety-net redirect below. A video can have multiple channels attached via
  // YouTube's channel-collaboration feature, so this always returns an array.
  // `withAliases` is for the block CHECK only (see checkCurrentPageAndRedirect):
  // it adds the page's other identity formats so a block matches however the
  // user navigated here. The popup must NOT pass it — it renders one button per
  // returned channel, and the aliases are the same channel twice.
  function getCurrentPageTarget(withAliases) {
    const pathKey = normalizeChannelKey(location.pathname);
    const legacyChannelPage = LEGACY_CHANNEL_PATH_RE.test(location.pathname);
    if (pathKey || legacyChannelPage) {
      const name = document.title.replace(/ - YouTube$/, "").trim();
      const keys = new Map();
      if (pathKey) keys.set(pathKey, name);
      // The URL carries only ONE of the two identities a channel has, and the
      // blocklist may be keyed by the other (a @handle-keyed entry vs. a
      // /channel/UC… URL, or a legacy /c/… // /user/… URL that names neither).
      // The page's own canonical metadata resolves the rest, so a block sticks
      // whichever form the user arrives by.
      if (withAliases || !pathKey) {
        for (const key of pageIdentityKeys()) if (!keys.has(key)) keys.set(key, name);
      }
      return {
        videoId: null,
        videoTitle: "",
        channels: Array.from(keys, ([key, n]) => ({ key, name: n }))
      };
    }

    let videoId = null;
    let videoTitle = "";
    const vm =
      (location.pathname + location.search).match(VIDEO_ID_FROM_QUERY_RE) ||
      location.pathname.match(VIDEO_ID_FROM_SHORTS_RE) ||
      location.pathname.match(VIDEO_ID_FROM_PATH_RE);
    if (vm) {
      videoId = vm[1];
      videoTitle = document.title.replace(/ - YouTube$/, "").trim();
      // m.youtube.com leaves the tab title at a bare "YouTube" for a while.
      // Its title is either the older slim heading or, since Oct 2026, the
      // view model's.
      if (!videoTitle || videoTitle === "YouTube") {
        const h = document.querySelector(
          "ytd-watch-metadata h1, h2.slim-video-information-title, yt-video-metadata-view-model h2"
        );
        videoTitle = h ? h.textContent.trim() : "";
      }
    }

    const scope = findScopeForCurrentPage();
    // Whose video it is comes from the owner byline, which lists the uploader
    // and every collaborator, and nothing else. The rest of the scope is not
    // theirs to read: a watch page's ytd-watch-metadata also holds the
    // description, which links every channel it mentions ("thanks to
    // @sponsor", a creator's other channels). Read whole, it bounced a video
    // by someone never blocked as soon as its description, or its "...more",
    // showed a blocked channel (measured live, 2 Dec 2026), and the popup
    // offered the description's channels as rows of their own.
    //
    // For the block CHECK, the uploader's own creator card is added: it links
    // the uploader's /channel/UC… form where the byline links the @handle, so
    // an entry keyed by the other identity still matches. The popup leaves it
    // out, or it would offer to block the same channel twice.
    //
    // A collaboration's byline links nobody (an avatar stack and "A and B"):
    // its channels come from the video's owner renderer, which page-hook.js
    // reads (hookOwners). A playlist page's header is read the same way: its
    // owner's line, not its description. Only a page with neither a byline
    // that names a channel nor those (another page type, or one not rendered
    // yet) is read whole, as before.
    const owners = videoId ? hookOwners.get(videoId) : null;
    let collectFrom = [scope];
    if (scope && scope.querySelector) {
      const owner = scope.querySelector(location.pathname === "/playlist" ? PLAYLIST_OWNER_SEL : OWNER_BYLINE_SEL);
      const byline = !!(owner && owner.querySelector(CHANNEL_LINK_SEL));
      if (byline || owners) {
        collectFrom = byline ? [owner] : [];
        if (withAliases) collectFrom.push(...scope.querySelectorAll(CREATOR_CARD_SEL));
      }
    }
    const found = scope ? collectChannelsIn(collectFrom) : new Map();
    if (owners && !withAliases) {
      // One row per channel, named as YouTube names it.
      return { videoId, videoTitle, channels: owners.map((o) => ({ key: o.handle || o.ucid, name: o.name || found.get(o.handle) || "" })) };
    }
    for (const o of owners || []) {
      for (const key of [o.handle, o.ucid]) if (key && !found.has(key)) found.set(key, o.name);
    }
    const channels = Array.from(found, ([key, name]) => ({ key, name }));

    return { videoId, videoTitle, channels };
  }

  // Safety net for direct/fresh navigation straight to a video or playlist
  // page: declarativeNetRequest (background.js) only knows exact blocked
  // video IDs and exact blocked channel *page* URLs — it has no way to know
  // "this video's uploader/collaborator is blocked" or "this playlist belongs
  // to a blocked channel", since neither URL shape carries that information.
  // This runs after the page has actually rendered its own metadata.
  // We are standing ON the offending page here, so `replace()` — not an
  // assignment to location.href — is what keeps it out of session history.
  // With a plain push, Back lands on the blocked page again, and (now that
  // this check re-runs on a timer) bounces forward, leaving Back apparently
  // broken. `bounced` stops a slow redirect from being fired repeatedly by
  // the heartbeat while the new page is still loading.
  let bounced = false;
  function bounce(why) {
    if (bounced) return;
    bounced = true;
    noteSent(why);
    window.location.replace(SAFE_LANDING_URL);
  }

  // The line Subscriptions shows after a bounce: what the user's own list
  // holds for the key that sent them, as figures and names. "" for a key the
  // list doesn't hold (unblocked since, or an address someone else wrote).
  const shortDate = (ms) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const clock = (sec) => {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const ss = String(sec % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  };
  function sentLine({ kind, id }) {
    if (kind === "v" || kind === "p") {
      const e = (kind === "v" ? !PLAYLIST_ID_RE.test(id) : PLAYLIST_ID_RE.test(id)) && blockIndex.videos.has(id) ? lastAppliedVideos[id] : null;
      if (!e) return "";
      const what = kind === "v" ? "video" : isMixId(id) ? "Mix" : "playlist";
      return `Blocked ${what}: ${e.title || id}`;
    }
    if (kind === "c") {
      const e = /^(UC[\w-]{22}|@[\w.\-%]+)$/.test(id) ? blockedEntryFor(id) : null;
      if (!e) return "";
      const name = e.name || handleText(e.handle || (id.charAt(0) === "@" ? id : "")) || id;
      if (e.mode === CHANNEL_MODE.EXCEPT_WHITELIST) {
        return e.blockOlderThanDays > 0 ? `${name}: videos over ${e.blockOlderThanDays} days` : `Video-only block: ${name}`;
      }
      return `Blocked channel: ${name}` + (e.until > 0 ? ` · until ${shortDate(e.until)}` : "");
    }
    if (kind === "k") {
      const own = ((keywordRec && keywordRec.list) || []).some((k) => String((k && k.p) || "").trim() === id);
      return own ? `Keyword: ${id}` : "";
    }
    if (kind === "l") {
      const d = Number(id);
      if (!Number.isInteger(d) || d <= 0) return "";
      if (filterRec.durMinSec > 0 && d < filterRec.durMinSec) return `Length: ${clock(d)} < ${clock(filterRec.durMinSec)}`;
      if (filterRec.durMaxSec > 0 && d > filterRec.durMaxSec) return `Length: ${clock(d)} > ${clock(filterRec.durMaxSec)}`;
    }
    return "";
  }
  const SENT_LINE_MS = 5000;
  let sentShown = false;
  function showSentLine() {
    if (!sentHere || sentShown || !blocklistLoaded || !settingsLoaded) return;
    if (!document.body) {
      document.addEventListener("DOMContentLoaded", showSentLine, { once: true });
      return;
    }
    sentShown = true;
    const text = sentLine(sentHere);
    if (text) showToast(text, null, SENT_LINE_MS);
  }

  /**
   * I71 for xrnrule: put every channel key of the video (or channel page) on
   * `documentElement` so another extension on the same page can read it without
   * messaging. Cleared when this page names none. Keys are as xrntube already
   * keys them (@handle lowercased, or UC…).
   */
  function markPageChannels(channels) {
    const root = document.documentElement;
    if (!root) return;
    const keys = [];
    const seen = new Set();
    for (const c of channels || []) {
      const key = typeof c === "string" ? c : c && c.key;
      if (!key || typeof key !== "string" || key.length > 64 || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
      if (keys.length >= 8) break;
    }
    if (keys.length) root.setAttribute("data-xrntube-channels", keys.join(" "));
    else root.removeAttribute("data-xrntube-channels");
  }

  function checkCurrentPageAndRedirect() {
    // Home and Shorts as destinations — gone entirely when their toggle is on,
    // regardless of the blocklist; sent straight to Subscriptions.
    const path = location.pathname;
    if (settings.redirectHomepage && path === "/") {
      bounce();
      return;
    }
    if (settings.shortsPlayer && (path === "/shorts" || path.startsWith("/shorts/"))) {
      bounce();
      return;
    }

    if (!blocklistLoaded) return;
    // A playlist blocked by its id, on its own page. (A video playing in it
    // is judged as itself: the list only names where it was started from.)
    if (path === "/playlist" && blockIndex.playlists.has(pageListId())) {
      bounce({ kind: "p", id: pageListId() });
      return;
    }
    const target = getCurrentPageTarget(true);
    // Mark for xrnrule (and clear when this page has no channel of its own).
    markPageChannels(target.channels);
    if (target.channels.some((c) => isAllowlisted(c.key))) return; // allow-list wins
    const ageDays = blockIndex.anyAgeRule && target.videoId ? currentPageAgeDays(target.videoId) : null;
    let why = null;
    if (target.videoId && blockIndex.videos.has(target.videoId)) why = { kind: "v", id: target.videoId };
    else why = filterWhy(target);
    if (!why) {
      const c = target.channels.find((c) => channelBlocks(blockedEntryFor(c.key), target.videoId, ageDays));
      if (c) why = { kind: "c", id: c.key };
    }
    if (why) {
      dbg("bouncing off blocked page:", location.pathname, target.channels.map((c) => c.key).join(","));
      bounce(why);
      return;
    }
    // A player with no readable channel byline — /embed/<id> is the case that
    // matters, since nothing on that page names the uploader. Ask the
    // background to resolve it (cached, one request per unseen video) rather
    // than letting a blocked channel through on a URL shape we can't parse.
    if (target.videoId && !target.channels.length && blockIndex.channels.size) {
      resolveChannelForVideo(target.videoId);
    }
  }

  // One in-flight/settled request per video id — checkCurrentPageAndRedirect()
  // re-runs on a timer, and this must not re-fetch on every tick.
  const videoChannelAsked = new Map(); // videoId -> channel key | null
  function resolveChannelForVideo(videoId) {
    if (videoChannelAsked.has(videoId)) return;
    videoChannelAsked.set(videoId, null);
    sendToBackground({ type: MSG.RESOLVE_VIDEO_CHANNEL, videoId }, (res) => {
      if (!res || !res.channelKey) return;
      videoChannelAsked.set(videoId, res.channelKey);
      // The page may have moved on while we were waiting.
      const still =
        (location.pathname + location.search).match(VIDEO_ID_FROM_QUERY_RE) ||
        location.pathname.match(VIDEO_ID_FROM_SHORTS_RE) ||
        location.pathname.match(VIDEO_ID_FROM_PATH_RE);
      if (!still || still[1] !== videoId) return;
      markPageChannels([{ key: res.channelKey }]);
      if (channelBlocks(blockedEntryFor(res.channelKey), videoId, null)) {
        dbg("bouncing off blocked page (channel resolved via oEmbed):", res.channelKey);
        bounce({ kind: "c", id: res.channelKey });
      }
    });
  }

  // A small transient banner, used by the right-click block to confirm what it
  // did — the tile you blocked is often not the one you right-clicked, and may
  // be off-screen entirely. Inline styles and a unique tag name so no YouTube
  // stylesheet (or ours) can affect it, and so it can't match any of our own
  // scrub selectors.
  //
  // `action` ({ label, run }) adds one button — the ⋮ menu's Undo. The
  // banner itself stays click-through; only the button takes the pointer.
  let toastEl = null;
  let toastTimer = 0;
  function showToast(text, action, ms) {
    if (!text || !document.body) return;
    if (!toastEl) {
      toastEl = document.createElement("bt-toast");
      toastEl.style.cssText = [
        "position:fixed",
        "left:50%",
        "bottom:28px",
        "transform:translateX(-50%)",
        "z-index:2147483647",
        "max-width:min(90vw,420px)",
        "padding:10px 16px",
        "border-radius:10px",
        "background:rgba(20,20,20,0.94)",
        "color:#fff",
        "font:500 13px/1.4 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif",
        "box-shadow:0 4px 18px rgba(0,0,0,0.35)",
        "pointer-events:none",
        "opacity:0",
        "transition:opacity .15s ease"
      ].join(";");
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = text;
    if (action) {
      const b = document.createElement("button");
      b.textContent = action.label;
      b.style.cssText =
        "margin-left:14px;padding:0;border:0;background:none;color:#8ab4ff;font:inherit;" +
        "font-weight:700;text-decoration:underline;cursor:pointer;pointer-events:auto";
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        b.disabled = true;
        action.run();
      });
      toastEl.appendChild(b);
    }
    // re-append so it stays on top of anything YouTube added since
    document.body.appendChild(toastEl);
    requestAnimationFrame(() => {
      if (toastEl) toastEl.style.opacity = "1";
    });
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (!toastEl) return;
      toastEl.style.opacity = "0";
      setTimeout(() => {
        if (toastEl && toastEl.parentNode) toastEl.remove();
        toastEl = null;
      }, 250);
    }, ms || (action ? 7000 : 2600));
  }

  // Best-effort age of the video on the current watch page, for the age-rule
  // nav guard. Tries YouTube's relative text first, then an English absolute
  // date ("Jan 5, 2024" / "Premiered Jan 5, 2024"). null if neither is found —
  // callers treat that as "recent" (fail open), same as feed tiles.
  // How old is the video on THIS page? Only consulted for a channel with an
  // "block videos older than N days" rule, and a wrong answer here is a false
  // bounce off a video the user is entitled to watch.
  //
  // Read the machine-readable date first. `<meta itemprop="datePublished">` is
  // exact, ISO-8601 and locale-proof — the visible line says "16 Sept 2026" in
  // en-GB and something else again in every other UI language, and the absolute
  // -date fallback below only ever understood the US "Sep 16, 2026" spelling.
  //
  // But only while it is about the video on screen. That block
  // (#watch7-content, a schema.org VideoObject) is written once per document
  // load, and an in-app hop to the next video leaves it as it was: measured
  // live, after a click from a Nov 2025 upload to a Jan 2026 one it still said
  // Nov 2025. Read regardless, every video after the first in a tab took the
  // first one's age: an age-ruled channel's new upload bounced after an old
  // video, and its old ones played after a new one. The block names its video
  // in `itemprop="identifier"`, so the date counts only when that is
  // `videoId`; otherwise the visible line below, which YouTube does redraw.
  //
  // **Never scan `document.body`.** That was the old fallback whenever the
  // watch metadata had not mounted yet, and `document.body.textContent`
  // *includes the contents of `<script>` tags*: on a watch page that is ~807KB
  // of YouTube's inline JSON against ~36KB of real text. Something in that JSON
  // always matches "<number> <unit> ago", so the page's age came back as
  // **5.1e26 days** — greater than any threshold, so an age-ruled channel
  // blocked *every* video including one published 18 hours ago. Confirmed live.
  // An unknown age must read as unknown (null → channelBlocks does not block);
  // the 2s heartbeat re-checks once the real metadata mounts.
  const AGE_SCOPE_SELECTORS = [
    "ytd-watch-info-text", // the "N views • <date>" line itself
    "#info-container",
    "ytd-watch-metadata",
    "#above-the-fold",
    ".slim-video-information-subtitle", // m.youtube.com: "1.9M views · 3 weeks ago"
    "yt-video-subtitle-view-model" // …and its view-model successor: "@chan 44K likes 2M views 1mo ago"
  ];
  function currentPageAgeDays(videoId) {
    const meta = document.querySelector(
      'meta[itemprop="datePublished"], meta[itemprop="uploadDate"]'
    );
    const own = meta && (meta.closest("[itemscope]") || document).querySelector('meta[itemprop="identifier"]');
    if (meta && meta.content && own && own.content === videoId) {
      const t = Date.parse(meta.content);
      if (!Number.isNaN(t)) {
        const days = (Date.now() - t) / 86400000;
        if (plausibleAgeDays(days)) return days;
      }
    }
    for (const sel of AGE_SCOPE_SELECTORS) {
      const el = document.querySelector(sel);
      const text = el ? el.textContent || "" : "";
      if (!text.trim()) continue;
      const rel = parseAgeDays(text);
      if (plausibleAgeDays(rel)) return rel;
      const abs = text.match(/([A-Z][a-z]{2,8}\s+\d{1,2},\s+\d{4})/);
      if (abs) {
        const t = Date.parse(abs[1]);
        if (!Number.isNaN(t)) {
          const days = (Date.now() - t) / 86400000;
          if (plausibleAgeDays(days)) return days;
        }
      }
    }
    return null;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === MSG.BLOCKLIST_UPDATED) {
      applyBlocklist(msg.channels, msg.videos, msg.allowlist);
      // a newly-blocked id might match tiles already marked "checked"
      rejudge();
      scrubOwnChannelPage(document.documentElement);
      // Blocking a channel while you're sitting on its video should take you
      // off that page, not just scrub the tiles around it.
      checkCurrentPageAndRedirect();
    } else if (msg.type === MSG.LISTS_UPDATED) {
      applyKeywords(msg.keywords);
      // The whole index anew: patching just the allow-list half would be a
      // second copy of the state shared/block-logic.js exists to keep once.
      applyBlocklist(lastAppliedChannels, lastAppliedVideos, msg.allowlist);
      rejudge();
    } else if (msg.type === MSG.GET_PAGE_TARGET) {
      sendResponse(getCurrentPageTarget());
    } else if (msg.type === MSG.GET_PAGE_HEALTH) {
      sendResponse(pageHealth());
    } else if (msg.type === MSG.SHOW_TOAST) {
      showToast(msg.text);
    }
    return true;
  });

  // ---------- bounce out of blocked videos/channels reached via in-app (SPA) nav ----------
  // declarativeNetRequest (background.js) handles fresh/typed/external navigation.
  // YouTube's own client-side routing doesn't trigger a new network request, so we
  // intercept its "yt-navigate-start" event and bail out before the blocked page renders.
  // NOTE on history: these fire BEFORE the blocked page becomes the current
  // entry, so the current entry is still the innocent page the user is leaving.
  // They therefore use a normal (pushing) assignment — `location.replace()`
  // here would erase that referring page from history instead of the blocked
  // one, and Back would skip past where the user actually came from. The
  // blocked URL never enters history at all, which is the point.
  // checkCurrentPageAndRedirect()'s bounce() is the opposite case and must
  // replace; see the comment there.
  window.addEventListener("yt-navigate-start", (e) => {
    const endpoint = e.detail?.endpoint;
    const webUrl = endpoint?.commandMetadata?.webCommandMetadata?.url || "";
    startPageView(); // the counts and the continuation block belong to the page being left

    // Shorts — bail before the player even mounts (toggle-gated).
    if (settings.shortsPlayer && (endpoint?.reelWatchEndpoint || webUrl.startsWith("/shorts"))) {
      window.location.href = SAFE_LANDING_URL;
      return;
    }

    // Anything still routing to the home feed — send it to Subscriptions
    // before the home feed loads. With logoToSubscriptions on, the logo itself
    // no longer gets here (page-hook.js rewrote its endpoint); this is the
    // fallback for when that rewrite missed. "FEwhat_to_watch" is the
    // home-feed browseId; webUrl is "/" for the logo.
    if (
      (settings.redirectHomepage || settings.logoToSubscriptions) &&
      (webUrl === "/" || endpoint?.browseEndpoint?.browseId === "FEwhat_to_watch")
    ) {
      window.location.href = SAFE_LANDING_URL;
      return;
    }

    const videoId = endpoint?.watchEndpoint?.videoId;
    const browseId = endpoint?.browseEndpoint?.browseId;
    const canonicalUrl = endpoint?.browseEndpoint?.canonicalBaseUrl;
    const handleKey = canonicalUrl && canonicalUrl.startsWith("/") ? canonicalUrl.slice(1) : null;

    // Navigating straight to a channel's own page (no video involved) — an
    // EXCEPT_WHITELIST channel deliberately allows this, so channelBlocks()
    // is passed `null` for "no video", not `videoId`.
    let why = null;
    if (videoId && blockIndex.videos.has(videoId)) why = { kind: "v", id: videoId };
    // A playlist's page is browse id VL<its id>.
    else if (browseId && browseId.startsWith("VL") && blockIndex.playlists.has(browseId.slice(2))) why = { kind: "p", id: browseId.slice(2) };
    else if (browseId && channelBlocks(blockedEntryFor(browseId), null)) why = { kind: "c", id: browseId };
    else if (handleKey && channelBlocks(blockedEntryFor(handleKey), null)) why = { kind: "c", id: handleKey };

    if (why) {
      noteSent(why);
      window.location.href = SAFE_LANDING_URL;
    }
  });

  // Belt-and-suspenders: once a soft-navigation actually finishes rendering,
  // re-check its metadata (catches collaborator channels and playlist owners
  // that only become visible in the DOM after render, which yt-navigate-start
  // above can't see ahead of time) and re-scrub Shorts/guide/related, since a
  // whole new page's worth of content just mounted.
  window.addEventListener("yt-navigate-finish", () => {
    // A soft navigation is a new page view: whatever we bounced off before is
    // no longer what's on screen. (Its tallies started at yt-navigate-start.)
    bounced = false;
    pageViewRendered();
    runExtras(); // the scrub batch + checkCurrentPageAndRedirect()
    wakeHeartbeat();
  });

  // m.youtube.com announces its navigations as state-navigatestart /
  // state-navigateend and never fires yt-navigate-*. Without these a phone
  // kept one page's tally — and its exhaustion brake, under which the hook
  // cuts every continuation — for every page after it, until a reload.
  window.addEventListener("state-navigatestart", startPageView);
  window.addEventListener("state-navigateend", () => {
    pageViewRendered();
    scheduleExtrasScrub();
    wakeHeartbeat();
  });

  // Back/Forward. A page restored from the back/forward cache does NOT re-run
  // this script and fires no yt-navigate-* event, so without these a blocked
  // page reached via Back would simply sit there. `bounced` is cleared first:
  // this is a different page view than the one we already bounced out of.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) {
      bounced = false;
      checkCurrentPageAndRedirect();
      wakeHeartbeat();
    }
  });
  window.addEventListener("popstate", () => {
    bounced = false;
    startPageView();
    pageViewRendered();
    scheduleExtrasScrub();
    wakeHeartbeat();
    checkCurrentPageAndRedirect();
  });

  // ---------- debug surface (only when DEBUG) ----------
  if (DEBUG) {
    console.debug(
      "%c[xrntube] debug mode on%c — every removal is logged below with its reason. " +
        "For __xrnTube.state() / __xrnTube.why('<selector>'), switch the console's " +
        "JavaScript context (top-left dropdown) to “xrntube”.",
      "color:#c00;font-weight:bold",
      "color:inherit;font-weight:normal"
    );
    window.__xrnTube = {
      state: () => ({
        channels: blockIndex.channels.size,
        byHandle: blockIndex.byHandle.size,
        byUcid: blockIndex.byUcid.size,
        videos: blockIndex.videos.size,
        keywords: filterRec.matchers.length,
        durMinSec: filterRec.durMinSec,
        durMaxSec: filterRec.durMaxSec,
        anyAgeRule: blockIndex.anyAgeRule,
        // The runaway-feed state, so a test (and a bug report) can tell WHICH
        // brake stopped a feed: `suppressedOnPage` drives the geometry curb,
        // `emptyRounds`/`feedExhausted` the round counter, `blockedOnPage`
        // the "nothing more to load" line.
        suppressedOnPage,
        blockedOnPage,
        hiddenOnPage,
        hiddenKinds: [...hiddenKinds],
        emptyRounds,
        feedExhausted,
        settings,
        blocklistLoaded
      }),
      // Explain a tile: pass an element or a CSS selector (first match).
      why: (elOrSel) => {
        const el = typeof elOrSel === "string" ? document.querySelector(elOrSel) : elOrSel;
        if (!el) return "no element";
        const info = extractInfo(el);
        if (!info) return "not a tile (no video id / channel link)";
        const channels = [...info.channels.keys()].map((k) => ({
          key: k,
          blockedEntry: !!blockedEntryFor(k),
          via: blockIndex.channels.has(k) ? "key" : blockIndex.byHandle.has(k.toLowerCase()) ? "@handle" : blockIndex.byUcid.has(k) ? "ucid" : "—"
        }));
        return {
          videoId: info.videoId,
          title: info.videoTitle,
          durationSec: info.durationSec,
          ageDays: info.ageDays,
          channels,
          verdict: blockReason(info) || "NOT blocked"
        };
      },
      // Toggle persistent debug (survives reload) without the URL param.
      enable: () => localStorage.setItem("bt_debug", "1"),
      disable: () => localStorage.removeItem("bt_debug")
    };
  }
})();
