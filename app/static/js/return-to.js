/* return-to.js — keep a Studio deep link alive across sign-in.
 *
 * A link like /studio/?query=…&chart=… (a shared query, the landing page's
 * "Open in Studio", a dataset page's "Run this") or /studio/?connect=bucket
 * lands on Studio, which bounces a signed-out visitor to /login.html — and
 * every sign-in path (login.js, studio/migrate after SSO) ends by sending
 * them to a bare /studio/. Without this the query they came for is gone.
 *
 * Loaded in Studio's <head>, it records the address on arrival when it
 * carries one of the deep-link parameters. The sign-in pages ask consume()
 * where to go; app.js calls clear() once a session is confirmed, so a link
 * opened while already signed in can't resurface at some later sign-in.
 *
 * localStorage rather than sessionStorage: an emailed sign-in link opens a
 * new tab, which would start with an empty sessionStorage. The TTL keeps an
 * abandoned sign-in from redirecting someone next week.
 */
(function () {
  "use strict";
  var KEY = "opteryx_return_to";
  var TTL_MS = 30 * 60 * 1000;
  var DEEP_LINK_PARAMS = ["q", "query", "chart", "connect"];

  // Only ever a same-origin Studio path. The value comes from our own
  // location, but consume() feeds window.location, so it is checked again
  // on the way out rather than trusted.
  function isSafe(path) {
    return (
      typeof path === "string" &&
      path.indexOf("/studio/") === 0 &&
      path.indexOf("//") === -1 &&
      path.indexOf("\\") === -1
    );
  }

  function remember(path) {
    if (!isSafe(path)) return;
    try {
      localStorage.setItem(KEY, JSON.stringify({ path: path, at: Date.now() }));
    } catch (e) {
      /* private mode: the visitor just lands on /studio/ as before */
    }
  }

  function clear() {
    try {
      localStorage.removeItem(KEY);
    } catch (e) {
      /* ignore */
    }
  }

  function consume() {
    var path = null;
    try {
      var raw = JSON.parse(localStorage.getItem(KEY) || "null");
      if (raw && Date.now() - raw.at < TTL_MS && isSafe(raw.path)) path = raw.path;
    } catch (e) {
      /* ignore */
    }
    clear();
    return path;
  }

  /* ── The Studio view a management page closes back to ──────────────────
   *
   * Settings, Billing, Permissions, Service accounts, Tasks
   * and triggers and Manage dataset are full page loads, so leaving Studio
   * for one of them unloads it. Studio saves where it was on the way out
   * (saveStudioView, from its pagehide); every one of those pages' ✕ calls
   * closeToStudio, which goes back to that address and flags the snapshot
   * for Studio to restore (takeStudioView) once it has rebuilt itself.
   *
   * Only Studio writes the snapshot, so hopping between management pages
   * (Settings → Billing → ✕) still lands on the Studio view you started
   * from. sessionStorage, not localStorage, and on purpose: it is per tab, so
   * a page opened in a new tab or from a bookmark has nothing stored and
   * closes to a bare /studio/ — never to whatever another tab was doing.
   * A separate key from the sign-in one above: the two must not mix. */
  var VIEW_KEY = "opteryx_studio_view";
  var VIEW_TTL_MS = 24 * 60 * 60 * 1000;
  // Carried from the management page's own address into the one it closes
  // to, as every page's ✕ did before this helper existed.
  var CARRIED_FLAGS = ["dev", "debug"];

  function readView() {
    try {
      var raw = JSON.parse(sessionStorage.getItem(VIEW_KEY) || "null");
      if (raw && Date.now() - raw.at < VIEW_TTL_MS && isSafe(raw.path)) return raw;
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  function writeView(view) {
    try {
      sessionStorage.setItem(VIEW_KEY, JSON.stringify(view));
    } catch (e) {
      /* storage full or unavailable: ✕ just closes to /studio/ */
    }
  }

  function saveStudioView(path, state) {
    if (!isSafe(path)) return;
    writeView({ path: path, state: state || null, at: Date.now(), restore: false });
  }

  // Studio asks once on load. Hands back the saved state only when a ✕ sent
  // us here; a plain reload, or arriving any other way, gets null and the
  // snapshot is left for the next pagehide to replace.
  function takeStudioView() {
    var view = readView();
    if (!view || !view.restore) return null;
    view.restore = false;
    writeView(view);
    return view.state || null;
  }

  // Where ✕ goes: the saved Studio address, or /studio/, with ?dev/?debug
  // from the current page laid over it.
  function studioReturnUrl(currentSearch) {
    var view = readView();
    var path = view ? view.path : "/studio/";
    var hashAt = path.indexOf("#");
    var hash = hashAt === -1 ? "" : path.slice(hashAt);
    var noHash = hashAt === -1 ? path : path.slice(0, hashAt);
    var queryAt = noHash.indexOf("?");
    var pathname = queryAt === -1 ? noHash : noHash.slice(0, queryAt);
    var params = new URLSearchParams(queryAt === -1 ? "" : noHash.slice(queryAt + 1));
    var here = new URLSearchParams(currentSearch || "");
    CARRIED_FLAGS.forEach(function (flag) {
      var value = here.get(flag);
      if (value) params.set(flag, value);
    });
    var qs = params.toString();
    var url = pathname + (qs ? "?" + qs : "") + hash;
    return isSafe(url) ? url : "/studio/";
  }

  // The one close handler every management page uses. Inside a Studio panel
  // (an iframe) it asks the parent to shut the panel, the "close-panel"
  // message sql_ide.js already listens for; the Studio around it never left.
  function closeToStudio() {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "close-panel" }, window.location.origin);
        return;
      }
    } catch (e) {
      /* cross-origin parent: fall through to a navigation */
    }
    var view = readView();
    if (view) {
      view.restore = true;
      writeView(view);
    }
    window.location.href = studioReturnUrl(window.location.search);
  }

  // Wires a page's ✕. Safe to call before the button exists only if the
  // script runs after it; every caller does.
  function bindClose(id) {
    var btn = document.getElementById(id);
    if (!btn) return;
    btn.addEventListener("click", function (ev) {
      ev.preventDefault();
      closeToStudio();
    });
  }

  window.OpteryxReturnTo = {
    remember: remember,
    consume: consume,
    clear: clear,
    saveStudioView: saveStudioView,
    takeStudioView: takeStudioView,
    studioReturnUrl: studioReturnUrl,
    closeToStudio: closeToStudio,
    bindClose: bindClose,
  };

  try {
    if (window.location.pathname.indexOf("/studio/") === 0) {
      var params = new URLSearchParams(window.location.search);
      var hasDeepLink = DEEP_LINK_PARAMS.some(function (p) {
        return params.has(p);
      });
      if (hasDeepLink)
        remember(window.location.pathname + window.location.search);
    }
  } catch (e) {
    /* ignore */
  }
})();
