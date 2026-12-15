/* app.js — SPA shell minimal auth-check and bootstrap
 * - On load: check `/me` endpoint; redirect to /login.html if unauthorized
 * - If authorized: show user details and initialize basic router behavior
 */

(function () {
  // Prevent multiple initialization
  if (window.__opteryxAppInitialized) {
    console.warn(
      "[app.js] Already initialized, preventing duplicate initialization",
    );
    return;
  }
  window.__opteryxAppInitialized = true;

  const isDebug =
    new URLSearchParams(window.location.search).get("debug") === "1";
  const isDev = new URLSearchParams(window.location.search).get("dev") === "1";

  // Runtime configuration (use injected `window.OPTERYX_CONFIG` when present,
  // otherwise use sensible defaults). These defaults are the hostnames this
  // file used to hardcode, so an uninjected deployment behaves exactly as
  // before.
  const DEFAULT_OPTERYX_CONFIG = {
    AUTH_BASE_URL: "https://authenticate.opteryx.app",
    ODATA_BASE_URL: "https://odata.opteryx.app/api/v4",
    JOBS_BASE_URL: "https://jobs.opteryx.app",
  };
  const OPTERYX_CONFIG =
    typeof window !== "undefined" &&
    window.OPTERYX_CONFIG &&
    typeof window.OPTERYX_CONFIG === "object"
      ? window.OPTERYX_CONFIG
      : DEFAULT_OPTERYX_CONFIG;

  // OPTERYX_CONFIG *replaces* DEFAULT_OPTERYX_CONFIG when /config.js injects
  // one, it does not merge into it — so fall back per key rather than
  // trusting a deployed config to carry every key. Getting this wrong on
  // AUTH_BASE_URL is not a degraded catalog panel: the `/me` check fails and
  // Studio bounces the user to the sign-in page, indistinguishable from a
  // rejected password.
  const authBaseURL =
    OPTERYX_CONFIG.AUTH_BASE_URL || DEFAULT_OPTERYX_CONFIG.AUTH_BASE_URL;
  const odataBaseURL =
    OPTERYX_CONFIG.ODATA_BASE_URL || DEFAULT_OPTERYX_CONFIG.ODATA_BASE_URL;
  // Names starting with `_` are hidden: odata leaves them out of the listing
  // unless the request asks (`include_hidden=true`), which the catalog filter's
  // "Hidden" category does. Read from the stored selection rather than the
  // filter itself, because the first listing is fetched before the filter is
  // built. Hidden is a listing rule, not a permission: they query by name.
  const catalogShowsHidden = () => {
    try {
      const list = JSON.parse(localStorage.getItem("opteryx_catalog_categories"));
      return Array.isArray(list) && list.includes("hidden");
    } catch (e) {
      return false;
    }
  };
  const odataListingURL = () =>
    `${odataBaseURL}/` + (catalogShowsHidden() ? "?include_hidden=true" : "");
  const jobsBaseURL =
    OPTERYX_CONFIG.JOBS_BASE_URL || DEFAULT_OPTERYX_CONFIG.JOBS_BASE_URL;

  // Single source of truth for "SQL type string -> static/icons/type-*.svg".
  //
  // This mapping used to be copy-pasted three times (the DETAILS panel below,
  // sql_ide.js's dataset reference popover, upload-drawer.js's uploaded-file
  // schema preview) and the copies had drifted apart — each covered a
  // different subset of types, so the same column could get a different glyph
  // depending on which panel drew it. Exported on `window` next to
  // setIcon/ensureIcon, which the other two modules already wrap at call time.
  //
  // Order matters: these are substring tests, so the more specific type has to
  // be checked first — interval before int ("interval" contains "int"),
  // nvarchar before varchar, timestamp before date/time, and the container
  // types before their element types (ARRAY<INTEGER> is an array, not an int).
  // Every name returned here must exist in static/icons/ as type-<name>.svg.
  //
  // The platform's type set is closed: TIMESTAMP, TIME, DATE, VARCHAR,
  // NVARCHAR, DECIMAL, BOOL, ARRAY, VECTOR, INTERVAL, VARBINARY, INT8/16/32/64,
  // UINT8/16/32/64, FLOAT32/64, IPV4, VARIANT — some carrying detail, e.g.
  // VECTOR(384) or DECIMAL(18,2), which the substring tests see through.
  // Substrings (not equality) are also what make the width variants collapse
  // correctly: INT8 and UINT64 are both "int", FLOAT32 is "float".
  //
  // The `json` test below matches nothing in that set — JSONB is not a
  // platform type. It stays because this function is also pointed at the
  // upload service's schema vocabulary, which is a different contract.
  function typeIconName(rawType) {
    const t = String(rawType == null ? "" : rawType)
      .trim()
      .toLowerCase();
    if (!t) return "type-unknown";

    if (t.includes("array")) return "type-array";
    if (t.includes("vector")) return "type-vector";
    if (t.includes("ipv4")) return "type-ipv4";
    if (t.includes("interval")) return "type-interval";
    if (t.includes("variant")) return "type-variant";
    if (t.includes("json")) return "type-jsonb";

    if (t.includes("bool")) return "type-boolean";
    if (t.includes("varbinary")) return "type-varbinary";

    if (t.includes("nvarchar")) return "type-nvarchar";
    if (t.includes("char") || t.includes("text") || t.includes("string"))
      return "type-varchar";

    // DATETIME keeps the clock glyph, matching the previous
    // `date && !time` / `time && !timestamp` guards.
    if (t.includes("timestamp")) return "type-timestamp";
    if (t.includes("date") && !t.includes("time")) return "type-date";
    if (t.includes("time")) return "type-time";

    if (t.includes("double") || t.includes("float")) return "type-double";
    if (t.includes("decimal") || t.includes("numeric")) return "type-decimal";
    if (t.includes("int") || t.includes("long")) return "type-integer";

    return "type-unknown";
  }
  window.typeIconName = typeIconName;

  // A text column's content type (Custom.Statistics.ContentType, the names in
  // opteryx_catalog's content_types.TYPES) draws in place of its VARCHAR
  // glyph. A name not listed here keeps the column's type glyph.
  const CONTENT_TYPE_ICONS = {
    cve: "content-cve",
    ghsa: "content-ghsa",
    cwe: "content-cwe",
    uuid: "content-uuid",
    mac: "content-mac",
    ipv4: "type-ipv4",
    ipv6: "content-ipv6",
    email: "content-email",
    url: "content-url",
    semver: "content-semver",
    json: "type-jsonb",
  };

  // Single source of truth for "what kind of object is this?".
  //
  // Two different spellings arrive from the service and they have to collapse
  // to one internal token: the object list (GET /api/v4/) sends `source`
  // ("Table" | "ExternalTable" | "View" | "Virtual" | "MaterializedView") and
  // $metadata sends the same words via its Custom.SourceType annotation. The
  // `source -> type` ladder below used to be copy-pasted three times in this
  // file (initial tree build, the poll-for-changes refresh, and the
  // datasets-changed rebuild) and adding a fourth kind to only two of them is
  // exactly the drift this prevents.
  //
  // Separators are stripped so every plausible spelling of the new kind
  // ("MaterializedView", "materialized_view", "Materialized View") lands on
  // the same token, and so the function is idempotent — passing an already
  // normalized "materialized-view" back in returns itself, which lets call
  // sites hand it either a raw `source` or a stored `t.type`.
  function datasetTypeToken(source) {
    const s = String(source == null ? "" : source)
      .toLowerCase()
      .replace(/[\s_-]/g, "");
    if (s === "view") return "view";
    if (s === "virtual") return "virtual";
    if (s === "materializedview") return "materialized-view";
    if (s === "externaltable") return "external-table";
    if (s === "task") return "task";
    // SQL/PGQ. Like a task it holds no rows of its own -- it reads as its
    // STRUCTURE, one row per vertex or edge table -- so it is a kind here, not
    // a flavour of table.
    if (s === "propertygraph") return "property-graph";
    return "table";
  }

  // static/icons/object-*.svg for a dataset kind. A materialized view gets its
  // own glyph (Tabler `table-import` — a full table with an inbound arrow, the
  // data being loaded in rather than computed on read). The icon, the label and
  // the MV-only refresh facts ($metadata's Custom.MaterializedView.* and the
  // defining SQL) are the ONLY places an MV differs from a table; every other
  // branch has to treat it as the physical, snapshotted table it is.
  //
  // An external table is a real table too, and gets the same treatment: the
  // glyph (Tabler `table-shortcut` — a table with the shortcut arrow that
  // means "this lives somewhere else") and the label are the whole of the
  // difference. It is a table in a workspace bound to someone else's Iceberg
  // catalog, so Opteryx catalogues it but does not own the storage.
  //
  // A task is the one kind here that is NOT a table underneath. It is a
  // statement the platform runs on its own, and it holds no rows of its own --
  // it reads as the single row of its own definition. It appears in this tree
  // at all because tables, views, materialized views and tasks share one
  // `workspace.collection.<object>` namespace, so a task takes a name that
  // CREATE TABLE then cannot have; a task with no glyph of its own was a name
  // collision the user could not see the other half of. Tabler `replace`,
  // deliberately not a table-with-a-decoration like the two above: the
  // difference is the thing, not a variation on it. It reads as work being
  // done -- two things swapping places -- which is what a task IS. A clock or
  // a calendar was the obvious alternative and is the wrong idea: the schedule
  // is a property of a task, not the object. Note the whole table-* family is
  // spoken for -- `table`, `table-alias`, `table-import`, `table-shortcut` and
  // `table-spark` are the five kinds above -- so anything table-shaped picked
  // for a task now would collide with one of them.
  function datasetTypeIconName(source) {
    const t = datasetTypeToken(source);
    if (t === "view") return "object-view";
    if (t === "virtual") return "object-virtual";
    if (t === "materialized-view") return "object-materialized-view";
    if (t === "external-table") return "object-external-table";
    if (t === "task") return "object-task";
    if (t === "property-graph") return "object-property-graph";
    return "object-table";
  }

  function datasetTypeLabel(source) {
    const t = datasetTypeToken(source);
    if (t === "view") return "View";
    if (t === "virtual") return "Virtual";
    if (t === "materialized-view") return "Materialized view";
    if (t === "external-table") return "External table";
    if (t === "task") return "Task";
    if (t === "property-graph") return "Property graph";
    return "Table";
  }

  window.datasetTypeToken = datasetTypeToken;
  window.datasetTypeIconName = datasetTypeIconName;
  window.datasetTypeLabel = datasetTypeLabel;

  // Prevent DOMContentLoaded handler from running multiple times
  if (document.readyState === "loading") {
    // Document still loading, add listener
    document.addEventListener("DOMContentLoaded", initializeApp);
  } else {
    // Document already loaded, run immediately
    initializeApp();
  }

  async function initializeApp() {
    // Guard against running this function multiple times
    if (window.__opteryxInitialized) {
      return;
    }
    window.__opteryxInitialized = true;

    console.log("[app.js] Initializing app...");

    // Load TokenManager first
    if (typeof TokenManager === "undefined") {
      if (isDebug)
        console.debug(
          "TokenManager not found, loading /vendor/pulsar/token_manager.js",
        );
      try {
        await new Promise((resolve, reject) => {
          const s = document.createElement("script");
          s.src = "/vendor/pulsar/token_manager.js";
          s.onload = resolve;
          s.onerror = () =>
            reject(new Error("Failed to load TokenManager script"));
          document.head.appendChild(s);
        });
        if (isDebug) console.debug("TokenManager loaded dynamically");
      } catch (e) {
        console.error("TokenManager unavailable and failed to load:", e);
        return;
      }
    }

    // Ensure APIAdapter is available (fallback: dynamically load the vendor script if missing)
    if (typeof APIAdapter === "undefined") {
      if (isDebug)
        console.debug(
          "APIAdapter not found, attempting to load /vendor/pulsar/api_adapter.js",
        );
      try {
        await new Promise((resolve, reject) => {
          const s = document.createElement("script");
          s.src = "/vendor/pulsar/api_adapter.js";
          s.onload = resolve;
          s.onerror = () =>
            reject(new Error("Failed to load APIAdapter script"));
          document.head.appendChild(s);
        });
        if (isDebug) console.debug("APIAdapter loaded dynamically");
      } catch (e) {
        console.error("APIAdapter unavailable and failed to load:", e);
        const tablesEmpty = document.getElementById("tables-empty");
        if (tablesEmpty)
          tablesEmpty.textContent =
            "Client failed to initialize: missing API support.";
        return;
      }
    }

    // Initialize TokenManager
    const tokenManager = TokenManager.getInstance();
    await tokenManager.initialize();

    // Header indicator: pulse the token dot green while a refresh is in
    // flight. Keep it lit for a short minimum so even a fast refresh is
    // visible rather than flickering.
    (function wireTokenDot() {
      const dot = document.getElementById("token-refresh-dot");
      if (!dot) return;
      let onSince = 0;
      let offTimer = null;
      const MIN_ON_MS = 600;
      const on = () => {
        if (offTimer) {
          clearTimeout(offTimer);
          offTimer = null;
        }
        onSince = Date.now();
        dot.classList.add("is-refreshing");
        dot.title = "Refreshing session…";
      };
      const off = () => {
        const elapsed = Date.now() - onSince;
        const wait = Math.max(0, MIN_ON_MS - elapsed);
        offTimer = setTimeout(() => {
          dot.classList.remove("is-refreshing");
          dot.title = "Session token";
          offTimer = null;
        }, wait);
      };
      tokenManager.addEventListener("refresh-started", on);
      tokenManager.addEventListener("refresh-ended", off);
    })();

    const authApi = new APIAdapter("auth", {
      baseURL: authBaseURL,
      debug: isDebug,
      unauthorizedHandler: () => {
        // dev-mock.js's fetch mock should make this unreachable in dev mode,
        // but guard it anyway (matching the same isDev check the jobs API
        // adapter and TokenManager's own unauthorizedHandler already use) —
        // an unmocked endpoint bouncing you to /login.html mid-session would
        // be a worse failure mode than just leaving the request to fail.
        if (isDev) {
          console.warn(
            "[dev] Unauthorized response from auth API — skipping redirect",
          );
          return;
        }
        console.warn("[app] Unauthorized - redirecting to login");
        window.location.href = "/login.html";
      },
    });

    const loading = document.getElementById("app-loading");
    const content = document.getElementById("app-content");

    // The user menu's open/close state is owned entirely by studio-app-shell.js
    // (see its "Menu toggles" block). This used to bind a second toggle plus
    // its own click-outside and Escape handlers, which fought with the shell's
    // and desynced aria-expanded. All that's left here is rendering the menu's
    // icons the first time it opens, driven by the shell's `opteryx:menu-open`.
    function bindUserMenu() {
      try {
        const menu = document.getElementById("user-menu-dropdown");
        if (!menu) return;
        if (menu.dataset.userMenuInit === "1") return;
        menu.dataset.userMenuInit = "1";

        menu.addEventListener("opteryx:menu-open", () => {
          try {
            menu.querySelectorAll(".icon[data-icon]").forEach((el) => {
              const name = el.dataset.icon;
              if (name && typeof setIcon === "function") setIcon(el, name);
            });
          } catch (e) {
            /* ignore */
          }
        });

        // Menu items live inside the menu, so the shell's click-outside won't
        // fire for them — close explicitly when one is chosen.
        const closeMenus = () => {
          if (typeof window.__opteryxCloseMenus === "function") {
            window.__opteryxCloseMenus(null);
          }
        };
        [
          "logout-btn",
          "settings-account-btn",
          "settings-tokens-btn",
          "settings-providers-btn",
          "permissions-btn",
          "billing-btn",
        ].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.addEventListener("click", closeMenus);
        });
      } catch (e) {
        /* ignore */
      }
    }

    // Bind menu immediately so it works even before auth completes
    bindUserMenu();

    // Initialize token from TokenManager
    let storedToken = tokenManager.getAccessToken();
    const hasRefreshToken = tokenManager.hasRefreshToken();
    if (isDebug) {
      console.debug(
        "[app] Token check — access:",
        storedToken ? "found" : "missing",
        "refresh:",
        hasRefreshToken ? "found" : "missing",
      );
    }

    // If there's no access token but we do hold a refresh token ("remember me"
    // survives a browser restart in localStorage while the access token in
    // sessionStorage does not), give TokenManager a chance to mint one before
    // giving up. initialize() normally does this already; this is a belt-and-
    // suspenders retry so a valid long-lived session never bounces to login.
    if (!storedToken && hasRefreshToken) {
      if (isDebug)
        console.debug(
          "[app] No access token but refresh token present; attempting refresh",
        );
      try {
        await tokenManager.requestRefresh("app-init");
      } catch (e) {
        console.warn("[app] Refresh from stored refresh token failed:", e);
      }
      storedToken = tokenManager.getAccessToken();
    }

    // Allow session if we have an access token (obtained directly at login or
    // minted just now from a stored refresh token).
    const canProceed = !!storedToken;

    if (!canProceed) {
      console.error("[app] No access token available; redirecting to login");
      // "Session expired" is only true if there was a session. A first-time
      // visitor arriving from the landing page has no refresh token, and being
      // told their session expired reads as an error on first contact.
      if (!hasRefreshToken) {
        window.location.href = "/login.html";
        return;
      }
      try {
        sessionStorage.setItem(
          "opteryx_session_info",
          "session expired, sign in to continue",
        );
      } catch (e) {
        /* ignore */
      }
      const msg = encodeURIComponent("session expired, sign in to continue");
      window.location.href = "/login.html?info=" + msg;
      return;
    }

    // Signed in: a deep link on this page is being opened right now, so the
    // copy return-to.js kept for the sign-in round trip must not resurface
    // at some later sign-in.
    if (window.OpteryxReturnTo) window.OpteryxReturnTo.clear();

    // Token updates are handled by TokenManager; APIAdapter automatically gets current token
    tokenManager.addEventListener("token-updated", (e) => {
      if (isDebug) console.debug("[app] Token updated from TokenManager");
    });

    tokenManager.addEventListener("tokens-cleared", () => {
      if (isDebug) console.debug("[app] Tokens cleared, redirecting to login");
      window.location.href = "/login.html";
    });

    try {
      if (isDebug) console.debug("[app] Attempting /me call...");
      const currentToken = tokenManager.getAccessToken();
      if (!currentToken) {
        console.error("[app] No token available before /me call");
        throw new Error(
          "No access token available - authentication token was not persisted",
        );
      }

      const user = await authApi.get("/me", null, null, {
        token: currentToken,
      });
      if (isDebug) console.debug("auth /me response", user);

      if (!user) {
        console.error("[app] /me returned no user data");
        throw new Error("No user data returned from /me");
      }

      // Warm the jobs service so initial queries don't cold-start it.
      fetch(`${jobsBaseURL}/health`, {
        method: "GET",
        mode: "cors",
      }).catch(() => {});
      // Show content (guard DOM elements in case this script runs on pages without the full app shell)
      window.opteryx_username =
        user.sub || user.username || user.email || user.name || "user";
      // Before anything renders from it: another account's last query and
      // assistant chats, left in this browser, are removed here (and the
      // editor and assistant told to drop what they already loaded).
      if (window.OpteryxAccountStorage)
        window.OpteryxAccountStorage.claim(
          user.sub || user.username || user.email || user.name,
        );

      // Entitlements gate UI-only features (e.g. the Trace tab in the query
      // editor) — comma/space delimited, tolerating the urn:-namespaced form.
      // Matches the backend's parsing (see app.utils.claims in jobs.opteryx /
      // odata.opteryx) and static/studio/settings.html's existing usage-page
      // parsing of the same claim.
      window.opteryx_entitlements = (user.entitlement || "")
        .toString()
        .split(/[\s,]+/)
        .filter(Boolean)
        .map((e) => e.replace(/^urn:opteryx:entitlement:/, ""));

      // The user menu holds an item gated on an entitlement (Platform Health),
      // and entitlements only exist from this line onwards. The shell decides
      // visibility for itself — this just tells it the answer has arrived, so
      // the item does not stay hidden until the menu is next reopened.
      if (typeof window.__opteryxSyncMenuItems === "function") {
        window.__opteryxSyncMenuItems();
      }

      // The JWT's own `policies` claim — this user's full grant set, straight
      // from the token, with no per-workspace fetch needed.
      //
      // Entries are [role, pattern]. Tokens minted as of 2026-08-03 have a
      // policy id prepended ([policy_id, role, pattern]) — a regression in
      // authenticate.opteryx, not a new contract — and this used to require
      // exactly two elements, so it threw away every policy such a token
      // carries. Consumers then saw an empty array and treated it as
      // "unknown" (correctly, per their own contracts), hiding ownership-gated
      // UI from users who owned plenty. parsePolicies reads either shape so
      // the fix doesn't depend on the backend landing first.
      //
      // Still falls back to [] when the claim is absent — /me has historically
      // dropped it even though the JWT carries it — so every consumer must
      // tolerate an empty array rather than assume it's populated.
      window.opteryx_policies =
        typeof OpteryxBilling !== "undefined"
          ? OpteryxBilling.parsePolicies(user.policies)
          : [];

      // First paint of the dataset tree, straight from the token's own
      // `policies` claim, while the OData listing is still in flight. Every
      // pattern in that claim starts with a workspace name, which is exactly
      // the top level of the tree — so the panel can show its workspace rows
      // the moment /me resolves instead of sitting empty for a network
      // round-trip. These are labels only: no schemas, no datasets, nothing
      // clickable, because the claim genuinely doesn't know what is inside a
      // workspace. renderTree() clears #available-tables wholesale, so the
      // real listing replaces (never merges with) these rows; the
      // empty-listing and failure paths clear them explicitly instead.
      const renderWorkspacePlaceholders = () => {
        const listEl = document.getElementById("available-tables");
        if (!listEl || listEl.children.length) return;

        // Any role, not just owner (unlike permissions.html's loadWorkspaces):
        // a reader still sees the workspace in the tree. "personal" is always
        // there — renderTree() below synthesises it even when OData returns
        // nothing for it — so it's seeded here for the same reason.
        const workspaces = new Set(["personal"]);
        (window.opteryx_policies || []).forEach((p) => {
          const ws = String((p && p.pattern) || "")
            .split(".")[0]
            .trim()
            .toLowerCase();
          // A leading "*" names no workspace we could label.
          if (!ws || ws === "*") return;
          workspaces.add(ws);
        });

        // Same ordering renderTree() applies, so no row jumps position when
        // the real listing lands on top of it.
        const orderMap = { public: 3, user: 2, personal: 1 };
        Array.from(workspaces)
          .sort((a, b) => {
            const aOrder = orderMap[a] || 0;
            const bOrder = orderMap[b] || 0;
            if (aOrder !== bOrder) return aOrder - bOrder;
            return a.localeCompare(b);
          })
          .forEach((name) => {
            const wsItem = document.createElement("li");
            wsItem.dataset.workspace = name;
            // Marks the row as ours to remove — clearWorkspacePlaceholders
            // deletes only these, so it can never take a real tree with it.
            wsItem.dataset.placeholder = "1";
            const wsTitle = document.createElement("div");
            wsTitle.className = "tree-row root tree-row--pending";
            /* An empty spacer, not a star: purely to hold the indent the
               real rows will have, so no workspace label shifts sideways the
               moment the listing replaces these — the exact jump these
               placeholders exist to prevent.

               Deliberately drawn with no glyph even for a workspace that IS
               starred. These rows are dimmed and inert; a star on one would
               offer a control that cannot be clicked, and the icon loader
               that would draw it lives in the tree's own closure, not this
               one. The star appears with the real row a beat later. */
            if (window.OpteryxFavourites) {
              const phSpacer = document.createElement("span");
              phSpacer.className = "tree-star";
              phSpacer.setAttribute("aria-hidden", "true");
              wsTitle.appendChild(phSpacer);
            }
            const label = document.createElement("span");
            label.textContent = name;
            wsTitle.appendChild(label);
            wsItem.appendChild(wsTitle);
            listEl.appendChild(wsItem);
          });

        // The same order renderTree() ends on, for the same reason the sort
        // above matches its sort: a row that moves when the listing lands
        // makes the tree look like it is still deciding.
        if (window.OpteryxFavourites)
          window.OpteryxFavourites.applyOrder(listEl);
      };

      const clearWorkspacePlaceholders = () => {
        const listEl = document.getElementById("available-tables");
        if (!listEl) return;
        listEl
          .querySelectorAll("li[data-placeholder]")
          .forEach((el) => el.remove());
      };

      renderWorkspacePlaceholders();

      // Trace tab (query editor) is data_admin-only, shown regardless of
      // whether the currently open job has a trace — sql_ide.js decides
      // what the tab shows once clicked (see loadTracePanel/has_trace
      // there), not whether it's visible at all. Toggled directly on the
      // DOM here rather than through sql_ide.js's own state, since app.js's
      // /me resolves asynchronously and may land before or after sql_ide.js
      // has finished its own setup.
      // Replay is drawn from the same trace, so it shares the gate.
      ["tab-trace", "tab-replay"].forEach((tabId) => {
        const tab = document.getElementById(tabId);
        if (tab)
          tab.classList.toggle(
            "hidden",
            !window.opteryx_entitlements.includes("data_admin"),
          );
      });

      // Fill username button and wire up dropdown behavior
      const userDisplay = document.getElementById("user-display");
      const userAvatar = document.getElementById("user-avatar");
      const userMenuBtn = document.getElementById("user-menu-btn");
      const userMenuDropdown = document.getElementById("user-menu-dropdown");
      // Determine a friendly display name: prefer username, then subject (sub), then name, then email local part
      const displayName =
        user.username ||
        user.sub ||
        user.name ||
        (user.email ? String(user.email).split("@")[0] : null) ||
        "user";
      if (userDisplay) {
        userDisplay.textContent = displayName;
        // show full identity on hover if available
        userDisplay.title =
          user.email || user.sub || user.name || user.username || "";
      }
      if (userAvatar) {
        const initials =
          String(displayName)
            .trim()
            .split(/[^A-Za-z0-9]+/)
            .filter(Boolean)
            .slice(0, 2)
            .map((part) => part.charAt(0))
            .join("")
            .toUpperCase() || "?";
        userAvatar.textContent = initials;
        userAvatar.title = displayName;
      }
      // Name the signed-in identity at the top of the account menu (#587):
      // the chip is initials only. Email goes beneath, unless it's what the
      // name already says.
      const menuName = document.getElementById("user-menu-name");
      const menuEmail = document.getElementById("user-menu-email");
      if (menuName) {
        menuName.textContent = displayName;
        menuName.title = displayName;
      }
      if (menuEmail) {
        const email = user.email ? String(user.email) : "";
        const showEmail = !!email && email !== displayName;
        menuEmail.textContent = showEmail ? email : "";
        menuEmail.title = showEmail ? email : "";
        menuEmail.classList.toggle("hidden", !showEmail);
      }
      // Reveal app content
      if (loading) loading.classList.add("hidden");
      if (content) content.classList.remove("hidden");

      // Ensure dropdown handlers are bound (guarded inside the helper to avoid double-binding)
      bindUserMenu();

      // Hand the notifications bell an authenticated adapter now that /me has
      // resolved. notifications.js deliberately builds no adapter of its own:
      // this file owns the auth lifecycle, and a second one would race the
      // token and fire its first fetch before there was anything to send.
      if (
        window.OpteryxNotifications &&
        typeof window.OpteryxNotifications.attach === "function"
      ) {
        try {
          window.OpteryxNotifications.attach(authApi);
        } catch (e) {
          console.warn("[app] notifications attach failed", e);
        }
      }

      // Provide visibility helpers expected by the router
      // setVisibility: show/hide route modules
      window.setVisibility = function (el, visible) {
        try {
          if (!el) return;
          if (visible) {
            el.classList.remove("hidden");
          } else {
            el.classList.add("hidden");
          }
        } catch (e) {
          /* ignore */
        }
      };

      // setInnerHtml: simple helper used by the router when fetching remote fragments
      window.setInnerHtml = function (container, html, route) {
        try {
          container.innerHTML = html;
          // If the fetched fragment contains an element with the route attribute, ensure it's present
          if (route && !container.querySelector(`[route="${route}"]`)) {
            // wrap in a container with the route attribute if needed
            const wrapper = document.createElement("div");
            wrapper.setAttribute("route", route);
            wrapper.classList.add("hidden");
            wrapper.innerHTML = html;
            container.innerHTML = "";
            container.appendChild(wrapper);
          }
        } catch (e) {
          /* ignore */
        }
      };

      // If router is available, wire it up here (guarded for pages without router)
      // Example of programmatic route display
      if (typeof render_route === "function") {
        render_route("/studio/home", "home", "home");
        // Keep track of the current route and handle hash navigation
        window.__opteryxCurrentRoute = "home";
        window.addEventListener("pageTransition", (ev) => {
          try {
            if (ev && ev.detail && ev.detail.newRoute)
              window.__opteryxCurrentRoute = ev.detail.newRoute;
          } catch (e) {
            /* ignore */
          }
        });
        window.addEventListener("hashchange", () => {
          const route =
            (window.location.hash || "").replace(/^#/, "") || "home";
          const oldRoute = window.__opteryxCurrentRoute || "home";
          if (typeof render_route === "function")
            render_route(`/studio/${route}`, oldRoute, route);
        });
      }

      // Session validation is now handled automatically by TokenManager via proactive token refresh.
      // No need for periodic /me polling anymore.

      // Fetch available datasets from the OData service and render
      try {
        // Fetch the list of available datasets from OData
        const odataToken =
          typeof tokenManager !== "undefined" && tokenManager.getAccessToken
            ? tokenManager.getAccessToken()
            : null;
        const headers = odataToken
          ? { Authorization: `Bearer ${odataToken}` }
          : {};
        console.debug(`[OData] fetch list: ${odataBaseURL}/`);
        const odataResp = await fetch(odataListingURL(), {
          headers,
        });
        if (!odataResp.ok)
          throw new Error(`OData returned ${odataResp.status}`);
        const odataData = await odataResp.json();
        // The caller's starred workspaces ride on this same document as
        // `Custom.Favourites`; the server's answer replaces the local
        // paint-time copy before anything below renders, so the tree's
        // order is right first time rather than a beat later. Absent on an
        // old server: hydrate() then changes nothing and the local copy
        // stands.
        if (window.OpteryxFavourites && window.OpteryxFavourites.hydrate)
          window.OpteryxFavourites.hydrate(
            odataData && odataData["Custom.Favourites"],
          );
        // The fieldnotes the caller may read ride the same document as
        // `Custom.Fieldnotes` (js/fieldnotes.js); taken before the tree
        // renders, for the same reason as the stars.
        if (window.OpteryxFieldnotes) window.OpteryxFieldnotes.hydrate(odataData);
        const odataItems = odataData && odataData.value ? odataData.value : [];

        // Map OData items to table-like objects { workspace, schema, table, type, role }
        const tables = [];
        const seen = new Set();
        odataItems.forEach((item) => {
          try {
            // OData response has: name (fully-qualified), kind, url, source, role,
            // ordered, orderBy, orderDirection
            // name example: "personal.bastian.metadata", source: "Table",
            // "View", "Virtual" or "MaterializedView", role: "owner" or "reader"
            const name = item && item.name;
            const source = item && item.source;
            const role = item && item.role;
            const ordered = item && item.ordered;
            const orderBy = item && item.orderBy;
            const orderDirection = item && item.orderDirection;
            if (!name || typeof name !== "string") return;

            const type = datasetTypeToken(source);

            const parts = name.split(".");
            // Expect items in the form workspace.schema.table (ignore collection-only entries)
            if (parts.length >= 3) {
              // Normalize workspace/schema/table to lowercase to keep UI consistent
              const workspace = String(parts[0] || "").toLowerCase();
              const schema = String(parts[1] || "").toLowerCase();
              const table = parts.slice(2).join(".").toLowerCase();
              const key = `${workspace}.${schema}.${table}`;
              if (!seen.has(key)) {
                seen.add(key);
                tables.push({
                  workspace,
                  schema,
                  table,
                  type,
                  role,
                  policy: item && item.policy,
                  ordered,
                  orderBy,
                  orderDirection,
                });
              }
            }
          } catch (e) {
            /* ignore malformed entries */
          }
        });

        // The same list the tree renders, published for anything that needs
        // dataset names without re-fetching OData — currently sql_ide.js's
        // editor completion. Assigned on every refresh, so a newly created or
        // dropped dataset shows up in completion as soon as the tree redraws.
        window.opteryx_datasets = tables;
        // ...and announced, for the Results pane's Your data tab, which may
        // already be drawn with counts still pending (sql_ide.js).
        document.dispatchEvent(new CustomEvent("opteryx:datasets-listed"));

        const tablesList = document.getElementById("available-tables");
        const tablesEmpty = document.getElementById("tables-empty");
        const filterInput = document.getElementById("dataset-filter");

        if (!Array.isArray(tables) || tables.length === 0) {
          // renderTree() never runs on this path, so the workspace rows drawn
          // from the policy claim would otherwise sit above "No datasets
          // available." contradicting it.
          clearWorkspacePlaceholders();
          if (tablesEmpty) {
            tablesEmpty.textContent = "No datasets available.";
            tablesEmpty.classList.remove("hidden");
          }
          // renderTree() never runs on this path either, and this is the
          // account the sample banner exists for — nothing at all to query.
          if (window.OpteryxLoadSample) window.OpteryxLoadSample.sync();
        } else {
          if (tablesEmpty) tablesEmpty.classList.add("hidden");

          // Sort tables: alphabetically by workspace, then schema, then table
          // But USER and PUBLIC workspaces go to the bottom
          // Within each schema, tables before views, then alphabetically
          const sortTables = (arr) => {
            return arr.slice().sort((a, b) => {
              // Workspace: everything else first (alphabetical), then USER, then PUBLIC
              const wsA = a.workspace.toUpperCase();
              const wsB = b.workspace.toUpperCase();
              const isUserA = wsA === "USER";
              const isUserB = wsB === "USER";
              const isPublicA = wsA === "PUBLIC";
              const isPublicB = wsB === "PUBLIC";

              // PUBLIC goes to very bottom
              if (isPublicA && !isPublicB) return 1;
              if (!isPublicA && isPublicB) return -1;

              // USER goes above PUBLIC but below everything else
              if (isUserA && !isUserB && !isPublicB) return 1;
              if (!isUserA && !isPublicA && isUserB) return -1;

              // Everything else: alphabetical
              if (wsA < wsB) return -1;
              if (wsA > wsB) return 1;

              // Schema: alphabetical, but information_schema sinks to the
              // bottom of its workspace — it's system metadata, not user data
              const schemaA = a.schema.toLowerCase();
              const schemaB = b.schema.toLowerCase();
              const isInfoA = schemaA === "information_schema";
              const isInfoB = schemaB === "information_schema";
              if (isInfoA && !isInfoB) return 1;
              if (!isInfoA && isInfoB) return -1;
              if (a.schema < b.schema) return -1;
              if (a.schema > b.schema) return 1;

              // Type: tables before views, with materialized views between
              // them — an MV is stored like a table but derived like a view,
              // so it reads naturally as the bridge between the two groups.
              // Virtual datasets stay deliberately unranked (null): they had
              // no ordering rule before, and giving them one here would
              // silently reshuffle every information_schema tree.
              // An external table ranks with tables, not on its own: a
              // workspace's catalog binding is fixed at creation, so in
              // practice every table in the workspace is the same kind and a
              // separate rank would never separate anything.
              // Tasks rank last, below views. The three ranks above are a
              // gradient of the same thing -- stored, stored-and-derived,
              // derived -- and every one of them is something you can SELECT
              // rows out of. A task is not on that gradient at all: it holds
              // no rows, it reads as the single row of its own definition, and
              // it is in this collection only because it shares the
              // `workspace.collection.<object>` namespace with the rest. Left
              // unranked it sorted alphabetically in among the tables, which
              // is what put a task in the middle of a list of things it has
              // nothing in common with.
              const rankOf = (type) => {
                const t = datasetTypeToken(type);
                if (t === "table" || t === "external-table") return 0;
                if (t === "materialized-view") return 1;
                if (t === "view") return 2;
                if (t === "task") return 3;
                if (t === "property-graph") return 4;
                return null;
              };
              const rankA = rankOf(a.type);
              const rankB = rankOf(b.type);
              if (rankA !== null && rankB !== null && rankA !== rankB) {
                return rankA - rankB;
              }

              // Table name: alphabetical
              return a.table.localeCompare(b.table);
            });
          };

          const sortedTables = sortTables(tables);

          // Group tables by workspace -> schema
          const tree = {};
          sortedTables.forEach((t) => {
            if (!tree[t.workspace]) tree[t.workspace] = {};
            if (!tree[t.workspace][t.schema]) tree[t.workspace][t.schema] = [];
            tree[t.workspace][t.schema].push(t);
          });

          // Ensure personal workspace appears with the current user's identity as a schema
          const currentUser = window.opteryx_username || "you";
          if (!tree["personal"]) tree["personal"] = {};
          if (!tree["personal"][currentUser])
            tree["personal"][currentUser] = [];

          // Helper to capture which schema branches are currently expanded
          const captureExpandedState = () => {
            const expanded = new Set();
            if (!tablesList) return expanded;
            // Find all schema items that have their tableList visible (not hidden)
            tablesList
              .querySelectorAll("li[data-schema]")
              .forEach((schemaItem) => {
                const tableList = schemaItem.querySelector("ul");
                if (tableList && !tableList.classList.contains("hidden")) {
                  const workspace =
                    schemaItem.closest("li[data-workspace]")?.dataset.workspace;
                  const schema = schemaItem.dataset.schema;
                  if (workspace && schema) {
                    expanded.add(`${workspace}.${schema}`);
                  }
                }
              });
            return expanded;
          };

          // Helper to restore expanded state after rendering
          const restoreExpandedState = (expandedSet) => {
            if (!tablesList || !expandedSet.size) return;
            expandedSet.forEach((key) => {
              const [workspace, schema] = key.split(".");
              if (!workspace || !schema) return;
              // Find the matching schema item
              const wsItem = tablesList.querySelector(
                `li[data-workspace="${workspace}"]`,
              );
              if (!wsItem) return;
              const schemaItem = wsItem.querySelector(
                `li[data-schema="${schema}"]`,
              );
              if (!schemaItem) return;
              // Find the table list and arrow
              const tableList = schemaItem.querySelector("ul");
              // Not an <img> — the chevron is a setIcon()-injected span
              // (.chev), same icon-loading pattern used everywhere else in
              // this tree, matching the icon() built above.
              const arrow = schemaItem.querySelector(".chev");
              if (tableList && arrow) {
                tableList.classList.remove("hidden");
                arrow.style.transform = "rotate(90deg)";
              }
            });
          };

          // Fail-closed: only a positive "owner" entry for this exact
          // workspace shows the cog — an empty window.opteryx_policies
          // (the real /me still doesn't return this claim on every
          // deployment) hides it rather than showing it optimistically.
          // Permissions are the one class of UI where "hide unless proven
          // allowed" is the right default, not "show unless proven denied".
          const isOwnerOfWorkspace = (ws) =>
            (window.opteryx_policies || []).some(
              (p) =>
                p &&
                p.role === "owner" &&
                String(p.pattern || "")
                  .split(".")[0]
                  .trim()
                  .toLowerCase() === ws,
            );

          // js/catalog-marks.js, when it's loaded. The Studio works fine
          // without it — every call site checks — which keeps the marks a
          // strictly additive thing rather than a new hard dependency on
          // control.opteryx from the app's busiest page.
          const catalogMarks = () => window.OpteryxCatalogMarks || null;

          // js/catalog-favourites.js, on the same terms as catalogMarks()
          // above: every call site checks, so the tree renders in its ordinary
          // order and simply carries no stars if the module isn't loaded.
          const favourites = () => window.OpteryxFavourites || null;

          /* The star at the head of a workspace row. Starred workspaces float
             to the top of the tree — see js/catalog-favourites.js.

             Rendered on EVERY root row, starred or not, and on the pending
             placeholders too. The hidden ones hold the indent so no label
             shifts sideways as the pointer crosses a row, or when the real
             listing lands on top of the placeholders.

             `inert` is the placeholder case: those rows are pointer-events:
             none already, but a <button> in them would still be reachable by
             keyboard, and starring a row that is about to be replaced would
             write a favourite and then appear to lose it. */
          const makeStarButton = (workspaceName, inert) => {
            const favs = favourites();
            if (!favs) return null;
            const ws = String(workspaceName || "").toLowerCase();
            const starred = favs.has(ws);

            const btn = document.createElement("button");
            btn.className = "tree-star";
            btn.dataset.workspace = ws;
            btn.setAttribute("aria-pressed", starred ? "true" : "false");
            btn.setAttribute(
              "aria-label",
              (starred ? "Remove " : "Add ") +
                ws +
                (starred ? " from favourites" : " to favourites"),
            );
            btn.title = starred
              ? "Remove from favourites"
              : "Add to favourites";
            if (typeof setIcon === "function")
              setIcon(btn, starred ? "star-filled" : "star", 13);

            if (inert) {
              btn.disabled = true;
              btn.tabIndex = -1;
              return btn;
            }

            btn.addEventListener("click", (ev) => {
              // The row itself expands/collapses; the star must not.
              ev.stopPropagation();
              favs.toggle(ws);
              /* A full re-render rather than moving this one row: unstarring
                 has to put the workspace back at its alphabetical place among
                 the unstarred, and the DOM alone no longer knows where that
                 is. renderTree() re-sorts from `tree` and restores the
                 expanded/collapsed state itself, so this costs a sidebar
                 rebuild and nothing else. */
              renderTree();
              /* The button just clicked no longer exists. Without this, a
                 keyboard user starring a row loses focus to the document and
                 their place in a list they were part-way down — and every
                 unstarred star is hover/focus-revealed, so the focus ring is
                 the only thing making them visible at all. */
              const moved = tablesList
                ? tablesList.querySelector(
                    '.tree-star[data-workspace="' + ws + '"]',
                  )
                : null;
              if (moved && document.activeElement === document.body)
                moved.focus();
            });
            return btn;
          };

          // One lookup per session, deferred to idle and silent on failure,
          // then one repaint. Nothing on the load path waits for it: the tree
          // renders unmarked first and gains its marks a beat later. The
          // result is cached because a workspace's catalog can never change —
          // that immutability is what makes caching it correct rather than a
          // guess (see catalog-marks.js).
          let catalogMarksAsked = false;
          const fillCatalogMarks = () => {
            if (catalogMarksAsked || !catalogMarks()) return;
            catalogMarksAsked = true;
            // Every workspace the caller can SEE, not just the ones with
            // datasets in the listing. An external workspace whose dataset
            // list is empty is absent from `tree` by definition, so asking
            // only about `tree` would make the one case
            // renderEmptyExternalWorkspaces() exists for the one case it
            // could never discover.
            const wanted = new Set(Object.keys(tree).map((n) => n.toLowerCase()));
            (window.opteryx_policies || []).forEach((p) => {
              const ws = String((p && p.pattern) || "")
                .split(".")[0]
                .trim()
                .toLowerCase();
              if (ws && ws !== "*") wanted.add(ws);
            });
            catalogMarks().refreshWhenIdle(Array.from(wanted), (map) => {
              if (map && Object.keys(map).length) renderTree();
            });
          };

          /* "6 days ago" — the age of a dataset list, stated as a fact.
             Days only: the difference between 40 and 80 minutes never changes
             what anyone would do about it, and a precise-looking figure would
             overstate what a cached listing knows. */
          const relativeDays = (ms) => {
            const days = Math.floor((Date.now() - Number(ms)) / 86400000);
            if (days < 0) return "just now";
            if (days === 0) return "today";
            if (days === 1) return "yesterday";
            return days + " days ago";
          };

          /* A workspace backed by the customer's own catalog, listing nothing.

             This is the one place in the product where a REAL signal about a
             stale dataset list exists. Everywhere else the honest thing is to
             state the list's age and stop; here the workspace is visibly
             empty while the engine may well be able to query it, because a
             bound workspace's tree comes from stub docs that only a person
             refreshes (WORKSPACE-CATALOG-DESIGN.md §6.5).

             So the row RECOMMENDS the refresh and links to the place that
             performs it. It must never perform one itself: a refresh re-lists
             every namespace in the customer's catalog and their provider may
             charge for it, which is why nothing in this product triggers one
             automatically. A link is not an action.

             Skipped for engine-registered catalogs (mabel): those have no
             stub docs to reconcile, so the refresh would be an offer to do
             nothing. Skipped when we do not know the age — the sentence still
             works without it, and inventing one would make a guess look like
             evidence. */
          const renderEmptyExternalWorkspaces = (filterText) => {
            const marks = catalogMarks();
            if (!marks || !tablesList) return;

            const listed = new Set(
              Object.keys(tree).map((name) => name.toLowerCase()),
            );

            const candidates = new Set();
            (window.opteryx_policies || []).forEach((p) => {
              const ws = String((p && p.pattern) || "")
                .split(".")[0]
                .trim()
                .toLowerCase();
              if (!ws || ws === "*" || listed.has(ws)) return;
              if (marks.engineRegistered && marks.engineRegistered(ws)) return;
              if (!marks.kindOf(ws)) return; // unknown or Opteryx storage
              if (filterText && ws.indexOf(filterText) === -1) return;
              candidates.add(ws);
            });

            Array.from(candidates)
              .sort()
              .forEach((ws) => {
                const item = document.createElement("li");
                item.dataset.workspace = ws;
                item.dataset.externalEmpty = "1";

                const row = document.createElement("div");
                row.className = "tree-row root";
                // Starrable like any other workspace row. These are appended
                // after the listed ones, so it is applyOrder() below — not
                // this loop's own sort — that actually floats a starred one
                // to the top of the tree.
                const extStar = makeStarButton(ws, false);
                if (extStar) row.appendChild(extStar);
                const label = document.createElement("span");
                label.textContent = ws;
                row.appendChild(label);
                // markElFor, not markEl(kindOf(...)): it resolves the
                // OBSERVED server alongside the kind, so a postgres binding
                // pointed at CockroachDB is marked as what answered rather
                // than as the wire protocol it speaks.
                const mark = marks.markElFor
                  ? marks.markElFor(ws, "tree-catalog-mark")
                  : null;
                if (mark) row.appendChild(mark);
                item.appendChild(row);

                const note = document.createElement("div");
                note.className = "tree-note";

                const freshness = marks.listingOf ? marks.listingOf(ws) : null;
                const age =
                  freshness && freshness.syncedAtMs
                    ? " Opteryx last listed it " + relativeDays(freshness.syncedAtMs) + "."
                    : "";
                note.appendChild(
                  document.createTextNode(
                    "No datasets listed for this workspace." +
                      age +
                      " If tables exist in your metastore, refresh the dataset list. ",
                  ),
                );

                const link = document.createElement("a");
                link.textContent = "Metastore settings";
                link.href =
                  appUrl("/studio/permissions.html", { workspace: ws }) + "#catalog";
                note.appendChild(link);

                item.appendChild(note);
                tablesList.appendChild(item);
              });
          };


          // The `:name` placeholders a task's recorded statement binds, in the
          // order they first appear. String literals and comments are removed
          // first: a colon inside 'https://…' or a time literal is not a
          // parameter. A `::` cast is excluded by the match itself — the first
          // colon is preceded by a word character and the second by a colon,
          // and neither is allowed to lead a placeholder.
          const taskParameterNames = (sql) => {
            if (!sql) return [];
            const stripped = String(sql)
              .replace(/'(?:[^']|'')*'/g, "''")
              .replace(/"(?:[^"]|"")*"/g, '""')
              .replace(/--[^\n]*/g, " ")
              .replace(/\/\*[\s\S]*?\*\//g, " ");
            const names = [];
            const seen = new Set();
            const placeholder = /(?:^|[^:\w]):([A-Za-z_][A-Za-z0-9_]*)/g;
            let m;
            while ((m = placeholder.exec(stripped)) !== null) {
              const name = m[1];
              if (seen.has(name)) continue;
              seen.add(name);
              names.push(name);
            }
            return names;
          };

          // What "load query into editor" means for a task. A task holds no
          // rows, so `SELECT * FROM <task>` is not a statement anyone can run
          // against one; the only statement that is, is
          // `EXECUTE <task> USING <value> AS <name>, …`.
          //
          // The parameter names live in the task's own recorded statement, and
          // only $metadata carries that, so this path fetches it. Nothing is
          // cached client side, so opening the panel first does not make this
          // free — it is one request per task whose snippet is opened.
          //
          // The arguments are emitted as `:name` placeholders rather than as
          // plausible values. A task's parameters are bound by whatever fires
          // it — commonly snapshot versions — and there is no value this UI
          // could put there that would be right. A placeholder errors on run,
          // naming what is missing, which is the honest outcome for a
          // statement nobody has filled in yet.
          async function taskExecuteSnippet(t, fullName) {
            let definition = null;
            try {
              const enc = (s) => encodeURIComponent(String(s));
              const odataUrl = `${odataBaseURL}/${enc(t.workspace || "")}/${enc(t.schema || "")}/${enc(t.table || "")}/$metadata`;
              const xmlText = await fetchODataMetadata(
                odataUrl,
                fetchWithAuth,
              );
              const xmlDoc = new DOMParser().parseFromString(
                xmlText,
                "text/xml",
              );
              if (xmlDoc.getElementsByTagName("parsererror").length === 0) {
                const annotations = xmlDoc.getElementsByTagNameNS(
                  "http://docs.oasis-open.org/odata/ns/edm",
                  "Annotation",
                );
                for (let i = 0; i < annotations.length; i++) {
                  if (
                    annotations[i].getAttribute("Term") === "Custom.Definition"
                  ) {
                    definition = annotations[i].getAttribute("String");
                    break;
                  }
                }
              }
            } catch (e) {
              // Unreachable metadata is not a reason to load nothing: the
              // EXECUTE is still the right skeleton, and running it names any
              // parameter it is missing.
            }
            const names = taskParameterNames(definition);
            if (!names.length) return `EXECUTE ${fullName};`;
            const args = names.map((n) => `  :${n} AS ${n}`).join(",\n");
            return `EXECUTE ${fullName}\nUSING\n${args};`;
          }


          /* Dataset-kind filter — the funnel beside the catalog search, the
             same control as the recent-queries one (category-filter.js owns
             the menu and the stored choice). information_schema is its own
             category whatever the kind of its rows: it's system metadata,
             and the reason to hide it is where it lives, not what it is. */
          // The label odata gives a dataset a signed-in reader sees only
          // through a policy granted to `anonymous`.
          const ANONYMOUS_POLICY = "always-allow-read-global-unauthenticated";
          const CATALOG_CATEGORIES = [
            { id: "table", label: "Tables", hint: "Tables, external tables", on: true },
            { id: "view", label: "Views", hint: "Views, materialized views", on: true },
            // Graphs got their own row after the filter shipped -- they used to
            // ride along with Views -- so `added` lets a stored selection pick
            // up the default rather than silently hiding them.
            { id: "graph", label: "Graphs", hint: "Property graphs", on: true, added: true },
            { id: "task", label: "Tasks", hint: "Statements the platform runs", on: false },
            // Not a dataset: a live page over the workspace's data (see
            // js/fieldnotes.js). `added` so a stored selection from before
            // they were listed shows them rather than silently hiding them.
            { id: "fieldnote", label: "Fieldnotes", hint: "Live pages over this data", on: true, added: true },
            { id: "infoschema", label: "Info schema", hint: "information_schema", on: false },
            // Published datasets: readable by anyone through a policy granted to
            // `anonymous` -- all of `public`, and the odd published relation
            // elsewhere (the wrenchy-bench results behind public fieldnotes) --
            // with no grant of the reader's own. odata labels them with
            // ANONYMOUS_POLICY. Shown by default: since `public` lost its
            // implicit grant (opteryx-access 0.2.24) this is how every signed-in
            // reader sees `public`. The id was `anonymous` (off by default) until
            // then; the new id is `added`, so every stored selection picks up
            // this default rather than the old one.
            { id: "published", label: "Published", hint: "Readable by anyone: public data and anything published to anonymous", on: true, added: true },
            // Hidden: names starting with `_` (helper views, rollups). Not a
            // kind, so not returned by catalogCategoryOf -- it is checked on
            // its own in renderTree, and switching it re-fetches the listing,
            // since odata only sends hidden names when asked.
            { id: "hidden", label: "Hidden", hint: "Names starting with _", on: false, added: true },
          ];
          const isHiddenName = (t) =>
            String(t.schema || "").startsWith("_") || String(t.table || "").startsWith("_");
          let listedHidden = catalogShowsHidden();
          const catalogCategoryOf = (t) => {
            if (String(t.schema || "").toLowerCase() === "information_schema")
              return "infoschema";
            if (t.policy === ANONYMOUS_POLICY) return "published";
            const kind = datasetTypeToken(t.type);
            if (kind === "task") return "task";
            if (kind === "property-graph") return "graph";
            if (kind === "view" || kind === "materialized-view") return "view";
            return "table"; // table, external-table, virtual
          };
          const catalogFilter = window.OpteryxCategoryFilter
            ? window.OpteryxCategoryFilter.create({
                button: document.getElementById("catalog-filter-btn"),
                menu: document.getElementById("catalog-filter-menu"),
                noun: "catalog",
                categories: CATALOG_CATEGORIES,
                storageKey: "opteryx_catalog_categories",
                onChange: (filter) => {
                  const showsHidden = filter.has("hidden");
                  if (showsHidden !== listedHidden) {
                    listedHidden = showsHidden;
                    refreshDatasetsTree().catch(() => renderTree());
                  } else {
                    renderTree();
                  }
                },
              })
            : null;

          /* A workspace's fieldnotes, as one collapsible group shaped like a
             collection row so it reads as part of the same tree, but marked
             by its own glyph and label so it is never mistaken for one.
             Each row is a link: opening a fieldnote opens the live page in
             a new tab, never the editor — there is no SQL to load. Its ⋮
             menu is a sibling of the link, not inside it, so opening the
             menu never opens the page. */
          const renderFieldnotesGroup = (notes) => {
            const groupItem = document.createElement("li");
            groupItem.dataset.schema = "$fieldnotes";
            groupItem.className = "tree-fieldnotes";

            const header = document.createElement("div");
            header.className = "tree-row tree-row--schema";
            const chev = document.createElement("span");
            chev.className = "icon chev";
            chev.dataset.icon = "chevron-right";
            chev.setAttribute("aria-hidden", "true");
            if (typeof setIcon === "function") setIcon(chev, "chevron-right");
            header.appendChild(chev);
            const label = document.createElement("span");
            label.className = "tree-schema-label tree-schema-label--system";
            label.textContent = "fieldnotes";
            header.appendChild(label);

            const list = document.createElement("ul");
            list.className = "tree hidden";
            // Reads the list's own state rather than a closure flag, so it
            // stays right after restoreExpandedState() opens it.
            header.addEventListener("click", () => {
              const open = list.classList.toggle("hidden") === false;
              chev.style.transform = open ? "rotate(90deg)" : "";
            });

            notes.forEach((note) => {
              const row = document.createElement("li");
              row.className = "tree-row leaf";
              row.dataset.fieldnote = `${note.workspace}/${note.name}`;
              const link = document.createElement("a");
              link.className = "tree-fieldnote-link";
              link.href = window.OpteryxFieldnotes.href(note.workspace, note.name);
              link.target = "_blank";
              link.rel = "noopener";
              link.title = note.description
                ? `${note.title} — ${note.description}`
                : note.title;
              const icon = document.createElement("span");
              icon.className = "icon";
              icon.dataset.icon = "object-fieldnote";
              icon.setAttribute("aria-hidden", "true");
              if (typeof setIcon === "function") setIcon(icon, "object-fieldnote");
              const name = document.createElement("span");
              name.className = "tree-label";
              name.textContent = note.title;
              link.appendChild(icon);
              link.appendChild(name);

              row.appendChild(link);

              // The same ⋮ overflow menu a dataset row has, revealed on hover
              // or focus by the shared .row-actions rule, so a fieldnote's
              // actions are found where every other row's are. The designer
              // is offered only to a reader who can save it.
              const actions = document.createElement("span");
              actions.className = "row-actions";
              const menuBtn = document.createElement("button");
              menuBtn.type = "button";
              menuBtn.className = "icon-btn tree-kebab";
              menuBtn.title = "Fieldnote actions";
              menuBtn.setAttribute("aria-label", "Fieldnote actions");
              menuBtn.setAttribute("aria-haspopup", "menu");
              menuBtn.setAttribute("aria-expanded", "false");
              if (typeof setIcon === "function") setIcon(menuBtn, "dots-vertical");
              else menuBtn.textContent = "⋮";
              menuBtn.addEventListener("click", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                const items = [
                  {
                    label: "Open fieldnote",
                    icon: "action-link",
                    onSelect: () => window.open(link.href, "_blank", "noopener"),
                  },
                ];
                if (note.canEdit) {
                  items.push({
                    label: "Edit in designer",
                    icon: "action-edit",
                    onSelect: () =>
                      window.open(
                        window.OpteryxFieldnotes.editHref(note.workspace, note.name),
                        "_blank",
                        "noopener",
                      ),
                  });
                }
                items.push({
                  label: "Copy link",
                  icon: "action-copy",
                  onSelect: () =>
                    copyTextToClipboard(link.href)
                      .then(() => {
                        if (typeof showInfo === "function")
                          showInfo(`Copied the link to "${note.title}".`);
                      })
                      .catch(() => {
                        if (typeof showInfo === "function") showInfo("Copy failed.");
                      }),
                });
                window.openRowMenu(menuBtn, items);
              });
              actions.appendChild(menuBtn);
              row.appendChild(actions);
              list.appendChild(row);
            });

            groupItem.appendChild(header);
            groupItem.appendChild(list);
            return groupItem;
          };

          const renderTree = () => {
            if (!tablesList) return; // nothing to render on non-app pages
            fillCatalogMarks();

            // Capture current expanded state before clearing
            const expandedState = captureExpandedState();

            tablesList.innerHTML = "";
            const filterText = filterInput
              ? filterInput.value.toLowerCase()
              : "";

            const orderMap = { public: 3, user: 2, personal: 1 };
            // A workspace can hold fieldnotes the caller may read and no
            // dataset they may (a grant reaches the workspace, the tables
            // are elsewhere), so its row comes from either listing.
            const fieldnotes = window.OpteryxFieldnotes || null;
            const showFieldnotes =
              !!fieldnotes &&
              (!catalogFilter || catalogFilter.has("fieldnote"));
            const workspaceNames = Array.from(
              new Set(
                Object.keys(tree).concat(
                  fieldnotes ? fieldnotes.workspaces() : [],
                ),
              ),
            ).sort((a, b) => {
              const A = a.toLowerCase();
              const B = b.toLowerCase();
              const aOrder = orderMap[A] || 0;
              const bOrder = orderMap[B] || 0;
              if (aOrder !== bOrder) return aOrder - bOrder;
              return A.localeCompare(B);
            });

            workspaceNames.forEach((workspaceName) => {
              const schemas = tree[workspaceName] || {};
              let workspaceHasMatch = false;
              let personalPlaceholderShown = false;
              const wsItem = document.createElement("li");
              wsItem.dataset.workspace = workspaceName.toLowerCase();

              const wsTitle = document.createElement("div");
              wsTitle.className = "tree-row root";

              // Leads the row, before the label: a favourite is a property of
              // the workspace, and the row's right edge belongs to its
              // actions (the cog) and to the catalog mark. See .tree-star in
              // css/studio-app-patch.css for the full reasoning.
              const wsStar = makeStarButton(workspaceName.toLowerCase(), false);
              if (wsStar) wsTitle.appendChild(wsStar);

              const wsLabel = document.createElement("span");
              wsLabel.textContent =
                workspaceName === "personal"
                  ? "personal"
                  : workspaceName.toLowerCase();
              wsTitle.appendChild(wsLabel);

              // Which catalog backs this workspace, when it isn't Opteryx's
              // own — the iceberg, the pine, whichever kind it is. Revealed
              // on hover, like the cog below it: a tree you scroll all day
              // shouldn't carry a permanent second glyph on every row, but
              // "what am I actually querying here?" is worth one hover.
              // Purely from cache; catalogMarks() below does the (deferred,
              // failure-silent) lookup that fills it, so an unknown workspace
              // is simply unmarked and nothing here ever waits.
              // markElFor resolves the observed server with the kind, so a
              // workspace answering as CockroachDB is marked as CockroachDB
              // and not by the protocol its connector speaks.
              const wsMarks = catalogMarks();
              const wsMark =
                wsMarks && wsMarks.markElFor
                  ? wsMarks.markElFor(workspaceName, "tree-catalog-mark")
                  : null;
              if (wsMark) {
                wsTitle.appendChild(wsMark);
              }

              // Manage access for the whole workspace — owner-only, and
              // workspace-level only (no collection-level cog; workspace.*
              // and collection.* both used to get one, but only a workspace
              // owner can actually do anything on permissions.html, and
              // showing it on every collection row overstated how many
              // places access can be managed from).
              if (isOwnerOfWorkspace(workspaceName.toLowerCase())) {
                const wsActions = document.createElement("span");
                wsActions.className = "row-actions";
                const wsManageBtn = document.createElement("button");
                wsManageBtn.className = "icon-btn";
                wsManageBtn.title = "Manage access";
                wsManageBtn.setAttribute("aria-label", "Manage access");
                if (typeof setIcon === "function")
                  setIcon(wsManageBtn, "database-cog");
                wsManageBtn.addEventListener("click", (ev) => {
                  ev.stopPropagation();
                  window.location.href = appUrl("/studio/permissions.html", {
                    workspace: workspaceName.toLowerCase(),
                  });
                });
                wsActions.appendChild(wsManageBtn);
                wsTitle.appendChild(wsActions);
              }

              const wsList = document.createElement("ul");
              wsList.className = "tree";

              // Collections sort alphabetically, but information_schema
              // always sinks to the bottom of its workspace — it's system
              // metadata, not user data. The flat sort above already does
              // this, but the personal workspace's identity collection is
              // grafted on after that sort, so insertion order alone puts
              // information_schema above it.
              const schemaNames = Object.keys(schemas).sort((a, b) => {
                const A = a.toLowerCase();
                const B = b.toLowerCase();
                const isInfoA = A === "information_schema";
                const isInfoB = B === "information_schema";
                if (isInfoA !== isInfoB) return isInfoA ? 1 : -1;
                return A.localeCompare(B);
              });

              schemaNames.forEach((schemaName) => {
                const schemaItem = document.createElement("li");
                schemaItem.dataset.schema = schemaName;

                const schemaHeader = document.createElement("div");
                schemaHeader.className = "tree-row tree-row--schema";

                // The chevron belongs here, not on the leaf/dataset rows
                // below — this is the row that actually expands/collapses
                // (NAMESPACE > collection > dataset; this is the collection
                // level). restoreExpandedState() below also expects to find
                // it here (by the .chev class) to rotate it on restore.
                const chev = document.createElement("span");
                chev.className = "icon chev";
                chev.dataset.icon = "chevron-right";
                chev.setAttribute("aria-hidden", "true");
                if (typeof setIcon === "function") {
                  setIcon(chev, "chevron-right");
                } else {
                  chev.innerHTML = `<span class="inline-block icon" data-icon="chevron-right"></span>`;
                }
                schemaHeader.appendChild(chev);

                const schemaTitle = document.createElement("span");
                schemaTitle.className = "tree-schema-label";
                if (schemaName.toLowerCase() === "information_schema") {
                  schemaTitle.classList.add("tree-schema-label--system");
                }
                if (
                  workspaceName === "personal" &&
                  schemaName.toLowerCase() === String(currentUser).toLowerCase()
                ) {
                  schemaTitle.textContent = schemaName.toLowerCase() + " ";
                  const schemaTag = document.createElement("span");
                  schemaTag.className = "tree-schema-tag";
                  schemaTag.textContent = "(personal)";
                  schemaTitle.appendChild(schemaTag);
                } else {
                  schemaTitle.textContent = schemaName.toLowerCase();
                }

                schemaHeader.appendChild(schemaTitle);

                // No manage-access cog at collection level — see the
                // comment on the workspace row's cog above. Access is
                // managed at the workspace level (owner-gated) only.

                const tableList = document.createElement("ul");
                tableList.classList.add("tree");
                tableList.classList.add("hidden");

                let expanded = false;
                schemaHeader.addEventListener("click", () => {
                  expanded = !expanded;
                  tableList.classList.toggle("hidden", !expanded);
                  chev.style.transform = expanded ? "rotate(90deg)" : "";
                });

                let schemaHasMatch = false;
                schemas[schemaName].forEach((t) => {
                  const fullName =
                    `${t.workspace}.${t.schema}.${t.table}`.toLowerCase();
                  const matches =
                    (!filterText || fullName.includes(filterText)) &&
                    (!catalogFilter || catalogFilter.has(catalogCategoryOf(t))) &&
                    (!isHiddenName(t) || (catalogFilter && catalogFilter.has("hidden")));

                  if (!matches) return;
                  schemaHasMatch = true;
                  workspaceHasMatch = true;

                  const tableItem = document.createElement("li");
                  tableItem.className = "tree-row leaf";
                  // Use the lower-cased fully-qualified name for the title so copy/snippets are consistent
                  tableItem.title = `${fullName} — double-click to copy`;
                  tableItem.dataset.table = t.table;
                  // What sql_ide.js's view restore finds this row by.
                  tableItem.dataset.fullName = fullName;
                  // Make keyboard-focusable so focus shows the actions
                  tableItem.tabIndex = 0;

                  // Icon: one glyph per dataset kind — see datasetTypeIconName.
                  const icon = document.createElement("span");
                  icon.className = "icon";
                  const svgName = datasetTypeIconName(t.type);
                  icon.dataset.icon = svgName;
                  icon.setAttribute("aria-hidden", "true");
                  if (typeof setIcon === "function") {
                    setIcon(icon, svgName);
                  } else {
                    // fallback: insert placeholder (setIcon should generally be available)
                    const fallbackName = svgName;
                    icon.innerHTML = `<span class="inline-block icon" data-icon="${fallbackName}"></span>`;
                  }

                  const tableName = document.createElement("span");
                  tableName.className = "tree-label";
                  tableName.textContent = t.table;

                  tableItem.appendChild(icon);
                  tableItem.appendChild(tableName);

                  // ...

                  // Copy the fully-qualified name — the ⋮ menu's "Copy name"
                  // and the row's own double-click both land here.
                  const copyFullName = () => {
                    copyTextToClipboard(fullName)
                      .then(() => {
                        const originalBg = tableItem.style.backgroundColor;
                        tableItem.style.backgroundColor = "rgba(254,119,1,0.15)";
                        setTimeout(() => {
                          tableItem.style.backgroundColor = originalBg;
                        }, 200);
                        if (typeof showInfo === "function")
                          showInfo(`Copied "${fullName}" to clipboard.`);
                      })
                      .catch(() => {
                        if (typeof showInfo === "function")
                          showInfo("Copy failed.");
                      });
                  };

                  // Load a runnable statement for this row into the editor.
                  // A task is not queried, it is executed — and the statement
                  // for it has to be built from its own recorded definition,
                  // which means a fetch. It also stops here: the menu writes
                  // the EXECUTE into the editor rather than running it, so a
                  // side-effecting statement is never one menu click from
                  // happening. Only the SELECT paths below auto-run.
                  const loadTaskSnippetIntoEditor = () => {
                    if (typeof setSqlEditorValue !== "function") {
                      if (typeof showInfo === "function")
                        showInfo("Editor not ready yet.");
                      return;
                    }
                    taskExecuteSnippet(t, fullName).then((snippet) => {
                      setSqlEditorValue(snippet);
                      if (typeof showInfo === "function")
                        showInfo("Query loaded into editor.");
                    });
                  };

                  // A property graph holds no rows to select, but it can be
                  // queried: GRAPH_TABLE puts a pattern over it in a FROM clause.
                  // Nobody knows a graph's labels by heart, so the statement is
                  // written from the graph's own structure (the rows its name
                  // reads as) and lands in the editor as ordinary SQL to edit.
                  const writeGraphQueryIntoEditor = () => {
                    if (
                      typeof setSqlEditorValue !== "function" ||
                      !window.OpteryxPropertyGraph
                    ) {
                      if (typeof showInfo === "function")
                        showInfo("Editor not ready yet.");
                      return;
                    }
                    const enc = (part) => encodeURIComponent(String(part || ""));
                    window.OpteryxPropertyGraph.fetchStructure(
                      `${odataBaseURL}/${enc(t.workspace)}/${enc(t.schema)}/${enc(t.table)}`,
                      fetchWithAuth,
                    )
                      .then((rows) => {
                        const query = window.OpteryxPropertyGraph.starterQuery(
                          fullName,
                          rows,
                        );
                        if (!query) {
                          if (typeof showInfo === "function")
                            showInfo("This graph names no tables to query yet.");
                          return;
                        }
                        setSqlEditorValue(query);
                        if (typeof showInfo === "function")
                          showInfo("Query loaded into editor.");
                      })
                      .catch((err) => {
                        console.warn("Failed to read graph structure", fullName, err);
                        if (typeof showInfo === "function")
                          showInfo(
                            "Couldn't read this graph's structure just now. Try again in a moment.",
                          );
                      });
                  };

                  // The two SELECT statements the menu can produce differ only
                  // in their projection and whether they carry the WHERE stub,
                  // so they are one builder — the FROM/ORDER BY/LIMIT shape
                  // can't drift between "Select top 50" and "Write query".
                  //
                  // Invert the cluster direction: a table clustered ASC
                  // (e.g. oldest-first) is typically queried DESC (most
                  // recent first) by default, and vice versa.
                  const selectSnippet = (projection, withWhereStub) => {
                    const invertedDirection =
                      (t.orderDirection || "asc").toLowerCase() === "desc"
                        ? "ASC"
                        : "DESC";
                    const whereClause = withWhereStub
                      ? "\nWHERE\n  1 = 1"
                      : "";
                    const orderClause =
                      t.ordered && t.orderBy
                        ? `\nORDER BY\n  ${t.orderBy} ${invertedDirection}`
                        : "";
                    return `SELECT\n  ${projection}\nFROM\n  ${fullName}${whereClause}${orderClause}\nLIMIT\n  50;`;
                  };

                  // "Select top 50": write the statement AND run it. The
                  // statement still lands in the editor first, so what ran is
                  // on screen and editable — the menu item is a shortcut past
                  // the Run button, not a hidden query.
                  const runSelectTop50 = () => {
                    if (typeof setSqlEditorValue !== "function") {
                      if (typeof showInfo === "function")
                        showInfo("Editor not ready yet.");
                      return;
                    }
                    // A plain view that reads @variables gets its SET lines in
                    // front (fetchViewVariablePreamble). They are written
                    // unfilled — `''::IPv4` — so this run errors until you
                    // give them values; the statement shows you where.
                    fetchViewVariablePreamble(t).then((preamble) => {
                      setSqlEditorValue(preamble + selectSnippet("*", false));
                      if (typeof window.runSqlEditorQuery === "function") {
                        window.runSqlEditorQuery();
                      } else if (typeof showInfo === "function") {
                        // sql_ide.js hasn't finished booting; the SQL is there
                        // and the Run button will pick it up.
                        showInfo("Query loaded into editor.");
                      }
                    });
                  };

                  // "Write query": the same statement spelled out for editing
                  // — every column named instead of `*`, plus a WHERE stub to
                  // type into. Naming the columns costs a $metadata fetch (the
                  // dataset tree is built from the OData service document,
                  // which carries no column schema), so this is the one menu
                  // item that can be slow, and the one that can come back
                  // without an answer. It never runs anything.
                  const writeQueryIntoEditor = () => {
                    if (typeof setSqlEditorValue !== "function") {
                      if (typeof showInfo === "function")
                        showInfo("Editor not ready yet.");
                      return;
                    }
                    fetchDatasetColumnNames(t)
                      .then(({ names, preamble }) => {
                        // No columns is not a reason to leave the editor
                        // empty: `*` is still the right query, it just isn't
                        // the spelled-out one that was asked for.
                        const projection = names.length
                          ? names.map(quoteSqlIdentifier).join(",\n  ")
                          : "*";
                        setSqlEditorValue(
                          preamble + selectSnippet(projection, true),
                        );
                        if (typeof showInfo === "function") {
                          showInfo(
                            names.length
                              ? "Query written to editor."
                              : "Query written to editor — we couldn't read this dataset's columns, so it selects *.",
                          );
                        }
                      })
                      .catch(() => {
                        setSqlEditorValue(selectSnippet("*", true));
                        if (typeof showInfo === "function")
                          showInfo(
                            "Query written to editor — we couldn't read this dataset's columns, so it selects *.",
                          );
                      });
                  };

                  // Actions: appear on hover or focus for this row only.
                  // A single ⋮ overflow menu, not a row of icons — the
                  // per-row actions are going to grow, and a widening icon
                  // strip on every row would eat the name it belongs to.
                  const actions = document.createElement("span");
                  actions.className = "row-actions";

                  const menuBtn = document.createElement("button");
                  menuBtn.type = "button";
                  menuBtn.className = "icon-btn tree-kebab";
                  menuBtn.title = "Dataset actions";
                  menuBtn.setAttribute("aria-label", "Dataset actions");
                  menuBtn.setAttribute("aria-haspopup", "menu");
                  menuBtn.setAttribute("aria-expanded", "false");
                  if (typeof setIcon === "function") {
                    setIcon(menuBtn, "dots-vertical");
                  } else {
                    menuBtn.textContent = "⋮";
                  }

                  menuBtn.addEventListener("click", (ev) => {
                    ev.stopPropagation();
                    const isTaskRow = datasetTypeToken(t.type) === "task";
                    // Nor does a property graph: SELECT from one returns its
                    // structure, which the details panel already draws. What a
                    // person wants from a graph is a query THROUGH it.
                    const isGraphRow =
                      datasetTypeToken(t.type) === "property-graph";
                    // A task holds no rows to select from, so it gets neither
                    // SELECT item: one entry that writes its EXECUTE into the
                    // editor, named for what it will put there.
                    const items = isTaskRow
                      ? [
                          {
                            label: "Execute task",
                            icon: "action-query",
                            onSelect: loadTaskSnippetIntoEditor,
                          },
                        ]
                      : isGraphRow
                        ? [
                            {
                              // Traverse (studio/traverse.html): find a vertex
                              // and expand its neighbours, drawn as a graph.
                              label: "Traverse",
                              icon: "traverse",
                              onSelect: () => {
                                window.location.href = appUrl(
                                  "/studio/traverse.html",
                                  { graph: fullName },
                                );
                              },
                            },
                            {
                              label: "Write graph query",
                              icon: "action-edit",
                              onSelect: writeGraphQueryIntoEditor,
                            },
                          ]
                        : [
                          {
                            // Runs, hence the play glyph. "Write query" below
                            // is the one that only writes.
                            label: "Select top 50",
                            icon: "player-play",
                            onSelect: runSelectTop50,
                          },
                          {
                            // The faceted explorer (studio/explore.html): its
                            // own page, shaped by the dataset rather than by a
                            // result. Every table and view; the histogram
                            // appears only when there is a date column.
                            label: "Explore",
                            icon: "explore-compass",
                            onSelect: () => {
                              window.location.href = appUrl(
                                "/studio/explore.html",
                                { dataset: fullName },
                              );
                            },
                          },
                          {
                            label: "Write query",
                            icon: "action-edit",
                            onSelect: writeQueryIntoEditor,
                          },
                        ];
                    items.push({
                      label: "Copy name",
                      icon: "action-copy",
                      onSelect: copyFullName,
                    });
                    // Power BI / Excel / Google Sheets over the OData feed
                    // (js/spreadsheet-connect.js). Rows only: a task has none.
                    if (!isTaskRow && !isGraphRow && window.OpteryxSpreadsheets) {
                      items.push({
                        label: "Open in Excel / Power BI",
                        icon: "file-spreadsheet",
                        onSelect: () => window.OpteryxSpreadsheets.show(fullName),
                      });
                    }
                    // Manage is owner-only, so it is simply absent for
                    // everyone else rather than present and inert. Named for
                    // the kind of object the row actually is, the same way the
                    // Manage page retitles itself for a task: "Manage dataset"
                    // on a view or a task names the wrong kind of thing.
                    // "Virtual" is the one label that is an adjective rather
                    // than a noun, so it keeps the noun. A plain table is
                    // called a "dataset" here, the product's own word for it.
                    // Not for a graph: the Manage page is built around a
                    // dataset's storage, snapshots and columns, none of which a
                    // graph has.
                    if (
                      !isGraphRow &&
                      String(t.role || "").toLowerCase() === "owner"
                    ) {
                      const kindLabel =
                        typeof datasetTypeLabel === "function"
                          ? datasetTypeLabel(t.type)
                          : "Dataset";
                      const manageLabel =
                        "Manage " +
                        (kindLabel === "Virtual"
                          ? "virtual dataset"
                          : kindLabel === "Table"
                            ? "dataset"
                            : kindLabel.toLowerCase());
                      items.push({
                        label: manageLabel,
                        icon: "database-cog",
                        onSelect: () => {
                          window.location.href = appUrl(
                            "/studio/manage-dataset.html",
                            { dataset: fullName },
                          );
                        },
                      });
                    }
                    window.openRowMenu(menuBtn, items);
                  });

                  actions.appendChild(menuBtn);
                  tableItem.appendChild(actions);

                  // Double-click the row to copy its fully-qualified name —
                  // mirrors the column-row copy affordance in the Details
                  // panel, and the shortcut for the menu's "Copy name".
                  tableItem.addEventListener("dblclick", (ev) => {
                    ev.stopPropagation();
                    copyFullName();
                  });

                  // Clicking the row (outside the action icons) shows details in the panel
                  tableItem.addEventListener("click", (e) => {
                    e.stopPropagation();
                    showTableDetailsPanel(t);
                  });

                  // Support keyboard activation (Enter / Space) — show details
                  tableItem.addEventListener("keydown", (ev) => {
                    if (ev.key === "Enter" || ev.key === " ") {
                      ev.preventDefault();
                      showTableDetailsPanel(t);
                    }
                  });

                  // Close popup when the item loses focus (optional)
                  tableItem.addEventListener("blur", () => {
                    // no-op for now
                  });

                  tableList.appendChild(tableItem);
                });

                if (schemaHasMatch) {
                  schemaItem.appendChild(schemaHeader);
                  schemaItem.appendChild(tableList);
                  wsList.appendChild(schemaItem);
                } else if (
                  workspaceName === "personal" &&
                  schemas[schemaName].length === 0 &&
                  !filterText
                ) {
                  // A personal collection that is genuinely EMPTY gets the
                  // "Import your first dataset" placeholder. Only empty: one
                  // whose datasets the search or the kind filter hid is not a
                  // first-run collection, and offering an import there told
                  // someone with data that they had none. (A kind filter can't
                  // hide anything from an empty collection, so it needn't be
                  // checked; a search hides the placeholder because the
                  // placeholder doesn't match it.)
                  // Use the existing `tableList` element so the header's click handler can collapse/expand it
                  personalPlaceholderShown = true;
                  schemaItem.appendChild(schemaHeader);
                  const emptyItem = document.createElement("li");
                  emptyItem.className = "tree-row leaf tree-empty-placeholder";
                  emptyItem.innerHTML = `<span class="icon" data-icon="cloud-upload"></span> <span>Import your first dataset</span>`;
                  // Clicking the placeholder opens the Upload drawer. This
                  // used to click #import-dataset-btn, a toolbar button that
                  // no longer exists in the page, so the placeholder silently
                  // did nothing. sql_ide.js listens for opteryx:open-import
                  // and activates the rail's Upload pane; the direct
                  // rail-upload click is the fallback for when sql_ide.js
                  // hasn't finished wiring its listeners yet.
                  emptyItem.addEventListener("click", (ev) => {
                    ev.stopPropagation();
                    if (window.__opteryxPanelsReady) {
                      window.dispatchEvent(new CustomEvent("opteryx:open-import"));
                      return;
                    }
                    const rail = document.getElementById("rail-upload");
                    if (rail && !rail.classList.contains("active")) rail.click();
                  });
                  tableList.appendChild(emptyItem);
                  // Render the cloud-upload icon if available
                  try {
                    const ic = emptyItem.querySelector(".icon[data-icon]");
                    if (ic && typeof setIcon === "function")
                      setIcon(ic, ic.dataset.icon);
                  } catch (e) {}
                  schemaItem.appendChild(tableList);
                  wsList.appendChild(schemaItem);
                }
              });

              // The workspace's fieldnotes, after its collections and below
              // information_schema too: they are not a collection, so they
              // are not sorted among them. `$fieldnotes` can never be a
              // collection's name, so expand-state keys can't collide.
              if (showFieldnotes) {
                const notes = fieldnotes
                  .inWorkspace(workspaceName)
                  .filter((note) => fieldnotes.matches(note, filterText));
                if (notes.length) {
                  workspaceHasMatch = true;
                  wsList.appendChild(renderFieldnotesGroup(notes));
                }
              }

              if (workspaceHasMatch || personalPlaceholderShown) {
                wsItem.appendChild(wsTitle);
                wsItem.appendChild(wsList);
                tablesList.appendChild(wsItem);
              }
            });

            renderEmptyExternalWorkspaces(filterText);

            /* Starred workspaces to the top, in place. Deliberately here and
               not folded into the sort above: the root rows come from two
               places (the listing, then the externally-backed workspaces that
               listed nothing), and a comparator in the first could never move
               a row the second had yet to create. A stable partition over the
               finished list is the only thing that orders both. */
            if (favourites()) favourites().applyOrder(tablesList);

            // If no matches after filter, show empty message
            // Nothing drawn from a non-empty listing means a filter hid it
            // all — the search or the kind filter (which hides tasks and
            // information_schema even at Default).
            if (
              tablesList.children.length === 0 &&
              (filterText || Object.keys(tree).length)
            ) {
              const noMatch = document.createElement("li");
              noMatch.className =
                "mx-2 rounded border border-dashed border-slate-200 bg-white px-3 py-2 text-xs text-slate-500";
              noMatch.textContent = filterText
                ? "No datasets match your filter."
                : "Every dataset is hidden by the filter.";
              tablesList.appendChild(noMatch);
            }

            // Restore expanded state after rendering
            restoreExpandedState(expandedState);

            // The tree is the only thing that knows the dataset listing has
            // landed, and the Results pane's "load a sample" banner depends on
            // it. Told from here rather than polled for: this fires on the
            // first listing and on every refresh after it, which is exactly
            // when the answer can change.
            if (window.OpteryxLoadSample) window.OpteryxLoadSample.sync();
          };

          // Helper: copy text to clipboard with fallback
          function copyTextToClipboard(text) {
            // The async API is tried first, but a PRESENT clipboard object is
            // not a working one: writeText rejects with NotAllowedError in a
            // page without clipboard permission (embedded previews, some
            // enterprise policies, an iframe without allow="clipboard-write").
            // Falling back only when the object is missing left those cases
            // reporting "Copy failed" while the old execCommand path would
            // have worked, so a rejection falls through to it too.
            if (navigator.clipboard && navigator.clipboard.writeText) {
              return navigator.clipboard
                .writeText(text)
                .catch(() => legacyCopy(text));
            }
            return legacyCopy(text);
          }

          function legacyCopy(text) {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.left = "-9999px";
            document.body.appendChild(ta);
            ta.select();
            try {
              const ok = document.execCommand("copy");
              document.body.removeChild(ta);
              // A false return is a failed copy, not a completed one — the
              // caller's .then() would otherwise claim success.
              return ok ? Promise.resolve(true) : Promise.reject(new Error("copy rejected"));
            } catch (e) {
              document.body.removeChild(ta);
              return Promise.reject(e);
            }
          }

          // Make helper globally available for other modules (e.g., sql_ide.js)
          window.copyTextToClipboard = copyTextToClipboard;

          // SVG icon loader: cache in-progress fetch promises so concurrent calls share the same request
          const _svgIconCache = {};
          // Icons are fetched at runtime, so they need the same deploy stamp
          // as the statically-linked assets or a redesigned icon serves stale
          // from cache. Defaults to the page's APP_VERSION; refreshIcons()
          // appends a counter on top of it for local icon-editing loops.
          let _iconRefreshCount = 0;
          window.__iconVersion = window.__APP_VERSION || "";

          // Call this from the console to force icon re-loads after replacing SVG files, e.g. `refreshIcons()`
          window.refreshIcons = function refreshIcons() {
            try {
              _iconRefreshCount += 1;
              window.__iconVersion =
                (window.__APP_VERSION || "0") + "-" + _iconRefreshCount;
              // clear cached promises so next setIcon will re-fetch
              Object.keys(_svgIconCache).forEach(
                (k) => delete _svgIconCache[k],
              );
              // re-run setIcon on all placeholder elements
              document.querySelectorAll(".icon[data-icon]").forEach((el) => {
                const name = el.dataset.icon;
                if (name && typeof setIcon === "function") setIcon(el, name);
              });
              if (isDebug)
                console.debug(
                  "Icons refreshed, version=",
                  window.__iconVersion,
                );
            } catch (e) {
              if (isDebug) console.debug("refreshIcons error", e?.message || e);
            }
          };

          const __iconNameMap = {
            // legacy or alternate names -> actual filenames in static/icons/
            list: "card-list",
            "toggle-on": "type-boolean",
            "action-action-copy": "action-copy",
          };

          function loadSvgIcon(name) {
            if (_svgIconCache[name]) return _svgIconCache[name];
            const p = (async () => {
              // Build candidate names to try (prefer mapped name first to avoid 404 spam)
              const mapped = __iconNameMap[name];
              const candidates =
                mapped && mapped !== name ? [mapped, name] : [name];

              // Try common mount points: /icons/ (served from static/icons/) then /static/icons/ for alternate setups
              // Try a variety of absolute and relative paths to handle different deploy setups
              for (const candidate of candidates) {
                const paths = [
                  `/icons/${candidate}.svg`,
                  `/static/icons/${candidate}.svg`,
                  `icons/${candidate}.svg`,
                  `static/icons/${candidate}.svg`,
                  `./icons/${candidate}.svg`,
                  `./static/icons/${candidate}.svg`,
                ];
                for (const path of paths) {
                  try {
                    // append version to bust caches when requested via refreshIcons()
                    const pathWithVersion =
                      path +
                      (window.__iconVersion
                        ? `?v=${window.__iconVersion}`
                        : "");
                    if (isDebug)
                      console.debug(
                        "[icon] attempting to load",
                        candidate,
                        "from",
                        pathWithVersion,
                      );
                    const res = await fetch(pathWithVersion, {
                      cache: isDebug ? "no-cache" : "default",
                    });
                    if (!res.ok) {
                      if (isDebug)
                        console.debug(
                          "[icon] fetch not ok",
                          candidate,
                          pathWithVersion,
                          res.status,
                        );
                      continue;
                    }
                    const txt = await res.text();
                    if (isDebug)
                      console.debug(
                        "[icon] loaded",
                        candidate,
                        "from",
                        pathWithVersion,
                      );
                    return txt;
                  } catch (e) {
                    if (isDebug)
                      console.debug(
                        "Icon fetch error",
                        candidate,
                        path,
                        e?.message || e,
                      );
                    // try next path
                  }
                }
              }
              console.warn("Could not load icon", name);
              return "";
            })();
            _svgIconCache[name] = p; // store promise immediately to dedupe concurrent calls
            return p;
          }

          // Build an internal app URL, carrying the dev/debug flags across.
          // Navigating out of Studio used to drop ?dev=1, so dev-mock.js never
          // installed on the destination page and it tried to reach the real
          // services — which made any cross-page flow impossible to exercise
          // locally. Only forwards a flag that is already set.
          function appUrl(path, params) {
            const url = new URL(path, window.location.origin);
            Object.keys(params || {}).forEach((key) => {
              const value = params[key];
              if (value != null && value !== "")
                url.searchParams.set(key, value);
            });
            const here = new URLSearchParams(window.location.search);
            ["dev", "debug"].forEach((flag) => {
              const v = here.get(flag);
              if (v) url.searchParams.set(flag, v);
            });
            return url.pathname + url.search;
          }

          function setIcon(btn, name, size) {
            if (isDebug) console.debug("[setIcon] called for", name, btn);
            const px = size || 16;
            loadSvgIcon(name)
              .then((svg) => {
                if (!svg) {
                  if (isDebug)
                    console.debug("[setIcon] no svg found for", name);
                  return;
                }
                btn.innerHTML = svg;
                // ensure icon inherits currentColor
                const svgEl = btn.querySelector("svg");
                if (svgEl) {
                  svgEl.setAttribute("aria-hidden", "true");
                  svgEl.style.verticalAlign = "middle";
                  svgEl.style.width = `${px}px`;
                  svgEl.style.height = `${px}px`;
                  // Ensure SVG paths inherit currentColor so icons can be colored via CSS (e.g., .status-dot-success)
                  try {
                    svgEl.style.fill = "currentColor";
                  } catch (e) {}
                  try {
                    // Also update child shapes so explicit fill/stroke attributes inherit currentColor
                    svgEl
                      .querySelectorAll("path, rect, circle, ellipse, polygon")
                      .forEach((p) => {
                        try {
                          const curFill = (
                            p.getAttribute("fill") || ""
                          ).toLowerCase();
                          const hasStroke = p.hasAttribute("stroke");
                          if (hasStroke)
                            p.setAttribute("stroke", "currentColor");
                          if (curFill && curFill !== "none")
                            p.setAttribute("fill", "currentColor");
                        } catch (e) {
                          /* ignore per-shape errors */
                        }
                      });
                  } catch (e) {}
                  if (isDebug)
                    console.debug("[setIcon] injected svg for", name);
                }
              })
              .catch((err) => {
                if (isDebug)
                  console.debug("[setIcon] error", name, err?.message || err);
              });
          }

          // Ensure an icon is rendered, with an <img> fallback if the SVG loader doesn't inject an SVG within a short timeout.
          function ensureIcon(el, name, timeout = 250) {
            try {
              if (typeof setIcon === "function") setIcon(el, name);
            } catch (e) {}
            setTimeout(() => {
              try {
                // If the SVG loader didn't inject an <svg>, use an <img> fallback
                if (!el.querySelector || !el.querySelector("svg")) {
                  const img = document.createElement("img");
                  img.src = `/icons/${name}.svg`;
                  img.alt = "";
                  img.setAttribute("aria-hidden", "true");
                  img.style.width =
                    el.style && el.style.width ? el.style.width : "16px";
                  img.style.height =
                    el.style && el.style.height ? el.style.height : "16px";
                  img.style.verticalAlign = "middle";
                  // Grey the raster fallback so it matches text-slate-400 rather than default black
                  img.style.filter = "grayscale(1) brightness(0.6)";
                  img.style.opacity = "0.85";
                  el.innerHTML = "";
                  el.appendChild(img);
                  if (isDebug)
                    console.debug(
                      "[ensureIcon] inserted <img> fallback for",
                      name,
                      el,
                    );
                }
              } catch (err) {
                if (isDebug)
                  console.debug(
                    "[ensureIcon] error",
                    name,
                    err?.message || err,
                  );
              }
            }, timeout);
          }

          // Row overflow menu (the ⋮ on a dataset row). One menu is open at a
          // time and it is appended to <body> with position:fixed rather than
          // to the row: the sidebar tree scrolls, and an absolutely-positioned
          // child would be clipped by that scroll container's overflow — the
          // same trap that once made the save-results dropdown invisible.
          // Items are [{ label, icon, onSelect }].
          let openTreeMenu = null;
          const closeRowMenu = () => {
            if (!openTreeMenu) return;
            const { el, anchor } = openTreeMenu;
            openTreeMenu = null;
            if (el && el.parentNode) el.parentNode.removeChild(el);
            if (anchor) anchor.setAttribute("aria-expanded", "false");
            document.removeEventListener("pointerdown", onDocPointerDown, true);
            document.removeEventListener("keydown", onMenuKeydown, true);
            window.removeEventListener("scroll", closeRowMenu, true);
            window.removeEventListener("resize", closeRowMenu);
          };
          const onDocPointerDown = (ev) => {
            if (openTreeMenu && openTreeMenu.el.contains(ev.target)) return;
            closeRowMenu();
          };
          const onMenuKeydown = (ev) => {
            if (ev.key === "Escape") {
              ev.stopPropagation();
              const anchor = openTreeMenu && openTreeMenu.anchor;
              closeRowMenu();
              if (anchor) anchor.focus();
            }
          };
          const openRowMenu = (anchor, items) => {
            const wasOpenHere = openTreeMenu && openTreeMenu.anchor === anchor;
            closeRowMenu();
            if (wasOpenHere) return; // second click on the same ⋮ closes it

            const el = document.createElement("div");
            el.className = "menu menu--tree";
            el.setAttribute("role", "menu");
            items.forEach((item) => {
              const btn = document.createElement("button");
              btn.type = "button";
              btn.className = "menu__item";
              btn.setAttribute("role", "menuitem");
              const ic = document.createElement("span");
              ic.className = "icon";
              ic.setAttribute("aria-hidden", "true");
              if (typeof setIcon === "function") setIcon(ic, item.icon);
              btn.appendChild(ic);
              const label = document.createElement("span");
              label.textContent = item.label;
              btn.appendChild(label);
              btn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                closeRowMenu();
                item.onSelect();
              });
              el.appendChild(btn);
            });
            document.body.appendChild(el);

            // Right-aligned under the ⋮, flipped above it when the row sits
            // too close to the bottom of the viewport to fit the menu.
            const r = anchor.getBoundingClientRect();
            const h = el.offsetHeight;
            const w = el.offsetWidth;
            const top =
              r.bottom + 4 + h > window.innerHeight && r.top - 4 - h > 0
                ? r.top - 4 - h
                : r.bottom + 4;
            el.style.top = Math.max(4, top) + "px";
            el.style.left =
              Math.max(4, Math.min(r.right - w, window.innerWidth - w - 4)) +
              "px";

            anchor.setAttribute("aria-expanded", "true");
            openTreeMenu = { el, anchor };
            document.addEventListener("pointerdown", onDocPointerDown, true);
            document.addEventListener("keydown", onMenuKeydown, true);
            window.addEventListener("scroll", closeRowMenu, true);
            window.addEventListener("resize", closeRowMenu);
            const first = el.querySelector(".menu__item");
            if (first) first.focus();
          };
          // Shared with sql_ide.js, whose value viewer's Table view uses the
          // same ⋮ menu rather than growing a second one.
          window.openRowMenu = openRowMenu;

          // Expose icon helpers globally for other modules (e.g., sql_ide.js),
          // alongside copyTextToClipboard above. Without this, sql_ide.js's
          // `typeof setIcon === "function"` guards always fell through (these
          // are const-scoped to this IIFE, not globals), so icons rendered from
          // that module silently never received their SVG.
          window.setIcon = setIcon;
          window.ensureIcon = ensureIcon;

          // Make a second-pass attempt to set icons when the window finishes loading in case icons were
          // not requested earlier (e.g., chart-builder loaded after some async setup).
          window.addEventListener("load", () => {
            try {
              const iconsOnPage = Array.from(
                document.querySelectorAll(".icon[data-icon]"),
              ).map((el) => el.dataset.icon);
              if (isDebug) {
                console.debug("Icons present on page:", iconsOnPage);
                iconsOnPage.forEach((name) =>
                  console.debug("Cache entry for", name, !!_svgIconCache[name]),
                );
              }
              document.querySelectorAll(".icon[data-icon]").forEach((el) => {
                const name = el.dataset.icon;
                if (name && typeof setIcon === "function") {
                  // force a load if it wasn't attempted during preload
                  setIcon(el, name);
                }
              });
            } catch (e) {}
          });

          // Preload commonly used icons to avoid repeated fetches on hover
          const _preloadIcons = [
            "action-copy",
            "dots-vertical",
            "align-left",
            "eraser",
            "agent",
            "action-query",
            "action-close",
            "action-run",
            "action-sign-out",
            "pie-chart-fill",
            "download",
            "object-table",
            "object-external-table",
            "object-view",
            "object-virtual",
            "object-materialized-view",
            "object-task",
            "clipboard",
            "filetype-csv",
            "filetype-json",
            "brand-apacheparquet",
            "bookmark",
            "circle",
            "slash-circle",
            "check-circle",
            "x-circle",
            "type-array",
            "type-boolean",
            "type-varbinary",
            "type-double",
            "type-integer",
            "type-decimal",
            "type-varchar",
            "type-date",
            "type-time",
            "type-timestamp",
            "type-interval",
            "type-jsonb",
            "type-unknown",
            "cloud-upload",
            "action-reload",
            "check-circle-fill",
            "record-circle-fill",
            "x-circle-fill",
            "graph-up",
            "database",
            "info-circle",
            "exclamation-triangle",
            "chevron-right",
            "stars",
          ];
          Promise.all(_preloadIcons.map(loadSvgIcon))
            .then(() => {
              // Fill global placeholders that exist at initial load
              try {
                document.querySelectorAll(".icon[data-icon]").forEach((el) => {
                  const name = el.dataset.icon;
                  if (name && typeof setIcon === "function") setIcon(el, name);
                });
              } catch (e) {}
            })
            .catch(() => {});

          renderTree();

          // Wire up filter input
          const filterClear = document.getElementById("dataset-filter-clear");
          const syncFilterClear = () => {
            if (filterClear) {
              filterClear.classList.toggle(
                "hidden",
                !filterInput || !filterInput.value
              );
            }
          };
          if (filterInput) {
            filterInput.addEventListener("input", () => {
              renderTree();
              syncFilterClear();
            });
          }
          if (filterClear) {
            filterClear.addEventListener("click", () => {
              if (!filterInput) return;
              filterInput.value = "";
              filterInput.focus();
              renderTree();
              syncFilterClear();
            });
          }
          syncFilterClear();

          // Re-fetch datasets from OData and rebuild the tree. Shared by the
          // refresh-datasets message (posted after an upload) and the
          // Datasets panel's refresh button, so both stay in sync.
          async function refreshDatasetsTree() {
            {
              try {
                // Re-fetch datasets from OData and rebuild the tree
                const odataToken =
                  typeof tokenManager !== "undefined" &&
                  tokenManager.getAccessToken
                    ? tokenManager.getAccessToken()
                    : null;
                const headers = odataToken
                  ? { Authorization: `Bearer ${odataToken}` }
                  : {};
                console.debug(`[OData] refresh fetch list: ${odataBaseURL}/`);
                const odataResp = await fetch(odataListingURL(), { headers });
                if (!odataResp.ok)
                  throw new Error(`OData returned ${odataResp.status}`);
                const odataData = await odataResp.json();
                // Same as the first paint: take the server's stars before
                // the rebuild below, which re-renders anyway.
                if (window.OpteryxFavourites && window.OpteryxFavourites.hydrate)
                  window.OpteryxFavourites.hydrate(
                    odataData && odataData["Custom.Favourites"],
                  );
                if (window.OpteryxFieldnotes)
                  window.OpteryxFieldnotes.hydrate(odataData);
                const odataItems =
                  odataData && odataData.value ? odataData.value : [];

                const newTables = [];
                const seen = new Set();
                odataItems.forEach((item) => {
                  try {
                    const name = item && item.name;
                    const source = item && item.source;
                    if (!name || typeof name !== "string") return;

                    const type = datasetTypeToken(source);

                    const parts = name.split(".");
                    if (parts.length >= 3) {
                      const workspace = String(parts[0] || "").toLowerCase();
                      const schema = String(parts[1] || "").toLowerCase();
                      const table = parts.slice(2).join(".").toLowerCase();
                      const key = `${workspace}.${schema}.${table}`;
                      if (!seen.has(key)) {
                        seen.add(key);
                        newTables.push({
                          workspace,
                          schema,
                          table,
                          type,
                          // Read role inline — it isn't destructured in this
                          // loop. The bare `role` shorthand used to throw
                          // ReferenceError for every item, so the tree rebuilt
                          // empty on refresh / after an upload.
                          role: item && item.role,
                          policy: item && item.policy,
                          ordered: item && item.ordered,
                          orderBy: item && item.orderBy,
                          orderDirection: item && item.orderDirection,
                        });
                      }
                    }
                  } catch (e) {
                    /* ignore malformed entries */
                  }
                });

                // Update the tree and re-render
                const sortedTables = sortTables(newTables);
                // Rebuild tree
                const newTree = {};
                sortedTables.forEach((t) => {
                  if (!newTree[t.workspace]) newTree[t.workspace] = {};
                  if (!newTree[t.workspace][t.schema])
                    newTree[t.workspace][t.schema] = [];
                  newTree[t.workspace][t.schema].push(t);
                });
                const currentUser = window.opteryx_username || "you";
                if (!newTree["personal"]) newTree["personal"] = {};
                if (!newTree["personal"][currentUser])
                  newTree["personal"][currentUser] = [];

                // Replace tree reference
                Object.keys(tree).forEach((k) => delete tree[k]);
                Object.assign(tree, newTree);

                renderTree();
                if (tablesEmpty) tablesEmpty.classList.add("hidden");
              } catch (err) {
                console.error("Failed to refresh datasets:", err);
                throw err;
              }
            }
          }

          // Listen for messages from the uploader to refresh datasets.
          window.addEventListener("message", (event) => {
            if (event.data && event.data.type === "refresh-datasets") {
              refreshDatasetsTree().catch(() => {});
            }
          });

          // The same signal from ANOTHER tab — today that's the permissions
          // page creating or dropping a workspace. Unlike an upload, that
          // changes the caller's grants, and OData filters its listing by
          // the `policies` claim in the access token. Access tokens live in
          // sessionStorage, so each tab holds its own: this one is still
          // carrying the claim from before the change and would rebuild the
          // tree exactly as it was. Get a new token first, wait for it, and
          // only then re-read the listing.
          //
          // The refresh is best-effort — if it fails, rebuild anyway rather
          // than leaving the tree untouched; a listing one claim behind
          // still beats no refresh at all.
          try {
            if (typeof BroadcastChannel === "function") {
              const datasetChannel = new BroadcastChannel("opteryx");
              datasetChannel.addEventListener("message", async (event) => {
                if (!event.data || event.data.type !== "refresh-datasets")
                  return;
                try {
                  if (
                    typeof tokenManager !== "undefined" &&
                    tokenManager.requestRefresh
                  ) {
                    await tokenManager.requestRefresh("workspace-change");
                  }
                } catch (e) {
                  /* fall through — rebuild with the token we have */
                }
                refreshDatasetsTree().catch(() => {});
              });
            }
          } catch (e) {
            /* no cross-tab channel — the tree still refreshes on next load */
          }

          // Datasets panel refresh button.
          const refreshDatasetsBtn =
            document.getElementById("refresh-datasets-btn");
          if (refreshDatasetsBtn) {
            refreshDatasetsBtn.addEventListener("click", async () => {
              const icon =
                refreshDatasetsBtn.querySelector(".icon[data-icon]");
              refreshDatasetsBtn.disabled = true;
              refreshDatasetsBtn.setAttribute("aria-busy", "true");
              if (icon) icon.classList.add("animate-spin");
              try {
                await refreshDatasetsTree();
              } catch (e) {
                /* already logged */
              } finally {
                refreshDatasetsBtn.disabled = false;
                refreshDatasetsBtn.removeAttribute("aria-busy");
                if (icon) icon.classList.remove("animate-spin");
              }
            });
          }

          // Periodic resource refresh: check every 5 minutes for dataset changes
          let lastResourceHash = null;

          const checkResourcesForChanges = async () => {
            try {
              // Fetch datasets from OData
              console.debug(`[OData] periodic fetch list: ${odataBaseURL}/`);
              const odataResp = await fetchWithAuth(odataListingURL());
              if (!odataResp.ok)
                throw new Error(`OData returned ${odataResp.status}`);
              const odataData = await odataResp.json();
              // Stars starred or unstarred on another device arrive here.
              // The dataset hash below does not see them, so a change in
              // the stars alone is re-rendered explicitly, once, further
              // down; when the datasets changed too, the rebuild there
              // covers it and this must not draw the tree twice.
              const favouritesChanged =
                window.OpteryxFavourites && window.OpteryxFavourites.hydrate
                  ? window.OpteryxFavourites.hydrate(
                      odataData && odataData["Custom.Favourites"],
                    )
                  : false;
              const odataItems =
                odataData && odataData.value ? odataData.value : [];

              // Create a hash of current datasets to detect changes
              const resourceKeys = odataItems
                .map((it) => it && it.name)
                .filter(Boolean)
                .sort()
                .join("|");

              // Fieldnotes added or removed elsewhere, on the same terms.
              const fieldnotesChanged = window.OpteryxFieldnotes
                ? window.OpteryxFieldnotes.hydrate(odataData)
                : false;

              if (
                (favouritesChanged || fieldnotesChanged) &&
                lastResourceHash === resourceKeys
              )
                renderTree();

              if (lastResourceHash !== resourceKeys) {
                lastResourceHash = resourceKeys;

                // Datasets changed, rebuild tree
                const newTables = [];
                const seen = new Set();
                odataItems.forEach((item) => {
                  try {
                    const name = item && item.name;
                    const source = item && item.source;
                    if (!name || typeof name !== "string") return;

                    const type = datasetTypeToken(source);

                    const parts = name.split(".");
                    if (parts.length >= 3) {
                      const workspace = String(parts[0] || "").toLowerCase();
                      const schema = String(parts[1] || "").toLowerCase();
                      const table = parts.slice(2).join(".").toLowerCase();
                      const key = `${workspace}.${schema}.${table}`;
                      if (!seen.has(key)) {
                        seen.add(key);
                        newTables.push({
                          workspace,
                          schema,
                          table,
                          type,
                          role: item && item.role,
                          policy: item && item.policy,
                          ordered: item && item.ordered,
                          orderBy: item && item.orderBy,
                          orderDirection: item && item.orderDirection,
                        });
                      }
                    }
                  } catch (e) {
                    /* ignore malformed entries */
                  }
                });

                // Capture expanded state before updating
                const expandedState = captureExpandedState();

                // Update the tree
                const sortedTables = sortTables(newTables);
                const newTree = {};
                sortedTables.forEach((t) => {
                  if (!newTree[t.workspace]) newTree[t.workspace] = {};
                  if (!newTree[t.workspace][t.schema])
                    newTree[t.workspace][t.schema] = [];
                  newTree[t.workspace][t.schema].push(t);
                });
                const currentUser = window.opteryx_username || "you";
                if (!newTree["personal"]) newTree["personal"] = {};
                if (!newTree["personal"][currentUser])
                  newTree["personal"][currentUser] = [];

                // Replace tree reference
                Object.keys(tree).forEach((k) => delete tree[k]);
                Object.assign(tree, newTree);

                // Re-render and restore expanded state
                renderTree();
                restoreExpandedState(expandedState);

                if (tablesEmpty) tablesEmpty.classList.add("hidden");
                console.log("Datasets tree updated (resources changed)");
              }
            } catch (err) {
              console.error("Failed to check for resource changes:", err);
            }
          };

          // Check for changes every 5 minutes (300,000 ms)
          setInterval(checkResourcesForChanges, 300000);

          // Also check once on initial load to establish baseline
          checkResourcesForChanges();

          // Helper: format bytes (local copy to avoid cross-file dependency)
          function formatBytes(bytes, decimals = 2) {
            if (!bytes && bytes !== 0) return "0 Bytes";
            if (bytes === 0) return "0 Bytes";
            const k = 1024;
            const dm = decimals < 0 ? 0 : decimals;
            const sizes = [
              "Bytes",
              "KB",
              "MB",
              "GB",
              "TB",
              "PB",
              "EB",
              "ZB",
              "YB",
            ];
            const i = Math.floor(Math.log(bytes) / Math.log(k));
            return (
              parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + " " + sizes[i]
            );
          }

          // Helper: perform fetch with auth and one automatic retry after attempting a token refresh when a 401 occurs.
          // Best-effort support for tokenManager API surface (tries common refresh method names).
          async function fetchWithAuth(input, init = {}) {
            // Clone init to avoid mutations
            const cfg = Object.assign({}, init);
            // If headers are provided, clone them
            cfg.headers = Object.assign({}, cfg.headers || {});
            // Attach Authorization header when tokenManager provides one
            const getToken =
              typeof tokenManager !== "undefined" && tokenManager.getAccessToken
                ? () => tokenManager.getAccessToken()
                : null;
            const token = getToken ? getToken() : null;
            if (token) cfg.headers["Authorization"] = `Bearer ${token}`;

            let resp;
            try {
              resp = await fetch(input, cfg);
            } catch (err) {
              throw err;
            }

            if (resp && resp.status === 401) {
              // Attempt a single token refresh and retry once.
              //
              // `requestRefresh` MUST come first. It is TokenManager's actual
              // refresh entry point, and it was missing from this chain — so
              // every lookup fell through to `initialize`, which early-returns
              // once initialized. This "retry" therefore re-sent the same
              // expired token and the refresh never happened at all.
              const refreshFn =
                typeof tokenManager !== "undefined"
                  ? tokenManager.requestRefresh ||
                    tokenManager.refreshAccessToken ||
                    tokenManager.refresh ||
                    tokenManager.attemptRefresh ||
                    tokenManager.initialize ||
                    tokenManager.rehydrate
                  : null;
              if (typeof refreshFn === "function") {
                try {
                  // call with the manager as `this` to avoid unbound-initialize errors
                  await refreshFn.call(tokenManager);
                  // Get fresh token and retry
                  const newToken = getToken ? getToken() : null;
                  if (newToken) {
                    cfg.headers = Object.assign({}, cfg.headers || {}, {
                      Authorization: `Bearer ${newToken}`,
                    });
                  } else {
                    // No token after refresh; return original 401 response
                    return resp;
                  }
                  const retryResp = await fetch(input, cfg);
                  return retryResp;
                } catch (e) {
                  console.warn("[fetchWithAuth] token refresh failed", e);
                  return resp;
                }
              }
            }
            return resp;
          }

          // When the page regains focus, try a token refresh (debounced) to avoid 401s during active use.
          (function setupFocusTokenRefresh() {
            try {
              let lastAttempt = 0;
              const MIN_INTERVAL_MS = 30 * 1000; // 30 seconds
              const doRefresh = async () => {
                if (typeof tokenManager === "undefined") return;
                const now = Date.now();
                if (now - lastAttempt < MIN_INTERVAL_MS) return;
                // Nothing to refresh with — don't burn the debounce window.
                if (
                  typeof tokenManager.hasRefreshToken === "function" &&
                  !tokenManager.hasRefreshToken()
                ) {
                  return;
                }
                // Only refresh if the token actually needs it. Waking from
                // sleep with 20 minutes of life left doesn't warrant rotating
                // the refresh token — and every rotation is a window for a
                // lost response to strand the session.
                if (
                  typeof tokenManager.isTokenExpiredOrExpiring === "function" &&
                  !tokenManager.isTokenExpiredOrExpiring()
                ) {
                  return;
                }
                lastAttempt = now;
                // Same missing-`requestRefresh` bug as fetchWithAuth above:
                // this resolved to `initialize`, which no-ops after startup,
                // so the on-focus refresh has never actually refreshed
                // anything. That left a sleeping laptop reliably waking onto
                // an expired token, with recovery deferred to the 401 path.
                const refreshFn =
                  tokenManager.requestRefresh ||
                  tokenManager.refreshAccessToken ||
                  tokenManager.refresh ||
                  tokenManager.attemptRefresh ||
                  tokenManager.initialize ||
                  tokenManager.rehydrate;
                if (typeof refreshFn === "function") {
                  try {
                    await refreshFn.call(tokenManager, "focus");
                    console.debug("[auth] token refresh on focus succeeded");
                  } catch (e) {
                    console.debug("[auth] token refresh on focus failed", e);
                  }
                }
              };
              window.addEventListener("focus", doRefresh);
              document.addEventListener("visibilitychange", () => {
                if (!document.hidden) doRefresh();
              });
            } catch (e) {
              /* ignore */
            }
          })();

          // A column name is only safe to write bare if it looks like an
          // identifier. A view's projection keeps the expression as the column
          // name — `COUNT(*)`, `a + b` — and writing that unquoted produces SQL
          // that either fails to parse or, worse, re-evaluates the expression
          // against the view. Backticks are the Opteryx identifier quote; they
          // carry no escape, so a name containing one falls back to double
          // quotes, where "" escapes.
          //
          // Shared by the tree row menu's "Write query" and the DETAILS panel's
          // per-tag one, so the two can't quote the same column differently.
          function quoteSqlIdentifier(name) {
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return name;
            if (String(name).indexOf("`") === -1) return `\`${name}\``;
            return `"${String(name).replace(/"/g, '""')}"`;
          }

          // Column names for one dataset, for the row menu's "Write query".
          // The dataset tree is built from the OData service document, which
          // lists datasets but carries no column schema, so the names have to
          // be fetched — the same $metadata document the details panel reads,
          // parsed here for names alone.
          //
          // Returns [] rather than throwing when there is nothing usable to
          // name, so the caller has one fallback path (select *) instead of
          // two. A materialized view that has never refreshed is exactly that
          // case: the service sends a single placeholder Property purely to
          // keep the EDMX valid, and projecting it would invent a column.
          async function fetchDatasetMetadataDoc(t) {
            const enc = (x) => encodeURIComponent(String(x));
            const url = `${odataBaseURL}/${enc(t.workspace || "")}/${enc(t.schema || "")}/${enc(t.table || "")}/$metadata`;
            const xmlText = await fetchODataMetadata(url, fetchWithAuth);
            const xmlDoc = new DOMParser().parseFromString(xmlText, "text/xml");
            if (xmlDoc.getElementsByTagName("parsererror").length > 0)
              throw new Error("Failed to parse OData metadata XML");
            return xmlDoc;
          }

          // `SET @name TO ''::TYPE;` lines for each @variable a plain view's
          // definition reads (js/sql-format.js), to go in front of a query
          // written over it: a view whose WHERE reads @ip is a query with a
          // knob, and SELECT * FROM it alone gives no hint the knob exists.
          // "" for anything else — a materialized view's rows are already
          // computed, so its variables were bound when it refreshed.
          function viewVariablePreamble(t, xmlDoc) {
            if (datasetTypeToken(t.type) !== "view") return "";
            if (!window.OpteryxSql || !OpteryxSql.variableDeclarations) return "";
            const anns = xmlDoc.getElementsByTagNameNS(
              "http://docs.oasis-open.org/odata/ns/edm",
              "Annotation",
            );
            for (let i = 0; i < anns.length; i++) {
              if (anns[i].getAttribute("Term") === "Custom.Definition") {
                return OpteryxSql.variableDeclarations(
                  anns[i].getAttribute("String") || "",
                );
              }
            }
            return "";
          }

          // Select top 50 on a plain view: the same preamble, which costs a
          // $metadata fetch, so only views pay it. Never throws — no
          // preamble is still a runnable statement.
          async function fetchViewVariablePreamble(t) {
            if (datasetTypeToken(t.type) !== "view") return "";
            try {
              return viewVariablePreamble(t, await fetchDatasetMetadataDoc(t));
            } catch (e) {
              return "";
            }
          }

          // { names, preamble }: the column names for "Write query", plus the
          // view-variable preamble from the same $metadata document.
          async function fetchDatasetColumnNames(t) {
            const xmlDoc = await fetchDatasetMetadataDoc(t);
            const preamble = viewVariablePreamble(t, xmlDoc);
            const names = datasetColumnNames(t, xmlDoc);
            return { names, preamble };
          }

          function datasetColumnNames(t, xmlDoc) {
            if (datasetTypeToken(t.type) === "materialized-view") {
              const anns = xmlDoc.getElementsByTagNameNS(
                "http://docs.oasis-open.org/odata/ns/edm",
                "Annotation",
              );
              for (let i = 0; i < anns.length; i++) {
                if (
                  anns[i].getAttribute("Term") ===
                    "Custom.MaterializedView.Materialized" &&
                  anns[i].getAttribute("Bool") === "false"
                ) {
                  return [];
                }
              }
            }

            const properties = xmlDoc.getElementsByTagNameNS(
              "http://docs.oasis-open.org/odata/ns/edm",
              "Property",
            );
            const names = [];
            for (let i = 0; i < properties.length; i++) {
              const name = properties[i].getAttribute("Name");
              if (name) names.push(name);
            }

            // A view whose catalog object carries no schema gets the same
            // single-column placeholder an unrefreshed MV does -- one
            // Edm.String Property named "id", emitted purely so the EDMX has
            // a key -- but with no annotation saying so. Projecting it writes
            // `SELECT id FROM the_view`, which names a column the view does
            // not have and fails on run. The placeholder is only ever this
            // exact shape, so match it and fall back to `*`; a real view that
            // genuinely projects a lone string `id` gets `*` too, which
            // selects the same thing.
            if (
              datasetTypeToken(t.type) === "view" &&
              names.length === 1 &&
              names[0] === "id" &&
              properties[0].getAttribute("Type") === "Edm.String"
            ) {
              return [];
            }

            return names;
          }

          // Renders dataset details into #table-details-panel (.ds-details) in the sidebar.
          // Fetches OData $metadata to get columns and snapshot info.
          async function showTableDetailsPanel(t) {
            const panel = document.getElementById("table-details-panel");
            if (!panel) return;
            // Read by sql_ide.js's captureStudioView, so a management page's
            // ✕ can bring this selection back.
            panel.dataset.fullName =
              `${t.workspace}.${t.schema}.${t.table}`.toLowerCase();

            // Copy-on-dblclick for column rows. panel.innerHTML is rebuilt
            // on every call (once per dataset click), so attach this once,
            // delegated, rather than re-binding a listener per column per
            // click — same reasoning as the results-table copy handler in
            // sql_ide.js.
            if (!panel.dataset.dblclickBound) {
              panel.dataset.dblclickBound = "true";
              panel.addEventListener("dblclick", (ev) => {
                const row = ev.target.closest("[data-col-name]");
                if (!row || !panel.contains(row)) return;
                const colName = row.dataset.colName;
                if (!colName) return;
                copyTextToClipboard(colName)
                  .then(() => {
                    const originalBg = row.style.backgroundColor;
                    row.style.backgroundColor = "rgba(254,119,1,0.15)";
                    setTimeout(() => {
                      row.style.backgroundColor = originalBg;
                    }, 200);
                    if (typeof showInfo === "function")
                      showInfo(`Copied "${colName}" to clipboard.`);
                  })
                  .catch(() => {
                    if (typeof showInfo === "function")
                      showInfo("Copy failed.");
                  });
              });
            }

            // Copy-the-whole-view-SQL button. Same once-delegated pattern as
            // the column dblclick handler above — the text itself is stashed
            // on panel.dataset by the render step below (formatted SQL isn't
            // otherwise available once panel.innerHTML has replaced the DOM).
            if (!panel.dataset.copyDefBound) {
              panel.dataset.copyDefBound = "true";
              panel.addEventListener("click", (ev) => {
                // Expand/collapse rides on the same delegated listener: the
                // panel's innerHTML is replaced on every dataset selection,
                // so anything bound to the button itself would be lost.
                const toggle = ev.target.closest('[data-action="toggle-def"]');
                if (toggle && panel.contains(toggle)) {
                  const pre = panel.querySelector(".ds-details-def-sql");
                  if (!pre) return;
                  const clamped = pre.classList.toggle("is-clamped");
                  toggle.textContent = clamped ? "Show all" : "Show less";
                  toggle.setAttribute("aria-expanded", String(!clamped));
                  return;
                }
                // Snapshot tags: same reason as toggle-def above — the
                // button is re-rendered with the panel, so the listener has to
                // live on the panel rather than on the button.
                const tagToggle = ev.target.closest('[data-action="toggle-tags"]');
                if (tagToggle && panel.contains(tagToggle)) {
                  const list = panel.querySelector("#ds-details-tags");
                  if (!list) return;
                  const expanded =
                    tagToggle.getAttribute("aria-expanded") === "true";
                  const preview = parseInt(tagToggle.dataset.preview, 10) || 3;
                  const rows = list.querySelectorAll("li");
                  for (let r = preview; r < rows.length; r++) {
                    rows[r].hidden = expanded;
                  }
                  tagToggle.setAttribute("aria-expanded", String(!expanded));
                  tagToggle.textContent = expanded
                    ? `Show ${tagToggle.dataset.hiddenCount} more`
                    : "Show fewer";
                  // The glyphs on the revealed rows are already drawn: the
                  // icon pass after render walks the whole panel, and
                  // querySelectorAll doesn't skip [hidden] elements.
                  return;
                }
                // Per-tag "Write query": the same glyph and the same kind of
                // statement the tree row menu writes, pinned to the tag with
                // `VERSION AS OF`. It only writes — nothing here runs, so a
                // click on a tag can't kick off a scan of an old snapshot.
                const tagQuery = ev.target.closest('[data-action="tag-query"]');
                if (tagQuery && panel.contains(tagQuery)) {
                  const tagName = tagQuery.dataset.tag || "";
                  const target = panel.dataset.tagQueryTarget || "";
                  if (!tagName || !target) return;
                  if (typeof setSqlEditorValue !== "function") {
                    if (typeof showInfo === "function")
                      showInfo("Editor not ready yet.");
                    return;
                  }
                  const projection =
                    panel.dataset.tagQueryProjection || "*";
                  // A tag is a string literal in the SQL. The catalog doesn't
                  // allow a quote in a tag name, but the doubling costs
                  // nothing and this string becomes SQL.
                  const literal = tagName.replace(/'/g, "''");
                  setSqlEditorValue(
                    `SELECT\n  ${projection}\nFROM\n  ${target}\nVERSION AS OF\n  '${literal}'\nLIMIT\n  50;`,
                  );
                  if (typeof showInfo === "function")
                    showInfo(`Query written to editor for tag "${tagName}".`);
                  return;
                }
                const btn = ev.target.closest('[data-action="copy-def"]');
                if (!btn || !panel.contains(btn)) return;
                const sql = panel.dataset.viewDefinitionText;
                if (!sql) return;
                copyTextToClipboard(sql)
                  .then(() => {
                    // Beat the SQL block orange — the button says "Copy", the
                    // flash says *what* got copied. Restart the animation from
                    // scratch on repeat clicks: removing the class and reading
                    // offsetWidth forces the reflow that makes re-adding it
                    // replay rather than no-op.
                    const pre = panel.querySelector(".ds-details-def-sql");
                    if (pre) {
                      pre.classList.remove("ds-details-def-sql--copied");
                      void pre.offsetWidth;
                      pre.classList.add("ds-details-def-sql--copied");
                      pre.addEventListener(
                        "animationend",
                        () =>
                          pre.classList.remove("ds-details-def-sql--copied"),
                        { once: true },
                      );
                    }
                    if (typeof showInfo === "function")
                      showInfo("Copied view SQL to clipboard.");
                  })
                  .catch(() => {
                    if (typeof showInfo === "function")
                      showInfo("Copy failed.");
                  });
              });
            }

            const parts = [];
            if (t.workspace) parts.push(t.workspace);
            if (t.schema) parts.push(t.schema);
            if (t.table) parts.push(t.table);
            const fullName = parts.join(".").toLowerCase();
            // Panel is narrow — show schema.table, not workspace.schema.table.
            const displayName = parts.slice(-2).join(".").toLowerCase();

            const esc = (s) =>
              String(s).replace(
                /[&<>"']/g,
                (c) =>
                  ({
                    "&": "&amp;",
                    "<": "&lt;",
                    ">": "&gt;",
                    '"': "&quot;",
                    "'": "&#39;",
                  })[c],
              );

            // Minimal markdown subset for dataset descriptions: bold, italic, links, line
            // breaks, inline code. Input is HTML-escaped first, so only the tags we emit
            // below can reach the DOM.
            const mdLite = (s) => {
              let out = esc(s);
              // Pull code spans out before other rules run, so `SELECT * FROM x` or
              // `[a]` inside backticks isn't misread as emphasis/link syntax.
              const codeSpans = [];
              out = out.replace(/`([^`]+)`/g, (_, code) => {
                codeSpans.push(code);
                return ` ${codeSpans.length - 1} `;
              });
              out = out.replace(
                /\[([^\[\]]+)\]\((https?:\/\/[^\s()]+|mailto:[^\s()]+)\)/g,
                (_, text, url) =>
                  `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`,
              );
              out = out.replace(/\*\*([^*]+)\*\*|__([^_]+)__/g, (_, a, b) => `<strong>${a || b}</strong>`);
              out = out.replace(/\*([^*]+)\*|_([^_]+)_/g, (_, a, b) => `<em>${a || b}</em>`);
              out = out.replace(/\n/g, "<br>");
              out = out.replace(/ (\d+) /g, (_, i) => `<code>${codeSpans[i]}</code>`);
              return out;
            };

            const formatSize = (bytes) => {
              if (bytes === null || bytes === undefined) return "-";
              const b = Number(bytes);
              if (!isFinite(b)) return "-";
              if (b === 0) return "0 B";
              if (b < 1024) return `${b} B`;
              if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`;
              if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
              if (b < 1024 ** 4) return `${(b / 1024 ** 3).toFixed(2)} GB`;
              return `${(b / 1024 ** 4).toFixed(2)} TB`;
            };

            const formatUpdatedAgo = (d) => {
              if (!d) return "-";
              const date = new Date(d);
              if (Number.isNaN(date.getTime())) return "-";
              const diffSec = Math.max(
                0,
                Math.floor((Date.now() - date.getTime()) / 1000),
              );
              if (diffSec < 10) return "just now";
              if (diffSec < 60) return `${diffSec}s ago`;
              if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
              if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
              const days = Math.floor(diffSec / 86400);
              if (days < 30) return `${days}d ago`;
              const day = date.getDate();
              const month = date
                .toLocaleString("en-US", { month: "short" })
                .toUpperCase();
              return `${day} ${month} ${date.getFullYear()}`;
            };

            // Mark active in tree
            document
              .querySelectorAll(".tree-row.leaf.active")
              .forEach((el) => el.classList.remove("active"));
            // Mark the details panel non-empty
            panel.classList.remove("empty");

            // A materialized view is deliberately NEITHER of these. It is a
            // real, physical table — it has snapshots, a row count, a size and
            // a managed column schema — so every branch keyed off these two
            // flags below (the rows/size/updated grid, the column list) has to
            // put it on the table path. Only the badge icon and label differ.
            const objType = datasetTypeToken(t.type);
            const isView = objType === "view";
            const isVirtual = objType === "virtual";
            const isMaterializedView = objType === "materialized-view";
            // A task has no storage at all -- no snapshot, so no rows, no size
            // and no updated time. Those three rendered as a column of dashes,
            // which says "we looked and found nothing" about an object that
            // cannot have them in the first place.
            const isTask = objType === "task";
            // A property graph has no storage either. What it has is a SHAPE:
            // its vertex and edge tables, which its own name reads as, and
            // which this panel draws instead of the rows/size grid.
            const isPropertyGraph = objType === "property-graph";
            // Set once the annotations are parsed, below: an MV that exists in
            // the catalog but has never been refreshed. It has SQL and sources
            // but no schema, no rows and no size, so the table-shaped parts of
            // this panel would be a column of dashes and a fabricated column.
            let mvAwaitingFirstRefresh = false;

            // Show skeleton while loading
            panel.innerHTML = `
              <div class="ds-details-head">
                <span class="ds-details-name" title="${esc(fullName)}">${esc(displayName)}</span>
              </div>
              <div class="ds-details-desc" style="color:var(--ide-text-muted);font-size:11px">Loading&hellip;</div>
            `;

            try {
              const enc = (s) => encodeURIComponent(String(s));
              const odataUrl = `${odataBaseURL}/${enc(t.workspace || "")}/${enc(t.schema || "")}/${enc(t.table || "")}/$metadata`;
              const xmlText = await fetchODataMetadata(
                odataUrl,
                fetchWithAuth,
              );
              const parser = new DOMParser();
              const xmlDoc = parser.parseFromString(xmlText, "text/xml");
              if (xmlDoc.getElementsByTagName("parsererror").length > 0)
                throw new Error("Failed to parse OData metadata XML");

              // Columns that carry a declared relationship, so the list below
              // can mark them. Parsed by the shared reader so this panel and
              // the SQL reference popover cannot disagree about which columns
              // are marked.
              const foreignKeyColumns =
                typeof readODataForeignKeyColumns === "function"
                  ? readODataForeignKeyColumns(xmlDoc)
                  : new Map();
              // The other direction: columns something else points AT. Found by
              // searching, not by a mirrored row -- see the design's §3.3.
              const referencedByColumns =
                typeof readODataReferencedByColumns === "function"
                  ? readODataReferencedByColumns(xmlDoc)
                  : new Map();

              // Columns
              const properties = xmlDoc.getElementsByTagNameNS(
                "http://docs.oasis-open.org/odata/ns/edm",
                "Property",
              );
              const columns = [];
              // Fallback only — Custom.OriginalType below is the real answer.
              // Every value here is spelled as a platform type, because that
              // is the vocabulary the rest of the UI reasons about; inventing
              // names outside it (BIGINT, DOUBLE, BOOLEAN, INTEGER) would put
              // a type on screen that the platform has no such thing as. The
              // platform set is exactly: TIMESTAMP, TIME, DATE, VARCHAR,
              // NVARCHAR, DECIMAL, BOOL, ARRAY, VECTOR, INTERVAL, VARBINARY,
              // INT8/16/32/64, UINT8/16/32/64, FLOAT32/64, IPV4, VARIANT —
              // some carrying detail, e.g. VECTOR(384), DECIMAL(18,2).
              const typeMap = {
                "Edm.String": "VARCHAR",
                "Edm.Guid": "VARCHAR",
                "Edm.SByte": "INT8",
                "Edm.Byte": "UINT8",
                "Edm.Int16": "INT16",
                "Edm.Int32": "INT32",
                "Edm.Int64": "INT64",
                "Edm.Single": "FLOAT32",
                "Edm.Double": "FLOAT64",
                "Edm.Decimal": "DECIMAL",
                "Edm.Boolean": "BOOL",
                "Edm.Date": "DATE",
                "Edm.DateTime": "TIMESTAMP",
                "Edm.DateTimeOffset": "TIMESTAMP",
                "Edm.Time": "TIME",
                "Edm.Duration": "INTERVAL",
                "Edm.Binary": "VARBINARY",
              };
              for (let i = 0; i < properties.length; i++) {
                const prop = properties[i];
                const name = prop.getAttribute("Name");
                const type = prop.getAttribute("Type");
                if (!name || !type) continue;
                let normalized =
                  typeMap[type] || type.split(".").pop().toUpperCase();
                if (/^Collection\(/i.test(String(type))) normalized = "ARRAY";
                // Check for OriginalType annotation
                const propAnns = prop.getElementsByTagNameNS(
                  "http://docs.oasis-open.org/odata/ns/edm",
                  "Annotation",
                );
                const stats = {};
                // The column's embedding index (CREATE EMBEDDING INDEX), if
                // it has one: odata puts the index name and the embedder on
                // the indexed text column, and never declares the index's
                // own hidden VECTOR column.
                let embeddingIndex = null;
                for (let j = 0; j < propAnns.length; j++) {
                  const ann = propAnns[j];
                  const term = ann.getAttribute("Term");
                  if (term === "Custom.OriginalType") {
                    const ot = ann.getAttribute("String");
                    if (ot) normalized = ot.toUpperCase();
                  } else if (term === "Custom.EmbeddingIndex") {
                    const v = ann.getAttribute("String");
                    if (v) embeddingIndex = { ...(embeddingIndex || {}), name: v };
                  } else if (term === "Custom.EmbeddingIndex.Model") {
                    const v = ann.getAttribute("String");
                    if (v) embeddingIndex = { ...(embeddingIndex || {}), model: v };
                  } else if (term === "Custom.Statistics.Min") {
                    stats.min = ann.getAttribute("String");
                  } else if (term === "Custom.Statistics.Max") {
                    stats.max = ann.getAttribute("String");
                  } else if (term === "Custom.Statistics.ContentType") {
                    // Text columns only: what most values hold (email, url…),
                    // from the catalog's content profiles.
                    stats.contentType = ann.getAttribute("String");
                  } else if (term === "Custom.Statistics.ContentTypeShare") {
                    stats.contentTypeShare = Number(ann.getAttribute("Decimal"));
                  } else if (term === "Custom.Statistics.CIDR") {
                    // Address columns only: the smallest block enclosing the
                    // column's min and max. Their Min/Max are dotted-decimal,
                    // not numbers, so the range branch below cannot render
                    // them — this is what an IPv4 column shows instead.
                    stats.cidr = ann.getAttribute("String");
                  } else if (term === "Custom.Statistics.NullCount") {
                    const v = ann.getAttribute("Int");
                    stats.nullCount = v ? parseInt(v, 10) : 0;
                  } else if (term === "Custom.Statistics.DistinctValueCount") {
                    const v = ann.getAttribute("Int");
                    stats.distinctCount = v ? parseInt(v, 10) : 0;
                    stats.distinctIsEstimate = false;
                  } else if (
                    term === "Custom.Statistics.DistinctValueCountEstimate"
                  ) {
                    const v = ann.getAttribute("Int");
                    stats.distinctCount = v ? parseInt(v, 10) : 0;
                    stats.distinctIsEstimate = true;
                  } else if (
                    term === "Custom.Statistics.ElementDistinctValueCount"
                  ) {
                    // ARRAY columns: distinct ELEMENTS pooled across every
                    // row's list, which is a different number from distinct
                    // lists. Kept in its own field so the wording can say
                    // which one it is.
                    const v = ann.getAttribute("Int");
                    stats.elementCount = v ? parseInt(v, 10) : 0;
                    stats.elementIsEstimate = false;
                  } else if (
                    term === "Custom.Statistics.ElementDistinctValueCountEstimate"
                  ) {
                    const v = ann.getAttribute("Int");
                    stats.elementCount = v ? parseInt(v, 10) : 0;
                    stats.elementIsEstimate = true;
                  } else if (term === "Custom.Statistics.Distribution") {
                    const collection = ann.getElementsByTagNameNS(
                      "http://docs.oasis-open.org/odata/ns/edm",
                      "Collection",
                    )[0];
                    if (collection) {
                      const ints = collection.getElementsByTagNameNS(
                        "http://docs.oasis-open.org/odata/ns/edm",
                        "Int",
                      );
                      stats.distribution = [];
                      for (let k = 0; k < ints.length; k++) {
                        stats.distribution.push(
                          parseInt(ints[k].textContent, 10),
                        );
                      }
                    }
                  }
                }
                columns.push({
                  name,
                  type_normalized: normalized,
                  stats,
                  embeddingIndex:
                    embeddingIndex && embeddingIndex.name ? embeddingIndex : null,
                });
              }

              // EntitySet annotations
              const entitySet = xmlDoc.getElementsByTagNameNS(
                "http://docs.oasis-open.org/odata/ns/edm",
                "EntitySet",
              )[0];
              let lastModified = null;
              let author = null;
              let definition = null;
              // Set alongside `definition` below, once formatted — kept at
              // this scope (not the `if (definition)` block's) so the
              // copy-button click handler, bound once near the top of this
              // function, can read it after panel.innerHTML replaces the DOM.
              let formattedDefinitionForCopy = null;
              let role = null;
              let description = null;
              let commitMessage = null;
              let snapshot = {};
              let sortOrderColumn = null;
              let sortOrderDirection = null;
              // Materialized-view-only facts. The service sends SourceTables as
              // one comma-joined String (not an EDM Collection) — see
              // Custom.MaterializedView.SourceTables in odata.opteryx's
              // interface.py — so it is split back apart here.
              let mvSourceTables = [];
              let mvLastRefreshed = null;
              let mvLastRefreshStatus = null;
              // Has the MV ever been built? Defaults true so a service that
              // doesn't send the annotation keeps the old behaviour; only an
              // explicit "false" claims the columns are a placeholder.
              let mvMaterialized = true;
              // Snapshot tags. Custom.Tags is an EDM Collection of Records
              // (NOT the comma-joined String that SourceTables above uses):
              // the Manage Dataset page reads the same document and needs a
              // snapshot id and creator per tag, which a flat list can't
              // carry. This panel draws only the names.
              let tags = [];
              // A task's registration record. `taskSuspended` starts null and
              // not false: the service emits Custom.Task.Suspended
              // unconditionally, so null means "this service never said" while
              // false means "running" -- and only the latter is a fact.
              let taskCreatedBy = null;
              let taskLastFiredAt = null;
              let taskLastFiredStatus = null;
              let taskSuspended = null;
              let taskSuspendedBy = null;

              if (entitySet) {
                const anns = entitySet.getElementsByTagNameNS(
                  "http://docs.oasis-open.org/odata/ns/edm",
                  "Annotation",
                );
                for (let i = 0; i < anns.length; i++) {
                  const term = anns[i].getAttribute("Term");
                  if (term === "Custom.LastModified")
                    lastModified = anns[i].getAttribute("String");
                  else if (term === "Custom.Author")
                    author = anns[i].getAttribute("String");
                  else if (term === "Custom.Definition")
                    definition = anns[i].getAttribute("String");
                  else if (term === "Custom.Role")
                    role = anns[i].getAttribute("String");
                  else if (term === "Custom.Description")
                    description = anns[i].getAttribute("String");
                  else if (term === "Custom.Snapshot.CommitMessage")
                    commitMessage =
                      typeof window.tidyODataCommitMessage === "function"
                        ? window.tidyODataCommitMessage(anns[i].getAttribute("String"))
                        : anns[i].getAttribute("String");
                  else if (term === "Custom.Snapshot.TotalRecords") {
                    const v = anns[i].getAttribute("Int");
                    snapshot.total_records = v ? parseInt(v, 10) : null;
                  } else if (term === "Custom.Snapshot.TotalDataSize") {
                    const v = anns[i].getAttribute("Int");
                    snapshot.total_data_size = v ? parseInt(v, 10) : null;
                  } else if (term === "Custom.SortOrder.Column") {
                    sortOrderColumn = anns[i].getAttribute("String");
                  } else if (term === "Custom.SortOrder.Direction") {
                    sortOrderDirection = anns[i].getAttribute("String");
                  } else if (
                    term === "Custom.MaterializedView.SourceTables"
                  ) {
                    mvSourceTables = String(anns[i].getAttribute("String") || "")
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean);
                  } else if (term === "Custom.MaterializedView.LastRefreshed") {
                    const v = anns[i].getAttribute("Int");
                    mvLastRefreshed = v ? parseInt(v, 10) : null;
                  } else if (
                    term === "Custom.MaterializedView.LastRefreshStatus"
                  ) {
                    mvLastRefreshStatus = anns[i].getAttribute("String");
                  } else if (
                    term === "Custom.MaterializedView.Materialized"
                  ) {
                    mvMaterialized = anns[i].getAttribute("Bool") !== "false";
                  } else if (term === "Custom.Task.CreatedBy") {
                    taskCreatedBy = anns[i].getAttribute("String");
                  } else if (term === "Custom.Task.LastFiredAt") {
                    const v = anns[i].getAttribute("Int");
                    taskLastFiredAt = v ? parseInt(v, 10) : null;
                  } else if (term === "Custom.Task.LastFiredStatus") {
                    taskLastFiredStatus = anns[i].getAttribute("String");
                  } else if (term === "Custom.Task.Suspended") {
                    taskSuspended = anns[i].getAttribute("Bool") === "true";
                  } else if (term === "Custom.Task.SuspendedBy") {
                    taskSuspendedBy = anns[i].getAttribute("String");
                  } else if (term === "Custom.Tags") {
                    // Shared with manage-dataset.html so the two surfaces
                    // can't disagree about the shape — see js/odata-metadata.js.
                    tags =
                      typeof window.readODataTagRecords === "function"
                        ? window.readODataTagRecords(anns[i])
                        : [];
                  }
                }
              }

              mvAwaitingFirstRefresh = isMaterializedView && !mvMaterialized;

              const records =
                snapshot.total_records != null
                  ? Number(snapshot.total_records).toLocaleString()
                  : "-";
              const size = formatSize(snapshot.total_data_size);
              const updated = formatUpdatedAgo(lastModified);

              // Build panel HTML using .ds-details-* classes
              const objIcon = datasetTypeIconName(objType);
              const objLabel = datasetTypeLabel(objType);
              // The engine's own success stamp is "succeeded" (opteryx-core's
              // insert.pyx: mark_materialized_view_refreshed(..., status=
              // "succeeded")), not "success" — comparing against the latter
              // meant every SUCCESSFUL refresh was treated as a failure and
              // rendered in red. Both spellings are accepted here so an older
              // service that does send "success" isn't newly wrong.
              const REFRESH_OK = ["succeeded", "success"];
              const mvRefreshFailed =
                isMaterializedView &&
                !!mvLastRefreshStatus &&
                REFRESH_OK.indexOf(
                  String(mvLastRefreshStatus).trim().toLowerCase(),
                ) === -1;

              let roleBadgeHtml = "";
              if (role) {
                const roleLower = String(role).toLowerCase();
                if (roleLower === "owner") {
                  roleBadgeHtml = `
                    <span class="ds-details-badge">
                      <span class="icon" data-icon="owned" data-icon-size="9" style="width:9px;height:9px;display:inline-flex"></span>
                      <span>Owner</span>
                    </span>
                  `;
                } else {
                  roleBadgeHtml = `<span class="ds-details-badge">${esc(roleLower.charAt(0).toUpperCase() + roleLower.slice(1))}</span>`;
                }
              }

              let html = `
                <div class="ds-details-head">
                  <span class="ds-details-name" title="${esc(fullName)}">${esc(displayName)}</span>
                </div>
                <div class="ds-details-badges">
                  <span class="ds-details-badge">
                    <span class="icon" data-icon="${objIcon}" data-icon-size="9" style="width:9px;height:9px;display:inline-flex"></span>
                    <span>${objLabel}</span>
                  </span>
                  ${roleBadgeHtml}
                  ${
                    mvRefreshFailed
                      ? `<span class="ds-details-badge ds-details-badge--error" title="Last refresh: ${esc(mvLastRefreshStatus)}">Error</span>`
                      : ""
                  }
                </div>
              `;

              if (description) {
                html += `<div class="ds-details-desc">${mdLite(description)}</div>`;
              }

              const commitMsgHtml = commitMessage
                ? `<dd class="ds-details-commit-msg">${mdLite(commitMessage)}</dd>`
                : "";

              // Custom.Definition, rendered identically for the two kinds that
              // have one: a plain view (where the SQL *is* the object) and a
              // materialized view (where it is the recipe the refresh reruns).
              // Sets formattedDefinitionForCopy as a side effect, which is what
              // the delegated copy-button handler reads back off the panel.
              const definitionSectionHtml = (rawDefinitionSql) => {
                // `@ ip` -> `@ip`: definitions saved after an older format
                // pass carry the sigil split from the name.
                const definitionSql =
                  window.OpteryxSql && OpteryxSql.joinVariables
                    ? OpteryxSql.joinVariables(rawDefinitionSql)
                    : rawDefinitionSql;
                let formattedDefinition = definitionSql;
                try {
                  if (typeof window.formatSQL === "function") {
                    formattedDefinition = window.formatSQL(definitionSql, {
                      language: "postgresql",
                      keywordCase: "upper",
                      dataTypeCase: "upper",
                      functionCase: "upper",
                      identifierCase: "lower",
                      denseOptions: true,
                      indent: "  ",
                    });
                  }
                } catch (fmtErr) {
                  formattedDefinition = definitionSql;
                }
                formattedDefinitionForCopy = formattedDefinition;
                // Own escaper (not `esc`) skips apostrophes deliberately —
                // this only ever lands in element text content, never an
                // attribute, so unescaped ' is safe, and leaving it intact
                // is what lets the string-literal regex below still match
                // quotes after escaping. Word split mirrors sql_ide.js's
                // highlightSql(): Monaco's operator.sql word list (teal)
                // vs everything else (purple) — see sql-ide-keyword-
                // operator-colors.
                const escForSql = (s) =>
                  String(s).replace(
                    /[&<>"]/g,
                    (c) =>
                      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
                  );
                const highlightDefinitionSql = (sql) => {
                  let out = escForSql(sql);
                  out = out.replace(
                    /'(?:[^'\\]|\\.)*'/g,
                    '<span class="str">$&</span>',
                  );
                  out = out.replace(
                    /\b\d+(?:\.\d+)?\b/g,
                    '<span class="num">$&</span>',
                  );
                  out = out.replace(
                    /\b([A-Za-z_][A-Za-z0-9_]*)(?=\()/g,
                    '<span class="fn">$1</span>',
                  );
                  out = out.replace(
                    /\b(ALL|AND|ANY|BETWEEN|EXISTS|IN|LIKE|NOT|OR|SOME|EXCEPT|INTERSECT|UNION|APPLY|CROSS|FULL|INNER|JOIN|LEFT|OUTER|RIGHT|CONTAINS|FREETEXT|IS|NULL|PIVOT|UNPIVOT|MATCHED)\b/g,
                    '<span class="op">$1</span>',
                  );
                  out = out.replace(
                    /\b(SELECT|FROM|WHERE|GROUP|BY|ORDER|LIMIT|ON|AS|DISTINCT|DESC|ASC|HAVING)\b/g,
                    '<span class="kw">$1</span>',
                  );
                  return out;
                };
                return (
                  `<div style="display:flex;align-items:center;justify-content:space-between;margin-top:8px">
                    <span style="font-size:11px;color:var(--ide-text-muted);font-weight:600;text-transform:uppercase;letter-spacing:0.04em">Definition</span>
                    <button type="button" data-action="copy-def" title="Copy SQL" aria-label="Copy SQL" style="display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:600;color:var(--ide-text-muted);background:none;border:1px solid var(--ide-border);border-radius:4px;padding:2px 6px;cursor:pointer">
                      <span class="icon" data-icon="action-copy" data-icon-size="11" style="width:11px;height:11px;display:inline-flex"></span>
                      Copy
                    </button>
                  </div>` +
                  // Five lines, then "Show all" — same treatment as the
                  // Definition panel on app/manage-dataset.html. It was a
                  // fixed 220px scrolling box, which for anything longer than
                  // a few lines meant a small window you had to drag through
                  // with no indication of how much was left.
                  `<pre class="font-code ds-details-def-sql${
                    formattedDefinition.split("\n").length > 5
                      ? " is-clamped"
                      : ""
                  }" style="margin:4px 0 0;font-size:11px;color:var(--ide-text);white-space:pre-wrap;word-break:break-word;border-radius:4px;padding:6px 8px">${highlightDefinitionSql(formattedDefinition)}</pre>` +
                  // Only rendered when there is something to expand — a
                  // three-line definition with a "Show all" under it is a
                  // control that does nothing.
                  (formattedDefinition.split("\n").length > 5
                    ? `<button type="button" data-action="toggle-def" class="ds-details-def-toggle" aria-expanded="false">Show all</button>`
                    : "")
                );
              };

              if (isVirtual) {
                // Virtual datasets have no local snapshot metadata yet — rows,
                // size, and updated would always render empty, so omit the grid.
              } else if (isPropertyGraph) {
                // Filled after the panel renders, from the graph's own rows
                // (js/property-graph.js). Then its CREATE PROPERTY GRAPH
                // statement, which the service sends as Custom.Definition like
                // any other defining text.
                html += `<div class="ds-details-subhead">Structure</div>`;
                html += `<div class="pg-structure" data-pg-structure></div>`;
                if (definition) html += definitionSectionHtml(definition);
              } else if (isTask) {
                // A task holds no rows, so the rows/size/updated grid is
                // replaced outright rather than filled with dashes. What it
                // has instead is its registration record: the identity it runs
                // as, who created it, and how the last firing went.
                //
                // "Never" rather than an omitted row for a task that has not
                // run: that is a fact about the task, and an absent row states
                // nothing. Rows whose value the service did not send ARE
                // omitted — the distinction is between "known to be nothing"
                // and "not known".
                html += `
                  <dl class="ds-details-grid">
                    ${
                      taskCreatedBy
                        ? `<div class="ds-details-row">
                      <dt>Created by</dt>
                      <dd>${esc(taskCreatedBy)}</dd>
                    </div>`
                        : ""
                    }
                    <div class="ds-details-row">
                      <dt>Last fired</dt>
                      <dd>${taskLastFiredAt ? esc(formatUpdatedAgo(taskLastFiredAt)) : "Never"}</dd>
                    </div>
                    ${
                      taskLastFiredStatus
                        ? `<div class="ds-details-row">
                      <dt>Status</dt>
                      <dd>${esc(taskLastFiredStatus)}</dd>
                    </div>`
                        : ""
                    }
                    ${
                      taskSuspended === true
                        ? `<div class="ds-details-row">
                      <dt>Suspended</dt>
                      <dd>${esc(taskSuspendedBy ? `by ${taskSuspendedBy}` : "yes")}</dd>
                    </div>`
                        : ""
                    }
                  </dl>
                `;
                // The statement, rendered by the same formatter a view's and a
                // materialized view's definition gets: it is the same kind of
                // thing, and the service sends it under the same term.
                if (definition) html += definitionSectionHtml(definition);
              } else if (!isView) {
                // A materialized view's own row in the grid below: when the
                // refresh trigger last fired. It comes from the catalog's
                // registration record, not the snapshot, so a refresh that
                // failed still reports its time — which is the whole reason to
                // look at this panel.
                //
                // The outcome is NOT repeated here. It used to render as a
                // parenthetical after the time, which meant the normal case
                // said "(succeeded)" — a word spent confirming the assumption
                // every other row on the panel already makes. Failure is the
                // only outcome worth the reader's attention, and it now says
                // so in the badge row at the top (mvRefreshFailed above),
                // where it is seen BEFORE the row counts rather than under
                // them.
                let mvRefreshRowHtml = "";
                if (isMaterializedView && (mvLastRefreshed || mvLastRefreshStatus)) {
                  mvRefreshRowHtml = `
                    <div class="ds-details-row">
                      <dt>Refreshed</dt>
                      <dd>${esc(formatUpdatedAgo(mvLastRefreshed))}</dd>
                    </div>
                  `;
                }

                if (mvAwaitingFirstRefresh) {
                  // Registered but never built: there is no snapshot, so rows,
                  // size and updated would all render "-". Say why instead.
                  html += `
                    <dl class="ds-details-grid">
                      <div class="ds-details-row">
                        <dt>Refreshed</dt>
                        <dd>Never</dd>
                      </div>
                    </dl>
                    <div class="ds-details-desc">Waiting for its first refresh — rows, size and columns appear once it has been built.</div>
                  `;
                } else {
                  // Tables AND materialized views: an MV is physically stored, so
                  // its snapshot carries a genuine row count and size. Skipping
                  // this grid for it (as we do for a plain view, which has no
                  // storage of its own) would hide real numbers.
                  html += `
                    <dl class="ds-details-grid">
                      <div class="ds-details-row">
                        <dt>Rows</dt>
                        <dd>${records}</dd>
                      </div>
                      <div class="ds-details-row">
                        <dt>Size</dt>
                        <dd>${size}</dd>
                      </div>
                      <div class="ds-details-row">
                        <dt>Updated</dt>
                        <dd>${esc(updated)}</dd>
                        ${commitMsgHtml}
                      </div>
                      ${mvRefreshRowHtml}
                    </dl>
                  `;
                }

                // Everything above is what any table shows. Below is what only
                // a materialized view has: the datasets it is derived from, and
                // the SQL each refresh reruns.
                if (isMaterializedView) {
                  if (mvSourceTables.length) {
                    // The datasets whose writes fire this MV's refresh trigger.
                    html += `<div class="ds-details-subhead">Derived from</div>`;
                    html += `<ul class="ds-details-sources">`;
                    mvSourceTables.forEach((src) => {
                      html += `<li>`;
                      html += `<span class="icon" data-icon="object-table" data-icon-size="13"></span>`;
                      html += `<span title="${esc(src)}">${esc(src)}</span>`;
                      html += `</li>`;
                    });
                    html += `</ul>`;
                  }
                  if (definition) html += definitionSectionHtml(definition);
                }
              } else {
                html += `
                  <dl class="ds-details-grid">
                    <div class="ds-details-row">
                      <dt>Updated</dt>
                      <dd>${esc(updated)}</dd>
                      ${commitMsgHtml}
                    </div>
                    <div class="ds-details-row">
                      <dt>Author</dt>
                      <dd>${esc(author || "-")}</dd>
                    </div>
                  </dl>
                `;
                if (definition) html += definitionSectionHtml(definition);
              }

              // Tagged versions, for anything that can hold one. Same
              // eyebrow-and-list shape as "Derived from" above and "Columns"
              // below, so the panel reads as one stack. Names only: this panel
              // identifies a dataset, it doesn't manage it — the snapshot date,
              // the creator and Remove live on the Manage Dataset page.
              //
              // Each row does carry one action: the same "Write query" glyph
              // the tree's row menu uses, which writes a SELECT pinned to that
              // tag (`VERSION AS OF '<tag>'`) into the editor. Reading a tag is
              // the one thing this panel can offer without becoming a manage
              // page, and writing it is what a tag is for.
              //
              // No empty state. A dataset with no tags gets no heading and no
              // "None" line: absence is not a fact worth a row here, and the
              // service distinguishes "none" from "can't hold any" only so the
              // section can be dropped silently in both cases.
              // Cleared unconditionally first: these outlive innerHTML (they
              // live on the panel element), so a tagless dataset would
              // otherwise keep the last one's name and columns around.
              delete panel.dataset.tagQueryTarget;
              delete panel.dataset.tagQueryProjection;
              if (tags.length > 0) {
                // Four fit; from five up the tail collapses behind a toggle.
                // The cut is at five, not four, because a "Show 1 more" costs
                // a line to save a line.
                const TAG_PREVIEW = 3;
                const collapses = tags.length > 4;
                const hiddenCount = collapses ? tags.length - TAG_PREVIEW : 0;

                // The projection those buttons write. The columns are already
                // parsed out of the $metadata this panel fetched, so spelling
                // them out costs nothing here — unlike the tree's "Write
                // query", which has to fetch for it. A view's "columns" are a
                // computed projection rather than a schema (and an unrefreshed
                // MV's are a placeholder), so those keep `*`; the delegated
                // handler below reads this back off the panel, since the
                // panel's innerHTML — and this scope — are gone by click time.
                panel.dataset.tagQueryTarget = fullName;
                panel.dataset.tagQueryProjection =
                  columns.length > 0 && !isView && !mvAwaitingFirstRefresh
                    ? columns.map((c) => quoteSqlIdentifier(c.name)).join(",\n  ")
                    : "*";

                html += `<div class="ds-details-subhead">Tagged versions</div>`;
                html += `<ul class="ds-details-sources" id="ds-details-tags">`;
                tags.forEach((tag, index) => {
                  const hidden = collapses && index >= TAG_PREVIEW;
                  html += `<li${hidden ? " hidden" : ""}>`;
                  html += `<span class="icon" data-icon="object-tag" data-icon-size="13"></span>`;
                  html += `<span class="ds-details-tag-name" title="${esc(tag.name)}">${esc(tag.name)}</span>`;
                  html += `<button type="button" class="icon-btn ds-details-tag-query" data-action="tag-query" data-tag="${esc(tag.name)}" title="Write query for ${esc(tag.name)}" aria-label="Write query for ${esc(tag.name)}"><span class="icon" data-icon="action-edit" data-icon-size="13"></span></button>`;
                  html += `</li>`;
                });
                html += `</ul>`;
                if (collapses) {
                  // Same control as the view-definition expander below it, so
                  // the panel has one "there is more" affordance, not two.
                  html += `<button type="button" data-action="toggle-tags" data-hidden-count="${hiddenCount}" data-preview="${TAG_PREVIEW}" class="ds-details-def-toggle" aria-expanded="false" aria-controls="ds-details-tags">Show ${hiddenCount} more</button>`;
                }
              }

              // Views' "columns" here are the view's *output* columns, not
              // schema of anything the user manages — the Definition above
              // already tells the full story, so the list is noise. Tables,
              // materialized views and virtual datasets still get it: an MV's
              // columns are a real stored schema, not a projection computed at
              // query time, so `isView` (not the icon/label distinction) is
              // correctly the thing being tested here.
              //
              // The exception is an MV awaiting its first refresh: the service
              // sends a single placeholder Property there purely to keep the
              // EDMX valid, and listing it would invent a column named "id"
              // that the dataset does not have.
              // A property graph's "columns" are the fixed structure columns
              // (element_kind, label, ...) its rows read as -- drawn above as
              // the structure itself, so listing them again is noise.
              if (
                columns.length > 0 &&
                !isView &&
                !isPropertyGraph &&
                !mvAwaitingFirstRefresh
              ) {
                // Type glyphs come from the shared typeIconName() above so the
                // DETAILS panel, the reference popover and the upload preview
                // can't drift apart again.
                // INTERVAL is deliberately in neither bucket. It contains
                // "INT", so an unguarded numeric test claims it and renders a
                // duration through abbreviateNumber; it used to also be in the
                // temporal test, which sent it through formatEpochMonth and
                // printed a duration as a calendar month. It is neither a
                // count nor an instant, so it gets no range stat at all —
                // same as ARRAY, VECTOR, VARIANT, IPV4 and VARBINARY.
                const isBooleanType = (rawType) => {
                  const rt = String(rawType || "").toUpperCase();
                  return rt.includes("BOOLEAN") || rt === "BOOL";
                };

                // Abbreviate large numbers (1 decimal place); exponential past 1e15.
                const abbreviateNumber = (num) => {
                  if ((num === null || num === undefined) && num !== 0)
                    return "0";
                  const n = Number(num);
                  if (!isFinite(n)) return String(num);
                  const abs = Math.abs(n);
                  const sign = n < 0 ? "-" : "";
                  if (abs >= 1e15)
                    return sign + n.toExponential(1).replace("e+", "e");
                  if (abs >= 1e12) return sign + (n / 1e12).toFixed(1) + "T";
                  if (abs >= 1e9) return sign + (n / 1e9).toFixed(1) + "B";
                  if (abs >= 1e6) return sign + (n / 1e6).toFixed(1) + "M";
                  if (abs >= 1e3) return sign + (n / 1e3).toFixed(1) + "K";
                  return String(n);
                };
                const abbreviateCountShort = (num) => {
                  if (num === null || num === undefined) return "0";
                  const n = Number(num);
                  if (!isFinite(n)) return String(num);
                  const abs = Math.abs(n);
                  const sign = n < 0 ? "-" : "";
                  if (abs >= 1e15)
                    return sign + n.toExponential(1).replace("e+", "e");
                  if (abs >= 1e12)
                    return (
                      sign + (abs / 1e12).toFixed(1).replace(/\.0$/, "") + "T"
                    );
                  if (abs >= 1e9)
                    return (
                      sign + (abs / 1e9).toFixed(1).replace(/\.0$/, "") + "B"
                    );
                  if (abs >= 1e6)
                    return (
                      sign + (abs / 1e6).toFixed(1).replace(/\.0$/, "") + "M"
                    );
                  if (abs >= 1e3)
                    return (
                      sign + (abs / 1e3).toFixed(1).replace(/\.0$/, "") + "K"
                    );
                  return String(n);
                };
                // A distinct-value ESTIMATE, rounded to two significant figures
                // before it is abbreviated.
                //
                // The service computes estimates from a 32-hash KMV sketch,
                // whose relative standard error is around 18% — measured over
                // 30 trials on 100k distinct values, the median error was 8.6%
                // and the worst draw 52%. Printing "~103" therefore claims
                // three digits of a number that is only good to one or two;
                // "~100" is the same information without the false precision.
                // Exact counts (the DistinctValueCount term) skip this.
                const roundEstimate = (num) => {
                  const n = Number(num);
                  if (!isFinite(n)) return num;
                  const abs = Math.abs(n);
                  if (abs < 100) return n;
                  const magnitude = Math.pow(
                    10,
                    Math.floor(Math.log10(abs)) - 1,
                  );
                  return Math.round(n / magnitude) * magnitude;
                };
                // A distinct count worded for its own confidence: "9 unique"
                // when the service says it is exact, "~100 unique" when it is
                // a sketch.
                const distinctText = (count, isEstimate) =>
                  isEstimate
                    ? `~${abbreviateCountShort(roundEstimate(count))}`
                    : abbreviateCountShort(count);
                // Convert a Unix epoch (s/ms/us/ns, auto-detected by magnitude) to YYYY-MM.
                const formatEpochMonth = (epoch) => {
                  if (epoch === null || epoch === undefined) return null;
                  let n = Number(epoch);
                  if (!isFinite(n) || n === 0) return null;
                  const abs = Math.abs(n);
                  if (abs >= 1e17) n = Math.round(n / 1e6);
                  else if (abs >= 1e14) n = Math.round(n / 1e3);
                  else if (abs < 1e11) n = Math.round(n * 1000);
                  const d = new Date(n);
                  if (Number.isNaN(d.getTime())) return null;
                  const yr = d.getFullYear();
                  if (yr < 1800 || yr > new Date().getFullYear() + 5)
                    return null;
                  return `${yr}-${String(d.getMonth() + 1).padStart(2, "0")}`;
                };
                // A DATE32 bound is a DAY NUMBER, not an epoch — 2024-01-01 is
                // 19723. formatEpochMonth's magnitude sniffing reads that as
                // milliseconds and answers "1970-08", so dates get their own
                // decode rather than being fed through it.
                const formatDayMonth = (days) => {
                  if (days === null || days === undefined) return null;
                  const n = Number(days);
                  if (!isFinite(n)) return null;
                  return formatEpochMonth(n * 86400 * 1000);
                };
                // An INTERVAL bound is a microsecond count (draken normalises
                // months at 30 days before ordinalizing, so this is exact and
                // unambiguous). Rendered in the largest unit that leaves a
                // number worth reading: 86400000000 -> "24h".
                const formatDuration = (micros) => {
                  if (micros === null || micros === undefined) return null;
                  const n = Number(micros);
                  if (!isFinite(n)) return null;
                  const abs = Math.abs(n);
                  const sign = n < 0 ? "-" : "";
                  const units = [
                    { value: 86400e6, suffix: "d" },
                    { value: 3600e6, suffix: "h" },
                    { value: 60e6, suffix: "m" },
                    { value: 1e6, suffix: "s" },
                    { value: 1e3, suffix: "ms" },
                  ];
                  const unit = units.find((u) => abs >= u.value);
                  if (!unit) return `${sign}${Math.round(abs)}µs`;
                  const scaled = abs / unit.value;
                  return `${sign}${scaled.toFixed(scaled >= 10 ? 0 : 1).replace(/\.0$/, "")}${unit.suffix}`;
                };
                // Which columns' Min/Max can be printed as a range at all.
                //
                // Bounds are the manifest's ORDINAL encoding of the column, and
                // only some encodings are the value. Integers (signed and
                // unsigned) ordinalize to themselves; TIMESTAMP is microseconds
                // since epoch, DATE a day number and INTERVAL a microsecond
                // count, all decodable above. The rest are NOT: a FLOAT64
                // ordinalizes to an IEEE-754 sort key (-10.0 becomes
                // -4621819117588971521), a DECIMAL to its unscaled integer
                // (12.34 becomes 1234), a VARCHAR to an 8-byte content prefix,
                // and a TIME to a unit this panel cannot pin down. Those
                // columns get their distinct count and histogram — both of
                // which are still true — and no range, because printing the
                // ordinal shows a number that looks like data and is not.
                const isIntegerType = (rawType) => {
                  const rt = String(rawType || "").toUpperCase();
                  return rt.includes("INT") && !rt.includes("INTERVAL");
                };
                const isIntervalType = (rawType) =>
                  String(rawType || "")
                    .toUpperCase()
                    .includes("INTERVAL");
                const isDateOnlyType = (rawType) => {
                  const rt = String(rawType || "").toUpperCase();
                  return rt.includes("DATE") && !rt.includes("TIME");
                };
                const isTimestampType = (rawType) =>
                  String(rawType || "")
                    .toUpperCase()
                    .includes("TIMESTAMP");
                // A TIME bound is an offset from midnight, but in a unit that
                // depends on the width: TIME32 counts SECONDS (0..86399) and
                // TIME64 MICROSECONDS. The service spells the unit in the type
                // when it has one (TIME[s], TIME[us]); a bare TIME or TIME64
                // falls back to microseconds, which is opteryx's canonical
                // temporal unit.
                const timeMicrosPerUnit = (rawType) => {
                  const rt = String(rawType || "").toUpperCase();
                  if (!rt.includes("TIME") || rt.includes("TIMESTAMP")) return null;
                  const unit = rt.match(/\[(S|MS|US|NS)\]/);
                  if (unit) {
                    return { S: 1e6, MS: 1e3, US: 1, NS: 0.001 }[unit[1]];
                  }
                  return rt.includes("TIME32") ? 1e6 : 1;
                };
                // Midnight-relative microseconds as a wall clock: HH:MM:SS,
                // with the seconds dropped when they are zero.
                const formatTimeOfDay = (value, microsPerUnit) => {
                  const n = Number(value);
                  if (!isFinite(n) || microsPerUnit === null) return null;
                  const totalSeconds = Math.floor((n * microsPerUnit) / 1e6);
                  if (totalSeconds < 0 || totalSeconds >= 86400) return null;
                  const hh = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
                  const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
                  const ss = totalSeconds % 60;
                  return ss ? `${hh}:${mm}:${String(ss).padStart(2, "0")}` : `${hh}:${mm}`;
                };
                // Build a small (30x14) sparkline polyline from a distribution array.
                // Step (staircase) interpolation, not point-to-point line
                // interpolation: each bucket is a flat plateau spanning its
                // own width, with a sharp vertical transition between
                // buckets. A straight diagonal between bucket CENTERS
                // implies a gradual rise/fall across buckets that are
                // actually zero — e.g. an int column with only values 0
                // and 1 puts all its mass in the first and last of 10
                // equal-width buckets, with buckets 1-8 genuinely empty;
                // point-to-point interpolation drew a smooth valley
                // between those two spikes instead of a flat zero baseline.
                const sparkPoints = (dist) => {
                  if (!dist || dist.length < 2) return null;
                  const maxVal = Math.max(...dist, 0);
                  if (maxVal <= 0) return null;
                  const w = 30,
                    h = 14,
                    pad = 1;
                  const n = dist.length;
                  const bucketW = w / n;
                  const pts = [];
                  dist.forEach((v, i) => {
                    const y = (
                      h -
                      pad -
                      (v / maxVal) * (h - pad * 2)
                    ).toFixed(1);
                    const x0 = (i * bucketW).toFixed(1);
                    const x1 = ((i + 1) * bucketW).toFixed(1);
                    pts.push(`${x0},${y}`, `${x1},${y}`);
                  });
                  return pts.join(" ");
                };

                html += `<div style="margin-top:10px;font-size:10px;font-weight:500;color:var(--ide-text-muted);text-transform:uppercase;letter-spacing:0.04em;margin-bottom:4px">Columns (${columns.length})</div>`;
                html += `<ul style="list-style:none;margin:0;padding:0">`;
                columns.forEach((c) => {
                  const isSortKey =
                    sortOrderColumn &&
                    String(c.name).toLowerCase() ===
                      String(sortOrderColumn).toLowerCase();
                  const isDesc =
                    String(sortOrderDirection || "").toLowerCase() === "desc";
                  const sortArrow = isSortKey
                    ? `<span class="icon" data-icon="${isDesc ? "sort-descending" : "sort-ascending"}" data-icon-size="14" style="display:inline-flex;align-items:center;line-height:0;vertical-align:-0.25em;color:var(--opteryx-orange);margin-left:4px" title="Cluster/sort key (${isDesc ? "descending" : "ascending"})"></span>`
                    : "";

                  // A declared relationship on this column. Informational
                  // only: nothing enforces it, so the tooltip says what was
                  // declared rather than implying the values are valid.
                  const relationship = foreignKeyColumns.get(
                    String(c.name).toLowerCase(),
                  );
                  const fkMark = relationship
                    ? `<span class="icon" data-icon="${odataRelationIcon(
                        relationship.cardinality,
                        false,
                      )}" data-icon-size="14" style="display:inline-flex;align-items:center;line-height:0;vertical-align:-0.25em;color:var(--opteryx-orange);margin-left:4px" title="${esc(
                        `Declared to correspond to ${relationship.target}.${relationship.targetColumn} (${relationship.constraint}) — not enforced`,
                      )}"></span>`
                    : "";

                  // Pointed AT by another table. A distinct glyph, not the
                  // same one: "this column points somewhere" and "something
                  // points here" are opposite facts, and one mark for both
                  // would say something false about one of them.
                  const inbound = referencedByColumns.get(
                    String(c.name).toLowerCase(),
                  );
                  const referencedMark = inbound
                    ? `<span class="icon" data-icon="${odataRelationIcon(
                        inbound[0].cardinality,
                        true,
                      )}" data-icon-size="14" style="display:inline-flex;align-items:center;line-height:0;vertical-align:-0.25em;color:var(--opteryx-orange);margin-left:4px" title="${esc(
                        inbound
                          .map(
                            (edge) =>
                              `Referenced by ${edge.source}.${edge.sourceColumn} (${edge.constraint})`,
                          )
                          .join("\n") + " — not enforced",
                      )}"></span>`
                    : "";

                  // An embedding index on this column. The VECTOR type's
                  // glyph: the index stores a vector for each row's text.
                  const indexMark = c.embeddingIndex
                    ? `<span class="icon" data-icon="type-vector" data-icon-size="14" data-embedding-index="${esc(c.embeddingIndex.name)}" style="display:inline-flex;align-items:center;line-height:0;vertical-align:-0.25em;color:var(--opteryx-orange);margin-left:4px" title="${esc(
                        `Embedding index ${c.embeddingIndex.name}` +
                          (c.embeddingIndex.model
                            ? `\nModel: ${c.embeddingIndex.model}`
                            : ""),
                      )}"></span>`
                    : "";

                  const rawType = c.type_normalized;
                  const stats = c.stats || {};
                  const allNull = Boolean(
                    stats.nullCount &&
                      snapshot.total_records &&
                      stats.nullCount === snapshot.total_records,
                  );
                  let statHtml = "";
                  if (allNull) {
                    statHtml = `<span style="font-family:var(--font-mono);font-size:10.5px;color:var(--ide-text-faint);white-space:nowrap">all null</span>`;
                  } else if (stats.cidr) {
                    // An address column, e.g. "~100 unique in 10.10.0.0/16".
                    // The block is the range; the count says how densely it is
                    // filled, which is the pair of facts an address column is
                    // actually read for. Tested before the branches below
                    // because IPV4 satisfies none of their type predicates —
                    // this row used to render blank.
                    //
                    // A /0 block is the whole address space, whatever the
                    // service spelled its base address as ("0.0.0.0/0",
                    // "::/0"): naming it as the enclosing block says nothing,
                    // so the count stands alone -- "~11K unique".
                    const wholeSpace = /\/0\s*$/.test(String(stats.cidr));
                    const count =
                      stats.distinctCount !== undefined
                        ? distinctText(stats.distinctCount, stats.distinctIsEstimate)
                        : "";
                    const text = count
                      ? wholeSpace
                        ? `${count} unique`
                        : `${count} unique in ${stats.cidr}`
                      : wholeSpace
                        ? ""
                        : String(stats.cidr);
                    statHtml = text
                      ? `<span style="font-family:var(--font-mono);font-size:10.5px;color:var(--ide-text-faint);white-space:nowrap">${esc(text)}</span>`
                      : "";
                  } else if (
                    isBooleanType(rawType) &&
                    stats.distribution &&
                    stats.distribution.length >= 2
                  ) {
                    const trueCount = stats.distribution[0] || 0;
                    const falseCount = stats.distribution[1] || 0;
                    const total = trueCount + falseCount;
                    const truePct =
                      total > 0 ? Math.round((trueCount / total) * 100) : 0;
                    statHtml = `<span style="font-family:var(--font-mono);font-size:10.5px;color:var(--ide-text-faint);white-space:nowrap">${truePct}% T&middot;${100 - truePct}% F</span>`;
                  } else {
                    // One renderer for every remaining column: a range when the
                    // column's bounds decode to something a reader recognises,
                    // a distinct count when there is one, and the histogram
                    // sparkline whenever it exists — the histogram's SHAPE is
                    // true even for the types whose endpoints are not
                    // printable, so a FLOAT column still gets its curve.
                    const hasBounds =
                      stats.min !== undefined && stats.max !== undefined;
                    const timeUnit = timeMicrosPerUnit(rawType);
                    let decode = null;
                    if (hasBounds) {
                      if (isIntervalType(rawType)) decode = formatDuration;
                      else if (isTimestampType(rawType)) decode = formatEpochMonth;
                      else if (isDateOnlyType(rawType)) decode = formatDayMonth;
                      else if (timeUnit !== null)
                        decode = (v) => formatTimeOfDay(v, timeUnit);
                      else if (isIntegerType(rawType)) decode = abbreviateNumber;
                    }

                    let rangeText = "";
                    if (decode) {
                      const lo = decode(stats.min);
                      const hi = decode(stats.max);
                      if (lo !== null && hi !== null) {
                        rangeText =
                          String(stats.min) === String(stats.max)
                            ? String(lo)
                            : `${lo}&middot;${hi}`;
                      }
                    }

                    // "unique elements", not "unique": for an array column the
                    // count is over the pooled elements, and a bare "unique"
                    // would be read as distinct lists. It takes precedence
                    // because an array has no bounds of its own to report.
                    const uniqueText =
                      stats.elementCount !== undefined
                        ? `${distinctText(stats.elementCount, stats.elementIsEstimate)} unique elements`
                        : stats.distinctCount !== undefined
                          ? `${distinctText(stats.distinctCount, stats.distinctIsEstimate)} unique`
                          : "";
                    // A range is the more specific fact, so it wins the space
                    // when a column has both; the count then rides in the
                    // tooltip rather than wrapping the row.
                    const text = rangeText || uniqueText;
                    const title =
                      rangeText && uniqueText ? ` title="${esc(uniqueText)}"` : "";

                    const points = sparkPoints(stats.distribution);
                    const spark = points
                      ? `<svg width="30" height="14" viewBox="0 0 30 14" style="display:block;flex-shrink:0"><polyline points="${points}" fill="none" stroke="var(--ide-kw)" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round" opacity="0.65" /></svg>`
                      : "";
                    if (text || spark) {
                      statHtml = `<span${title} style="font-family:var(--font-mono);font-size:10.5px;color:var(--ide-text-faint);white-space:nowrap">${text}</span>${spark}`;
                    }
                  }

                  let nullIconHtml = "";
                  if (stats.nullCount && !allNull) {
                    const pct = snapshot.total_records
                      ? (stats.nullCount / snapshot.total_records) * 100
                      : null;
                    const pctLabel =
                      pct !== null
                        ? pct < 0.1
                          ? "<0.1"
                          : pct.toFixed(1)
                        : null;
                    const title =
                      pctLabel !== null
                        ? `${pctLabel}% null`
                        : `${Number(stats.nullCount).toLocaleString()} null`;
                    nullIconHtml = `<span class="icon" data-icon="slash-circle" data-icon-size="14" style="width:14px;height:14px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;color:var(--ide-text-faint)" title="${esc(title)}"></span>`;
                  }

                  // e.g. "VARCHAR · email (97% of values)": the content type is
                  // a share of the values, so the tooltip says how many.
                  let typeText = rawType || "unknown type";
                  if (stats.contentType) {
                    typeText += ` · ${stats.contentType}`;
                    if (isFinite(stats.contentTypeShare))
                      typeText += ` (${Math.floor(stats.contentTypeShare * 100)}% of values)`;
                  }
                  html += `<li class="ds-col-row" data-col-name="${esc(c.name)}" style="display:flex;align-items:center;gap:7px;padding:5px 0;font-size:12px;cursor:pointer" title="${esc(typeText)}&#10;Double-click to copy column name">`;
                  html += `<span class="icon" data-icon="${CONTENT_TYPE_ICONS[stats.contentType] || typeIconName(rawType)}" data-icon-size="14" style="width:14px;height:14px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;color:var(--ide-text-faint)"></span>`;
                  html += `<span style="font-family:var(--font-mono);font-weight:500;color:var(--ide-text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0">${esc(c.name)}${sortArrow}${indexMark}${fkMark}${referencedMark}</span>`;
                  html += `<span style="display:flex;align-items:center;gap:5px;flex-shrink:0">${nullIconHtml}${statHtml}</span>`;
                  html += `</li>`;
                });
                html += `</ul>`;
              }

              panel.innerHTML = html;

              const pgContainer = panel.querySelector("[data-pg-structure]");
              if (pgContainer && window.OpteryxPropertyGraph) {
                window.OpteryxPropertyGraph.load(
                  pgContainer,
                  `${odataBaseURL}/${enc(t.workspace || "")}/${enc(t.schema || "")}/${enc(t.table || "")}`,
                  fetchWithAuth,
                );
              }

              // Text for the Definition copy button's delegated handler
              // (bound once, above) — a fresh render always overwrites or
              // clears this, so a stale view's SQL can't linger after
              // clicking through to a table.
              if (formattedDefinitionForCopy) {
                panel.dataset.viewDefinitionText = formattedDefinitionForCopy;
              } else {
                delete panel.dataset.viewDefinitionText;
              }

              // Inject type icons via setIcon if available
              panel.querySelectorAll(".icon[data-icon]").forEach((el) => {
                if (typeof setIcon === "function")
                  setIcon(
                    el,
                    el.dataset.icon,
                    el.dataset.iconSize
                      ? parseInt(el.dataset.iconSize, 10)
                      : undefined,
                  );
              });
            } catch (err) {
              // The raw "$metadata returned 404" is a fact about a protocol the
              // reader never asked about. They get the sentence; the console and
              // the title= keep the status for support.
              console.warn("Failed to load dataset metadata", fullName, err);
              const friendly =
                typeof window.describeODataMetadataError === "function"
                  ? window.describeODataMetadataError(err)
                  : "We couldn't load the details for this dataset just now. This is usually temporary — try again in a moment.";
              panel.innerHTML = `
                <div class="ds-details-head">
                  <span class="ds-details-name" title="${esc(fullName)}">${esc(displayName)}</span>
                </div>
                <div class="ds-details-desc" title="${esc(String(err?.message || err))}">${esc(friendly)}</div>
              `;
              delete panel.dataset.viewDefinitionText;
            }
          }
        }
      } catch (e) {
        console.warn("Failed to load tables", e);
        // Same reasoning as the empty-listing branch: don't leave the
        // claim-derived workspace rows sitting above a failure message. A
        // throw after renderTree() succeeded removes nothing — the real rows
        // carry no data-placeholder.
        clearWorkspacePlaceholders();
        const tablesEmpty = document.getElementById("tables-empty");
        if (tablesEmpty) tablesEmpty.textContent = "Failed to load tables.";
      }

      // Logout handler: navigate to auth service logout endpoint
      const logoutBtn = document.getElementById("logout-btn");
      if (logoutBtn) {
        logoutBtn.addEventListener("click", (e) => {
          e.preventDefault();
          // The account's own work in this browser goes with it, so the next
          // person to sign in here doesn't open on it (account-storage.js).
          if (window.OpteryxAccountStorage) window.OpteryxAccountStorage.clear();
          // Clear tokens locally
          tokenManager.clearTokens();
          // Navigate to auth service logout (backend will clear session and redirect)
          window.location.href = `${authBaseURL}/logout`;
        });
      }

      // Settings handler: navigate to the `settings` route in the SPA; fallback to full page
      // Permissions: a full-page navigation with no workspace preselected —
      // permissions.html picks the first workspace it can see. This is the
      // discoverability path; the contextual one is the owner-only "manage
      // access" cog on each workspace row in the dataset tree.
      const permissionsBtn = document.getElementById("permissions-btn");
      if (permissionsBtn) {
        // Fail-closed, same rule as the tree's workspace cog: hidden unless
        // window.opteryx_policies (from /me's `policies` claim — see the
        // me-endpoint-policies-claim memory) has a positive "owner" entry.
        // A user who owns nothing has nothing to manage here.
        const ownsAnyWorkspace = window.opteryx_policies.some(
          (p) => p && p.role === "owner",
        );
        if (!ownsAnyWorkspace) {
          permissionsBtn.classList.add("hidden");
        }
        permissionsBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          window.location.href = settingsUrl("/studio/permissions.html");
        });
      }

      // Billing — usage, the card and creating an account for everyone; the
      // account record and members for a billing_admin, decided on the page
      // itself against the billing service. So the item is never gated.
      const billingBtn = document.getElementById("billing-btn");
      if (billingBtn) {
        billingBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          window.location.href = settingsUrl("/studio/billing.html");
        });
      }

      // Carries the current page's `dev`/`debug` query params onto the
      // settings.html navigation — same fix as openProviderSettings() in
      // sql_ide.js (its "Configure providers…" link already does this).
      // Without it, opening Settings from this menu in a local dev session
      // loses `?dev=1`, dev-mock.js's fetch override never activates, the
      // fake session 401s against the real backend, and the whole page
      // bounces to /login.html before anything can render.
      function settingsUrl(path, extra) {
        const params = new URLSearchParams(extra || {});
        const here = new URLSearchParams(window.location.search);
        ["dev", "debug"].forEach((flag) => {
          const v = here.get(flag);
          if (v) params.set(flag, v);
        });
        const qs = params.toString();
        return qs ? `${path}?${qs}` : path;
      }

      // One menu item per Settings tab, each opening straight on its tab.
      document
        .querySelectorAll("#user-menu-dropdown [data-section]")
        .forEach((btn) => {
          btn.addEventListener("click", (ev) => {
            ev.preventDefault();
            window.location.href = settingsUrl("/studio/settings.html", {
              section: btn.dataset.section,
            });
          });
        });
    } catch (err) {
      console.error("[app] Authentication check failed:", err);
      if (err && err.message)
        console.error("[app] Error message:", err.message);
      if (err && err.statusCode)
        console.error("[app] HTTP status:", err.statusCode);

      // Log current token state for debugging
      const token = tokenManager.getAccessToken();
      console.error(
        "[app] Access token state:",
        token ? "present" : "MISSING",
      );

      // Redirect to login with diagnostic info
      try {
        sessionStorage.setItem(
          "opteryx_session_info",
          "session failed to initialize, sign in again",
        );
      } catch (e) {
        /* ignore */
      }
      window.location.href =
        "/login.html?info=" +
        encodeURIComponent("session failed to initialize, sign in again");
    }
  }
})();
