/**
 * Notifications — the bell in the status bar.
 *
 * Design: NOTIFICATIONS-DESIGN.md. The feed used to live at
 * `clients/{client_id}/notifications` in authenticate.opteryx; it has since
 * moved to control.opteryx's `/v1/notifications` (see that service's own
 * `app/notifications.py` for why) — every notification is addressed to
 * exactly one account, so there is no audience to resolve and nothing here
 * filters by identity, the token decides whose feed arrives.
 *
 * Read state is SERVER-side, deliberately. This module used to keep it in
 * localStorage, which is per-browser: a notification you dealt with on your
 * desktop came back on your laptop, which is how a bell becomes something
 * people ignore.
 *
 * Builds its OWN adapter, on the same footing as every other feature module
 * (workflows.js's `api()`, access-list.js, …) rather than waiting on an
 * external hand-off: by the time this page is interactive, app.js's own `/me`
 * check has already bounced an unauthenticated caller to /login.html, so
 * there is no earlier moment to race the token against.
 */
(function () {
  "use strict";

  var isDebug =
    new URLSearchParams(window.location.search).get("debug") === "1";

  // config.js is injected at deploy time and does not exist in the tree, so
  // every page carries the same fallback — the same pattern workflows.js and
  // every other feature module use, each re-deriving its own keys rather than
  // trusting a deployed config to carry every one.
  var DEFAULT_OPTERYX_CONFIG = {
    CONTROL_BASE_URL: "https://control.opteryx.app",
  };
  var OPTERYX_CONFIG =
    window.OPTERYX_CONFIG && typeof window.OPTERYX_CONFIG === "object"
      ? window.OPTERYX_CONFIG
      : DEFAULT_OPTERYX_CONFIG;

  function api() {
    return new APIAdapter("control", {
      // Per-key fallback, not per-object: `window.OPTERYX_CONFIG` REPLACES
      // the default wholesale when /config.js injects one (see app.js's own
      // note on this), and a deployed config that predates this module's
      // CONTROL_BASE_URL key would otherwise leave `baseURL` undefined and
      // the adapter guessing at APIAdapter's own placeholder host.
      baseURL:
        OPTERYX_CONFIG.CONTROL_BASE_URL ||
        DEFAULT_OPTERYX_CONFIG.CONTROL_BASE_URL,
      debug: isDebug,
      unauthorizedHandler: function () {
        window.location.href = "/login.html";
      },
    });
  }

  var els = {};
  var items = [];
  var unread = 0;
  var loaded = false;

  // Slow poll, plus a catch-up on refocus — the pattern system-status.js next
  // door already uses, down to not polling a hidden tab. A bell does not need
  // a realtime channel, and a realtime channel would need the Firebase SDK
  // and an auth surface to go with it.
  var POLL_MS = 120000;
  var STALE_MS = 60000;
  var pollTimer = null;
  var lastFetchedAt = 0;

  function $(id) {
    return document.getElementById(id);
  }

  /* ---- rendering ------------------------------------------------------ */

  function render() {
    els.host.classList.toggle("notif-host--unread", unread > 0);
    els.btn.setAttribute(
      "aria-label",
      unread ? "Notifications (" + unread + " unread)" : "Notifications",
    );
    els.btn.title = els.btn.getAttribute("aria-label");
    if (els.count) {
      // Two glyphs max, so the chip stays a chip; the panel has the tally.
      els.count.textContent = unread > 9 ? "9+" : String(unread);
      els.count.hidden = unread === 0;
    }
    if (els.markAll) els.markAll.disabled = unread === 0;

    els.list.textContent = "";

    if (!items.length) {
      var empty = document.createElement("div");
      empty.className = "notif-empty";
      empty.textContent = loaded ? "Nothing new." : "Loading…";
      els.list.appendChild(empty);
      return;
    }

    items.forEach(function (n) {
      els.list.appendChild(row(n));
    });
  }

  // Same two glyphs, at the same 13px, as sql_ide.js's copy affordances —
  // the bell is the third surface to offer "copy this text" and should not
  // invent a third icon for it.
  var COPY_ICON_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="8" y="8" width="12" height="12" rx="2" />' +
    '<path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />' +
    "</svg>";
  var COPIED_ICON_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M5 12l5 5l9-9" /></svg>';

  /* ---- markdown ------------------------------------------------------- */

  // The same limited subset documented at
  // /docs/core-concepts/markdown-in-descriptions and already implemented by
  // sql_ide.js's assistant answers and manage-dataset.html's description
  // preview — bold/italic/code/links/headings/lists/fenced code. Tables are
  // the one documented block this surface drops: a 380px panel cannot show
  // one, and a notification that needs a table needs a page instead.
  //
  // Ported rather than shared because notifications.js, like every other
  // feature module here, is loaded on pages that do not load sql_ide.js.
  // Everything is escaped BEFORE any markup is applied, so a notification
  // body — which arrives from a service, not from this page — can never
  // inject HTML.
  function mdEsc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      }[c];
    });
  }

  function mdInline(raw) {
    return mdEsc(raw)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*(?!\s)([^*]+?)\*/g, "$1<em>$2</em>")
      .replace(
        /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
        '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
      );
  }

  function mdTextBlocks(container, seg) {
    var lines = seg.split("\n");
    var para = [];
    var list = null;

    function flushPara() {
      if (!para.length) return;
      var p = document.createElement("p");
      p.innerHTML = mdInline(para.join(" "));
      container.appendChild(p);
      para = [];
    }
    function flushList() {
      if (!list) return;
      var el = document.createElement(list.ordered ? "ol" : "ul");
      el.className = "md-list";
      list.items.forEach(function (item) {
        var li = document.createElement("li");
        li.innerHTML = mdInline(item);
        el.appendChild(li);
      });
      container.appendChild(el);
      list = null;
    }

    lines.forEach(function (line) {
      var heading = line.match(/^\s{0,3}(#{1,4})\s+(.*)$/);
      var bullet = line.match(/^\s*[-*]\s+(.*)$/);
      var numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);

      if (/^\s*$/.test(line)) {
        flushPara();
        flushList();
      } else if (heading) {
        flushPara();
        flushList();
        var h = document.createElement("div");
        h.className = "md-heading";
        h.innerHTML = mdInline(heading[2]);
        container.appendChild(h);
      } else if (bullet || numbered) {
        flushPara();
        var ordered = !!numbered;
        if (!list || list.ordered !== ordered) {
          flushList();
          list = { ordered: ordered, items: [] };
        }
        list.items.push((bullet || numbered)[1]);
      } else {
        flushList();
        para.push(line.trim());
      }
    });
    flushPara();
    flushList();
  }

  function renderMarkdown(container, text) {
    container.textContent = "";
    var fence = /```([\w-]*)[ \t]*\n?([\s\S]*?)(?:```|$)/g;
    var last = 0;
    var m;
    while ((m = fence.exec(text)) !== null) {
      if (m.index > last) mdTextBlocks(container, text.slice(last, m.index));
      var pre = document.createElement("pre");
      pre.className = "md-code-block";
      pre.textContent = m[2].replace(/\n+$/, "");
      container.appendChild(pre);
      last = fence.lastIndex;
    }
    if (last < text.length) mdTextBlocks(container, text.slice(last));
  }

  /* ---- copy ----------------------------------------------------------- */

  // Hands back the RAW markdown the service sent, not the rendered text —
  // the same choice sql_ide.js's answer copy makes, and the one that lets
  // what you paste into a ticket keep its emphasis and its links.
  function copyText(n) {
    var parts = [];
    if (n.title) parts.push(n.title);
    if (n.body) parts.push(n.body);
    return parts.join("\n\n");
  }

  function writeClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      // Chained, not either/or: the async API also REJECTS where it exists
      // but is not permitted (an embedded/preview browser, a page that has
      // lost user activation), and the legacy path still succeeds there.
      return navigator.clipboard.writeText(text).catch(function () {
        return legacyCopy(text);
      });
    }
    return legacyCopy(text);
  }

  // Older Safari, a non-secure origin, and anywhere the async clipboard is
  // present but refused.
  function legacyCopy(text) {
    return new Promise(function (resolve, reject) {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try {
        ok = document.execCommand("copy");
      } catch (e) {
        ok = false;
      }
      document.body.removeChild(ta);
      ok ? resolve() : reject(new Error("copy failed"));
    });
  }

  function copyButton(n) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "notif-item__copy";
    btn.title = "Copy";
    btn.setAttribute("aria-label", "Copy notification text");
    btn.innerHTML = COPY_ICON_SVG;
    btn.addEventListener("click", function (e) {
      // The row underneath navigates; copying must not.
      e.stopPropagation();
      writeClipboard(copyText(n)).then(
        function () {
          btn.innerHTML = COPIED_ICON_SVG;
          btn.classList.add("notif-item__copy--done");
          btn.title = "Copied";
          setTimeout(function () {
            btn.innerHTML = COPY_ICON_SVG;
            btn.classList.remove("notif-item__copy--done");
            btn.title = "Copy";
          }, 1400);
        },
        function () {
          btn.title = "Copy failed";
        },
      );
    });
    return btn;
  }

  // A <div>, not a <button>: the row now CONTAINS a button (copy) and may
  // contain links from its own markdown, and neither is legal inside one.
  // It keeps the keyboard behaviour a button gave it by hand.
  function row(n) {
    var el = document.createElement("div");
    el.className = "notif-item" + (n.read_at ? " notif-item--read" : "");
    el.setAttribute("role", "menuitem");
    el.tabIndex = 0;

    var dot = document.createElement("span");
    dot.className = "notif-item__dot";
    el.appendChild(dot);

    var body = document.createElement("div");
    body.className = "notif-item__body";

    var title = document.createElement("div");
    title.className = "notif-item__title";
    title.textContent = n.title || "";
    body.appendChild(title);

    if (n.body) {
      var text = document.createElement("div");
      text.className = "notif-item__text";
      renderMarkdown(text, String(n.body));
      body.appendChild(text);
    }

    var when = relativeTime(n.created_at);
    if (when) {
      var time = document.createElement("div");
      time.className = "notif-item__time";
      time.textContent = when;
      body.appendChild(time);
    }

    el.appendChild(body);
    el.appendChild(copyButton(n));

    el.addEventListener("click", function (e) {
      e.stopPropagation();
      // A markdown link opens itself; the row must not also navigate.
      if (e.target && e.target.closest && e.target.closest("a")) return;
      activate(n);
    });
    el.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.target !== el) return;
      e.preventDefault();
      e.stopPropagation();
      activate(n);
    });
    return el;
  }

  // Server sends epoch ms; the bell wants "2 hours ago". Kept in step with
  // system-status.js's `ago()` so two neighbouring surfaces don't describe
  // time two different ways.
  function relativeTime(ms) {
    if (!ms) return "";
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return "just now";
    var m = Math.round(s / 60);
    if (m < 60) return m + (m === 1 ? " minute ago" : " minutes ago");
    var h = Math.round(m / 60);
    if (h < 24) return h + (h === 1 ? " hour ago" : " hours ago");
    var d = Math.round(h / 24);
    if (d === 1) return "yesterday";
    if (d < 30) return d + " days ago";
    return new Date(ms).toLocaleDateString();
  }

  /* ---- actions -------------------------------------------------------- */

  // Optimistic: the click already told us what the user believes, and a bell
  // that waits for a round-trip before clearing its own dot feels broken. A
  // failed write is corrected by the next poll.
  function activate(n) {
    if (!n.read_at) {
      n.read_at = Date.now();
      unread = Math.max(0, unread - 1);
      render();
      post("/v1/notifications/" + encodeURIComponent(n.id) + "/read");
    }
    navigate(n.target);
  }

  function markAllRead() {
    if (!unread) return;
    items.forEach(function (n) {
      if (!n.read_at) n.read_at = Date.now();
    });
    unread = 0;
    render();
    post("/v1/notifications/read-all");
  }

  // `target` is what makes a notification worth clicking rather than merely
  // reading: { url: "/studio/permissions.html", route: "permissions" }.
  //
  // `url` is a real page URL, extension and all, because that is what the
  // fallback assigns to location.href — an extension-less path 404s on
  // Hosting and on the local server alike. `route` is the shell's own name
  // for that page and is only used when render_route is present to swap panes
  // without a page load.
  //
  // Dev/debug flags are carried across, matching app.js's `settingsUrl`:
  // navigating out of ?dev=1 drops you out of the mocked session, which reads
  // as the bell logging you out.
  //
  // An absent or unusable target is not an error — an older client meeting a
  // newer notification kind should mark it read and stay put rather than
  // navigate somewhere wrong.
  function withFlags(url) {
    var params = new URLSearchParams();
    var here = new URLSearchParams(window.location.search);
    ["dev", "debug"].forEach(function (flag) {
      var v = here.get(flag);
      if (v) params.set(flag, v);
    });
    var qs = params.toString();
    return qs ? url + (url.indexOf("?") > -1 ? "&" : "?") + qs : url;
  }

  function navigate(target) {
    if (!target || !target.url) return;
    try {
      var route = target.route || "";
      if (route && typeof window.render_route === "function") {
        var old =
          window.__opteryxCurrentRoute ||
          (window.location.hash || "").replace(/^#/, "") ||
          "home";
        // The router takes the fragment path, without the .html the browser
        // needs — the same split app.js makes between render_route() and
        // settingsUrl().
        window.render_route(target.url.replace(/\.html$/, ""), old, route);
        window.location.hash = route;
      } else {
        window.location.href = withFlags(target.url);
      }
    } catch (e) {
      /* a bad target must not break the bell */
    }
  }

  function post(path) {
    return api()
      .post(path, {})
      .catch(function () {
        /* next poll reconciles */
      });
  }

  /* ---- data ----------------------------------------------------------- */

  function refresh() {
    return api()
      .get("/v1/notifications")
      .then(function (data) {
        if (!data) return;
        items = data.notifications || [];
        unread = typeof data.unread === "number" ? data.unread : 0;
        loaded = true;
        lastFetchedAt = Date.now();
        render();
      })
      .catch(function () {
        // An unreachable feed shows the bell it had, not an empty one and not
        // an error — the same "say nothing rather than say something false"
        // rule the status dot next door follows.
        lastFetchedAt = Date.now();
      });
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(refresh, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  function onVisibility() {
    if (document.hidden) {
      stopPolling();
    } else {
      if (Date.now() - lastFetchedAt > STALE_MS) refresh();
      startPolling();
    }
  }

  /* ---- anchoring ------------------------------------------------------ */

  // .status-bar clips its overflow, so the panel is position:fixed (see the
  // CSS) and has to be placed by hand — the same trick, for the same reason,
  // as the platform-status popover next door. It opens upward from the bell
  // and is clamped so it never runs off either edge.
  var PANEL_W = 380;

  function position() {
    if (!els.panel || els.panel.classList.contains("hidden")) return;
    var r = els.btn.getBoundingClientRect();
    els.panel.style.left =
      Math.min(Math.max(8, r.left - 4), window.innerWidth - PANEL_W - 8) + "px";
    els.panel.style.bottom = window.innerHeight - r.top + 10 + "px";
  }

  /* ---- init ----------------------------------------------------------- */

  function init() {
    els = {
      host: document.querySelector(".notif-host"),
      btn: $("notif-btn"),
      panel: $("notif-dropdown"),
      list: $("notif-list"),
      count: $("notif-count"),
      markAll: $("notif-mark-all"),
    };
    // Absent on pages without the footer — do nothing quietly.
    if (!els.host || !els.btn || !els.list) return;

    if (els.markAll) {
      els.markAll.addEventListener("click", function (e) {
        e.stopPropagation();
        markAllRead();
      });
    }

    // studio-app-shell.js owns open/close for every .menu and announces each
    // open; this only has to answer with a position, and take the chance to
    // refresh if what we are showing is cold.
    els.panel.addEventListener("opteryx:menu-open", function () {
      position();
      if (Date.now() - lastFetchedAt > STALE_MS) refresh();
    });
    window.addEventListener("resize", position);
    document.addEventListener("visibilitychange", onVisibility);

    render();

    // Self-starting: by the time this DOM exists, app.js's own `/me` check
    // has already run (an unauthenticated caller never reaches this page),
    // so there is no external "session is ready" signal left to wait for.
    refresh();
    startPolling();
  }

  // Exported for any caller still built against the old hand-off shape;
  // harmless and redundant now that `init` starts the feed itself, but a
  // no-op-safe alias costs nothing and saves a null-check elsewhere.
  window.OpteryxNotifications = { attach: refresh, refresh: refresh };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
