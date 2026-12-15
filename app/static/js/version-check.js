/* version-check.js — tell a long-open Studio tab that a newer build shipped.
 *
 * Studio tabs stay open for days. A deploy changes the files on the server,
 * but a page that's already loaded keeps running the old JS until it is
 * reloaded, so the user carries on in a build that no longer matches the
 * backend — and only finds out when something breaks.
 *
 * `scripts/version.py bump` writes the deploy stamp into /version.json as
 * well as into every page's window.__APP_VERSION. This polls that file about
 * once an hour (and when a tab comes back into view after more than an hour)
 * and, when the server's stamp differs from the one this page was loaded
 * with, offers a refresh. It never reloads by itself: the user may be in the
 * middle of writing a query.
 *
 * Load on every Studio entrypoint, after window.__APP_VERSION is declared.
 */
(function () {
    var CURRENT = window.__APP_VERSION;
    if (!CURRENT || typeof fetch !== "function") return;

    var INTERVAL_MS = 60 * 60 * 1000;
    var DISMISS_KEY = "opteryx_update_dismissed";
    var lastCheck = Date.now();
    var shownFor = null;

    function dismissedVersion() {
        try {
            return sessionStorage.getItem(DISMISS_KEY);
        } catch (e) {
            return null;
        }
    }

    function rememberDismissed(version) {
        try {
            sessionStorage.setItem(DISMISS_KEY, version);
        } catch (e) {
            /* storage blocked: the prompt just returns on the next check */
        }
    }

    function check() {
        lastCheck = Date.now();
        // Query-string bust on top of no-store: some proxies ignore the latter.
        fetch("/version.json?t=" + lastCheck, { cache: "no-store" })
            .then(function (response) {
                return response.ok ? response.json() : null;
            })
            .then(function (body) {
                var latest = body && body.version;
                if (!latest || latest === CURRENT) return;
                if (latest === shownFor || latest === dismissedVersion()) return;
                show(latest);
            })
            .catch(function () {
                /* offline or mid-deploy: try again next interval */
            });
    }

    function injectStyles() {
        if (document.getElementById("app-update-style")) return;
        var style = document.createElement("style");
        style.id = "app-update-style";
        style.textContent = [
            ":root{--app-update-bg:#fff;--app-update-fg:var(--text-deep,#1f2e61);--app-update-muted:var(--muted,#5f6b78);--app-update-border:#d9e2e8;--app-update-shadow:0 8px 24px rgba(15,23,42,.14);--app-update-btn-bg:var(--opteryx-navy,#1f2e61);--app-update-btn-fg:#fff;--app-update-hover:rgba(31,46,97,.06)}",
            "[data-theme='dark']{--app-update-bg:#131d2a;--app-update-fg:#e6edf7;--app-update-muted:#93a2b5;--app-update-border:#56708f;--app-update-shadow:0 8px 24px rgba(0,0,0,.45);--app-update-btn-bg:#b5c2dd;--app-update-btn-fg:#0e1620;--app-update-hover:rgba(255,255,255,.06)}",
            ".app-update{position:fixed;right:16px;bottom:52px;z-index:10000;display:flex;align-items:center;gap:12px;max-width:calc(100vw - 32px);box-sizing:border-box;padding:10px 10px 10px 14px;background:var(--app-update-bg);color:var(--app-update-fg);border:1px solid var(--app-update-border);border-radius:8px;box-shadow:var(--app-update-shadow);font:13px/1.4 var(--font-body,system-ui,sans-serif)}",
            ".app-update__text{flex:1 1 auto;min-width:0}",
            ".app-update__text strong{display:block;font-weight:600}",
            ".app-update__text span{color:var(--app-update-muted)}",
            ".app-update__refresh{flex:none;border:0;border-radius:6px;padding:6px 12px;background:var(--app-update-btn-bg);color:var(--app-update-btn-fg);font:inherit;font-weight:600;cursor:pointer}",
            ".app-update__refresh:hover{filter:brightness(1.12)}",
            ".app-update__close{flex:none;display:grid;place-items:center;width:28px;height:28px;border:0;border-radius:6px;background:transparent;color:var(--app-update-muted);cursor:pointer;padding:0}",
            ".app-update__close:hover{background:var(--app-update-hover);color:var(--app-update-fg)}",
            ".app-update button:focus-visible{outline:2px solid var(--opteryx-teal,#07797c);outline-offset:2px}",
        ].join("\n");
        document.head.appendChild(style);
    }

    function show(latest) {
        shownFor = latest;
        injectStyles();

        var existing = document.getElementById("app-update");
        if (existing) existing.remove();

        var card = document.createElement("div");
        card.id = "app-update";
        card.className = "app-update";
        card.setAttribute("role", "status");
        card.innerHTML =
            '<div class="app-update__text"><strong>A new version of Studio is available</strong>' +
            "<span>Refresh to load it.</span></div>" +
            '<button type="button" class="app-update__refresh">Refresh</button>' +
            '<button type="button" class="app-update__close" aria-label="Dismiss">' +
            '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
            "</button>";

        card.querySelector(".app-update__refresh").addEventListener("click", function (event) {
            event.stopPropagation();
            window.location.reload();
        });
        card.querySelector(".app-update__close").addEventListener("click", function (event) {
            event.stopPropagation();
            rememberDismissed(latest);
            card.remove();
        });

        document.body.appendChild(card);
    }

    setInterval(check, INTERVAL_MS);

    // Background tabs have their timers throttled and a sleeping laptop fires
    // none at all, so also check when the tab comes back after an hour away.
    document.addEventListener("visibilitychange", function () {
        if (document.visibilityState === "visible" && Date.now() - lastCheck >= INTERVAL_MS) {
            check();
        }
    });

    // Debug hook: `__opteryxCheckVersion()` in the console runs a check now.
    window.__opteryxCheckVersion = check;
})();
