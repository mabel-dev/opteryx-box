/* sql_ide.js — lightweight SQL IDE wiring for app.html
 * - Submits SQL to jobs.opteryx via the jobs API
 * - Polls for results and renders a tabular view
 * - Fetches recent queries list from the jobs service
 */

(function () {
  function hasApiAdapter() {
    return typeof APIAdapter !== "undefined";
  }

  function hasTokenManager() {
    return typeof TokenManager !== "undefined";
  }

  // The initialized TokenManager singleton. Critically, without this the
  // bare identifier `tokenManager` was UNDEFINED throughout this file — the
  // instance is a `const` local to app.js's IIFE, not a global. Every
  // `typeof tokenManager !== "undefined" ? tokenManager.getAccessToken()`
  // guard therefore fell through to null, so authenticated requests made
  // from here (assistant, CSV/JSON download, …) went out with no bearer
  // token → the backend replied "Missing bearer token". getInstance()
  // returns the same singleton app.js populates, so the token is shared.
  const tokenManager =
    typeof TokenManager !== "undefined" && TokenManager.getInstance
      ? TokenManager.getInstance()
      : undefined;

  // Icon/clipboard helpers live inside app.js's IIFE and are re-exported on
  // `window` (see app.js). They are not in scope here as bare identifiers, so
  // these thin wrappers delegate to the window copies at CALL time (app.js's
  // initializeApp may not have run yet at parse time). Declaring them locally
  // also keeps this file free of no-undef references — the whole point of the
  // eslint no-undef guard added after a refactor once silently deleted such
  // helpers and broke the Run button.
  function setIcon(el, name, size) {
    if (typeof window !== "undefined" && typeof window.setIcon === "function") {
      return window.setIcon(el, name, size);
    }
  }
  function ensureIcon(el, name, timeout) {
    if (
      typeof window !== "undefined" &&
      typeof window.ensureIcon === "function"
    ) {
      return window.ensureIcon(el, name, timeout);
    }
    // Fall back to the plain SVG loader if the enhanced helper is unavailable.
    return setIcon(el, name);
  }
  // The ⋮ menu lives in app.js (see openRowMenu there); same delegation as
  // setIcon above. Items are [{ label, icon, onSelect }].
  function openRowMenu(anchor, items) {
    if (typeof window !== "undefined" && typeof window.openRowMenu === "function") {
      window.openRowMenu(anchor, items);
    }
  }
  function typeIconName(rawType) {
    if (
      typeof window !== "undefined" &&
      typeof window.typeIconName === "function"
    ) {
      return window.typeIconName(rawType);
    }
    // app.js owns the mapping; without it there is nothing sensible to guess.
    return "type-unknown";
  }
  // Same arrangement as typeIconName above: app.js owns the single
  // source-string -> object-*.svg mapping and re-exports it on `window`, so
  // the Information panel's header glyph can't drift from the dataset tree's
  // leaf glyph. `res.type` here is the raw Custom.SourceType annotation
  // ("Table" | "ExternalTable" | "View" | "Virtual" | "MaterializedView" |
  // "Task"), which is exactly what datasetTypeIconName normalizes.
  function datasetIconName(source) {
    if (
      typeof window !== "undefined" &&
      typeof window.datasetTypeIconName === "function"
    ) {
      return window.datasetTypeIconName(source);
    }
    // app.js absent (standalone preview pages). Derived from the same token
    // ladder rather than answered with a flat "object-table": every kind's
    // glyph is named `object-<token>`, so the fallback can be right for all of
    // them instead of right for the commonest one. A task in particular MUST
    // NOT fall back to a table glyph -- it is the one kind that holds no rows,
    // and drawing it as a table says the opposite.
    return "object-" + datasetTypeToken(source);
  }
  // Same arrangement again for the normalized kind token itself, which the
  // Information panel needs in order to decide whether to draw the
  // materialized-view-only refresh facts.
  function datasetTypeToken(source) {
    if (
      typeof window !== "undefined" &&
      typeof window.datasetTypeToken === "function"
    ) {
      return window.datasetTypeToken(source);
    }
    const s = String(source == null ? "" : source)
      .toLowerCase()
      .replace(/[\s_-]/g, "");
    if (s === "view") return "view";
    if (s === "virtual") return "virtual";
    if (s === "materializedview") return "materialized-view";
    if (s === "externaltable") return "external-table";
    // A statement the platform runs on its own. It holds no rows of its own --
    // it reads as the single row of its own definition -- so it is a kind in
    // this ladder rather than a flavour of table.
    if (s === "task") return "task";
    // SQL/PGQ: holds no rows either, and reads as its structure.
    if (s === "propertygraph") return "property-graph";
    return "table";
  }
  // The toolbar menus are opened and closed through studio-app-shell.js, which
  // owns menu state for the whole shell: it clears aria-expanded and, for the
  // data-menu-float menus, applies and tears down the fixed positioning that
  // keeps them out of the toolbar's overflow clip below 900px. Hiding one by
  // hand would leave a stale .menu--floating with a stale position. The
  // fallbacks below only matter if this file is loaded without the shell.
  function closeMenu(menu) {
    if (!menu) return;
    if (window.OpteryxMenus) window.OpteryxMenus.close(menu);
    else menu.classList.add("hidden");
  }

  function toggleMenu(menu) {
    if (!menu) return;
    if (window.OpteryxMenus) window.OpteryxMenus.toggle(menu);
    else menu.classList.toggle("hidden");
  }

  // The editor-menu items (Copy / Format / Clear) act and then dismiss the
  // menu themselves — studio-app-shell.js's click-outside handler deliberately
  // ignores clicks inside a menu, the same arrangement the row-limit items
  // use. Module scope, not inside init: the three handlers that call it are
  // registered in different places in this file.
  function closeEditorMenu() {
    closeMenu(document.getElementById("editor-menu-dropdown"));
  }

  function copyTextToClipboard(text) {
    if (
      typeof window !== "undefined" &&
      typeof window.copyTextToClipboard === "function"
    ) {
      return window.copyTextToClipboard(text);
    }
    // Minimal fallback so the copy buttons still resolve their promise.
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return Promise.reject(new Error("Clipboard unavailable"));
  }

  // ?chart= on a shared link: the chart config as base64url JSON. Decoding
  // keeps only the fields saveChartConfig() writes, each of the type it
  // writes — the value comes from whoever made the link, and `type` ends up
  // inside a querySelector.
  function encodeSharedChart(config) {
    try {
      const json = JSON.stringify(config);
      const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(json)));
      return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    } catch (e) {
      return "";
    }
  }

  function decodeSharedChart(param) {
    try {
      const b64 = String(param).replace(/-/g, "+").replace(/_/g, "/");
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const raw = JSON.parse(new TextDecoder().decode(bytes));
      if (!raw || typeof raw !== "object") return null;
      const str = (v, max) =>
        typeof v === "string" ? v.slice(0, max || 200) : "";
      const type = str(raw.type, 40);
      const config = {
        type: /^[a-z][a-z-]*$/.test(type) ? type : "column",
        x: str(raw.x),
        ys: Array.isArray(raw.ys)
          ? raw.ys.filter((y) => typeof y === "string").slice(0, 20).map((y) => y.slice(0, 200))
          : [],
        split: str(raw.split),
        stacked: raw.stacked === true,
        sort: /^[a-z-]*$/.test(str(raw.sort, 20)) ? str(raw.sort, 20) || "none" : "none",
        aggregate: ["auto", "sum", "avg", "min", "max", "count"].includes(raw.aggregate)
          ? raw.aggregate
          : "auto",
        bucket: ["auto", "hour", "day", "month", "year", "none"].includes(raw.bucket)
          ? raw.bucket
          : "auto",
        dualAxis: raw.dualAxis === true,
        log: raw.log === true,
        title: str(raw.title, 300),
      };
      return config;
    } catch (e) {
      return null;
    }
  }

  function waitFor(check, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (check()) {
        resolve();
        return;
      }

      const started = Date.now();
      const timer = window.setInterval(() => {
        if (check()) {
          window.clearInterval(timer);
          resolve();
          return;
        }
        if (Date.now() - started >= timeoutMs) {
          window.clearInterval(timer);
          reject(new Error("Timed out waiting for IDE runtime dependencies"));
        }
      }, 25);
    });
  }

  async function ensureRuntimeDependencies() {
    if (!hasTokenManager()) {
      const tokenScript = document.querySelector(
        'script[src^="/vendor/pulsar/token_manager.js"]',
      );
      if (!tokenScript) {
        const script = document.createElement("script");
        script.src = "/vendor/pulsar/token_manager.js";
        document.head.appendChild(script);
      }
      await waitFor(hasTokenManager);
    }

    if (!hasApiAdapter()) {
      const apiScript = document.querySelector(
        'script[src="/vendor/pulsar/api_adapter.js"]',
      );
      if (!apiScript) {
        const script = document.createElement("script");
        script.src = "/vendor/pulsar/api_adapter.js";
        document.head.appendChild(script);
      }
      await waitFor(hasApiAdapter);
    }
  }

  // Configure Monaco loader
  require.config({
    paths: {
      vs: "/vendor/monaco/vs",
    },
  });

  function startIde() {
    console.log("[sql_ide] DOMContentLoaded — starting Monaco require");
    require(["vs/editor/editor.main"], function () {
      console.log("[sql_ide] Monaco loaded, ensuring runtime dependencies");
      ensureRuntimeDependencies()
        .then(() => {
          console.log("[sql_ide] Dependencies ready, calling initApp");
          initApp();
        })
        .catch((error) => {
          console.error("[sql_ide] Failed to initialize IDE runtime", error);
          const loading = document.getElementById("app-loading");
          if (loading) {
            const message = loading.querySelector("p");
            if (message) {
              message.textContent = "Failed to load editor runtime.";
            }
          }
        });
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startIde);
  } else {
    startIde();
  }

  function initApp() {
    console.log("[sql_ide] initApp start");
    const urlParams = new URLSearchParams(window.location.search);
    const isDebug = urlParams.get("debug") === "1";
    const isDev = urlParams.get("dev") === "1";

    // Runtime configuration (use injected `window.OPTERYX_CONFIG` when
    // present, otherwise fall back to these defaults) — same pattern as
    // settings.html / manage-dataset.html. An injected OPTERYX_CONFIG
    // *replaces* DEFAULT_OPTERYX_CONFIG rather than merging into it, so the
    // per-key `||` fallback matters: a deployed config predating this key
    // would otherwise resolve `undefined` and every job request would go to
    // a relative URL.

    const DEFAULT_OPTERYX_CONFIG = {
      JOBS_BASE_URL: "https://jobs.opteryx.app",
    };
    const OPTERYX_CONFIG =
      typeof window !== "undefined" &&
      window.OPTERYX_CONFIG &&
      typeof window.OPTERYX_CONFIG === "object"
        ? window.OPTERYX_CONFIG
        : DEFAULT_OPTERYX_CONFIG;

    // OPTERYX_CONFIG *replaces* DEFAULT_OPTERYX_CONFIG when /config.js
    // injects one, it does not merge into it — so fall back per key rather
    // than trusting a deployed config to carry every key.
    const jobsBaseURL =
      OPTERYX_CONFIG.JOBS_BASE_URL || DEFAULT_OPTERYX_CONFIG.JOBS_BASE_URL;

    const jobsApi = new APIAdapter("jobs", {
      baseURL: jobsBaseURL,
      debug: isDebug,
      unauthorizedHandler: () => {
        if (isDev) {
          console.warn(
            "[dev] Unauthorized response from jobs API — skipping redirect",
          );
          return;
        }
        window.location.href = "/login.html";
      },
    });

    // Tokens are managed by TokenManager; APIAdapter automatically gets current token from it

    // userAgentData reports "macOS", legacy platform reports "MacIntel" —
    // match case-insensitively so both spellings land on the ⌘ variant.
    // Hoisted here (rather than local to the editor-init callback below) so
    // both the toolbar shortcut labels and the empty-state placeholder text
    // can share one computation instead of drifting apart.
    const isMac = /mac|iphone|ipad/i.test(
      navigator.userAgentData?.platform || navigator.platform || "",
    );

    const els = {
      editorContainer: document.getElementById("monaco-editor-container"),
      queryEstimate: document.getElementById("query-estimate"),
      queryEstimatePopover: document.getElementById("query-estimate-popover"),
      queryEstimatePopList: document.getElementById("query-estimate-pop-list"),
      queryEstimatePopNote: document.getElementById("query-estimate-pop-note"),
      runBtn: document.getElementById("run-query-btn"),
      runningQueriesChip: document.getElementById("running-queries-chip"),
      runningQueriesLabel: document.getElementById("running-queries-label"),
      runningQueriesPopover: document.getElementById("running-queries-popover"),
      runningQueriesPopList: document.getElementById("running-queries-pop-list"),
      runningQueriesPopRecent: document.getElementById(
        "running-queries-pop-recent",
      ),
      runningQueriesPopCount: document.getElementById(
        "running-queries-pop-count",
      ),
      runningQueriesPopAll: document.getElementById("running-queries-pop-all"),
      runningTally: document.getElementById("running-tally"),
      runningTallyDone: document.getElementById("running-tally-done"),
      runningTallyDoneN: document.getElementById("running-tally-done-n"),
      runningTallyFail: document.getElementById("running-tally-fail"),
      runningTallyFailN: document.getElementById("running-tally-fail-n"),
      clearBtn: document.getElementById("clear-query-btn"),
      copyQueryBtn: document.getElementById("copy-query-btn"),
      refreshResultsBtn: document.getElementById("refresh-results-btn"),
      statusBadge: document.getElementById("query-status"),
      lastRun: document.getElementById("last-run"),
      resultsMeta: document.getElementById("results-meta"),
      resultsTable: document.getElementById("results-table"),
      errorBanner: document.getElementById("error-banner"),
      infoBanner: document.getElementById("info-banner"),
      recentsList: document.getElementById("recent-queries"),
      recentsEmpty: document.getElementById("recent-empty"),
      refreshRecentsBtn: document.getElementById("refresh-recents-btn"),
      recentFilterBtn: document.getElementById("recent-filter-btn"),
      recentFilterMenu: document.getElementById("recent-filter-menu"),
      recentFilterInput: document.getElementById("recent-filter"),
      recentFilterClear: document.getElementById("recent-filter-clear"),
      recentRetentionNote: document.getElementById("recent-retention-note"),
      resultsFooter: document.getElementById("results-footer"),
      resultsCount: document.getElementById("results-count"),
      statusRows: document.getElementById("status-rows"),
      statusScan: document.getElementById("status-scan"),
      tabResults: document.getElementById("tab-results"),
      tabChart: document.getElementById("tab-chart"),
      tabJobInfo: document.getElementById("tab-job-info"),
      tabGraph: document.getElementById("tab-graph"),
      tabTrace: document.getElementById("tab-trace"),
      tabReplay: document.getElementById("tab-replay"),
      formatBtn: document.getElementById("format-btn"),
      editorExpandBtn: document.getElementById("editor-expand-btn"),
      editorExpandIcon: document.getElementById("editor-expand-icon"),
      panelResults: document.getElementById("results-table"),
      panelChart: document.getElementById("chart-panel"),
      panelJobInfo: document.getElementById("job-info-panel"),
      panelGraph: document.getElementById("execution-graph-panel"),
      panelTrace: document.getElementById("trace-panel"),
      panelReplay: document.getElementById("replay-panel"),
      chartCanvas: document.getElementById("chart-canvas"),
      chartEmptyState: document.getElementById("chart-empty-state"),
      chartTypePills: document.getElementById("chart-type-pills"),
      chartXSelect: document.getElementById("chart-x-select"),
      chartYList: document.getElementById("chart-y-list"),
      chartSplitSelect: document.getElementById("chart-split-select"),
      chartStackedRow: document.getElementById("chart-stacked-row"),
      chartStackedCheckbox: document.getElementById("chart-stacked-checkbox"),
      chartDualAxisRow: document.getElementById("chart-dual-axis-row"),
      chartDualAxisCheckbox: document.getElementById("chart-dual-axis-checkbox"),
      chartLogRow: document.getElementById("chart-log-row"),
      chartLogCheckbox: document.getElementById("chart-log-checkbox"),
      chartSortSelect: document.getElementById("chart-sort-select"),
      chartAggSelect: document.getElementById("chart-aggregate-select"),
      chartBucketRow: document.getElementById("chart-bucket-row"),
      chartBucketSelect: document.getElementById("chart-bucket-select"),
      chartTitleInput: document.getElementById("chart-title-input"),
      chartNotice: document.getElementById("chart-notice"),
      chartExportDivider: document.getElementById("chart-export-divider"),
      chartExportItems: Array.from(
        document.querySelectorAll(
          "#save-results-dropdown [data-download-format]",
        ),
      ),
      chartCopyImageBtn: document.getElementById("chart-copy-image-item"),
      saveResultsBtn: document.getElementById("save-results-btn"),
      exploreResultsBtn: document.getElementById("explore-results-btn"),
      connectToolBtn: document.getElementById("connect-tool-btn"),
      saveResultsDropdown: document.getElementById("save-results-dropdown"),
      saveAsViewBtn: document.getElementById("save-as-view-btn"),
      saveAsDatasetBtn: document.getElementById("save-as-dataset-btn"),
      copyClipboardBtn: document.getElementById("save-to-clipboard-btn"),
      downloadCsvBtn: document.getElementById("download-csv-btn"),
      downloadJsonBtn: document.getElementById("download-json-btn"),
      downloadParquetBtn: document.getElementById("download-parquet-btn"),
      sqlReferenceLink: document.getElementById("sql-reference-link"),
      sqlReferencePanel: document.getElementById("sql-reference-panel"),
      closeReferenceBtn: document.getElementById("close-reference-btn"),
      referenceContent: document.getElementById("reference-content"),
      importDatasetBtn: document.getElementById("import-dataset-btn"),
      emptyResultsUploadBtn: document.getElementById(
        "empty-results-upload-btn",
      ),
    };

    // Snapshot of the Details/Plan panels' pre-run markup (see the HTML
    // comment above job-info-panel: both are innerHTML-replaced wholesale
    // once a query completes with data). Loading a history item that isn't
    // "complete with data" — no longer has results, errored, still running —
    // must put these two tabs back to this initial state rather than leaving
    // a previous query's details/plan lingering.
    const initialJobInfoHTML = els.panelJobInfo ? els.panelJobInfo.innerHTML : "";
    const initialPanelGraphHTML = els.panelGraph ? els.panelGraph.innerHTML : "";
    const initialPanelTraceHTML = els.panelTrace ? els.panelTrace.innerHTML : "";
    const initialPanelReplayHTML = els.panelReplay ? els.panelReplay.innerHTML : "";
    function resetDetailsAndPlanPanels() {
      if (els.panelJobInfo) els.panelJobInfo.innerHTML = initialJobInfoHTML;
      if (els.panelGraph) els.panelGraph.innerHTML = initialPanelGraphHTML;
      if (els.panelTrace) els.panelTrace.innerHTML = initialPanelTraceHTML;
      if (els.panelReplay) els.panelReplay.innerHTML = initialPanelReplayHTML;
      replayPanelHandle = null;
      // The footer's row/scan stats are the previous query's — same stale-
      // data risk the panels above guard against, just easy to miss since
      // it's out of view below the tabs. Blank it rather than leaving
      // "1 to 50 of 50 rows" up through a query that hasn't returned yet.
      if (els.statusRows) els.statusRows.textContent = "";
      if (els.statusScan) els.statusScan.textContent = "";
      const statusSepScanEl = document.getElementById("status-sep-scan");
      if (statusSepScanEl) statusSepScanEl.style.display = "none";
      const statusSepRowsEl = document.getElementById("status-sep-rows");
      if (statusSepRowsEl) statusSepRowsEl.style.display = "none";
      // NOT els.tabTrace's hidden class — that's entitlement-driven (see
      // app.js's /me handling), independent of any particular job/query.
      tracePanelHandle = null;
      activeJobHasTrace = false;
      activeJobTrace = null;
      // Chart tab reads from lastResultColumns, which none of the innerHTML
      // swaps above touch — without this a chart built from a previous query
      // (or a previous, now-superseded run) would keep plotting right through
      // a fresh submit or a switch to a different history item. Same voice
      // as Details/Plan/Trace above: falls back to its own "what this tab
      // needs" copy rather than a bespoke in-flight message.
      resetChartPanel();
    }

    // The Save-results dropdown's five data-dependent actions (CSV/JSON/
    // Parquet download, copy to clipboard, save as dataset) need a completed run's
    // results_url — Save-as-view doesn't, it only touches the editor. Grey
    // those out and swap their sub-label rather than letting them fire and
    // immediately show a "no results" error, so the dead-end is visible
    // before the click.
    const RESULTS_ACTION_HINTS = {
      "download-csv-btn": "Up to 10,000 rows",
      "download-json-btn": "Up to 10,000 rows",
      "download-parquet-btn": "Up to 10,000 rows",
      "save-to-clipboard-btn": "The rows currently displayed",
      "explore-results-btn": "Filter and facet these rows",
      "connect-tool-btn": "An OData feed of this query",
      "save-as-dataset-btn": "Kept until you delete them",
    };
    function setResultsActionsAvailable(available) {
      [
        els.downloadCsvBtn,
        els.downloadJsonBtn,
        els.downloadParquetBtn,
        els.copyClipboardBtn,
        els.saveAsDatasetBtn,
        els.exploreResultsBtn,
        els.connectToolBtn,
      ].forEach(
        (btn) => {
          if (!btn) return;
          btn.disabled = !available;
          const sub = btn.querySelector(".menu__item-sub");
          if (sub) {
            sub.textContent = available
              ? RESULTS_ACTION_HINTS[btn.id]
              : "Run a query first";
          }
        },
      );
    }

    // Whether the currently displayed job (activeHandle) has a trace —
    // set in renderResults from payload.has_trace, reset by
    // resetDetailsAndPlanPanels. Distinct from activeJobTrace below: a job
    // can have a trace that wasn't delivered to us, which is what lets
    // loadTracePanel() tell "none was captured" apart from "one exists but
    // didn't come through".
    let activeJobHasTrace = false;

    // The trace itself, spliced into the verbose /results payload by
    // jobs.opteryx (payload.trace) — sent only to data_admins, and only when
    // a trace exists. Null otherwise. There is no separate trace fetch.
    let activeJobTrace = null;

    // Tracks which job handle's trace is currently rendered in panelTrace, so
    // switching tabs back and forth doesn't rebuild the waterfall DOM, and a
    // new query invalidates the previous one (see loadTracePanel).
    let tracePanelHandle = null;

    // Same idea for the Replay tab, which is drawn from the same trace.
    let replayPanelHandle = null;

    // A grid cell's value goes to the clipboard: the cell's right-click menu
    // and ⌘C / Ctrl+C while the inspector has a cell selected. The tint is
    // the confirmation — the cell you copied is the only place to say so.
    function copyGridCell(td) {
      const { value } = gridCellValue(td);
      copyTextToClipboard(value)
        .then(() => {
          const originalBg = td.style.backgroundColor;
          td.style.backgroundColor = "rgba(254,119,1,0.15)";
          setTimeout(() => {
            td.style.backgroundColor = originalBg;
          }, 200);
        })
        .catch((err) => console.error("Copy failed", err));
    }

    // The results table's delegated listeners. renderResults() rebuilds the
    // table's innerHTML on every run, so a listener attached to each th/td
    // got re-created every time — at the 10K-row limit that's a lot of
    // listeners and closures rebuilt per render. els.resultsTable itself is
    // never replaced (only its children), so one delegated listener of each
    // kind attached here, once, covers every render.
    if (els.resultsTable) {
      // Double-click a body cell: open the inspector on that row with that
      // field selected, or move it there if it's open. Never closes it, and
      // never copies (that's the right-click menu and the panel). Headers,
      // row numbers and the row-end icon ignore double-clicks. The click
      // inside a double-click does nothing while the panel is closed and
      // moves it to this same cell while it's open, so nothing flickers.
      els.resultsTable.addEventListener("dblclick", (e) => {
        const cell = e.target.closest("tbody td");
        if (!cell || !els.resultsTable.contains(cell) || inInspector(cell)) return;
        if (cell.classList.contains("row-num") || cell.classList.contains("row-end")) return;
        if (e.target.closest("a")) return;
        const table = cell.closest("table.data-table");
        if (!table) return;
        openInspector(table, gridRowIndex(cell.parentElement), cell.cellIndex);
      });

      // Right-click a result cell: "Filter on this value", "Copy value". Left alone when
      // there is a text selection (the browser's menu offers Copy for it),
      // with Shift held (the usual way past a custom menu), and on the row
      // numbers and header.
      els.resultsTable.addEventListener("contextmenu", (e) => {
        if (e.shiftKey) return;
        const cell = e.target.closest("tbody td");
        if (!cell || !els.resultsTable.contains(cell) || inInspector(cell) || cell.classList.contains("row-num") || cell.classList.contains("row-end")) return;
        if (gridRowIndex(cell.parentElement) < 0) return; // a spacer row
        if (String(window.getSelection() || "")) return;
        const table = cell.closest("table");
        const th = table.tHead.rows[0].cells[cell.cellIndex];
        e.preventDefault();

        // openRowMenu hangs a menu off an element's right edge; a zero-height
        // strip at the pointer, as wide as the menu, makes it open there.
        document.querySelectorAll(".cell-menu-anchor").forEach((a) => a.remove());
        const anchor = document.createElement("span");
        anchor.className = "cell-menu-anchor";
        anchor.style.cssText = `position:fixed;left:${e.clientX}px;top:${e.clientY}px;width:176px;height:0;pointer-events:none`;
        document.body.appendChild(anchor);
        openRowMenu(anchor, [
          {
            label: "Filter on this value",
            icon: "filter",
            onSelect: () => {
              anchor.remove();
              filterOnCell(table, th, cell);
            },
          },
          {
            label: "Copy value",
            icon: "action-copy",
            onSelect: () => {
              anchor.remove();
              copyGridCell(cell);
            },
          },
        ]);
      });

      // The sidebar icon at the right end of a row opens that row in the
      // inspector (so does double-clicking a cell, above). While it's open, the same icon on
      // another row moves it there (keeping the selected field), and on the
      // row already shown closes it. "Copy row as JSON" lives in the panel.
      els.resultsTable.addEventListener("click", (e) => {
        const endCell = e.target.closest("td.row-end");
        if (!endCell || !els.resultsTable.contains(endCell) || inInspector(endCell)) return;
        const table = endCell.closest("table.data-table");
        if (!table) return;
        const rowIndex = gridRowIndex(endCell.parentElement);
        if (rowIndex < 0) return;
        if (inspectorIsOpen() && inspector.table === table) {
          if (inspector.row === rowIndex) closeInspector();
          else selectInspectorCell(rowIndex, inspector.col);
          return;
        }
        openInspector(table, rowIndex, firstDataCellIndex(table));
      });

      // Click a result cell while the inspector is open: move it there. A
      // click never OPENS it (that's the row icon's job, and double-click's),
      // so clicking around the grid doesn't narrow it. Left alone when the click ends a text
      // selection inside the cell, and when it lands on a link.
      els.resultsTable.addEventListener("click", (e) => {
        if (!inspectorIsOpen()) return;
        const cell = e.target.closest("tbody td");
        if (!cell || !els.resultsTable.contains(cell) || inInspector(cell)) return;
        if (cell.classList.contains("row-num") || cell.classList.contains("row-end")) return;
        if (e.target.closest("a")) return;
        const selection = window.getSelection && window.getSelection();
        if (selection && !selection.isCollapsed && cell.contains(selection.anchorNode)) return;
        const table = cell.closest("table.data-table");
        if (!table) return;
        openInspector(table, gridRowIndex(cell.parentElement), cell.cellIndex);
      });

      // Column highlight on header hover: nth-child position is stable
      // within a render, so one dynamically-rewritten <style> rule does the
      // whole column (header + every body cell) instead of touching however
      // many hundreds of td's are in that column on every hover.
      const colHoverStyleEl = document.createElement("style");
      document.head.appendChild(colHoverStyleEl);
      els.resultsTable.addEventListener("mouseover", (e) => {
        const th = e.target.closest("thead th");
        if (!th || !els.resultsTable.contains(th) || inInspector(th)) return;
        if (th.classList.contains("row-num-head") || th.classList.contains("row-end-head")) return;
        const idx = Array.from(th.parentNode.children).indexOf(th) + 1;
        // The header tint is layered as a background-IMAGE over the opaque
        // --ide-table-head colour, not set as the background outright: the
        // th is sticky, so a translucent background lets the rows scrolling
        // under it show through the header.
        colHoverStyleEl.textContent = `
          #results-table table.data-table thead tr > th:nth-child(${idx}) {
            background-color: var(--ide-table-head);
            background-image: linear-gradient(rgba(7, 121, 124, 0.14), rgba(7, 121, 124, 0.14));
          }
          #results-table table.data-table tbody tr > td:nth-child(${idx}) { background: rgba(7, 121, 124, 0.07); }
        `;
      });
      // Header copy button (see .th-copy in studio.css): copies the column
      // name, then shows a tick for a moment.
      els.resultsTable.addEventListener("click", (e) => {
        const btn = e.target.closest("thead th .th-copy");
        if (!btn || !els.resultsTable.contains(btn)) return;
        e.preventDefault();
        e.stopPropagation();
        const th = btn.closest("th");
        copyTextToClipboard(th.textContent).then(() => {
          btn.classList.add("is-copied");
          btn.title = "Copied";
          clearTimeout(btn._copiedTimer);
          btn._copiedTimer = setTimeout(() => {
            btn.classList.remove("is-copied");
            btn.title = "Copy column name";
          }, 1500);
        }).catch(() => {});
      });
      // Infinite scroll: near the bottom of the grid, fetch the next page.
      // Scroll doesn't bubble, so this listens in the capture phase for the
      // .table-wrap that each render puts inside els.resultsTable.
      els.resultsTable.addEventListener(
        "scroll",
        (e) => {
          const wrap = e.target;
          if (!wrap.classList || !wrap.classList.contains("table-wrap")) return;
          scheduleGridWindow();
          if (nearLoadedEnd(wrap)) loadMoreResults();
        },
        true,
      );
      // A taller pane shows more rows than were drawn.
      if (typeof ResizeObserver === "function")
        new ResizeObserver(() => scheduleGridWindow()).observe(els.resultsTable);
      // Header click sorts the results (sortResultsBy); the copy button
      // inside the header is not a sort.
      els.resultsTable.addEventListener("click", (e) => {
        const th = e.target.closest("thead th.is-sortable");
        if (!th || !els.resultsTable.contains(th) || inInspector(th)) return;
        if (e.target.closest(".th-copy")) return;
        sortResultsBy(th.textContent);
      });
      els.resultsTable.addEventListener("mouseout", (e) => {
        const th = e.target.closest("thead th");
        if (!th || (e.relatedTarget && th.contains(e.relatedTarget))) return;
        colHoverStyleEl.textContent = "";
      });
    }

    // Define custom theme — two variants, pick based on data-theme attribute
    const _isDarkTheme =
      document.documentElement.getAttribute("data-theme") === "dark";
    try {
      // Token colors mirror the --ide-kw/--ide-op/--ide-fn/--ide-type/
      // --ide-str/--ide-num/--ide-punc/--ide-cmt design tokens defined in
      // studio.css ([data-theme] blocks) — Monaco's defineTheme only accepts
      // literal hex, so these are the resolved values of those custom
      // properties, kept in sync by hand.
      // Monaco keys each nesting level separately; all six take one colour.
      const bracketColors = (hex) => ({
        "editorBracketHighlight.foreground1": hex,
        "editorBracketHighlight.foreground2": hex,
        "editorBracketHighlight.foreground3": hex,
        "editorBracketHighlight.foreground4": hex,
        "editorBracketHighlight.foreground5": hex,
        "editorBracketHighlight.foreground6": hex,
        "editorBracketHighlight.unexpectedBracket.foreground": hex,
      });
      monaco.editor.defineTheme("opteryx-theme-light", {
        base: "vs",
        inherit: true,
        rules: [
          // Keywords (SELECT/FROM/WHERE/CASE/...) are indigo rather than the
          // app's teal — the chrome is teal/green-heavy, so an indigo keyword
          // reads as "this is SQL structure" instead of blending into the UI.
          // Word-operators (AND/OR/LIKE/IN/JOIN/...) take a lighter violet of
          // the same family: related to keywords, subordinate to them.
          { token: "keyword.sql", foreground: "4438a8", fontStyle: "bold" },
          { token: "operator.sql", foreground: "6a62be" },
          // Functions get the teal; types and the `::` cast operator the
          // orange, so a cast reads as one gesture (`::INTEGER`).
          { token: "predefined.sql", foreground: "0a9096", fontStyle: "bold" },
          { token: "type.sql", foreground: "e07000" },
          { token: "string.sql", foreground: "bf6a0b" },
          { token: "number.sql", foreground: "2a3e8f" },
          { token: "comment.sql", foreground: "94a3b8", fontStyle: "italic" },
          // Commas, semicolons, brackets: structural, not content — the
          // quietest ink on the page.
          { token: "delimiter", foreground: "a9b4c0" },
        ],
        colors: {
          "editor.background": "#ffffff",
          "editor.foreground": "#1f2e61",
          "editor.lineHighlightBackground": "#f6f8fb",
          "editorLineNumber.foreground": "#94a3b8",
          "editorLineNumber.activeForeground": "#5f6b78",
          // Bracket-pair colourisation is on by default and paints ( ) in
          // rainbow blues/greens, which is louder than the commas beside it
          // and unrelated to the palette. Brackets are punctuation here, so
          // every nesting level takes the punctuation colour.
          ...bracketColors("#a9b4c0"),
        },
      });
      monaco.editor.defineTheme("opteryx-theme-dark", {
        base: "vs-dark",
        inherit: true,
        rules: [
          { token: "keyword.sql", foreground: "9b8ff5", fontStyle: "bold" },
          { token: "operator.sql", foreground: "a79ff0" },
          { token: "predefined.sql", foreground: "35b3b9", fontStyle: "bold" },
          { token: "type.sql", foreground: "ff9b45" },
          { token: "string.sql", foreground: "e2913a" },
          { token: "number.sql", foreground: "93a6e8" },
          { token: "comment.sql", foreground: "7c8b9e", fontStyle: "italic" },
          { token: "delimiter", foreground: "7d8a99" },
        ],
        colors: {
          "editor.background": "#0e1620",
          "editor.foreground": "#e6edf7",
          "editor.lineHighlightBackground": "#131d2a",
          "editorLineNumber.foreground": "#5f6e83",
          "editorLineNumber.activeForeground": "#93a2b5",
          ...bracketColors("#7d8a99"),
        },
      });
    } catch (e) {
      console.warn("[sql_ide] defineTheme error (likely already defined)", e);
    }

    // Opteryx's own SQL dialect, in place of Monaco's stock (T-SQL flavoured)
    // `sql` grammar — see opteryx-sql-language.js, which builds it from
    // /js/opteryx-lang.json, generated out of opteryx-core's reference
    // catalogs. The language id is registered synchronously so the editor
    // below can be created against it; the grammar installs a moment later
    // when the catalogue fetch resolves, and Monaco re-tokenizes then.
    const SQL_LANGUAGE_ID =
      (window.OpteryxSqlLanguage && window.OpteryxSqlLanguage.id) || "sql";
    if (window.OpteryxSqlLanguage) {
      window.OpteryxSqlLanguage.register(monaco, window.__APP_VERSION).catch(
        (e) => console.error("[sql_ide] SQL language registration failed", e),
      );
    } else {
      console.warn(
        "[sql_ide] opteryx-sql-language.js not loaded — falling back to Monaco's stock SQL grammar",
      );
    }

    // Briefly flash a toolbar button — visual confirmation for actions
    // triggered by keyboard shortcut, where there's no click to see. Removing
    // and re-adding the class (with a forced reflow in between) lets a rapid
    // repeat of the shortcut restart the animation instead of no-opping.
    function flashButton(btn) {
      if (!btn) return;
      btn.classList.remove("btn-kbd-flash");
      void btn.offsetWidth;
      btn.classList.add("btn-kbd-flash");
    }

    // Format SQL function
    function formatQuery() {
      if (!editor) {
        console.log("Editor not initialized");
        return;
      }

      if (!window.formatSQL) {
        console.error("sql-formatter not loaded yet");
        return;
      }

      try {
        // `@ ip` -> `@ip` first: text formatted before the formatter knew
        // about @variables has them split, and formatting won't rejoin them.
        const rawSql = editor.getValue();
        const currentSql =
          window.OpteryxSql && OpteryxSql.joinVariables
            ? OpteryxSql.joinVariables(rawSql)
            : rawSql;
        if (!currentSql.trim()) {
          console.log("No SQL to format");
          return;
        }

        const formatted = window.formatSQL(currentSql, {
          language: "postgresql",
          underscoresInNumbers: true,
          keywordCase: "upper",
          dataTypeCase: "upper",
          functionCase: "upper",
          identifierCase: "lower",
          denseOptions: true,
          indent: "  ",
        });
        editor.setValue(formatted);
        editor.focus();
      } catch (err) {
        console.error("Format error:", err);
      }
    }

    // Keywords, operators, joins, types and system variables all come from
    // the generated dialect file (see opteryx-sql-language.js) — the same
    // source the tokenizer uses, so what highlights and what completes cannot
    // drift apart. There is deliberately no hand-maintained list here: to add
    // a keyword, add it to opteryx-core's catalogs and re-run
    // `make sql-signatures`.

    // opteryx-core's INTERVAL_UNITS (expression/intervals.pyx), in its
    // descending order — the order is semantic there (`YEAR TO MONTH` walks
    // consecutive rungs), so keep it when this list changes.
    const INTERVAL_UNITS = [
      "YEAR",
      "MONTH",
      "WEEK",
      "DAY",
      "HOUR",
      "MINUTE",
      "SECOND",
      "MILLISECOND",
      "MICROSECOND",
    ];

    // Register SQL completion provider
    monaco.languages.registerCompletionItemProvider(SQL_LANGUAGE_ID, {
      // ":" opens the variable list; "." opens the dataset list part-way
      // through a qualified name (`public.` → the datasets under it).
      //
      // " " is here for joins alone: after `JOIN ` it opens the table list when
      // a declared relationship ranks something in it, and after `JOIN table `
      // it offers the `ON` clause. A space anywhere else returns nothing (see
      // `joinOnly` below), so the widget does not start opening between words.
      //
      // "(" and "-" are for GRAPH_TABLE alone: `MATCH (` opens the vertex
      // labels, `(a:Person)-` the edges out of it. Anywhere else they return
      // nothing, so `COUNT(` and `a - b` stay quiet.
      triggerCharacters: [":", ".", " ", "(", "-"],
      provideCompletionItems: function provide(
        model,
        position,
        context,
        token,
        relationshipsAwaited,
      ) {
        // A join is completed from the workspace's declared relationships,
        // which are read once and are normally in hand long before they are
        // wanted (runCheck starts the read). When they are not — a statement
        // pasted whole, a cursor put straight into a join — wait for that one
        // read, briefly, rather than answer without them. Monaco accepts a
        // promise here; nothing is fetched per keystroke.
        if (!relationshipsAwaited) {
          const warming = relationshipsWarmingAt(model, position);
          if (warming) {
            return warming.then(() =>
              provide(model, position, context, token, true),
            );
          }
        }

        const word = model.getWordUntilPosition(position);
        const range = {
          startLineNumber: position.lineNumber,
          endLineNumber: position.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };

        // Inside `GRAPH_TABLE ( ... )` the text is a graph pattern, where `:`
        // introduces a label and `a.` a property of a pattern variable - so
        // this is asked before the `:variable` and alias-column branches below,
        // which would otherwise read both as SQL. It answers only where the
        // graph has something to say; an expression in WHERE or COLUMNS falls
        // through to ordinary completion (functions, keywords).
        const graphTable = graphTableSuggestionsAt(model, position);
        const graphGuard =
          !!context &&
          (context.triggerCharacter === "(" ||
            context.triggerCharacter === "-");
        if (graphTable && !graphTable.extra) return graphTable;
        if (graphGuard) {
          // `COLUMNS (` opens on the pattern's variables; anywhere else these
          // two characters ask for nothing.
          return {
            suggestions:
              graphTable && context.triggerCharacter === "("
                ? graphTable.extra
                : [],
          };
        }
        const graphExtra = graphTable ? graphTable.extra : [];

        // A `:` immediately before the word being typed means the user is
        // referencing a variable (see the Variables panel), not a keyword
        // or function — offer only the declared `:name` placeholders.
        const precedingChar = model.getLineContent(position.lineNumber)[
          word.startColumn - 2
        ];
        if (precedingChar === ":") {
          return {
            // insertText, not the bare name: a date variable completes to
            // `name::TIMESTAMP`, matching what the panel's Load button writes.
            suggestions: variableSuggestions.map((v) => ({
              label: v.name,
              kind: monaco.languages.CompletionItemKind.Variable,
              insertText: v.insertText,
              range: range,
              detail: `Variable (${v.type})`,
            })),
          };
        }

        // A multi-word suggestion has to replace the words already typed, not
        // just the one under the cursor: accepting `LEFT SEMI JOIN` at
        // `LEFT SEM|` must not leave `LEFT LEFT SEMI JOIN`. Widen the range
        // back over the longest suffix of the line that is a prefix of the
        // label. Single-word labels keep the plain word range.
        const lineToCursor = model
          .getLineContent(position.lineNumber)
          .slice(0, position.column - 1)
          .toUpperCase();
        // The candidate suffix has to start at a word boundary. Testing every
        // suffix length instead matched on stray trailing characters: at
        // `FROM tweets|` the one-character suffix `s` is a prefix of
        // `SELECT DISTINCT`, so every S-label widened its range to that `s`,
        // matched anything, and would have completed to `…tweetSELECT DISTINCT`.
        function rangeForLabel(label) {
          if (label.indexOf(" ") === -1) return range;
          const target = label.toUpperCase();
          for (let start = 0; start < lineToCursor.length; start++) {
            if (start > 0 && !/\s/.test(lineToCursor[start - 1])) continue;
            const tail = lineToCursor.slice(start);
            if (target.startsWith(tail)) {
              return { ...range, startColumn: position.column - tail.length };
            }
          }
          return range;
        }

        // A dotted dataset name (`public.astronomy.planets`) is several Monaco
        // "words": at `public.astro|` the word range covers only `astro`, so
        // inserting the full name there would leave `public.public.astronomy…`.
        // Widen the range back over the whole qualified identifier under the
        // cursor — that also makes Monaco filter on `public.astro` rather than
        // on the trailing segment alone.
        const qualifiedPrefix = (
          model
            .getLineContent(position.lineNumber)
            .slice(0, position.column - 1)
            .match(/[A-Za-z0-9_$.]*$/) || [""]
        )[0];
        const datasetRange = qualifiedPrefix.includes(".")
          ? { ...range, startColumn: position.column - qualifiedPrefix.length }
          : range;

        // Table position (straight after FROM/JOIN/INTO/etc) short-circuits
        // to datasets-only below; everywhere else datasets are dropped from
        // the list entirely — a table name is never what you want mid-SELECT
        // or mid-expression, only clutter above the keyword/function it's
        // outranking.
        const inTablePosition =
          /\b(FROM|JOIN|INTO|UPDATE|TABLE|USING)\s+[A-Za-z0-9_$.]*$/.test(
            lineToCursor,
          );

        // Straight after `ON`, with at most a partial identifier typed. Tested
        // against the statement rather than the line, because `\s` spans
        // newlines and the formatter puts `ON` on its own line often enough —
        // `inTablePosition` above can stay line-based only because FROM/JOIN
        // and their table are never split.
        //
        // The trailing `[A-Za-z0-9_$.]*$` is what makes this stop firing on its
        // own: once the reader types past the first identifier (`ON m.planet =`)
        // the class cannot span the `=`, the test fails, and the join items go
        // away rather than sitting there stale while a predicate is written by
        // hand. A `.` in that prefix is left to the alias-column branch above,
        // which already answers `ON m.` with `moons`' columns.
        const inOnClause =
          !qualifiedPrefix.includes(".") &&
          /\bON\s+[A-Za-z0-9_$]*$/i.test(
            statementTextBeforeCursor(model, position),
          );

        // Straight after `JOIN`, with at most part of a table name typed:
        // inTablePosition, narrowed to the one keyword a relationship can
        // answer. (`FROM` has nothing before it to relate to; `INTO`, `UPDATE`
        // and `TABLE` are not joins.)
        const afterJoinKeyword = /\bJOIN\s+[A-Za-z0-9_$.]*$/.test(lineToCursor);

        // Asked for by the space bar, or by accepting a related table from the
        // list after `JOIN` (see `continueToJoin` below). Either way the only
        // thing worth showing is a join, so that is all that is returned: the
        // keyword and column lists opening on every space would be noise, and
        // behind a join condition they would bury it.
        const joinOnly =
          (!!context && context.triggerCharacter === " ") ||
          joinFollowUpVersion === model.getVersionId();
        joinFollowUpVersion = null;

        // The whole `ON` clause, where the cursor is after `JOIN table` or
        // `JOIN table alias` and no `ON` has been written. Empty everywhere
        // else, and empty when no declared relationship connects that table to
        // one already in the statement.
        const joinClauseItems =
          inOnClause || qualifiedPrefix.includes(".")
            ? []
            : joinClauseSuggestions(model, position, range);

        // Datasets, from the tree the sidebar already built (app.js publishes
        // the OData list as window.opteryx_datasets) — no extra fetch, and
        // it's re-read on every keystroke so a refreshed tree is picked up
        // without re-registering the provider.
        // `information_schema` is the engine's virtual catalogue rather than
        // a dataset you'd query by hand, so it's dropped here — a schema's
        // worth of it would bury the real datasets in the list.
        // Which of them relate to a table already in the statement. This adds
        // no entries and removes none — it changes the order and the detail
        // line, so the reader is choosing from the same list, better sorted.
        // Offering "here are the tables that join to yours" as NEW entries is
        // where this would start deciding what a query reads.
        const relatedDatasets = relatedDatasetsInScope(model, position);

        const datasetSuggestions = (window.opteryx_datasets || [])
          .filter(
            (ds) =>
              String(ds.schema || "").toLowerCase() !== "information_schema",
          )
          .map((ds) => {
            const label = `${ds.workspace}.${ds.schema}.${ds.table}`;
            const relatesTo = relatedDatasets.get(label.toLowerCase());
            // Picking a related table after `JOIN` carries on to its `ON`
            // clause: the name goes in with a space after it and the list
            // reopens holding the join condition, to be read and then accepted
            // or dismissed. Two steps on purpose. The table and its predicate
            // going in on one keystroke would make the predicate the one thing
            // nobody reads (JOIN-SUGGESTIONS-DESIGN.md §2).
            const continueToJoin = !!relatesTo && afterJoinKeyword;
            // A property graph holds no rows of its own: in a FROM it is read
            // through GRAPH_TABLE, so that is what picking one writes, and the
            // list reopens on the graph's vertex labels.
            const graphTable =
              inTablePosition &&
              !continueToJoin &&
              datasetTypeToken(ds.type) === "property-graph";
            const item = {
              // A related dataset carries what it would join on beside its
              // name, on its own row whether or not that row is selected:
              // `detail` below is drawn for the selected row only, and the
              // point of ranking these first is to compare them.
              label: relatesTo
                ? {
                    label: label,
                    description: relatedDatasetNote(relatesTo, ds.table),
                  }
                : label,
              kind: monaco.languages.CompletionItemKind.Struct,
              insertText: graphTable
                ? "GRAPH_TABLE (" +
                  label.replace(/[\\$}]/g, "\\$&") +
                  "\n  MATCH $0\n)"
                : continueToJoin
                  ? label + " "
                  : label,
              ...(graphTable
                ? {
                    insertTextRules:
                      monaco.languages.CompletionItemInsertTextRule
                        .InsertAsSnippet,
                    command: {
                      id: "editor.action.triggerSuggest",
                      title: "Suggest a vertex",
                    },
                  }
                : {}),
              range: datasetRange,
              // filterText lets the leaf name find the dataset: typing
              // `planets` still matches `public.astronomy.planets`.
              filterText: label + " " + ds.table,
              ...(relatesTo
                ? {
                    documentation: {
                      value: relatedDatasetDocumentation(relatesTo, ds.table),
                      isTrusted: false,
                    },
                  }
                : {}),
              detail: relatesTo
                ? relatedDatasetDetail(relatesTo)
                : (window.datasetTypeLabel
                    ? window.datasetTypeLabel(ds.type)
                    : "Dataset") + ` · ${ds.workspace}.${ds.schema}`,
              // A space sorts before every digit and letter, so a related
              // dataset lifts above the rest without reordering either group.
              sortText: (relatesTo ? "0 " : "0") + label,
            };
            if (continueToJoin) {
              item.command = {
                id: JOIN_FOLLOW_UP_COMMAND,
                title: "Suggest the join condition",
              };
            }
            return item;
          });

        if (joinOnly) {
          if (inOnClause) {
            return {
              suggestions: joinSuggestions(model, position, range, word.word),
            };
          }
          if (joinClauseItems.length) return { suggestions: joinClauseItems };
          if (afterJoinKeyword && relatedDatasets.size) {
            return { suggestions: datasetSuggestions };
          }
          return { suggestions: [] };
        }

        // `alias.` (single segment before the dot, unlike `schema.table.`) —
        // if it matches a relation from the last successful /api/v1/check,
        // that relation's own columns are what belongs here, not the full
        // dataset tree. `p.` after `FROM $planets AS p` means "a planets
        // column", never "a workspace".
        const qualifiedAliasPart = qualifiedPrefix.includes(".")
          ? qualifiedPrefix.slice(0, qualifiedPrefix.lastIndexOf("."))
          : "";
        const qualifiedAliasRelation =
          qualifiedAliasPart &&
          !qualifiedAliasPart.includes(".") &&
          checkCompletions
            ? checkCompletions.relations.find(
                (r) =>
                  r.alias &&
                  r.alias.toLowerCase() === qualifiedAliasPart.toLowerCase(),
              )
            : null;

        // Part-way through a qualified name, nothing but a dataset (or, for
        // a known alias, that relation's columns) can follow — offering the
        // keyword list at `public.|` would just be noise.
        if (qualifiedPrefix.includes(".")) {
          if (qualifiedAliasRelation) {
            return {
              suggestions: (qualifiedAliasRelation.columns || []).map(
                (col) => ({
                  label: col.name,
                  kind: monaco.languages.CompletionItemKind.Field,
                  insertText: col.name,
                  range: range,
                  detail: col.type,
                  sortText: "0" + col.name,
                }),
              ),
            };
          }
          return { suggestions: datasetSuggestions };
        }

        // Right after FROM/JOIN/etc, only a dataset name is valid SQL — the
        // keyword and function lists are noise (you can't put `COUNT(` or a
        // column name straight after FROM). Skip straight to datasets rather
        // than just outranking the rest, as sortText did before.
        if (inTablePosition) {
          return { suggestions: datasetSuggestions };
        }

        // Unit position of an INTERVAL literal — `INTERVAL '3' |`, or the
        // trailing unit of `INTERVAL '1 3' YEAR TO |`. Only a unit is valid
        // here, so offer the engine's ladder (opteryx-core's INTERVAL_UNITS,
        // descending) with each plural straight after its singular; the
        // engine treats `DAYS` as a pure alias of `DAY`.
        if (
          /\bINTERVAL\s+'[^']*'\s+(?:[A-Z]+\s+TO\s+)?[A-Z]*$/.test(
            lineToCursor,
          )
        ) {
          return {
            suggestions: INTERVAL_UNITS.flatMap((unit, i) =>
              [unit, unit + "S"].map((label, j) => ({
                label: label,
                kind: monaco.languages.CompletionItemKind.Keyword,
                insertText: label,
                range: range,
                detail: "Interval unit",
                sortText: String(i * 2 + j).padStart(2, "0"),
              })),
            ),
          };
        }

        // Aggregates are only labelled from this list: with no entry in the
        // signature catalogue they'd otherwise read as a plain "Function".
        const aggregateNames = new Set(
          window.OpteryxSqlLanguage
            ? window.OpteryxSqlLanguage.getAggregates()
            : [],
        );

        // Columns and names from the last successful /api/v1/check — see
        // `checkCompletions` above for why this only ever updates on success.
        // Two sources, both absent from a static schema fetch: the full
        // column list of every table actually referenced (not every table
        // that exists), and the aliases/computed names (`AS n`) that only
        // exist inside this one statement. Ranked above keywords/functions —
        // like datasetSuggestions above, a name from the query itself is
        // rarely what a keyword suggestion at the same position would be.
        const checkSuggestions = [];
        if (checkCompletions) {
          const seen = new Set();
          checkCompletions.relations.forEach((rel) => {
            (rel.columns || []).forEach((col) => {
              if (seen.has(col.name)) return;
              seen.add(col.name);
              checkSuggestions.push({
                label: col.name,
                kind: monaco.languages.CompletionItemKind.Field,
                insertText: col.name,
                range: range,
                detail: `${col.type} · ${rel.alias || rel.relation || "column"}`,
                sortText: "0" + col.name,
              });
            });
          });
          checkCompletions.identities.forEach((id) => {
            if (seen.has(id.identity)) return;
            seen.add(id.identity);
            checkSuggestions.push({
              label: id.identity,
              kind:
                id.type === "relation"
                  ? monaco.languages.CompletionItemKind.Struct
                  : monaco.languages.CompletionItemKind.Field,
              insertText: id.identity,
              range: range,
              detail: id.data_type || id.definition,
              sortText: "0" + id.identity,
            });
          });
        }

        const suggestions = [
          // Join predicates from declared relationships, when the cursor is in
          // an ON clause. Prepended rather than returned on their own: writing
          // a predicate by hand must still work exactly as it does today, so
          // the column list underneath is untouched and these sit above it.
          ...(inOnClause
            ? joinSuggestions(model, position, range, word.word)
            : joinClauseItems),
          // Inside GRAPH_TABLE's WHERE or COLUMNS: the pattern's variables.
          ...graphExtra,
          ...checkSuggestions,
          // Keywords, operators, join forms, types and system variables
          ...(window.OpteryxSqlLanguage
            ? window.OpteryxSqlLanguage.getCompletions()
            : []
          ).map((entry) => ({
            label: entry.label,
            kind: monaco.languages.CompletionItemKind.Keyword,
            insertText: entry.label,
            range: rangeForLabel(entry.label),
            detail: entry.detail,
            sortText: "1" + entry.label,
          })),
          // Clause shapes that wrap the cursor: $0 is where it lands after
          // insert. Sorted directly after the plain phrase they extend.
          ...[
            {
              label: "ORDER BY … DESC",
              insertText: "ORDER BY $0 DESC",
              sortText: "1ORDER BY1",
            },
            // Cursor lands between the quotes; Tab then selects the unit, and
            // typing over it opens the unit list (see the INTERVAL branch
            // above).
            {
              label: "INTERVAL '' DAY",
              insertText: "INTERVAL '$1' ${2:DAY}",
              sortText: "1INTERVAL1",
            },
            {
              label: "INTERVAL '' MONTH TO DAY",
              insertText: "INTERVAL '$1' ${2:MONTH} TO ${3:DAY}",
              sortText: "1INTERVAL2",
            },
          ].map((entry) => ({
            label: entry.label,
            kind: monaco.languages.CompletionItemKind.Snippet,
            insertText: entry.insertText,
            insertTextRules:
              monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            range: rangeForLabel(entry.label),
            detail: "Keyword",
            sortText: entry.sortText,
          })),
          // Functions. Neither source is a superset of the other, so union
          // them: sql_function_signatures_v2.json documents the scalar
          // functions (and is what feeds signature help), while the generated
          // dialect file lists everything the engine parses — including every
          // aggregate (SUM, COUNT, AVG, MIN, MAX, ARRAY_AGG, MEDIAN, …), none
          // of which has a signature entry. Preferring the signatures alone,
          // as this did, silently dropped the aggregates from completion.
          ...Array.from(
            new Set([
              ...(FUNCTION_SIGNATURES ? Object.keys(FUNCTION_SIGNATURES) : []),
              ...(window.OpteryxSqlLanguage
                ? window.OpteryxSqlLanguage.getFunctions()
                : []),
            ]),
          ).flatMap((func) => {
            const sig = FUNCTION_SIGNATURES && FUNCTION_SIGNATURES[func];
            const category = sig && sig[0] && sig[0].category;
            const entry = (label, insertText, sortText) => ({
              label: label,
              kind: monaco.languages.CompletionItemKind.Function,
              insertText: insertText,
              insertTextRules:
                monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
              range: range,
              detail: aggregateNames.has(func)
                ? "Aggregate"
                : category || "Function",
              sortText: sortText,
            });
            // COUNT has two forms common enough to offer whole, listed
            // straight after the plain COUNT( entry.
            if (func === "COUNT") {
              return [
                entry("COUNT", "COUNT(", "1COUNT"),
                entry("COUNT(*)", "COUNT(*)", "1COUNT1"),
                entry("COUNT(DISTINCT", "COUNT(DISTINCT ", "1COUNT2"),
              ];
            }
            return [entry(func, func + "(", "1" + func)];
          }),
        ];

        return { suggestions: suggestions };
      },
    });

    // Load function signatures from an external JSON file so Opteryx can build it
    let FUNCTION_SIGNATURES = null;

    function registerSignatureProvider(signatures) {
      monaco.languages.registerSignatureHelpProvider(SQL_LANGUAGE_ID, {
        signatureHelpTriggerCharacters: ["(", ","],
        signatureHelpRetriggerCharacters: [","],
        provideSignatureHelp: function (model, position) {
          try {
            const text = model.getValueInRange({
              startLineNumber: 1,
              startColumn: 1,
              endLineNumber: position.lineNumber,
              endColumn: position.column,
            });
            console.log(
              "Signature help triggered at position",
              position,
              "text:",
              text.slice(-50),
            );

            const lastOpen = text.lastIndexOf("(");
            if (lastOpen === -1) {
              console.log("No opening parenthesis found");
              return null;
            }

            const beforeOpen = text.slice(0, lastOpen).trimEnd();
            const funcMatch = beforeOpen.match(/([A-Za-z_][A-Za-z0-9_]*)\s*$/);
            if (!funcMatch) {
              console.log("No function name match before (");
              return null;
            }

            const funcName = funcMatch[1].toUpperCase();
            console.log("Looking for signature for function:", funcName);
            const sigs = signatures[funcName];
            if (!sigs) {
              console.log(
                "No signatures found for",
                funcName,
                "Available:",
                Object.keys(signatures).slice(0, 10).join(", "),
              );
              return null;
            }

            const argsText = text.slice(lastOpen + 1);
            let depth = 0,
              paramIndex = 0;
            for (let i = 0; i < argsText.length; i++) {
              const ch = argsText[i];
              if (ch === "(") depth++;
              else if (ch === ")") {
                if (depth === 0) break;
                depth--;
              } else if (ch === "," && depth === 0) {
                paramIndex++;
              }
            }

            const sigItems = sigs.map((s) => ({
              label: s.label,
              documentation: s.documentation,
              parameters: (s.parameters || []).map((p) => ({
                label: p.label,
                documentation: p.documentation,
              })),
            }));

            console.log(
              "Returning signature help for",
              funcName,
              "with",
              sigItems.length,
              "signatures, activeParameter:",
              paramIndex,
            );

            return {
              value: {
                signatures: sigItems,
                activeSignature: 0,
                activeParameter: Math.max(
                  0,
                  Math.min(
                    paramIndex,
                    (sigItems[0].parameters || []).length - 1,
                  ),
                ),
              },
              dispose: function () {},
            };
          } catch (e) {
            console.error("Signature help provider error", e);
            return null;
          }
        },
      });
    }

    // Try to fetch an externally-generated JSON mapping. Fall back to a small built-in map.
    async function loadSignatures() {
      const candidates = [
        "/js/sql_function_signatures_v2.json",
        "/js/sql_function_signatures.json",
        "js/sql_function_signatures_v2.json",
      ];
      let loaded = false;
      const v = window.__APP_VERSION || "0";
      for (const p of candidates) {
        try {
          const resp = await fetch(`${p}?v=${v}`);
          if (!resp.ok) throw new Error(`Fetch ${p} returned ${resp.status}`);
          const json = await resp.json();
          FUNCTION_SIGNATURES = json;
          console.log(
            "Loaded function signatures from",
            p,
            Object.keys(json).length,
            "functions",
          );
          loaded = true;
          break;
        } catch (err) {
          console.debug("Signature file fetch failed for", p, err);
        }
      }
      if (!loaded) {
        console.warn(
          "Could not load external function signatures, using fallback",
        );
        FUNCTION_SIGNATURES = {
          DATE_TRUNC: [
            {
              label: "DATE_TRUNC(unit, timestamp)",
              documentation:
                "Truncate `timestamp` to the precision specified by `unit`.",
              parameters: [{ label: "unit" }, { label: "timestamp" }],
            },
          ],
          ROUND: [
            {
              label: "ROUND(value, [scale])",
              documentation: "Round value to given scale (optional).",
              parameters: [{ label: "value" }, { label: "scale" }],
            },
          ],
        };
      }
      // Register after signatures are loaded
      if (FUNCTION_SIGNATURES) {
        registerSignatureProvider(FUNCTION_SIGNATURES);
        console.log("Signature help provider registered");
      }
    }

    // Initialize Monaco Editor
    console.log(
      "[sql_ide] Reached editor creation, container:",
      !!els.editorContainer,
    );
    let editor = null;
    // Completion data from the last /api/v1/check response that actually had
    // any: { identities, relations }, or null before the first one lands.
    // Declared out here, not alongside the rest of the check state below,
    // because the completion provider that reads it is registered above
    // (before `editor` even exists) — a `let` inside the
    // `if (els.editorContainer)` block below is invisible to a closure
    // created outside that block, even though both are nested in initApp.
    // Updated whenever a response carries data (see runCheck — that includes
    // most failures, since a bad column in the SELECT list still leaves
    // FROM/JOIN resolved), left untouched only when a response has nothing
    // usable at all. Never blanked out just because the statement is
    // mid-edit — wiping the suggestion list on every transient parse failure
    // would make it flicker empty while typing instead of just lagging
    // slightly behind. A stale-but-still-mostly-right column list beats no
    // column list.
    let checkCompletions = null;

    // ---- Declared relationships, and the join predicates they suggest ------
    //
    // These live out here for the same reason `checkCompletions` does: the
    // completion provider that calls them is registered above, before `editor`
    // exists, and a function declared inside the `if (els.editorContainer)`
    // block below would be invisible to it.
    //
    // What they are for: `/api/v1/check` returns `relationships[]` — pairs of
    // columns someone declared as corresponding (`ALTER TABLE … ADD CONSTRAINT
    // … FOREIGN KEY … NOT ENFORCED`). Writing the `ON` clause is where that is
    // worth knowing, and until now the only way to read one back was to open
    // manage-dataset and look at a column mark.
    //
    // The editor SUGGESTS. It never constructs and runs a join, and it never
    // decides which tables a statement reads — the person picks the tables, and
    // what is offered sits in the buffer where they read and edit it before
    // running. See JOIN-SUGGESTIONS-DESIGN.md §2.

    /**
     * Whether a relationship may be offered as a join.
     *
     * ASSERTED AND ACTIVE ONLY. The endpoint carries `origin` and `status` so
     * this is the client's decision, and the decision is no:
     *
     * - `origin: "inferred"` is a machine's proposal that nobody has confirmed.
     *   Value overlap cannot tell a customer id from a star catalogue number,
     *   which is why proposals go through a review queue instead of straight to
     *   a reader. Offering one here would put a guess in the most trusted place
     *   in the product, and a list that is wrong sometimes teaches people to
     *   dismiss the whole list — including the declarations that are right.
     *   It would also let someone take the value of a proposal without
     *   confirming it, which is how the review queue never gets worked.
     * - `status: "broken"` never arrives (the endpoint does not send it) and is
     *   checked anyway, because this is the one place that failing open is
     *   invisible.
     * - `status: "unverified"` is not offered as though sound.
     *
     * If proposals are ever shown they need their own marking, their own
     * ranking below every asserted row, and evidence in the detail — not an
     * added `||` here.
     */
    function isOfferableRelationship(edge) {
      return (
        !!edge &&
        edge.kind === "maps" &&
        edge.origin === "asserted" &&
        edge.status === "active"
      );
    }

    // ---- Every relationship in a workspace, read once ----------------------
    //
    // `/api/v1/check` answers for the tables of the last statement that bound,
    // which is enough for `FROM a JOIN b ON |` typed left to right and not
    // enough for anything wider: a statement that has never bound, or two
    // tables typed since it last did. Those need the workspace's relationships
    // as a whole, and `information_schema.column_relationships` is that list,
    // already served over OData and already built only from rows whose two
    // ends the caller can read.
    //
    // Read ONCE per workspace and kept (join-relationships.js, `createStore`):
    // runCheck starts the read when a statement names a workspace, so it is
    // off the typing path, and a keystroke only ever looks at what is held.
    //
    // The two sources are merged, the check's copy winning: it alone carries
    // `cardinality_observed`, which is the fan-out warning.
    const joinRelationships = window.OpteryxJoinRelationships || null;
    const relationshipStore = joinRelationships
      ? joinRelationships.createStore({
          fetchRows: fetchWorkspaceRelationshipRows,
        })
      : null;

    // ── GRAPH_TABLE completion ────────────────────────────────────────────
    // Labels and properties come from the graph's structure - the rows its own
    // name reads as - held once per graph (js/property-graph.js owns the
    // editor-free half: where the cursor is, and what the structure offers).
    const propertyGraphs = window.OpteryxPropertyGraph || null;
    const graphStructures =
      propertyGraphs && propertyGraphs.createStructureStore
        ? propertyGraphs.createStructureStore(fetchGraphStructureRows)
        : null;

    /** The property graphs the dataset tree lists, fully qualified. */
    function listedGraphNames() {
      return (window.opteryx_datasets || [])
        .filter((ds) => datasetTypeToken(ds.type) === "property-graph")
        .map((ds) => `${ds.workspace}.${ds.schema}.${ds.table}`);
    }

    function fetchGraphStructureRows(graph) {
      const base =
        OPTERYX_CONFIG.ODATA_BASE_URL || "https://odata.opteryx.app/api/v4";
      const accessToken =
        tokenManager && tokenManager.getAccessToken
          ? tokenManager.getAccessToken()
          : null;
      const path = String(graph).split(".").map(encodeURIComponent).join("/");
      return propertyGraphs.fetchStructure(`${base}/${path}`, (url, init) =>
        fetch(url, {
          ...init,
          headers: {
            ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
            ...(init && init.headers),
          },
        }),
      );
    }

    /** Completions for a cursor inside `GRAPH_TABLE ( ... )`, or null when it is
     *  not in one or the graph has nothing to offer there. May be a promise:
     *  a graph's structure is read the first time it is wanted, then held.
     *
     *  In an expression (WHERE, COLUMNS) the answer is `{ extra: [...] }`
     *  instead: the pattern's variables, to go above ordinary completion
     *  rather than replace it - functions and operators are still wanted there.
     *  Those use the structure if it is in hand and never wait for it. */
    function graphTableSuggestionsAt(model, position) {
      if (!graphStructures || !propertyGraphs.graphTableContext) return null;
      const before = model.getValueInRange({
        startLineNumber: 1,
        startColumn: 1,
        endLineNumber: position.lineNumber,
        endColumn: position.column,
      });
      // The common case, answered without scanning: no GRAPH_TABLE at all.
      if (!/graph_table/i.test(before)) return null;
      const context = propertyGraphs.graphTableContext(before);
      if (!context) return null;

      const kinds = monaco.languages.CompletionItemKind;
      const KIND = {
        graph: kinds.Struct,
        label: kinds.Class,
        property: kinds.Field,
        variable: kinds.Variable,
        vertex: kinds.Class,
        hop: kinds.Reference,
        keyword: kinds.Keyword,
      };
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: position.column - context.prefix.length,
        endColumn: position.column,
      };
      const graphs = listedGraphNames();
      const items = (rows) =>
        propertyGraphs
          .graphTableCompletions(context, rows, graphs)
          .map((item, index) => ({
            label: item.label,
            kind: KIND[item.kind] || kinds.Keyword,
            insertText: item.insertText,
            ...(item.snippet
              ? {
                  insertTextRules:
                    monaco.languages.CompletionItemInsertTextRule
                      .InsertAsSnippet,
                }
              : {}),
            ...(item.filterText ? { filterText: item.filterText } : {}),
            // The next thing has a list of its own: a property after `m.`,
            // the first vertex after MATCH.
            ...(item.retrigger
              ? {
                  command: {
                    id: "editor.action.triggerSuggest",
                    title: "Suggest what comes next",
                  },
                }
              : {}),
            detail: item.detail,
            range: range,
            // The graph's own order: vertices and edges as it declares them.
            // A space sorts ahead of every keyword and function, which is
            // what puts the variables first when they are extras.
            sortText: " " + String(index).padStart(3, "0"),
          }));
      const suggest = (rows) => ({ suggestions: items(rows) });

      const needsStructure = context.at !== "graph" && context.at !== "match" && context.at !== "clause";
      if (!needsStructure) return suggest(null);
      // The tree is the gate, as it is for relationships: only a graph it
      // lists is ever asked for, so a name half-typed is never fetched.
      const listed = graphs.some(
        (name) => name.toLowerCase() === String(context.graph).toLowerCase(),
      );
      const held = listed ? graphStructures.get(context.graph) : null;
      if (context.at === "expression") {
        if (listed && !held) graphStructures.load(context.graph);
        return { extra: items(held) };
      }
      if (!listed) return { suggestions: [] };
      return held ? suggest(held) : graphStructures.load(context.graph).then(suggest);
    }

    async function fetchWorkspaceRelationshipRows(workspace) {
      const base =
        OPTERYX_CONFIG.ODATA_BASE_URL || "https://odata.opteryx.app/api/v4";
      const accessToken =
        tokenManager && tokenManager.getAccessToken
          ? tokenManager.getAccessToken()
          : null;
      // No $select and no $filter: the column list is mirrored by hand between
      // the engine and the OData service, and origin/status are not pushed
      // down, so naming either buys nothing and risks a failed read. Every row
      // comes back and `isOfferableRelationship` decides.
      const response = await fetch(
        `${base}/${encodeURIComponent(workspace)}/information_schema/column_relationships?$top=1000`,
        { headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {} },
      );
      if (!response.ok) {
        throw new Error("column_relationships returned " + response.status);
      }
      const body = await response.json();
      return (body && body.value) || [];
    }

    /** The workspace a typed table name is in, when the dataset tree lists it.
     *
     *  The tree is the gate because the name is whatever has been typed so far:
     *  without it, every prefix of a three-part name on its way to being a real
     *  one would be asked after as a workspace. */
    function listedWorkspaceOf(name) {
      if (!joinRelationships) return "";
      const workspace = joinRelationships.workspaceOf(name).toLowerCase();
      if (!workspace) return "";
      return (window.opteryx_datasets || []).some(
        (ds) => String(ds.workspace || "").toLowerCase() === workspace,
      )
        ? workspace
        : "";
    }

    function workspacesOf(tables) {
      const found = new Set();
      (tables || []).forEach((table) => {
        const workspace = listedWorkspaceOf(table.name);
        if (workspace) found.add(workspace);
      });
      return Array.from(found);
    }

    /** Make sure the relationships for these tables' workspaces are being
     *  read. A promise while a FIRST read is outstanding, otherwise null. Safe
     *  to call as often as wanted: the store asks each workspace once. */
    function pendingRelationships(tables) {
      if (!relationshipStore) return null;
      const waits = workspacesOf(tables)
        .map((workspace) => relationshipStore.pending(workspace))
        .filter(Boolean);
      return waits.length ? Promise.all(waits) : null;
    }

    /** For the completion provider: something to wait on, when the statement
     *  under the cursor has a join in it and its workspace has not answered
     *  yet. Capped, because a completion list that arrives late is worth less
     *  than one that arrives without the join. */
    function relationshipsWarmingAt(model, position) {
      if (!relationshipStore) return null;
      const text = statementTextBeforeCursor(model, position);
      if (!/\bJOIN\b/i.test(text)) return null;
      const pending = pendingRelationships(scanFromChain(text));
      if (!pending) return null;
      return Promise.race([
        pending,
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }

    /** Every relationship that may be offered for these tables: what the last
     *  check returned, plus what their workspaces declare, each once, and only
     *  the asserted and active ones. THE ONE PLACE the filter is applied —
     *  everything that completes a join reads relationships through here. */
    function offerableRelationships(tables) {
      const fromCheck = checkCompletions ? checkCompletions.relationships : [];
      if (!joinRelationships || !relationshipStore) {
        return fromCheck.filter(isOfferableRelationship);
      }
      let fromWorkspaces = [];
      workspacesOf(tables).forEach((workspace) => {
        fromWorkspaces = fromWorkspaces.concat(
          relationshipStore.get(workspace) || [],
        );
      });
      return joinRelationships
        .mergeEdges(fromCheck, fromWorkspaces)
        .filter(isOfferableRelationship);
    }

    // Accepting a related table after `JOIN` runs this, which reopens the list
    // on the join condition alone. The version is how the provider knows the
    // request is that one and not a later, unrelated one: it is only honoured
    // against the text the command saw.
    const JOIN_FOLLOW_UP_COMMAND = "opteryx.suggestJoinCondition";
    let joinFollowUpVersion = null;
    monaco.editor.registerCommand(JOIN_FOLLOW_UP_COMMAND, () => {
      if (!editor || !editor.getModel()) return;
      joinFollowUpVersion = editor.getModel().getVersionId();
      editor.trigger("join", "editor.action.triggerSuggest", {});
    });

    /** The dotted name of one end of a relationship, for comparing against
     *  what was typed. Lower-cased: dataset names are not case-sensitive and
     *  the two sides of this comparison come from different places. */
    function relationshipEndName(end) {
      if (!end) return "";
      return `${end.workspace}.${end.collection}.${end.dataset}`.toLowerCase();
    }

    /**
     * The tables in the statement before the cursor, and what they were called.
     *
     * A SECOND, DUMBER PARSER, added knowingly, because the moment this feature
     * fires is the moment `/api/v1/check` has nothing current to say: a `JOIN b`
     * with no `ON` yet is a syntax error, so `checkCompletions` holds the state
     * from BEFORE the join was typed and the table just named is absent from it.
     * The alias is a fact about the text on screen, which a scan of that text
     * answers directly and a round trip cannot.
     *
     * Check's `relations[]` is not a substitute for a second reason found in a
     * real response: with no `AS`, it reports `alias` equal to the full relation
     * name (`"alias": "public.astronomy.moons"`). Reading that as an alias would
     * qualify every unaliased column with its whole three-part name.
     *
     * Deliberately not a SQL parser. It only has to answer "which names and
     * aliases are in this statement", the same shape the dev fixture's
     * `mockCheckCompletions` uses, and it degrades to finding fewer tables
     * rather than to finding wrong ones.
     *
     * @param {string} text  The statement text before the cursor.
     * @returns {Array<{name: string, alias: string}>} In the order written.
     */
    function scanFromChain(text) {
      const found = [];
      // Aliases that are really keywords are how `FROM x WHERE` becomes a table
      // called `WHERE`. Only the words that can legally follow a table name.
      const NOT_AN_ALIAS = new Set([
        "ON", "WHERE", "GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET", "JOIN",
        "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL", "ANTI", "SEMI",
        "USING", "UNION", "INTERSECT", "EXCEPT", "AS", "WINDOW", "QUALIFY",
        "FOR", "SET", "VALUES", "RETURNING", "DISTINCT",
      ]);
      const re =
        /\b(?:FROM|JOIN)\s+([A-Za-z0-9_$][A-Za-z0-9_$.]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_]*))?/gi;
      let match;
      while ((match = re.exec(text))) {
        const name = match[1];
        let alias = match[2] || "";
        if (alias && NOT_AN_ALIAS.has(alias.toUpperCase())) alias = "";
        // No alias means the table name as written, verbatim — that is what is
        // legal in the predicate, and rewriting their FROM clause to add an
        // alias is an edit they did not ask for and would not be looking at.
        found.push({ name: name, alias: alias || name });
      }
      return found;
    }

    /** The statement under the cursor, as far as the cursor.
     *
     *  Cut at the last `;`, which `statementBoundsAt` does properly (tracking
     *  string and comment state) for the check path. This is the cheap version:
     *  a `;` inside a string literal truncates the scan early, which loses a
     *  table and therefore a suggestion. It never invents one, and the whole
     *  statement is re-scanned on the next keystroke.
     */
    function statementTextBeforeCursor(model, position) {
      const text = model.getValue().slice(0, model.getOffsetAt(position));
      const cut = text.lastIndexOf(";");
      return cut === -1 ? text : text.slice(cut + 1);
    }

    /**
     * Join predicates for the table currently being joined, as Monaco items.
     *
     * Offers a relationship between the LAST table named and any table named
     * before it — that is what `FROM a JOIN b ON |` is asking about. Nothing is
     * offered when there is no declared relationship between them: no
     * name-matching fallback, because the product's whole position is that names
     * are not evidence, and the guess is already available to anyone who wants
     * it, spelled `NATURAL JOIN`.
     *
     * Several candidates are offered as several items rather than a pick. There
     * is no principled ranking between two relationships a person declared, and
     * inventing one would have the editor assert something the graph does not —
     * so they are ordered stably and the widget filters them as the reader types.
     */
    function joinSuggestions(model, position, range, typedPrefix) {
      const tables = scanFromChain(statementTextBeforeCursor(model, position));
      if (tables.length < 2) return [];
      const relationships = offerableRelationships(tables);
      if (!relationships.length) return [];

      const target = tables[tables.length - 1];
      const targetName = String(target.name).toLowerCase();
      const earlier = new Map();
      tables.slice(0, -1).forEach((table) => {
        // First mention wins: the same table joined twice keeps the alias its
        // first appearance gave it, which is the one an unqualified reference
        // would resolve to anyway.
        const key = String(table.name).toLowerCase();
        if (!earlier.has(key)) earlier.set(key, table);
      });

      const items = [];
      const seen = new Set();
      relationships.forEach((edge) => {
        const fromName = relationshipEndName(edge.from);
        const toName = relationshipEndName(edge.to);

        // One end must be the table being joined and the other must already be
        // in the statement.
        let near = null;
        let far = null;
        if (fromName === targetName && earlier.has(toName)) {
          near = { end: edge.from, table: target };
          far = { end: edge.to, table: earlier.get(toName) };
        } else if (toName === targetName && earlier.has(fromName)) {
          near = { end: edge.to, table: target };
          far = { end: edge.from, table: earlier.get(fromName) };
        } else {
          return;
        }

        // The table being joined leads. Equality is symmetric, so the order
        // carries no meaning about the relationship — it reads the way the
        // person is thinking, which is "this new table, against what I have".
        // WHICH SIDE LEADS IS DECIDED BY WHAT THEY TYPED, not by which table
        // is being joined.
        //
        // Equality is symmetric, so `m.planet = p.name` and `p.name = m.planet`
        // say the same thing and either is a reasonable thing to write. The
        // first version of this always led with the table being joined, on the
        // reasoning that it reads the way the person is thinking. That was
        // wrong in a way only real use showed: at `... JOIN planets p ON m`
        // the reader is starting from the OTHER table, the item's label begins
        // `p.`, and Monaco — which filters on a prefix — threw it away. Typing
        // one of the two aliases involved made the suggestion vanish, which is
        // the worst possible moment for it to.
        //
        // So the side whose alias they have started typing leads. With nothing
        // typed, or with a prefix that fits both (two aliases starting `m`),
        // the table being joined leads as before.
        const lead = (a, b) => `${a.table.alias}.${a.end.column} = ${b.table.alias}.${b.end.column}`;
        const prefix = String(typedPrefix || "").toLowerCase();
        // Takes the {end, table} pair, not a bare table: passing the wrapper to
        // a helper that read `.alias` off it silently compared the string
        // "undefined" on both sides, so the two were always equal and the
        // orientation never flipped. It failed the way a wrong default does —
        // by looking like the feature simply not working.
        const startsWith = (side) =>
          !!prefix && String(side.table.alias).toLowerCase().startsWith(prefix);
        const nearLeads =
          startsWith(near) === startsWith(far) ? true : startsWith(near);
        const predicate = nearLeads ? lead(near, far) : lead(far, near);
        if (seen.has(predicate)) return;
        seen.add(predicate);

        items.push({
          label: joinItemLabel(predicate, edge),
          kind: monaco.languages.CompletionItemKind.Snippet,
          insertText: predicate,
          range: range,
          detail: joinSuggestionDetail(edge),
          documentation: {
            value: joinSuggestionDocumentation(edge),
            isTrusted: false,
          },
          // Everything a reader might start typing to reach this predicate:
          // both orientations, both aliases, both column names, and the leaf
          // name of each table for the unaliased case, where the "alias" is a
          // three-part name nobody types in full. Monaco matches on this and
          // displays `label`, so widening it costs nothing but a missed match
          // costs the whole suggestion.
          filterText: [
            predicate,
            lead(far, near),
            near.table.alias,
            far.table.alias,
            String(near.table.name).split(".").pop(),
            String(far.table.name).split(".").pop(),
            near.end.column,
            far.end.column,
            edge.constraint || "",
          ].join(" "),
          // A space sorts before every digit and letter, so these land above the
          // column list (`"0" + name`) without disturbing its order.
          sortText: "0 " + predicate,
        });
      });

      items.sort((a, b) =>
        a.sortText < b.sortText ? -1 : a.sortText > b.sortText ? 1 : 0,
      );
      // Preselect only when there is exactly one. Preselecting one of several
      // true alternatives makes Enter a coin toss.
      if (items.length === 1) items[0].preselect = true;
      return items;
    }

    /** A join item's label: the SQL, with the constraint that declared it
     *  beside it on the row.
     *
     *  The name is what tells two relationships between the same pair of
     *  tables apart (`billing_customer`, `shipping_customer`), and it is on
     *  every row rather than only the ambiguous ones so that where a
     *  suggestion came from is always in view, not a thing to go and find.
     *
     *  A fan-out warning rides with it, because of how Monaco draws a row:
     *  once a label carries a description, the item's `detail` is no longer
     *  shown beside it, only in the details pane, which may be collapsed. A
     *  many-to-many, or a measurement that disagrees with the declaration,
     *  has to be readable before the item is accepted (see
     *  joinSuggestionDetail), so it goes where the row will show it. An
     *  unremarkable cardinality stays in the pane: the row is 430px wide and
     *  the SQL needs most of it. */
    function joinItemLabel(sql, edge) {
      const cardinality = edge ? joinCardinalityNote(edge) : "";
      const warning = /many-to-many|measured/.test(cardinality) ? cardinality : "";
      const note = [edge && edge.constraint, warning].filter(Boolean).join(" · ");
      return note ? { label: sql, description: note } : sql;
    }

    /**
     * The whole `ON` clause, for `… JOIN table |` and `… JOIN table alias |`.
     *
     * This is the position before the one `joinSuggestions` answers: the table
     * has been named and `ON` has not been written. One item per declared
     * relationship between that table and a table earlier in the statement.
     * Silence when there is none, exactly as in the `ON` clause, and nothing
     * at all for a `CROSS` or `NATURAL` join, which takes no condition.
     *
     * DIRECT RELATIONSHIPS ONLY. Two tables that are both referenced by a
     * third (`people` and `teams`, through `memberships`) get nothing here:
     * completing that join would mean writing a table into the statement that
     * the person did not name, which JOIN-SUGGESTIONS-DESIGN.md §2 rules out.
     * The route is still one step away, by the person's own hand:
     * `memberships` ranks first in the table list after `JOIN`, and once it is
     * joined `teams` is a direct relationship.
     *
     * ALIASES. Every table already in the statement is referred to by what it
     * was called there. The table being joined is referred to by its alias if
     * one was typed. If none was, one is written for it only when the
     * statement already aliases its tables — `t ON t.id = m.team_id` — and
     * otherwise the name is used as written, long as that is. The alias goes
     * in at the cursor, as part of the text being accepted; nothing already
     * written is touched.
     */
    function joinClauseSuggestions(model, position, range) {
      if (!joinRelationships) return [];
      const text = statementTextBeforeCursor(model, position);
      const join = joinRelationships.lastJoin(text);
      if (!join || join.hasOn || join.conditionless) return [];

      const earlier = scanFromChain(text.slice(0, join.phraseStart));
      if (!earlier.length) return [];
      const relationships = offerableRelationships(
        earlier.concat([{ name: join.name }]),
      );
      if (!relationships.length) return [];

      const useAliases =
        !!join.alias || earlier.some((t) => t.alias !== t.name);
      let reference = join.alias || join.name;
      let aliasInsert = "";
      if (!join.alias && useAliases) {
        reference = joinRelationships.pickAlias(
          join.name,
          earlier.map((t) => t.alias),
        );
        aliasInsert = reference + " ";
      }

      // What the word under the cursor is the start of decides what the items
      // are matched on first. Monaco ranks a match at the start of an item's
      // filter text above one further in, so with `o` typed the clause has to
      // read `ON …` and with the first letter of the alias typed it has to
      // read `t ON …`, or the one row that completes the join sorts below
      // every keyword and column sharing that letter.
      const typed = join.partial.toLowerCase();
      const onFirst = !typed || "on".startsWith(typed);

      const items = [];
      const seen = new Set();
      joinRelationships
        .directJoins(relationships, join.name, earlier)
        .forEach((found) => {
          // The table being joined leads: it is the one just typed.
          const predicate = `${reference}.${found.targetEnd.column} = ${found.other.alias}.${found.otherEnd.column}`;
          const clause = `${aliasInsert}ON ${predicate}`;
          if (seen.has(clause)) return;
          seen.add(clause);
          items.push({
            label: joinItemLabel(clause, found.edge),
            kind: monaco.languages.CompletionItemKind.Snippet,
            insertText: clause,
            range: range,
            detail: joinSuggestionDetail(found.edge),
            documentation: {
              value: joinSuggestionDocumentation(found.edge),
              isTrusted: false,
            },
            filterText: [
              onFirst ? "ON " + predicate : clause,
              onFirst ? clause : "ON " + predicate,
              reference,
              found.other.alias,
              joinRelationships.leafOf(join.name),
              joinRelationships.leafOf(found.other.name),
              found.targetEnd.column,
              found.otherEnd.column,
              found.edge.constraint || "",
            ].join(" "),
            sortText: "0 " + clause,
          });
        });

      items.sort((a, b) =>
        a.sortText < b.sortText ? -1 : a.sortText > b.sortText ? 1 : 0,
      );
      if (items.length === 1) items[0].preselect = true;
      return items;
    }

    /** The always-visible line beside a join suggestion.
     *
     *  The fan-out warning goes HERE rather than in `documentation`, which is a
     *  side panel the reader may have collapsed. A `many_to_many` join
     *  duplicates rows and silently inflates every number computed through it,
     *  so the warning has to be visible before the item is accepted, not after.
     */
    function joinSuggestionDetail(edge) {
      return "Relationship · " + (joinCardinalityNote(edge) || "declared");
    }

    /** A relationship's cardinality in words, with the fan-out warning when it
     *  has one. Empty when no cardinality was declared. */
    function joinCardinalityNote(edge) {
      const declared = String(edge.cardinality || "").toLowerCase();
      const observed = String(edge.cardinality_observed || "").toLowerCase();
      const spell = (value) => String(value || "").replace(/_/g, "-");

      if (observed && observed !== declared) {
        // The declaration is what someone meant; the measurement is what the
        // data currently is. The disagreement is the finding, so both are shown
        // rather than the measurement replacing the declaration.
        return (
          `declared ${spell(declared) || "unknown"}, ` +
          `measured ${spell(observed)}` +
          (observed === "many_to_many" ? " — rows may be duplicated" : "")
        );
      }
      if (declared === "many_to_many") {
        return "many-to-many — rows may be duplicated";
      }
      return spell(declared);
    }

    /** The detail-panel text. Everything that is a fact about provenance rather
     *  than about shape, and the thing the mark must never be read as saying. */
    function joinSuggestionDocumentation(edge) {
      const lines = [];
      lines.push(
        "`" +
          `${edge.from.collection}.${edge.from.dataset}.${edge.from.column}` +
          "` corresponds to `" +
          `${edge.to.collection}.${edge.to.dataset}.${edge.to.column}` +
          "`",
      );
      if (edge.constraint) lines.push("Constraint `" + edge.constraint + "`");
      // Absent on everything until the verification pass has somewhere to run,
      // so it is omitted rather than rendered as "never" on every relationship
      // in the product.
      if (edge.verified_at) {
        lines.push("Last checked " + edge.verified_at.slice(0, 10));
      }
      lines.push(
        "Not enforced — this says someone declared the correspondence, never that the data honours it.",
      );
      return lines.join("\n\n");
    }

    /**
     * Which datasets relate to something already in the statement.
     *
     * Feeds the `detail` line and the ranking on the dataset list at table
     * position. It adds NO entries: the list is the same list the reader
     * already had, in a better order, so the relationships never decide what
     * they are choosing from.
     *
     * Related means directly: a declared relationship with a table in the
     * statement (join-relationships.js, `relatedDatasets`). The same
     * asserted-and-active rule as the predicate itself — lifting a dataset up
     * the list on the strength of an unconfirmed proposal makes the same
     * claim, just more quietly.
     *
     * @returns {Map<string, {pairs: Array}>} keyed by the dotted dataset name,
     *          lower-cased.
     */
    function relatedDatasetsInScope(model, position) {
      if (!joinRelationships) return new Map();
      // Less the name under the cursor. It is the table being chosen, not one
      // the statement has: left in, a fully typed name would count as present
      // and drop out of its own ranking.
      const text = statementTextBeforeCursor(model, position).replace(
        /[A-Za-z0-9_$.]*$/,
        "",
      );
      const tables = scanFromChain(text);
      if (!tables.length) return new Map();
      const relationships = offerableRelationships(tables);
      if (!relationships.length) return new Map();
      return joinRelationships.relatedDatasets(relationships, tables);
    }

    /** What a related dataset would join on, shown beside its name in the list
     *  after `JOIN`: the column pair of its first declared relationship.
     *
     *  @param {{pairs: Array}} related
     *  @param {string} table  The dataset's own name, for its side of the pair.
     */
    function relatedDatasetNote(related, table) {
      const pair = related.pairs[0];
      return `${table}.${pair.column} = ${pair.anchorAlias}.${pair.anchorColumn}`;
    }

    /** The details pane for a related dataset: every way it relates, in full.
     *  The row itself has room for one, and may cut that one short. */
    function relatedDatasetDocumentation(related, table) {
      const lines = related.pairs.map(
        (pair) =>
          "`" +
          `${table}.${pair.column} = ${pair.anchorAlias}.${pair.anchorColumn}` +
          "`" +
          (pair.constraint ? " — constraint `" + pair.constraint + "`" : ""),
      );
      lines.push(
        "Not enforced — this says someone declared the correspondence, never that the data honours it.",
      );
      return lines.join("\n\n");
    }

    /** The selected row's detail for a related dataset. Says what kind of
     *  thing the note beside the name is, and how many more there are when it
     *  is showing only the first. "Declared", because that is all it is:
     *  nothing checks that the data agrees. */
    function relatedDatasetDetail(related) {
      const count = related.pairs.length;
      return (
        "Declared relationship" + (count > 1 ? ` · ${count - 1} more` : "")
      );
    }

    // A shared link (Copy link, the landing page, a dataset page) can carry
    // the chart that went with the query as ?chart=. It is applied once
    // CHART_CONFIG_KEY and friends exist further down, and the Chart tab is
    // opened when that query's rows first land.
    let sharedLinkChart = null;
    let pendingSharedChartTab = false;

    if (els.editorContainer) {
      // ?query= wins over the restored one: it is the caller saying which
      // statement to open with (manage-dataset.html's tagged-snapshot rows
      // when it isn't embedded in the panel, and import-dataset.html's
      // no-opener fallback, which had been sending this parameter at a page
      // that ignored it). Anything else falls back to the last query, then
      // to the starter statement.
      //
      // Anyone can write a link, so ?query= opens only a single read-only
      // SELECT (sql-readonly.js) and is never run for you. Statements that
      // change things reach the editor from inside the app instead — the
      // same-tab sessionStorage handoff below (Tasks & triggers'
      // ALTER/DROP TRIGGER) or postMessage from a same-origin panel.
      const rawQueryParam = urlParams.get("query");
      // ?q= is the compact form (share-link.js): compressed, so it can only
      // be read asynchronously. It is decoded after the editor exists and
      // goes through the same check — see openCompressedLink().
      const compressedParam = rawQueryParam ? null : urlParams.get("q");
      const linkCheck =
        rawQueryParam && window.OpteryxSqlReadOnly
          ? window.OpteryxSqlReadOnly.check(rawQueryParam)
          : { ok: false, reason: "the read-only check didn't load" };
      const queryParam = rawQueryParam && linkCheck.ok ? rawQueryParam : null;
      if (rawQueryParam && !queryParam) {
        console.warn("[sql_ide] ?query= refused:", linkCheck.reason);
        // showInfo is defined further down; by the next tick it exists.
        setTimeout(() => {
          try {
            showInfo(
              "This link carried a statement that isn't a single SELECT, so it wasn't opened. Links can only open read-only queries.",
            );
          } catch (e) {
            /* no status bar yet: the console line above still says why */
          }
        }, 0);
      }
      // In-app handoff for statements a URL may not carry. sessionStorage is
      // per-tab and same-origin, so only this app's own pages can set it.
      let handoffQuery = null;
      try {
        handoffQuery = sessionStorage.getItem("opteryx_editor_handoff");
        sessionStorage.removeItem("opteryx_editor_handoff");
      } catch (e) {
        handoffQuery = null;
      }
      // Consumed once. Left in the address bar it would re-apply on every
      // reload, quietly throwing away whatever had been typed since — and
      // it makes for a URL nobody wants to copy.
      if (compressedParam) {
        const chartParam = urlParams.get("chart");
        try {
          const cleaned = new URLSearchParams(window.location.search);
          cleaned.delete("q");
          cleaned.delete("chart");
          const qs = cleaned.toString();
          window.history.replaceState(
            null,
            "",
            window.location.pathname + (qs ? "?" + qs : "") + window.location.hash,
          );
        } catch (e) {
          /* the link still opens */
        }
        setTimeout(() => openCompressedLink(compressedParam, chartParam), 0);
      }
      if (rawQueryParam) {
        const chartParam = queryParam ? urlParams.get("chart") : null;
        if (chartParam) {
          const config = decodeSharedChart(chartParam);
          if (config) sharedLinkChart = { sql: queryParam, config };
        }
        try {
          const cleaned = new URLSearchParams(window.location.search);
          cleaned.delete("query");
          cleaned.delete("chart");
          const qs = cleaned.toString();
          window.history.replaceState(
            null,
            "",
            window.location.pathname + (qs ? "?" + qs : "") +
              window.location.hash,
          );
        } catch (e) {
          /* history is unavailable in some embeddings; the query still loads */
        }
      }
      const savedQuery = localStorage.getItem("opteryx_last_query");
      const DEFAULT_QUERY =
        "SELECT\n  *\nFROM\n  public.examples.planets\nLIMIT\n  50;";
      const initialQuery =
        queryParam ||
        handoffQuery ||
        savedQuery ||
        DEFAULT_QUERY;

      // Body-level host for Monaco's overflowing content widgets (suggest,
      // hover, parameter hints). Without `overflowWidgetsDomNode` Monaco keeps
      // them inside its own `.monaco-editor` node — i.e. inside .editor-host,
      // which is `isolation:isolate`, so however large a z-index the widget
      // carried it could never out-stack .results-tabs (z-index 20) sitting in
      // the ancestor stacking context. The suggest popup rendered *underneath*
      // the results pane. Hoisting the widgets to <body> is what actually gets
      // them out of that stacking context; `fixedOverflowWidgets` below only
      // switches them to position:fixed so they escape the container's clip.
      const overflowWidgetsHost = document.createElement("div");
      overflowWidgetsHost.className = "monaco-overflow-widgets";
      document.body.appendChild(overflowWidgetsHost);

      editor = monaco.editor.create(els.editorContainer, {
        value: initialQuery,
        overflowWidgetsDomNode: overflowWidgetsHost,
        language: SQL_LANGUAGE_ID,
        theme: _isDarkTheme ? "opteryx-theme-dark" : "opteryx-theme-light",
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        automaticLayout: false,
        fontSize: 16,
        lineHeight: 25,
        // The suggest list inherits the editor's font size (16px) but *not*
        // enough room for it: Monaco sizes its rows from `lineHeight` (25px),
        // which leaves JetBrains Mono's ascenders and descenders touching the
        // row edges and the widget reading as a squashed strip. Give the rows
        // their own, taller line height so completions — often long
        // `collection.schema.table` names — sit clear of the row edges.
        suggestLineHeight: 32,
        fontFamily: "'JetBrains Mono', monospace",
        // JetBrains Mono has programming ligatures; SQL operators (`>=`, `<>`,
        // `<<=`, `!=`) must read as the characters you type, so pin this off
        // rather than rely on Monaco's default staying false.
        fontLigatures: false,
        padding: { top: 10, bottom: 10 },
        lineNumbers: "on",
        renderLineHighlight: "all",
        overviewRulerBorder: false,
        hideCursorInOverviewRuler: true,
        // position:fixed for those widgets, so they escape the editor
        // container's overflow:hidden without us having to unclip it — see the
        // overflow:visible removal below for why the old approach broke the
        // container's own clipping instead. Pairs with the
        // overflowWidgetsDomNode above: fixed positioning handles clipping,
        // the body-level host handles stacking.
        fixedOverflowWidgets: true,
      });

      // Keep Monaco theme in sync with the app theme toggle
      new MutationObserver(() => {
        const dark =
          document.documentElement.getAttribute("data-theme") === "dark";
        monaco.editor.setTheme(
          dark ? "opteryx-theme-dark" : "opteryx-theme-light",
        );
      }).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });

      // Constrain the editor to its container to prevent overflow
      try {
        if (els.editorContainer && els.editorContainer.style) {
          els.editorContainer.style.overflow = "hidden";
        }
      } catch (e) {
        /* non-fatal */
      }

      // Explicit layout management — avoids automaticLayout fighting overflow:hidden
      const _doLayout = () => {
        try {
          const w = els.editorContainer.clientWidth;
          const h = els.editorContainer.clientHeight;
          if (w > 0 && h > 0) editor.layout({ width: w, height: h });
        } catch (e) {
          /* non-fatal */
        }
      };
      _doLayout();
      new ResizeObserver(_doLayout).observe(els.editorContainer);

      // Monaco styles its widgets through descendant selectors rooted at
      // `.monaco-editor` and scoped by the theme class it stamps on the editor
      // root (`vs` / `vs-dark`). The overflow host lives outside that subtree,
      // so it has to carry the same classes or the popups render unstyled and
      // stuck in light-theme colours. Mirror them, and keep mirroring on theme
      // change — setTheme() rewrites the root's class list.
      try {
        const _editorRoot = editor.getDomNode();
        const _syncOverflowHostClasses = () => {
          overflowWidgetsHost.className =
            "monaco-overflow-widgets " + _editorRoot.className;
        };
        _syncOverflowHostClasses();
        new MutationObserver(_syncOverflowHostClasses).observe(_editorRoot, {
          attributes: true,
          attributeFilter: ["class"],
        });
      } catch (e) {
        /* non-fatal */
      }

      // Load function signatures after editor is initialized
      loadSignatures();

      // ── Edit-time hints from /api/v1/check ───────────────────────────────
      // Same underline the run path draws below, but sourced from a keystroke-
      // safe endpoint that never executes anything: POST /api/v1/check reports
      // whether a statement parses and binds, without running it, so a
      // misspelled column or unknown table can be caught before Run is ever
      // pressed. Scoped to the statement at the cursor, not the whole buffer —
      // a bad statement elsewhere in a multi-statement paste must not underline
      // text the reader isn't even looking at (the abandoned autocomplete
      // attempt hit exactly this bug scanning the whole buffer instead).
      const CHECK_MARKER_OWNER = "opteryx-query-check";
      const CHECK_DEBOUNCE_MS = 700;

      let checkDebounceTimer = null;
      // Bumped on every request so a slow response landing after a newer one
      // (or after the cursor has moved to a different statement) is discarded
      // instead of drawing a stale underline.
      let checkRequestToken = 0;
      // The statement + its offset in the document for the in-flight or most
      // recent check — mirrors `submitted` above, and exists for the same
      // reason: rebasing the reported offsets and detecting whether the text
      // has moved on before drawing.
      let checked = null;

      // checkCompletions itself is declared above, next to `let editor` —
      // see the comment there for why.

      function clearCheckMarkers() {
        if (!editor || !window.monaco) return;
        const model = editor.getModel();
        if (model) monaco.editor.setModelMarkers(model, CHECK_MARKER_OWNER, []);
        // The repair offer is part of the underline, not a separate thing that
        // outlives it: this runs on every keystroke, and an offer left armed
        // over text the check no longer objects to would replace a word on a
        // double-click for no stated reason.
        clearFixOffer(CHECK_MARKER_OWNER);
      }

      // The [start, end) offsets of the statement enclosing `cursorOffset` — the
      // run of text between the semicolons either side of it, or the start/end
      // of the buffer where there is none. Tracks string/comment state while
      // scanning so a `;` inside a string literal or after `--` doesn't split
      // the statement; a plain `text.split(";")` would cut there.
      function statementBoundsAt(text, cursorOffset) {
        let start = 0;
        let end = text.length;
        let inSingle = false;
        let inDouble = false;
        let inLineComment = false;
        let inBlockComment = false;
        for (let i = 0; i < text.length; i++) {
          const c = text[i];
          const next = text[i + 1];
          if (inLineComment) {
            if (c === "\n") inLineComment = false;
            continue;
          }
          if (inBlockComment) {
            if (c === "*" && next === "/") {
              inBlockComment = false;
              i++;
            }
            continue;
          }
          if (inSingle) {
            if (c === "'" && next === "'") {
              i++;
              continue;
            }
            if (c === "'") inSingle = false;
            continue;
          }
          if (inDouble) {
            if (c === '"' && next === '"') {
              i++;
              continue;
            }
            if (c === '"') inDouble = false;
            continue;
          }
          if (c === "'") {
            inSingle = true;
            continue;
          }
          if (c === '"') {
            inDouble = true;
            continue;
          }
          if (c === "-" && next === "-") {
            inLineComment = true;
            i++;
            continue;
          }
          if (c === "/" && next === "*") {
            inBlockComment = true;
            i++;
            continue;
          }
          if (c === ";") {
            if (i < cursorOffset) {
              start = i + 1;
            } else {
              end = i;
              break;
            }
          }
        }
        return { start, end };
      }

      function applyCheckMarkers(response) {
        clearCheckMarkers();
        if (!response || response.ok || !response.error) return;
        if (!editor || !window.monaco || !checked) return;
        const model = editor.getModel();
        if (!model) return;

        // The document may have moved on since this request went out; only draw
        // if the text the response describes is still exactly where it was
        // sent from (the same check markQueryError does before drawing).
        if (
          model
            .getValue()
            .slice(checked.offset, checked.offset + checked.text.length) !==
          checked.text
        ) {
          return;
        }

        const position = response.error.position;
        if (!position) return; // Nowhere to point — e.g. a permission failure.

        const start = checked.offset + position.start_offset;
        const end = checked.offset + position.end_offset;
        if (!(end >= start) || end > model.getValue().length) return;

        const from = model.getPositionAt(start);
        const to = model.getPositionAt(end > start ? end : start + 1);

        // Same offer the run path makes, from the same cue — /check reports
        // "Did you mean `name`?" with a position just as a failed run does, and
        // the repair is no less applicable for having been caught before Run
        // was pressed.
        const message = response.error.message || "Query error";
        const suggestion = offerQueryErrorFix(
          CHECK_MARKER_OWNER,
          message,
          from,
          to,
        );

        monaco.editor.setModelMarkers(model, CHECK_MARKER_OWNER, [
          {
            severity: monaco.MarkerSeverity.Error,
            message: stripInlineMarkdown(message) + fixHint(suggestion),
            startLineNumber: from.lineNumber,
            startColumn: from.column,
            endLineNumber: to.lineNumber,
            endColumn: to.column,
          },
        ]);
      }

      // Debounced entry point, called on every keystroke and cursor move — cheap,
      // since resetting the timer is the only work done on that hot path. The
      // request itself only fires after CHECK_DEBOUNCE_MS of quiet.
      function scheduleCheck() {
        clearTimeout(checkDebounceTimer);
        checkDebounceTimer = setTimeout(runCheck, CHECK_DEBOUNCE_MS);
      }

      // Things outside the editor change the estimate too: a finished run
      // moves today's allowance, and a changed variable is a changed
      // parameter. Those raise this event rather than reaching in here.
      document.addEventListener("opteryx:estimate-inputs-changed", () => {
        markEstimateStale();
        scheduleCheck();
      });

      // ── Processed-volume estimate from /api/v1/estimate ─────────────────
      // "Processes 0.34 GB" (or the allowance bar) in the toolbar. jobs plans
      // the statement (without running it) and reports the bytes the run will
      // be billed for — the same plan-time figure the run bills — plus, for a
      // capped account, where it leaves today's allowance. Heavier than /check
      // (planning reads manifests), so
      // it is only asked once a check has come back clean, which already
      // waited out CHECK_DEBOUNCE_MS of quiet.
      //
      // Silent on failure, like the check: an estimate that can't be had is
      // not something the reader can fix by typing, so the strip just empties.
      let estimateRequestToken = 0;
      let estimateSpinnerTimer = null;

      function hideEstimate() {
        estimateRequestToken++;
        clearTimeout(estimateSpinnerTimer);
        const el = els.queryEstimate;
        if (!el) return;
        el.hidden = true;
        el.classList.remove("is-stale", "is-over");
        el.replaceChildren();
        el.removeAttribute("title");
        lastEstimate = null;
        closeEstimatePopover();
      }

      // Dimmed, not cleared, while the text is changing — clearing on every
      // keystroke would make the toolbar flicker.
      function markEstimateStale() {
        const el = els.queryEstimate;
        if (el && !el.hidden) el.classList.add("is-stale");
      }

      function estimateSpan(cls, text) {
        const span = document.createElement("span");
        span.className = cls;
        span.textContent = text;
        return span;
      }

      // The estimate the strip and its popover describe; null when hidden.
      let lastEstimate = null;

      // How long until the allowance resets: "in 10h 14m".
      function formatResetTime(iso) {
        const at = new Date(iso);
        if (Number.isNaN(at.getTime())) return "";
        const mins = Math.max(0, Math.round((at.getTime() - Date.now()) / 60000));
        if (mins === 0) return "now";
        const h = Math.floor(mins / 60);
        const m = mins % 60;
        return `in ${h ? `${h}h ` : ""}${m}m`;
      }

      // The strip is the glance: on a free account the allowance bar (amber,
      // with a warning glyph, when this statement doesn't fit) followed by the
      // volume it processes; otherwise the volume alone. The figures behind it are in the popover a click
      // opens.
      // Tabler alert-triangle (outline), as the other inline toolbar glyphs.
      const ESTIMATE_WARN_SVG =
        '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4"/><path d="M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0z"/><path d="M12 16h.01"/></svg>';

      function renderEstimate(r) {
        const el = els.queryEstimate;
        if (!el) return;
        lastEstimate = r;
        const bytes = Number(r.billing_bytes) || 0;
        const a = r.allowance && r.allowance.bytes_allowance > 0 ? r.allowance : null;
        const over = !!(a && !a.fits);
        const parts = [];
        let label;
        // The hover: what this statement reads, then what that means for
        // the account - the allowance left after it, or the price.
        const uses = `Uses ${formatBilledBytes(bytes)}`;
        let hover = uses;

        if (a) {
          const pct = (n) => Math.max(0, Math.min(100, (n / a.bytes_allowance) * 100));
          const usedPct = pct(a.bytes_used);
          const queryPct = over ? 100 - usedPct : Math.min(100 - usedPct, pct(bytes));
          // Grey: used earlier today. Teal: this statement. Empty track: what
          // would still be left after it.
          const bar = estimateSpan("qe-bar", "");
          const used = estimateSpan("qe-bar-used", "");
          used.style.width = `${usedPct}%`;
          const query = estimateSpan("qe-bar-query", "");
          // Too small to see at this width still gets a sliver, so the bar
          // visibly includes this statement.
          query.style.width = bytes > 0 ? `max(2px, ${queryPct}%)` : "0";
          bar.append(used, query);
          parts.push(bar);
          // The figure itself, after the bar, so the glance doesn't need
          // the popover to say how much this statement is.
          parts.push(
            estimateSpan("qe-label", bytes > 0 ? `Processes ${formatBilledBytes(bytes)}` : "No data processed"),
          );
          if (over) {
            const warn = estimateSpan("qe-warn", "");
            warn.innerHTML = ESTIMATE_WARN_SVG;
            parts.push(warn);
            label = `Exceeds today's allowance: ${formatBilledBytes(bytes)}, ${formatBilledBytes(a.bytes_remaining)} left`;
            hover = `${uses}, more than the ${formatBilledBytes(Math.max(0, a.bytes_remaining))} of today's allowance left`;
          } else {
            label = `${formatBilledBytes(bytes)} of today's allowance, ${formatBilledBytes(Math.max(0, a.bytes_remaining - bytes))} left after it`;
            // Floored, so a sliver used never reads as "100% remaining".
            const leftPct = (Math.max(0, a.bytes_remaining - bytes) / a.bytes_allowance) * 100;
            const shownPct = leftPct > 0 && leftPct < 1 ? "<1" : String(Math.floor(leftPct));
            hover = `${uses}, ${shownPct}% of today's allowance remaining`;
          }
        } else {
          const shown = bytes > 0 ? `Processes ${formatBilledBytes(bytes)}` : "No data processed";
          parts.push(estimateSpan("qe-label", shown));
          label = `Estimated: ${shown}`;
        }

        el.replaceChildren(...parts);
        el.classList.toggle("is-over", over);
        el.classList.remove("is-stale");
        el.title = `${hover}\nClick for details`;
        el.setAttribute("aria-label", `${label}. Show details.`);
        el.hidden = false;
        if (!els.queryEstimatePopover?.hidden) fillEstimatePopover();
      }

      // An estimate that was asked for and couldn't be had. Not hidden: an
      // empty strip is indistinguishable from "still working". Just the
      // warning glyph - the reason is a click away, in the popover.
      function renderEstimateUnavailable(reason) {
        const el = els.queryEstimate;
        if (!el) return;
        lastEstimate = { unavailable: reason };
        const warn = estimateSpan("qe-warn", "");
        warn.innerHTML = ESTIMATE_WARN_SVG;
        el.replaceChildren(warn);
        el.classList.remove("is-stale", "is-over");
        el.title = "No estimate. Click for why";
        el.setAttribute("aria-label", "No estimate. Show why.");
        el.hidden = false;
        if (!els.queryEstimatePopover?.hidden) fillEstimatePopover();
      }

      function fillEstimatePopover() {
        const r = lastEstimate;
        const list = els.queryEstimatePopList;
        const note = els.queryEstimatePopNote;
        if (!r || !list) return;
        const title = document.getElementById("query-estimate-pop-title");
        if (title) title.textContent = r.unavailable ? "No estimate" : "If you run this statement now";
        if (r.unavailable) {
          const tr = document.createElement("tr");
          const label = document.createElement("td");
          label.className = "details-label";
          label.textContent = "Reason";
          const td = document.createElement("td");
          td.className = "details-value";
          td.textContent = r.unavailable;
          tr.append(label, td);
          list.replaceChildren(tr);
          if (note)
            note.textContent =
              "The statement can still be run; only the estimate couldn't be worked out. It is tried again when you edit the statement.";
          return;
        }
        const bytes = Number(r.billing_bytes) || 0;
        const a = r.allowance && r.allowance.bytes_allowance > 0 ? r.allowance : null;
        const rows = [];
        const notes = [];
        const add = (name, value, cls) => rows.push([name, value, cls]);

        // Billed is what counts against the allowance and is charged; read is
        // what the plan actually reads. They differ under the per-dataset
        // minimum (opteryx.app#588), so read is shown only when it does.
        add("Data billed", bytes > 0 ? formatBilledBytes(bytes) : "None");
        const readBytes = r.read_bytes == null ? null : Number(r.read_bytes);
        if (readBytes != null && readBytes !== bytes) {
          add("Data read", readBytes > 0 ? formatBilledBytes(readBytes) : "None");
          notes.push("Each dataset a query reads is billed at least 10 MB.");
        }
        if (a) {
          if (a.fits) {
            add("Allowance", "Within today's allowance");
          } else if (a.bytes_remaining <= 0) {
            add("Allowance", "Won't run: today's allowance is used up", "is-warn");
          } else {
            // jobs refuses a free account's query whose planned bytes exceed
            // what is left (allowance.decide with query_bytes), so this one
            // won't run either.
            add("Allowance", "Won't run: more than is left of today's allowance", "is-warn");
          }
          add("Used today", `${formatBilledBytes(a.bytes_used)} of ${formatBilledBytes(a.bytes_allowance)}`);
          add(
            a.fits ? "Left after this" : "Left today",
            formatBilledBytes(a.fits ? Math.max(0, a.bytes_remaining - bytes) : a.bytes_remaining),
          );
          const resets = formatResetTime(a.resets_at);
          if (resets) add("Allowance resets", resets);
        }
        if (r.relations && r.relations.length) add("Reads", r.relations.join(", "));
        notes.push(
          "From the query plan, the same figure the run is billed. It changes if the data does before you run it.",
        );

        list.replaceChildren(
          ...rows.map(([name, value, cls]) => {
            const tr = document.createElement("tr");
            const label = document.createElement("td");
            label.className = "details-label";
            label.textContent = name;
            const td = document.createElement("td");
            td.className = `details-value${cls ? ` ${cls}` : ""}`;
            // A value is text, or [text, class] parts for a muted qualifier.
            if (Array.isArray(value)) {
              td.append(
                ...value.map(([text, partCls]) =>
                  partCls ? estimateSpan(partCls, text) : document.createTextNode(text),
                ),
              );
            } else {
              td.textContent = value;
            }
            tr.append(label, td);
            return tr;
          }),
        );
        if (note) note.textContent = notes.join(" ");
      }

      function positionEstimatePopover() {
        const pop = els.queryEstimatePopover;
        const r = els.queryEstimate.getBoundingClientRect();
        const w = pop.offsetWidth || 380;
        pop.style.left = `${Math.min(Math.max(8, r.left - 4), window.innerWidth - w - 8)}px`;
        pop.style.top = `${r.bottom + 6}px`;
      }

      function openEstimatePopover() {
        const pop = els.queryEstimatePopover;
        if (!pop || !lastEstimate) return;
        // The corner panels close on these; this one should not stack with them.
        document.dispatchEvent(new CustomEvent("opteryx:popover-open", { bubbles: true }));
        document.dispatchEvent(new CustomEvent("opteryx:menu-open", { bubbles: true }));
        fillEstimatePopover();
        pop.hidden = false;
        els.queryEstimate.setAttribute("aria-expanded", "true");
        positionEstimatePopover();
      }

      function closeEstimatePopover() {
        const pop = els.queryEstimatePopover;
        if (!pop || pop.hidden) return;
        pop.hidden = true;
        els.queryEstimate?.setAttribute("aria-expanded", "false");
      }

      if (els.queryEstimate && els.queryEstimatePopover) {
        els.queryEstimate.addEventListener("click", (e) => {
          e.stopPropagation();
          if (els.queryEstimatePopover.hidden) openEstimatePopover();
          else closeEstimatePopover();
        });
        document.addEventListener("click", (e) => {
          if (e.target.closest("#query-estimate-popover")) return;
          closeEstimatePopover();
        });
        document.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && !els.queryEstimatePopover.hidden) {
            closeEstimatePopover();
            els.queryEstimate.focus();
          }
        });
        // Another menu or corner panel opening closes this one. Its own
        // announcement is sent while it is still hidden, so never closes it.
        document.addEventListener("opteryx:menu-open", closeEstimatePopover);
        document.addEventListener("opteryx:popover-open", closeEstimatePopover);
        window.addEventListener("resize", () => {
          if (!els.queryEstimatePopover.hidden) positionEstimatePopover();
        });
      }

      async function runEstimate(text, checkToken) {
        const el = els.queryEstimate;
        if (!el || !jobsApi) return;
        const token = ++estimateRequestToken;

        // Only an empty strip gets "Estimating…", and only if the answer is
        // slow: a stale figure already on show says more than a spinner, and a
        // fast answer shouldn't flash one.
        clearTimeout(estimateSpinnerTimer);
        if (el.hidden) {
          estimateSpinnerTimer = setTimeout(() => {
            if (token !== estimateRequestToken || !el.hidden) return;
            el.replaceChildren(estimateSpan("qe-label", "Estimating…"));
            el.classList.add("is-stale");
            el.hidden = false;
          }, 300);
        }

        let r;
        try {
          r = await jobsApi.post("/api/v1/estimate", {
            sql_text: text,
            parameters: getVariableParameters(),
          });
        } catch (e) {
          if (token !== estimateRequestToken || checkToken !== checkRequestToken) return;
          clearTimeout(estimateSpinnerTimer);
          console.warn("Estimate failed", e);
          const status = e && e.statusCode ? `${e.statusCode}: ` : "";
          renderEstimateUnavailable(`${status}${(e && e.message) || "the request failed"}`);
          return;
        }
        // Superseded by a newer estimate, or by a newer check whose statement
        // this no longer describes.
        if (token !== estimateRequestToken || checkToken !== checkRequestToken) return;
        clearTimeout(estimateSpinnerTimer);
        if (r && r.ok === false) {
          // Planning refused something binding let through: say what.
          const err = r.error || {};
          renderEstimateUnavailable(
            `${err.type ? `${err.type}: ` : ""}${err.message || "planning failed"}`,
          );
          return;
        }
        if (!r || !r.estimated || r.billing_bytes == null) {
          // DDL, or nothing to quote: no strip.
          hideEstimate();
          return;
        }
        renderEstimate(r);
      }

      async function runCheck() {
        if (!editor || !jobsApi) return;
        const model = editor.getModel();
        if (!model) return;

        const cursorOffset = model.getOffsetAt(editor.getPosition());
        const fullText = model.getValue();
        const { start, end } = statementBoundsAt(fullText, cursorOffset);
        const raw = fullText.slice(start, end);
        const text = raw.trim();

        if (!text) {
          checked = null;
          clearCheckMarkers();
          hideEstimate();
          return;
        }

        const offset = start + (raw.length - raw.trimStart().length);
        checked = { text, offset };
        // Start reading the declared relationships of whatever workspaces this
        // statement names, so they are in hand before a join is typed. Here
        // because this is the debounced path: once per workspace, and never on
        // a keystroke.
        pendingRelationships(scanFromChain(text));

        const token = ++checkRequestToken;
        let response;
        try {
          response = await jobsApi.post("/api/v1/check", {
            sql_text: text,
            parameters: getVariableParameters(),
          });
        } catch (e) {
          // Not the reader's fault — an outage or a stray network error, not a
          // statement problem — so this stays silent rather than drawing a
          // marker or raising the banner over something that isn't a mistake
          // in the query.
          return;
        }
        // Superseded by a newer request while this one was in flight.
        if (token !== checkRequestToken) return;
        applyCheckMarkers(response);
        // The estimate rides on a clean check: a statement that doesn't bind
        // has nothing to estimate, and its underline already says why.
        if (response && response.ok) runEstimate(text, token);
        else hideEstimate();
        // `relations`/`identities` survive a failed bind, partially — a
        // misspelled column in the SELECT list still leaves FROM/JOIN fully
        // resolved, which is the common case while typing (see the payload
        // this was verified against: ColumnNotFoundError with a complete
        // `relations` list attached). Take the response's data whenever it
        // has any, not only on `ok: true` — gating on `ok` alone left this
        // stuck on stale data through almost every realistic failure. Only a
        // response with nothing usable at all (FROM itself doesn't bind, or
        // a syntax error with no AST) falls through and leaves
        // checkCompletions exactly as it was.
        const hasData =
          response &&
          ((response.relations && response.relations.length) ||
            (response.identities && response.identities.length));
        if (response && (response.ok || hasData)) {
          checkCompletions = {
            identities: response.identities || [],
            relations: response.relations || [],
            // Declared relationships with at least one end among the relations
            // that resolved. Kept on the same object, and going stale on the
            // same terms, deliberately: the relationships and the relations
            // they are about must describe the same moment, and a set that
            // outlived its relations would offer a predicate over a table no
            // longer in the statement.
            //
            // This carries edges whose FAR end is NOT in the statement, and
            // that is the point rather than a leak. `JOIN b` with no `ON` is a
            // syntax error, so the response held while the reader is typing the
            // predicate is the one from before the join — and the edge on `a`
            // naming `b` is how `b` is known one keystroke early. Filtering to
            // "both ends in the statement" would throw away exactly the rows
            // this feature runs on.
            relationships: response.relationships || [],
          };
        }
      }

      // Trigger signature help when autocomplete inserts a function with parentheses
      editor.onDidChangeModelContent((e) => {
        try {
          // Check if this change might be from autocomplete
          if (e.changes && e.changes.length === 1) {
            const change = e.changes[0];
            const text = change.text;
            // If autocomplete inserted text ending with '(', manually trigger signature help
            if (text && text.endsWith("(")) {
              // Small delay to let Monaco process the change
              setTimeout(() => {
                try {
                  editor.trigger(
                    "autocomplete",
                    "editor.action.triggerParameterHints",
                  );
                } catch (err) {
                  console.debug(
                    "Failed to trigger signature help after autocomplete",
                    err,
                  );
                }
              }, 10);
            }
          }
        } catch (err) {
          // Non-fatal, don't break editor functionality
          console.debug("Error in autocomplete signature trigger", err);
        }
      });

      // Double-click the underlined error to accept the engine's suggestion.
      //
      // On mouse UP rather than mouse DOWN, which is what keeps this out of a
      // fight with Monaco: by then the second click has already run its own
      // word-select, and the edit below simply supersedes it. Reversing that
      // order would mean cancelling a built-in gesture mid-flight.
      //
      // The cost is that double-clicking the misspelled word to select it —
      // say, to type a different correction over it — now writes the
      // suggestion first. That only happens on a word the engine has just
      // flagged AND offered a replacement for, and ⌘Z is one keystroke, so
      // this trades a rare surprise for a common shortcut.
      editor.onMouseUp((e) => {
        if (!e || !e.event || e.event.detail !== 2) return;
        if (!e.target || !e.target.position) return;
        applyQueryErrorFix(e.target.position);
      });

      // Add Ctrl+Enter keybinding to run full-editor query
      editor.addAction({
        id: "run-query",
        label: "Run Query",
        keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
        run: function () {
          handleRun();
        },
      });

      // Add context-menu action to run selected text only (right-click -> Run selected)
      editor.addAction({
        id: "run-selected",
        label: "Run selected",
        contextMenuGroupId: "navigation",
        contextMenuOrder: 1,
        run: function () {
          try {
            const selection = editor.getSelection();
            const model = editor.getModel();
            const rawSelection = model.getValueInRange(selection);
            const selectedText = rawSelection.trim();
            if (!selectedText) {
              showInfo("No text selected to run.");
              return;
            }
            // Where the submitted text actually starts in the document: the
            // selection's own start, plus whatever leading whitespace trim()
            // just removed. Passed on so an error inside it is underlined in
            // the right place rather than near the top of the file.
            const sourceOffset =
              model.getOffsetAt(selection.getStartPosition()) +
              (rawSelection.length - rawSelection.trimStart().length);
            // Run selected SQL but do not overwrite the saved last-query
            runSql(selectedText, { saveLastQuery: false, sourceOffset });
          } catch (e) {
            console.warn("Run selected failed", e);
            showError("Failed to run selected text.");
          }
        },
      });

      // Save query to localStorage whenever it changes (with debounce)
      let saveTimeout;
      editor.onDidChangeModelContent(() => {
        clearTimeout(saveTimeout);
        saveTimeout = setTimeout(() => {
          const query = editor.getValue();
          if (query && query.trim()) {
            localStorage.setItem("opteryx_last_query", query);
          }
        }, 1000); // Save 1 second after user stops typing
      });

      // /me named a different account than the one that left its last query
      // in this browser (account-storage.js), and the editor may have opened
      // on it already. Put the default back - but only over that stale query:
      // a ?query= link or handoff is the current visitor's, and so is
      // anything they have typed since.
      document.addEventListener("opteryx:account-storage-cleared", () => {
        clearTimeout(saveTimeout);
        if (savedQuery && editor.getValue() === savedQuery) {
          editor.setValue(DEFAULT_QUERY);
        }
      });

      // Back from a management page's ✕: put the view it was opened from
      // back (see restoreStudioView). Never over a link or handoff that
      // brought a query of its own. Next tick, so the rest of this setup has
      // run first.
      // Taken either way, so the flag can't linger into a later load.
      setTimeout(() => {
        try {
          const saved =
            window.OpteryxReturnTo && window.OpteryxReturnTo.takeStudioView();
          if (saved && !queryParam && !compressedParam && !handoffQuery)
            restoreStudioView(saved);
        } catch (e) {
          console.warn("[sql_ide] couldn't restore the previous view", e);
        }
      }, 0);

      // Keep the Run button's disabled/dull state in sync with whether
      // there's anything to run.
      editor.onDidChangeModelContent(() => {
        updateRunButtonAvailability();
      });
      updateRunButtonAvailability();

      // Edit-time /api/v1/check hints (see the block right after editor
      // creation, above). The stale marker is cleared immediately on every
      // edit — leaving it up
      // until the debounced recheck lands would underline text that no
      // longer matches what it's describing — and cursor moves reschedule
      // too, so moving into a different statement re-checks that one.
      editor.onDidChangeModelContent(() => {
        clearCheckMarkers();
        markEstimateStale();
        scheduleCheck();
      });
      editor.onDidChangeCursorPosition(() => {
        scheduleCheck();
      });
      scheduleCheck();

      // Add Ctrl+Shift+F keybinding to format query. Shift is required here —
      // plain Ctrl/Cmd+F is Monaco's own find widget.
      editor.addAction({
        id: "format-query",
        label: "Format Query",
        keybindings: [
          monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyF,
        ],
        run: function () {
          formatQuery();
          flashButton(els.formatBtn);
        },
      });

      // Ctrl/Cmd+Shift+M toggles the editor's full-page height. Same chord
      // shape as Format above; registered here because Monaco owns keydown
      // while the editor has focus, which is exactly where a long query is
      // being edited when you reach for this.
      editor.addAction({
        id: "toggle-editor-height",
        label: "Toggle Editor Height",
        keybindings: [
          monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyM,
        ],
        run: function () {
          toggleEditorMaximized();
        },
      });

      // Add Ctrl/Cmd+Shift+R to open Recent queries and focus its first row —
      // deliberately the same chord shape as Format above, one letter over.
      // Monaco owns keydown while the editor has focus, so the document-level
      // handler that serves the rest of the app can't see it here; this action
      // is the editor-focused half of the same shortcut.
      editor.addAction({
        id: "open-recent-queries",
        label: "Recent Queries",
        keybindings: [
          monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyR,
        ],
        run: function () {
          openRecentQueriesPanel();
        },
      });

      // ⇧⌘/ (⇧⌘?) opens the assistant with the caret in its composer, and
      // closes it again. The document-level handler that serves the rest of
      // the page lives in studio-app-shell.js beside the rail wiring; this is
      // the editor-focused half, since Monaco swallows keydown while the
      // editor has focus — which is exactly where you are when you want to
      // ask the assistant about the query you're writing.
      editor.addAction({
        id: "toggle-assistant",
        label: "Toggle Assistant",
        keybindings: [
          monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Slash,
        ],
        run: function () {
          const panel = window.OpteryxAssistantPanel;
          if (panel) panel.toggle();
        },
      });

      // ⇧⌘E / Ctrl+Shift+E — put the caret back in the SQL editor from
      // wherever it is (the assistant composer, a rail panel, nowhere at
      // all). Shift is part of the chord for two reasons: plain ⌘E is
      // already taken by the browser (Chrome and Safari bind it to "Use
      // Selection for Find", Firefox to the search bar), and ⇧⌘<letter> is
      // the shape the rest of the set uses — ⇧⌘F Format, ⇧⌘R Recent,
      // ⇧⌘M Maximize. Only a
      // document listener: with the editor already focused there is nothing
      // for a Monaco action to do, and this is the way back TO the editor.
      // editor.focus() alone is not reliable when the caret is currently in
      // another textarea (the assistant composer is exactly that case): it
      // can leave focus on the body. Falling back to Monaco's own hidden
      // textarea is what actually moves the caret when that happens.
      document.addEventListener("keydown", (e) => {
        if (e.code !== "KeyE" && e.key !== "E" && e.key !== "e") return;
        if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
        e.preventDefault();
        // Land the caret at the end of the SQL, not wherever it last sat:
        // the chord is how you get back to typing, and typing continues at
        // the end of what you were writing.
        window.focusSqlEditor(true);
      });

      // Label the toolbar buttons with the shortcuts they answer to. Done
      // here, beside the keybindings themselves, so the caps can't drift from
      // what the editor actually listens for. (isMac is hoisted to the top
      // of initApp so the empty-state placeholder can share it too.)
      const shortcuts = [
        {
          btn: els.formatBtn,
          cap: document.getElementById("format-kbd"),
          keys: isMac ? "⇧⌘F" : "Ctrl⇧F",
          title: isMac ? "Format SQL (⇧⌘F)" : "Format SQL (Ctrl+Shift+F)",
        },
        {
          btn: els.runBtn,
          cap: document.getElementById("run-kbd"),
          keys: isMac ? "⌘↵" : "Ctrl↵",
          title: isMac ? "Run query (⌘↵)" : "Run query (Ctrl+Enter)",
        },
      ];
      shortcuts.forEach(({ btn, cap, keys, title }) => {
        if (cap) cap.textContent = keys;
        if (btn) btn.title = title;
      });

      // The rail button has no room for a <kbd> cap, so its tooltip carries
      // the shortcut instead.
      const recentRailBtn = document.getElementById("rail-recent");
      if (recentRailBtn) {
        recentRailBtn.title = isMac
          ? "Recent queries (⇧⌘R)"
          : "Recent queries (Ctrl+Shift+R)";
      }

      const assistantRailBtn = document.getElementById("rail-assistant");
      if (assistantRailBtn) {
        assistantRailBtn.title = isMac
          ? "Assistant (⇧⌘?)"
          : "Assistant (Ctrl+Shift+?)";
      }
    }

    // ---- Editor height toggle ----------------------------------------------
    // Grows the editor over the results panel for long queries. The class does
    // all the layout work (.center--editor-max in studio-app-patch.css); the
    // ResizeObserver on #monaco-editor-container relayouts Monaco on its own,
    // so there's no editor.layout() call to keep in step here.
    const EDITOR_MAX_KEY = "opteryx_editor_maximized";
    let editorMaximized = false;

    function applyEditorMaximized() {
      const center = els.editorContainer && els.editorContainer.closest(".center");
      if (center) center.classList.toggle("center--editor-max", editorMaximized);
      const btn = els.editorExpandBtn;
      if (btn) {
        btn.setAttribute("aria-pressed", String(editorMaximized));
        // The tooltip names the *next* state, the way the rail toggles do —
        // the icon already shows which state you're in.
        btn.title = editorMaximized
          ? isMac
            ? "Restore editor height (⇧⌘M)"
            : "Restore editor height (Ctrl+Shift+M)"
          : isMac
            ? "Fill the page with the editor (⇧⌘M)"
            : "Fill the page with the editor (Ctrl+Shift+M)";
        btn.setAttribute(
          "aria-label",
          editorMaximized ? "Restore editor height" : "Fill the page with the editor",
        );
      }
      // Tabler arrow-bar-up (restore) vs arrow-bar-to-down (maximize). Both
      // draw the same bar along the bottom — the editor's lower edge — with
      // the arrow moving away from it or down into it, so the icon shows the
      // action rather than the current state. Keep these in step with the
      // inline default in index.html, which is the arrow-bar-to-down half.
      const icon = els.editorExpandIcon;
      if (icon) {
        icon.innerHTML = editorMaximized
          ? '<path d="M12 4l0 10" /><path d="M12 4l4 4" /><path d="M12 4l-4 4" /><path d="M4 20l16 0" />'
          : '<path d="M12 14l0 -10" /><path d="M12 14l4 -4" /><path d="M12 14l-4 -4" /><path d="M4 20l16 0" />';
      }
    }

    function setEditorMaximized(on) {
      const next = !!on;
      if (next === editorMaximized) return;
      editorMaximized = next;
      applyEditorMaximized();
      try {
        localStorage.setItem(EDITOR_MAX_KEY, next ? "1" : "0");
      } catch (e) {
        /* private browsing — the toggle still works for this session */
      }
    }

    function toggleEditorMaximized() {
      setEditorMaximized(!editorMaximized);
    }

    if (els.editorExpandBtn) {
      try {
        editorMaximized = localStorage.getItem(EDITOR_MAX_KEY) === "1";
      } catch (e) {}
      applyEditorMaximized();
      els.editorExpandBtn.addEventListener("click", toggleEditorMaximized);
      // Editor-focused presses are handled by the Monaco action registered
      // beside the other keybindings; Monaco owns keydown while it has focus,
      // so this document listener covers the rest of the page.
      document.addEventListener("keydown", (e) => {
        if (e.code !== "KeyM") return;
        if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
        e.preventDefault();
        toggleEditorMaximized();
      });
    }

    // Expose helper for other scripts (like app.js)
    // Put the caret in the SQL editor from wherever it is. Used by ⇧⌘E and by
    // anything that drops a query into the editor (the dataset tree's "Select
    // top 50"), because both mean the same thing: the editor is where you are
    // working now.
    //
    // editor.focus() alone is not enough for either of them:
    //  - On a narrow viewport the rails are full-bleed overlays sitting ON TOP
    //    of the editor, so the caret would land somewhere invisible — and the
    //    tree menu is opened from exactly such an overlay. Close them first.
    //  - editor.focus() is unreliable when the caret is currently in another
    //    textarea (the assistant composer) or in a control that is being
    //    removed (a menu item); it can leave focus on the body. Monaco's own
    //    hidden textarea is what actually moves it when that happens.
    //  - A rail that just closed is still laying out, so the frame after it
    //    settles is where the caret sticks. The second pass only rescues a
    //    dropped caret — it never takes focus off something the user has
    //    moved to in the meantime.
    // Un-maximizing is deliberately NOT done: if the editor is collapsed
    // behind results the focus still lands, and the caret shows where.
    window.focusSqlEditor = function (toEnd) {
      if (!editor) return;
      if (window.OpteryxRails) window.OpteryxRails.collapseOverlays();
      // Optional: park the caret past the last character and scroll it into
      // view, so the editor is ready to be typed into rather than resuming
      // wherever the caret happened to be left.
      const caretToEnd = () => {
        if (!toEnd) return;
        const model = editor.getModel();
        if (!model) return;
        const line = model.getLineCount();
        const column = model.getLineMaxColumn(line);
        editor.setPosition({ lineNumber: line, column });
        editor.revealPositionInCenterIfOutsideViewport({
          lineNumber: line,
          column,
        });
      };
      const put = () => {
        editor.focus();
        caretToEnd();
        if (editor.hasTextFocus()) return;
        const host = document.getElementById("monaco-editor-container");
        const inputArea = host && host.querySelector("textarea.inputarea");
        if (inputArea) inputArea.focus();
        caretToEnd();
      };
      put();
      requestAnimationFrame(() => {
        const active = document.activeElement;
        const host = document.getElementById("monaco-editor-container");
        if (active && active !== document.body && !(host && host.contains(active)))
          return;
        put();
      });
    };

    window.setSqlEditorValue = function (text) {
      if (editor) {
        editor.setValue(text);
        window.focusSqlEditor();
      }
    };

    // Run whatever is currently in the editor, exactly as the Run button does.
    // Exported for app.js's dataset-row menu ("Select top 50" runs rather than
    // only writing): app.js is a separate script with no access to handleRun,
    // and clicking #run-query-btn from there would depend on the button's
    // disabled state having caught up with the setValue that preceded it.
    window.runSqlEditorQuery = function () {
      return handleRun();
    };

    // The Details/Explain draw renderResults deferred until after the table
    // painted (null when there is none outstanding). Declared ahead of
    // switchTab, which flushes it, so no call can land in the let's TDZ.
    let pendingSecondaryPanels = null;

    // Tab switching logic — use design-system classes instead of Tailwind utility strings
    function switchTab(tabName) {
      try {
        const tabs = [els.tabResults, els.tabChart, els.tabJobInfo, els.tabGraph, els.tabTrace, els.tabReplay];
        const panels = [els.panelResults, els.panelChart, els.panelJobInfo, els.panelGraph, els.panelTrace, els.panelReplay];

        tabs.forEach((t) => t && t.classList.remove("active"));
        panels.forEach((p) => p && p.classList.add("hidden"));
        // Reset alongside the panels: the chart export rows belong to the
        // Chart tab, and the branch below turns them back on for it.
        setChartExportVisible(false);

        // Activate requested tab + panel
        if (tabName === "results") {
          if (els.tabResults) els.tabResults.classList.add("active");
          if (els.panelResults) els.panelResults.classList.remove("hidden");
        } else if (tabName === "chart") {
          if (els.tabChart) els.tabChart.classList.add("active");
          if (els.panelChart) els.panelChart.classList.remove("hidden");
          setChartExportVisible(true);
          renderChart();
        } else if (tabName === "job-info") {
          flushSecondaryPanels(); // drawn after Results — see renderResults
          if (els.tabJobInfo) els.tabJobInfo.classList.add("active");
          if (els.panelJobInfo) els.panelJobInfo.classList.remove("hidden");
        } else if (tabName === "graph") {
          // The plan is plain DOM drawn just after the results table paints
          // (see renderResults); opened before that, draw it now.
          flushSecondaryPanels();
          if (els.tabGraph) els.tabGraph.classList.add("active");
          if (els.panelGraph) els.panelGraph.classList.remove("hidden");
        } else if (tabName === "trace") {
          if (els.tabTrace) els.tabTrace.classList.add("active");
          if (els.panelTrace) els.panelTrace.classList.remove("hidden");
          // Like Details/Plan, the trace is spliced into the /results payload
          // already in hand — no API call. Rendering is still deferred to the
          // first visit to this tab rather than done on every query
          // completion, since the waterfall DOM isn't cheap to build. See
          // loadTracePanel.
          loadTracePanel();
        } else if (tabName === "replay") {
          if (els.tabReplay) els.tabReplay.classList.add("active");
          if (els.panelReplay) els.panelReplay.classList.remove("hidden");
          loadReplayPanel();
        }
      } catch (e) {
        /* non-fatal */
      }
    }

    // Chart tab — builds a live ECharts preview from the columns of the
    // currently rendered result set (see renderResults' lastResultColumns).
    // The renderer itself (palette, guardrails, reshaping, the option object)
    // lives in js/chart-render.js; this file owns the panel around it. These
    // aliases keep the two consumers below reading naturally: the field
    // pickers ask whether a column is numeric, and the trace waterfall
    // borrows the chart palette rather than inventing a second one.
    const isNumericColumn = (col) =>
      Boolean(window.OpteryxChart && window.OpteryxChart.isNumericColumn(col));
    const CHART_PALETTE_LIGHT = window.OpteryxChart
      ? window.OpteryxChart.PALETTE_LIGHT
      : [];
    const CHART_PALETTE_DARK = window.OpteryxChart
      ? window.OpteryxChart.PALETTE_DARK
      : [];

    function selectedChartType() {
      const activePill = els.chartTypePills
        ? els.chartTypePills.querySelector(".chart-pill.active")
        : null;
      return activePill ? activePill.dataset.chartType : "column";
    }

    function selectedChartYs() {
      if (!els.chartYList) return [];
      return Array.from(
        els.chartYList.querySelectorAll("input[type=checkbox]:checked"),
      ).map((cb) => cb.value);
    }

    // Keeps the controls honest against the current selection: scatter needs
    // a numeric X, stacking only means something on column/bar/area, and a
    // split-by locks Y to one measure (measures × split explodes into an
    // unreadable grid — BI tools gate this the same way).
    function updateChartControlStates() {
      const chartType = selectedChartType();
      const xCol = lastResultColumns.find(
        (c) => c.name === (els.chartXSelect ? els.chartXSelect.value : ""),
      );
      const scatterPill = els.chartTypePills
        ? els.chartTypePills.querySelector('.chart-pill[data-chart-type="scatter"]')
        : null;
      if (scatterPill) {
        const ok = isNumericColumn(xCol);
        scatterPill.disabled = !ok;
        scatterPill.title = ok ? "" : "Scatter needs a numeric X axis column";
      }
      const isBigNumber = chartType === "bignumber";
      if (els.chartStackedRow) {
        const stackable =
          ["column", "bar", "area"].includes(chartType) && !isBigNumber;
        els.chartStackedRow.classList.toggle("hidden", !stackable);
      }
      // A second axis needs two measures to separate and no split-by (which
      // already locks Y to one). Unticked when hidden, so a config can't carry
      // a dual axis into a chart that has nowhere to put it.
      if (els.chartDualAxisRow) {
        const split = els.chartSplitSelect ? els.chartSplitSelect.value : "";
        const dualable =
          !isBigNumber &&
          !split &&
          selectedChartYs().length >= 2 &&
          ["column", "bar", "line", "area"].includes(chartType);
        els.chartDualAxisRow.classList.toggle("hidden", !dualable);
        if (!dualable && els.chartDualAxisCheckbox)
          els.chartDualAxisCheckbox.checked = false;
      }
      // Pie has no value axis and a big number has no axes at all.
      if (els.chartLogRow) {
        const scalable = !isBigNumber && chartType !== "pie";
        els.chartLogRow.classList.toggle("hidden", !scalable);
        if (!scalable && els.chartLogCheckbox)
          els.chartLogCheckbox.checked = false;
      }
      // X stays live for a big number — it orders the rows and names the one
      // being shown — but there is nothing to split, sort or stack.
      if (els.chartSplitSelect) {
        els.chartSplitSelect.disabled = isBigNumber;
        if (isBigNumber) els.chartSplitSelect.value = "";
      }
      if (els.chartSortSelect) els.chartSortSelect.disabled = isBigNumber;
      // Aggregating is odata's job over the finished job's whole result, so
      // it needs one; a big number is a single value of the rows as they are.
      if (els.chartAggSelect) {
        const canAggregate = Boolean(activeHandle) && !isBigNumber;
        els.chartAggSelect.disabled = !canAggregate;
        if (!canAggregate) els.chartAggSelect.value = "auto";
      }
      // Only a date or time X can be bucketed.
      if (els.chartBucketRow) {
        const xName = els.chartXSelect ? els.chartXSelect.value : "";
        const xCol = lastResultColumns.find((c) => c.name === xName);
        const temporal =
          window.OpteryxChart && window.OpteryxChart.isTemporalColumn(xCol);
        els.chartBucketRow.classList.toggle("hidden", !temporal || isBigNumber);
      }
      if (els.chartYList) {
        const split = els.chartSplitSelect ? els.chartSplitSelect.value : "";
        const checked = selectedChartYs();
        els.chartYList
          .querySelectorAll("input[type=checkbox]")
          .forEach((cb) => {
            const lockedOut = Boolean(split) && cb.value !== checked[0];
            cb.disabled = lockedOut;
            cb.closest(".chart-y-item")?.classList.toggle("disabled", lockedOut);
          });
      }
    }

    function populateChartFieldPickers(columns) {
      if (!els.chartXSelect || !els.chartYList) return;
      const prevX = els.chartXSelect.value;
      const prevYs = selectedChartYs();
      const prevSplit = els.chartSplitSelect ? els.chartSplitSelect.value : "";
      els.chartXSelect.innerHTML = "";
      els.chartYList.innerHTML = "";
      if (els.chartSplitSelect) els.chartSplitSelect.innerHTML = "";

      const names = columns.map((c) => c.name);
      const numericNames = columns.filter(isNumericColumn).map((c) => c.name);

      columns.forEach((col) => {
        const name = col.name || "column";
        const optX = document.createElement("option");
        optX.value = name;
        optX.textContent = name;
        els.chartXSelect.appendChild(optX);
      });

      // The X is settled before the default Y so the Y never repeats it.
      const defaults = window.OpteryxChart;
      const defaultX = defaults ? defaults.defaultChartX(columns) : names[0];
      const chosenX = names.includes(prevX) ? prevX : defaultX;
      // Previous ticks only carry over if some still exist in this result.
      const keptYs = prevYs.filter((n) => numericNames.includes(n));
      const defaultYs = keptYs.length
        ? keptYs
        : defaults
          ? defaults.defaultChartYs(columns, chosenX)
          : numericNames.slice(0, 1);

      // Measures must be numeric — a checkbox per numeric column.
      if (!numericNames.length) {
        const note = document.createElement("div");
        note.className = "chart-y-empty";
        note.textContent = "No numeric columns in this result";
        els.chartYList.appendChild(note);
      }
      numericNames.forEach((name) => {
        const item = document.createElement("label");
        item.className = "chart-y-item";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = name;
        cb.checked = defaultYs.includes(name);
        const text = document.createElement("span");
        text.textContent = name;
        item.appendChild(cb);
        item.appendChild(text);
        els.chartYList.appendChild(item);
      });

      if (els.chartSplitSelect) {
        const optNone = document.createElement("option");
        optNone.value = "";
        optNone.textContent = "None";
        els.chartSplitSelect.appendChild(optNone);
        names.forEach((name) => {
          const opt = document.createElement("option");
          opt.value = name;
          opt.textContent = name;
          els.chartSplitSelect.appendChild(opt);
        });
        if (prevSplit && names.includes(prevSplit))
          els.chartSplitSelect.value = prevSplit;
      }

      if (chosenX) els.chartXSelect.value = chosenX;

      // A config saved against this exact query wins over the heuristics above.
      restoreChartConfig(columns);
      updateChartControlStates();
    }

    // sortChartRows moved to js/chart-render.js.

    // buildChartData moved to js/chart-render.js.

    // Clears the Chart tab back to its empty state and forgets the last
    // result set's columns. Called whenever the Results/Details/Plan panels
    // are reset (new submit, a different history item picked, an error) so
    // switching to Chart mid-run — or after — can't render a superseded
    // query's plot.
    function resetChartPanel() {
      if (window.OpteryxChart) window.OpteryxChart.dispose(els.chartCanvas);
      chartInstance = null;
      lastChartPrepared = null;
      lastResultColumns = [];
      if (els.chartCanvas) els.chartCanvas.classList.add("hidden");
      if (els.chartNotice) els.chartNotice.classList.add("hidden");
      if (els.chartEmptyState) {
        els.chartEmptyState.textContent =
          "Run a query with at least one numeric column to build a chart.";
        els.chartEmptyState.classList.remove("hidden");
      }
    }

    // Draws the Chart tab from the current result set. Everything about
    // PLOTTING — guardrails, fallbacks, sorting, the option object — lives in
    // js/chart-render.js so a dashboard tile can draw the identical chart
    // from the identical config; this function owns only the panel: the empty
    // state, the notice line, and the instance's lifetime.
    //
    // Async because ECharts is fetched on first use. renderSeq guards that
    // gap: a theme flip or a control change landing while the library is
    // still in flight must not let the superseded render paint last.
    let renderSeq = 0;

    // One GROUP BY over a finished job's whole result, as odata rows, or null
    // when odata can't answer. Answers are kept per request (a result never
    // changes), so a theme flip or a title keystroke re-draws without asking.
    const chartAggregateCache = new Map();
    async function fetchChartAggregate(handle, plan) {
      if (!handle) return null;
      const odataBase =
        OPTERYX_CONFIG.ODATA_BASE_URL || "https://odata.opteryx.app/api/v4";
      const url =
        `${odataBase}/job/${encodeURIComponent(handle)}` +
        `?$apply=${encodeURIComponent(plan.apply)}` +
        (plan.orderby ? `&$orderby=${encodeURIComponent(plan.orderby)}` : "") +
        `&$top=${plan.top || 1}`;
      if (chartAggregateCache.has(url)) return chartAggregateCache.get(url);
      try {
        const resp = await authedFetch(url, {
          method: "GET",
          headers: { Accept: "application/json" },
        });
        if (!resp.ok) {
          console.warn("odata chart aggregate failed", resp.status);
          return null;
        }
        const body = await resp.json();
        const rows = Array.isArray(body?.value) ? body.value : null;
        if (rows) {
          if (chartAggregateCache.size >= 40)
            chartAggregateCache.delete(chartAggregateCache.keys().next().value);
          chartAggregateCache.set(url, rows);
        }
        return rows;
      } catch (err) {
        console.warn("odata chart aggregate failed", err);
        return null;
      }
    }

    // The bucket that keeps a date or time X to a drawable number of points:
    // one read for the column's extent. "" if that can't be read, which plots
    // the column as it is.
    async function chartAutoBucket(handle, x) {
      const apply = window.OpteryxChart.rangePlan(x);
      if (!apply) return "";
      const rows = await fetchChartAggregate(handle, { apply, top: 1 });
      const r = rows && rows[0];
      if (!r) return "";
      return window.OpteryxChart.pickBucket(
        Date.parse(r.lo),
        Date.parse(r.hi),
        400,
      );
    }

    async function renderChart() {
      if (!els.chartCanvas || !window.OpteryxChart) return;
      const seq = (renderSeq += 1);

      const showEmptyState = (msg) => {
        window.OpteryxChart.dispose(els.chartCanvas);
        chartInstance = null;
        lastChartPrepared = null;
        els.chartCanvas.classList.add("hidden");
        if (els.chartNotice) els.chartNotice.classList.add("hidden");
        if (els.chartEmptyState) {
          els.chartEmptyState.textContent = msg;
          els.chartEmptyState.classList.remove("hidden");
        }
      };

      // With an aggregate chosen the chart is drawn from odata's GROUP BY over
      // the whole result, not from the rows loaded so far. A read that cannot
      // be made falls back to those rows, and says so.
      let source = lastResultColumns;
      let requestedYs = selectedChartYs();
      let aggregateFn = "";
      let aggregateNote = "";
      const OC = window.OpteryxChart;
      const xName = els.chartXSelect ? els.chartXSelect.value : "";
      const xCol = source.find((c) => c.name === xName);
      let fn = els.chartAggSelect ? els.chartAggSelect.value : "auto";
      let bucket = els.chartBucketSelect ? els.chartBucketSelect.value : "auto";
      if (!OC.isTemporalColumn(xCol)) bucket = "none";
      const loaded = source.length
        ? Math.max(...source.map((c) => (c.values || []).length))
        : 0;
      const total = (lastResultsPayload && lastResultsPayload.total_rows) || loaded;
      // Auto: the loaded rows are the whole result, so plot them as they are;
      // otherwise group the whole result on the server rather than draw a
      // prefix of it. A time bucket chosen by hand implies a sum.
      if (fn === "auto")
        fn =
          total > loaded || !["auto", "none"].includes(bucket) ? "sum" : "none";
      if (fn !== "none" && !els.chartAggSelect.disabled && source.length) {
        const handle = activeHandle;
        let unit = "";
        if (bucket === "auto") {
          unit = await chartAutoBucket(handle, xName);
          if (seq !== renderSeq || handle !== activeHandle) return;
        } else if (bucket !== "none") {
          unit = bucket;
        }
        const plan = OC.aggregatePlan(source, {
          fn,
          x: xName,
          split: els.chartSplitSelect ? els.chartSplitSelect.value : "",
          ys: requestedYs,
          unit,
        });
        if (plan && plan.message) {
          aggregateNote = plan.message;
        } else if (plan) {
          const rows = await fetchChartAggregate(handle, plan);
          if (seq !== renderSeq || handle !== activeHandle) return;
          if (rows) {
            source = OC.aggregateColumns(rows, plan, source);
            requestedYs = plan.measures.map((m) => m.name);
            aggregateFn = fn;
            if (unit)
              aggregateNote = `Grouped by ${unit}, over all ${total.toLocaleString()} rows.`;
            else if (total > loaded)
              aggregateNote = `Grouped on the server, over all ${total.toLocaleString()} rows.`;
          } else {
            aggregateNote =
              "Couldn't aggregate these results on the server; showing the rows loaded so far.";
          }
        }
      }

      const prepared = window.OpteryxChart.prepare(source, {
        type: selectedChartType(),
        x: els.chartXSelect ? els.chartXSelect.value : "",
        ys: requestedYs,
        aggregate: aggregateFn,
        split: els.chartSplitSelect ? els.chartSplitSelect.value : "",
        stacked: Boolean(
          els.chartStackedCheckbox && els.chartStackedCheckbox.checked,
        ),
        sort: els.chartSortSelect ? els.chartSortSelect.value : "none",
        dualAxis: Boolean(
          els.chartDualAxisCheckbox && els.chartDualAxisCheckbox.checked,
        ),
        log: Boolean(els.chartLogCheckbox && els.chartLogCheckbox.checked),
      });
      if (prepared.message) {
        showEmptyState(prepared.message);
        return;
      }

      // Shown as placeholder so it's clear what an empty title box gets you.
      if (els.chartTitleInput)
        els.chartTitleInput.placeholder = prepared.defaultTitle;
      const typedTitle = els.chartTitleInput
        ? els.chartTitleInput.value.trim()
        : "";

      if (!window.OpteryxChart.loaded()) showEmptyState("Loading charts…");
      try {
        await window.OpteryxChart.ensure();
      } catch (e) {
        showEmptyState(
          "Couldn't load the charting library. Check your connection and try again.",
        );
        return;
      }
      if (seq !== renderSeq) return;

      els.chartCanvas.classList.remove("hidden");
      if (els.chartEmptyState) els.chartEmptyState.classList.add("hidden");
      if (aggregateNote) prepared.notices.unshift(aggregateNote);
      if (els.chartNotice) {
        if (prepared.notices.length) {
          els.chartNotice.textContent = prepared.notices.join(" ");
          els.chartNotice.classList.remove("hidden");
        } else {
          els.chartNotice.classList.add("hidden");
        }
      }

      lastChartPrepared = prepared;
      chartInstance = window.OpteryxChart.render(
        els.chartCanvas,
        prepared,
        typedTitle,
      );
    }

    // A chart config is a handful of short fields, so the whole store is a
    // small map of {sqlHash -> config} under one key rather than a key per
    // query.
    // Whitespace/case are normalised out so reformatting the SQL doesn't
    // orphan its chart.
    const CHART_CONFIG_KEY = "opteryx_chart_configs";
    const CHART_CONFIG_LIMIT = 50;

    function chartConfigKeyFor(sql) {
      const norm = String(sql || "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      if (!norm) return "";
      let h = 5381;
      for (let i = 0; i < norm.length; i += 1)
        h = ((h << 5) + h + norm.charCodeAt(i)) | 0;
      return String(h >>> 0);
    }

    function readChartConfigs() {
      try {
        return JSON.parse(localStorage.getItem(CHART_CONFIG_KEY)) || {};
      } catch (e) {
        return {};
      }
    }

    function saveChartConfig() {
      if (!editor) return;
      const key = chartConfigKeyFor(editor.getValue());
      if (!key) return;
      const config = {
        type: selectedChartType(),
        x: els.chartXSelect ? els.chartXSelect.value : "",
        ys: selectedChartYs(),
        split: els.chartSplitSelect ? els.chartSplitSelect.value : "",
        stacked: Boolean(
          els.chartStackedCheckbox && els.chartStackedCheckbox.checked,
        ),
        sort: els.chartSortSelect ? els.chartSortSelect.value : "none",
        aggregate: els.chartAggSelect ? els.chartAggSelect.value : "auto",
        bucket: els.chartBucketSelect ? els.chartBucketSelect.value : "auto",
        dualAxis: Boolean(
          els.chartDualAxisCheckbox && els.chartDualAxisCheckbox.checked,
        ),
        log: Boolean(els.chartLogCheckbox && els.chartLogCheckbox.checked),
        title: els.chartTitleInput ? els.chartTitleInput.value.trim() : "",
      };
      try {
        const all = readChartConfigs();
        delete all[key]; // re-insert so key order tracks recency
        all[key] = config;
        const keys = Object.keys(all);
        for (const stale of keys.slice(0, Math.max(0, keys.length - CHART_CONFIG_LIMIT)))
          delete all[stale];
        localStorage.setItem(CHART_CONFIG_KEY, JSON.stringify(all));
      } catch (e) {
        /* quota or private mode — a lost chart config isn't worth throwing */
      }
    }

    // Applied after the pickers are repopulated, and only for options that
    // still exist — a saved column that the query no longer returns must not
    // leave the select on a stale value.
    function restoreChartConfig(columns) {
      if (!editor) return false;
      const key = chartConfigKeyFor(editor.getValue());
      const config = key ? readChartConfigs()[key] : null;
      if (!config) return false;
      const names = columns.map((c) => c.name);
      // Configs saved before multi-series had a single `y` string.
      const savedYs = Array.isArray(config.ys)
        ? config.ys
        : config.y
          ? [config.y]
          : [];
      if (config.x && names.includes(config.x)) els.chartXSelect.value = config.x;
      const validYs = savedYs.filter((n) => names.includes(n));
      if (validYs.length && els.chartYList) {
        els.chartYList
          .querySelectorAll("input[type=checkbox]")
          .forEach((cb) => {
            cb.checked = validYs.includes(cb.value);
          });
      }
      if (els.chartSplitSelect) {
        els.chartSplitSelect.value =
          config.split && names.includes(config.split) ? config.split : "";
      }
      if (els.chartStackedCheckbox)
        els.chartStackedCheckbox.checked = Boolean(config.stacked);
      // Absent in configs saved before these existed, hence the Boolean()
      // rather than a presence check.
      if (els.chartDualAxisCheckbox)
        els.chartDualAxisCheckbox.checked = Boolean(config.dualAxis);
      if (els.chartLogCheckbox)
        els.chartLogCheckbox.checked = Boolean(config.log);
      if (config.sort && els.chartSortSelect) els.chartSortSelect.value = config.sort;
      // Absent before aggregating existed; an option that isn't there leaves
      // the select on "none".
      if (els.chartAggSelect) {
        els.chartAggSelect.value = config.aggregate || "auto";
        if (els.chartAggSelect.value !== (config.aggregate || "auto"))
          els.chartAggSelect.value = "auto";
      }
      if (els.chartBucketSelect) {
        els.chartBucketSelect.value = config.bucket || "auto";
        if (els.chartBucketSelect.value !== (config.bucket || "auto"))
          els.chartBucketSelect.value = "auto";
      }
      if (els.chartTitleInput) els.chartTitleInput.value = config.title || "";
      // "bar" from a pre-rename config meant vertical bars — today's Column.
      const savedType =
        config.type === "bar" && !Array.isArray(config.ys)
          ? "column"
          : config.type;
      if (savedType && els.chartTypePills) {
        const pill = els.chartTypePills.querySelector(
          `.chart-pill[data-chart-type="${savedType}"]`,
        );
        if (pill) {
          els.chartTypePills
            .querySelectorAll(".chart-pill")
            .forEach((p) => p.classList.remove("active"));
          pill.classList.add("active");
        }
      }
      return true;
    }

    // Seeds the chart that came with a shared link into the same per-query
    // store restoreChartConfig() reads, so the link's chart is simply "the
    // saved chart for this SQL" from here on — nothing else special-cases it.
    if (sharedLinkChart) {
      const key = chartConfigKeyFor(sharedLinkChart.sql);
      if (key) {
        try {
          const all = readChartConfigs();
          delete all[key];
          all[key] = sharedLinkChart.config;
          localStorage.setItem(CHART_CONFIG_KEY, JSON.stringify(all));
          pendingSharedChartTab = true;
        } catch (e) {
          /* private mode: the query still opens, just without its chart */
        }
      }
    }

    /* ?q= (share-link.js): decode, apply the single-SELECT gate exactly as
       for ?query=, then open it — never run it — with its chart, the way a
       ?query= link's chart is seeded above. */
    async function openCompressedLink(q, chartParam) {
      const refuse = (why) => {
        console.warn("[sql_ide] ?q= refused:", why);
        showInfo(
          "This link carried a statement that isn't a single SELECT, so it wasn't opened. Links can only open read-only queries.",
        );
      };
      let sql;
      try {
        if (!window.OpteryxShareLink) throw new Error("share-link.js didn't load");
        sql = await window.OpteryxShareLink.decode(q);
      } catch (e) {
        showInfo("This link couldn't be read. It may have been cut short when it was copied.");
        console.warn("[sql_ide] ?q= unreadable:", e && e.message);
        return;
      }
      const verdict = window.OpteryxSqlReadOnly
        ? window.OpteryxSqlReadOnly.check(sql)
        : { ok: false, reason: "the read-only check didn't load" };
      if (!verdict.ok) {
        refuse(verdict.reason);
        return;
      }
      try {
        await waitFor(() => !!editor, 15000);
      } catch (e) {
        return;
      }
      const config = chartParam ? decodeSharedChart(chartParam) : null;
      if (config) {
        const key = chartConfigKeyFor(sql);
        try {
          const all = readChartConfigs();
          delete all[key];
          all[key] = config;
          localStorage.setItem(CHART_CONFIG_KEY, JSON.stringify(all));
          sharedLinkChart = { sql, config };
          pendingSharedChartTab = true;
        } catch (e) {
          /* the query still opens, without its chart */
        }
      }
      editor.setValue(sql);
      editor.focus();
    }

    function onChartControlChange() {
      updateChartControlStates();
      renderChart();
      saveChartConfig();
    }

    if (els.chartTypePills) {
      els.chartTypePills.addEventListener("click", (e) => {
        const btn = e.target.closest(".chart-pill");
        if (!btn || btn.disabled) return;
        els.chartTypePills
          .querySelectorAll(".chart-pill")
          .forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        onChartControlChange();
      });
    }
    [
      els.chartXSelect,
      els.chartSplitSelect,
      els.chartSortSelect,
      els.chartAggSelect,
      els.chartBucketSelect,
    ].forEach(
      (sel) => {
        if (sel) sel.addEventListener("change", onChartControlChange);
      },
    );
    if (els.chartYList)
      els.chartYList.addEventListener("change", onChartControlChange);
    [
      els.chartStackedCheckbox,
      els.chartDualAxisCheckbox,
      els.chartLogCheckbox,
    ].forEach((cb) => {
      if (cb) cb.addEventListener("change", onChartControlChange);
    });
    if (els.chartTitleInput) {
      els.chartTitleInput.addEventListener("input", () => renderChart());
      els.chartTitleInput.addEventListener("change", () => saveChartConfig());
    }

    // The palette and ink colours are baked into the canvas at render time,
    // so a theme toggle would otherwise leave a light-styled chart sitting
    // on a dark panel until the next control change.
    new MutationObserver(() => {
      if (chartInstance) renderChart();
    }).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    // Download menu. PNG comes off the live canvas instance; SVG re-renders
    // the same option offscreen through the SVG renderer (see
    // OpteryxChart.toSVG) — one control, two formats, rather than two navy
    // buttons competing for the same slot.
    function chartFileSlug() {
      const title =
        (els.chartTitleInput && els.chartTitleInput.value.trim()) ||
        (els.chartTitleInput && els.chartTitleInput.placeholder) ||
        "opteryx-chart";
      return (
        String(title)
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || "opteryx-chart"
      );
    }

    // Brief word on the results ⋯ button — the menu has closed by the time
    // the copy lands, so the control you just used is the only local place
    // left to say it worked (the CSS swaps the dots for data-flash). The
    // footer is spoken for (error/warning and running-query pills, not
    // transient chatter).
    let copyFeedbackTimer = null;
    function flashCopyResult(text) {
      const btn = els.saveResultsBtn;
      if (!btn) return;
      if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
      btn.dataset.flash = text;
      copyFeedbackTimer = setTimeout(() => {
        delete btn.dataset.flash;
        copyFeedbackTimer = null;
      }, 1600);
    }

    async function copyChartImage() {
      if (!window.OpteryxChart || !window.OpteryxChart.canCopyImage()) return;
      // The ClipboardItem is constructed with a PROMISE and inside the click
      // handler's own turn: Safari ties the write to the user gesture that
      // started it, so awaiting the blob first and building the item
      // afterwards loses the gesture and the write is rejected.
      const blobPromise = Promise.resolve(
        window.OpteryxChart.toPNGBlob(els.chartCanvas),
      ).then((blob) => {
        if (!blob) throw new Error("nothing to copy");
        return blob;
      });
      try {
        await navigator.clipboard.write([
          new ClipboardItem({ "image/png": blobPromise }),
        ]);
        flashCopyResult("Copied");
      } catch (e) {
        // Denied permission, a headless clipboard, or nothing drawn — say so
        // rather than leaving the click looking like it did nothing.
        flashCopyResult("Copy failed");
      }
    }

    function saveChartAs(format) {
      if (!window.OpteryxChart) return;
      const link = document.createElement("a");
      let objectUrl = "";
      if (format === "svg") {
        // Needs the shaped data, not the drawn canvas — the offscreen
        // instance renders from the option, not from pixels.
        if (!lastChartPrepared) return;
        const svg = window.OpteryxChart.toSVG(
          lastChartPrepared,
          els.chartTitleInput ? els.chartTitleInput.value.trim() : "",
        );
        if (!svg) return;
        objectUrl = URL.createObjectURL(
          new Blob([svg], { type: "image/svg+xml;charset=utf-8" }),
        );
        link.href = objectUrl;
        link.download = `${chartFileSlug()}.svg`;
      } else {
        const dataUrl = window.OpteryxChart.toPNG(els.chartCanvas);
        if (!dataUrl) return;
        link.href = dataUrl;
        link.download = `${chartFileSlug()}.png`;
      }
      link.click();
      // Revoke on the next turn, not immediately: revoking synchronously
      // after click() races the browser's read of the blob in some engines.
      if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
    }

    // Offered only where the async clipboard takes images — removed, not
    // disabled: a permanently dead row invites a click that can never work on
    // this browser.
    if (
      els.chartCopyImageBtn &&
      !(window.OpteryxChart && window.OpteryxChart.canCopyImage())
    ) {
      els.chartCopyImageBtn.remove();
      els.chartExportItems = els.chartExportItems.filter(
        (i) => i !== els.chartCopyImageBtn,
      );
    }

    // Shown only on the Chart tab (see switchTab) — a chart export offered
    // while you are looking at the results grid would export a chart you
    // cannot see.
    function setChartExportVisible(visible) {
      if (els.chartExportDivider)
        els.chartExportDivider.classList.toggle("hidden", !visible);
      els.chartExportItems.forEach((item) =>
        item.classList.toggle("hidden", !visible),
      );
    }

    els.chartExportItems.forEach((item) => {
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        closeMenu(els.saveResultsDropdown);
        if (item.dataset.downloadFormat === "clipboard") copyChartImage();
        else saveChartAs(item.dataset.downloadFormat);
      });
    });

    if (els.tabResults)
      els.tabResults.addEventListener("click", () => switchTab("results"));
    if (els.tabChart)
      els.tabChart.addEventListener("click", () => switchTab("chart"));
    if (els.formatBtn)
      els.formatBtn.addEventListener("click", () => {
        closeEditorMenu();
        try {
          formatQuery();
        } catch (e) {
          console.error("Format handler failed", e);
        }
      });
    if (els.tabJobInfo)
      els.tabJobInfo.addEventListener("click", () => switchTab("job-info"));
    if (els.tabGraph)
      els.tabGraph.addEventListener("click", () => switchTab("graph"));
    if (els.tabTrace)
      els.tabTrace.addEventListener("click", () => switchTab("trace"));
    if (els.tabReplay)
      els.tabReplay.addEventListener("click", () => switchTab("replay"));

    let activeHandle = null;
    let activeStatusUrl = null;
    let activeResultsUrl = null;
    let isPolling = false;
    // Last status we know the pane reflects for activeHandle (set wherever we
    // fetch/render its status — submitQuery, pollForCompletion,
    // loadHistoryQuery). Lets the recents background poll notice when the
    // active query changes state (e.g. running -> complete) behind the
    // scenes and refresh the pane, instead of only reacting to clicks.
    let activeHandleLastStatus = null;
    // Rows arrive in pages from odata as the grid scrolls (loadMoreResults):
    // a small first page so a result shows quickly, then bigger ones. There is
    // no row limit to choose; the whole result is a scroll away.
    const RESULT_FIRST_PAGE = 100;
    const RESULT_PAGE = 500;
    // When odata can't read a job's rows they come from /results instead,
    // which doesn't page on scroll: one read, of this many.
    const RESULT_FALLBACK_ROWS = 1000;
    // The size of the page that follows `after` rows already shown.
    function resultPageSize(after) {
      return after > 0 ? RESULT_PAGE : RESULT_FIRST_PAGE;
    }
    try {
      localStorage.removeItem("opteryx_row_limit"); // the old Limit setting
    } catch (err) {}
    // Store the last execution payload so we can show sensor data in the details panel
    let lastExecutionPayload = null;
    // Columns from the most recently rendered result set, used by the Chart
    // tab (see renderChart / populateChartFieldPickers below).
    let lastResultColumns = [];
    // The payload renderResults last drew, which a re-sort re-reads the rows
    // of (see sortResultsBy).
    let lastResultsPayload = null;
    // The results grid's sort: { handle, column, desc }, or null for the
    // job's own order. Applies only to the job it was set on, so a new run
    // or another query from the list starts unsorted.
    let resultsSort = null;
    let resultsSortRequest = 0;
    // Infinite scroll: what the grid is showing, whether the next page is on
    // its way, and whether there is none (see loadMoreResults). Set by each
    // renderResults; null before the first.
    let resultsPaging = null;
    let chartInstance = null;
    // What the Chart tab last drew, kept because the SVG export renders
    // from the shaped data rather than from the canvas.
    let lastChartPrepared = null;
    // Currently-selected plan-tree node (for the "plan-node-selected" style)
    let __lastSelectedPlanNode = null;
    let __lastSelectedPlanNodeDetails = null;
    const POLL_TIMEOUT_MS = 120000; // 2 minutes

    // Referenced throughout this file (recent-queries filter message,
    // function-reference detail panel, sample-query empty state, …) but was
    // never actually defined — every call site was a live ReferenceError
    // waiting to fire the moment that code path ran. Where it ran during
    // synchronous init (renderResultsEmptyState), it aborted the rest of
    // initApp() outright, which is why Run / tab clicks / recent-queries
    // loading could all appear dead at once: none of the listeners past the
    // crash point ever got attached.
    function escapeHtml(value) {
      return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    // Tabler `inner-shadow-bottom-left` — a static ring with an arc turning
    // inside it. Dropping the arc leaves Tabler `circle`, which is the idle
    // state, so both states are the same markup and the ring is fixed
    // between them. Defined once here because three places render this
    // spinner (the footer counter in index.html, the icon reference below,
    // and the recent-row dots) and the comments on the other two used to say
    // "keep in sync by hand".
    const RUN_ICON_PATHS =
      '<path class="run-icon__ring" d="M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0"/>' +
      '<path class="run-icon__arc" d="M6 12a6 6 0 0 0 6 6"/>';

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    // Adaptive polling interval, shaped like opteryx-sqlalchemy's driver
    // (dbapi.py _poll_for_results): start fast, then grow by half each time.
    // The old fixed tiers opened at 500ms, which meant every short query —
    // the common case — paid half a second of dead air after it had already
    // finished. Starting at 100ms costs one extra request on a slow query and
    // takes that wait off every fast one.
    //
    // Capped at 1s rather than the driver's 2.5s: a driver's caller is a
    // script that doesn't mind a longer tail, whereas this one is a person
    // watching the results pane.
    const POLL_FIRST_MS = 100;
    const POLL_GROWTH = 1.5;
    const POLL_MAX_MS = 1000;

    function nextPollingInterval(previousMs) {
      if (!previousMs) return POLL_FIRST_MS;
      return Math.min(Math.round(previousMs * POLL_GROWTH), POLL_MAX_MS);
    }

    // Long-polling. The run loop asks /results directly with `wait`, and the
    // jobs service holds the request until the job's status changes - so a
    // finished query is noticed within ~100ms of finishing instead of up to
    // one backoff step later, and its first page comes back in that same
    // response instead of after a separate /status then /results pair (one
    // fewer round trip, and one fewer CORS preflight, per query).
    //
    // An answer that comes back sooner than LONG_POLL_HELD_MS without a status
    // change means the server did not hold it (an older deploy, or its waiter
    // cap was reached); the backoff above then paces the next ask as before.
    const LONG_POLL_WAIT_S = 20;
    const LONG_POLL_HELD_MS = 500;

    // NOTE: the old Mermaid-based plan pipeline (observeSvgInsertion,
    // normalizeMermaidSvg, attachPlanInteractivity) was removed in favor of
    // renderExecutionPlan below, which builds a plain-DOM operator tree.
    //
    // RECOVERY NOTE: setStatus/showError/clearError/showInfo/clearInfo/
    // showResultsPlaceholder/clearResultsPlaceholder/setRunDisabled/
    // formatValue/formatBytes/formatDuration below were accidentally
    // deleted by the line-range Python edit that removed the Mermaid
    // pipeline in commit 4664c18 — that edit's end boundary overshot into
    // this unrelated cluster of core utilities. Restored verbatim from the
    // parent commit (4664c18^). This is why Run/status/error-banner/results
    // -placeholder code was calling undefined functions and silently
    // aborting everywhere it ran.

    // Track last status to avoid re-rendering identical status (prevents restarting spinner animation)
    let lastStatusText = null;
    let lastStatusTone = null;

    // NOTE: #query-status was removed from the footer — errors surface on
    // their own bar, and the footer slot now holds the platform-status dot.
    // els.statusBadge is therefore null and this whole function is inert.
    // Left in place deliberately: it has call sites all over the run/poll
    // pipeline, and the null guard makes it a safe no-op. Ripping it out is
    // the kind of wide edit that has broken Run here before.
    function setStatus(text, tone = "muted") {
      if (!els.statusBadge) return;

      // Backend job states arrive ALL-CAPS ("COMPLETED"); the design system
      // uses sentence case for state labels ("Completed", "In progress").
      if (text && text === text.toUpperCase() && /[A-Z]/.test(text)) {
        text = text.charAt(0) + text.slice(1).toLowerCase();
      }

      // The status bar is reserved for outcomes the user must actively
      // notice — errors and warnings, full stop. Not a "Completed"
      // confirmation (that's what the results tab appearing already tells
      // you), and not transient progress ("Submitting", "Executing",
      // "Reloading") either — render nothing for anything but warn/error.
      const isSilent = tone !== "warn" && tone !== "error";

      if (text === lastStatusText && tone === lastStatusTone) return;
      lastStatusText = text;
      lastStatusTone = tone;

      if (isSilent) {
        els.statusBadge.textContent = "";
        els.statusBadge.className = "status-badge";
        return;
      }

      els.statusBadge.textContent = text;
      const tones = {
        warn: "status-warn",
        error: "status-error",
      };
      els.statusBadge.className = `status-badge ${tones[tone] || ""}`;
    }

    // Collapses a banner message to a single ellipsized line, and marks it
    // --truncated when the text actually overflows so the bar knows it has
    // something left to show. The collapse button stays hidden here: a
    // collapsed bar has no button, it expands by being clicked (see the
    // error-banner wiring below).
    function markBannerOverflow(msgEl, collapseBtn) {
      if (!msgEl) return;
      msgEl.classList.remove("banner__msg--expanded", "banner__msg--truncated");
      if (collapseBtn) collapseBtn.classList.add("hidden");
      requestAnimationFrame(() => {
        if (msgEl.scrollWidth > msgEl.clientWidth) {
          msgEl.classList.add("banner__msg--truncated");
        }
      });
    }

    // The two states are deliberately not symmetrical: collapsed is a click
    // target with no button, expanded is plain selectable text with a
    // collapse button. See the click wiring below for why.
    function setBannerExpanded(msgEl, collapseBtn, expanded) {
      if (!msgEl) return;
      msgEl.classList.toggle("banner__msg--expanded", expanded);
      if (collapseBtn) collapseBtn.classList.toggle("hidden", !expanded);
    }

    // Still a plain toggle for #info-banner, which has no buttons of its own
    // and so has to stay click-to-toggle in both directions.
    function toggleBannerExpanded(msgEl) {
      if (!msgEl) return;
      if (
        msgEl.classList.contains("banner__msg--truncated") ||
        msgEl.classList.contains("banner__msg--expanded")
      ) {
        msgEl.classList.toggle("banner__msg--expanded");
      }
    }

    // ── Error message formatting ─────────────────────────────────────────
    // Engine errors arrive as "RuntimeError: <prose>". Peel the exception
    // class off the front so it can be rendered as a bold label ("Runtime
    // Error") instead of leaving a bare Python-ish identifier in front of the
    // sentence. A leading single-token name qualifies only if it ends in
    // Error/Exception/Warning or is multi-word CamelCase (opteryx has a few
    // that don't carry the suffix, e.g. MissingSqlStatement) — so an ordinary
    // sentence that happens to contain a colon is left untouched.
    const ERROR_TYPE_RE =
      /^([A-Z][A-Za-z0-9]*(?:Error|Exception|Warning)|[A-Z][a-z0-9]*(?:[A-Z][a-z0-9]*)+)\s*:\s*/;

    // Words the CamelCase split would otherwise leave looking wrong — the
    // engine spells its acronyms as words in class names (SqlError,
    // CidrAggTypeError).
    const ERROR_TYPE_ACRONYMS = {
      Sql: "SQL",
      Cidr: "CIDR",
      Json: "JSON",
      Csv: "CSV",
      Url: "URL",
      Id: "ID",
      Api: "API",
    };

    // "RuntimeError" → "Runtime Error"; "SqlError" → "SQL Error";
    // "SQLSyntaxError" → "SQL Syntax Error" (the second replace keeps
    // acronym runs that are already uppercase together).
    function humaniseErrorType(name) {
      return name
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
        .split(" ")
        .map((word) => ERROR_TYPE_ACRONYMS[word] || word)
        .join(" ");
    }

    function splitErrorType(message) {
      const text = String(message ?? "");
      const m = ERROR_TYPE_RE.exec(text);
      if (!m) return { label: "", body: text };
      return { label: humaniseErrorType(m[1]), body: text.slice(m[0].length) };
    }

    // Minimal inline markdown for banner messages — four marks, deliberately
    // nothing else: **bold** for system keywords, *italic* for user input
    // played back, __underline__ for emphasis, `code` for literals.
    //
    // Note the absence of _italic_: SQL error text is full of snake_case
    // identifiers, and a single underscore pair would italicise the middle of
    // column names. __underline__ is accepted only when the marks aren't
    // sitting inside a word, for exactly the same reason.
    //
    // A backslash escapes a mark: \* \_ \` \\ each render as the bare
    // character. Crucially it escapes ONLY those four — `\d`, `\n`,
    // `C:\temp` and every other backslash in the message survive untouched,
    // because error text is full of regexes and paths that would otherwise be
    // silently corrupted on the way to the screen.
    const INLINE_MD_RE =
      /\\([\\*_`])|`([^`\n]+)`|\*\*((?:\\.|[^\n])+?)\*\*|__((?:\\.|[^\n])+?)__|\*((?:\\.|[^\n])+?)\*/g;
    const INLINE_MD_ESCAPE_RE = /\\([\\*_`])/g;

    // → [{ tag: "strong" | "em" | "u" | "code" | "", text }] in source order.
    function tokeniseInlineMarkdown(message) {
      const src = String(message ?? "");
      const tokens = [];
      // Plain runs are kept contiguous: an escape splits the text mid-run,
      // and the "Did you mean" cue below has to see the whole preceding run,
      // not the two characters left after the split.
      const pushText = (text) => {
        if (!text) return;
        const prev = tokens[tokens.length - 1];
        if (prev && !prev.tag) prev.text += text;
        else tokens.push({ tag: "", text });
      };
      let last = 0;
      let m;
      INLINE_MD_RE.lastIndex = 0;
      while ((m = INLINE_MD_RE.exec(src)) !== null) {
        if (m[4] !== undefined) {
          const before = src[m.index - 1] || "";
          const after = src[INLINE_MD_RE.lastIndex] || "";
          if (/\w/.test(before) || /\w/.test(after)) {
            // Inside an identifier (foo__bar__baz) — not an underline mark.
            // Rewind to just past the opening mark rather than past the whole
            // match, so a real mark later in the same run still matches.
            INLINE_MD_RE.lastIndex = m.index + 1;
            continue;
          }
        }
        pushText(src.slice(last, m.index));
        if (m[1] !== undefined) {
          pushText(m[1]); // \* → *
        } else {
          const tag =
            m[2] !== undefined
              ? "code"
              : m[3] !== undefined
                ? "strong"
                : m[4] !== undefined
                  ? "u"
                  : "em";
          const raw = m[2] ?? m[3] ?? m[4] ?? m[5];
          // A code span is literal, backslashes included — same as markdown,
          // and the reason `SELECT '\d+'` can be shown as a chip verbatim.
          tokens.push({
            tag,
            text: tag === "code" ? raw : raw.replace(INLINE_MD_ESCAPE_RE, "$1"),
          });
        }
        last = INLINE_MD_RE.lastIndex;
      }
      pushText(src.slice(last));
      return tokens;
    }

    // A code literal introduced by "Did you mean …" is the one thing in an
    // error the user is being told to go and type, so it earns a copy button.
    // The cue has to sit in the plain text immediately before the code span
    // — "did you mean" anywhere else in the sentence doesn't arm it.
    const SUGGESTION_CUE_RE = /did you mean\b[\s:,'"“”‘’—-]*$/i;

    // Inline SVGs rather than <span data-icon> so the whole banner can be
    // built as one escaped string — ensureIcon()'s async fetch would race the
    // innerHTML write that puts these on screen.
    const COPY_ICON_SVG =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
      'stroke-linejoin="round" aria-hidden="true">' +
      '<rect x="8" y="8" width="12" height="12" rx="2" />' +
      '<path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />' +
      "</svg>";
    const COPIED_ICON_SVG =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
      'stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M5 12l5 5l9-9" /></svg>';

    function copyButtonHtml(text) {
      const safe = escapeHtml(text);
      return (
        `<button type="button" class="banner__copy" data-copy="${safe}" ` +
        `title="Copy" aria-label="Copy ${safe}">${COPY_ICON_SVG}</button>`
      );
    }

    // Every token's text is escaped before it goes near innerHTML — the only
    // tags in the output are the four this function writes itself, plus the
    // copy button on a suggested literal.
    function renderInlineMarkdown(message) {
      const tokens = tokeniseInlineMarkdown(message);
      return tokens
        .map((t, i) => {
          if (!t.tag) return escapeHtml(t.text);
          if (t.tag === "code") {
            const prev = tokens[i - 1];
            const suggested =
              prev && !prev.tag && SUGGESTION_CUE_RE.test(prev.text);
            return suggested
              ? `<code class="banner__suggest">${escapeHtml(t.text)}</code>` +
                  copyButtonHtml(t.text)
              : `<code>${escapeHtml(t.text)}</code>`;
          }
          return `<${t.tag}>${escapeHtml(t.text)}</${t.tag}>`;
        })
        .join("");
    }

    // The literal the message is telling the user to go and type, or "" when
    // it isn't offering one. Deliberately built on the same tokens and the
    // same cue as the banner's copy button rather than its own regex: the
    // chip the banner offers to copy and the text the editor offers to insert
    // must be the same string, or one of the two is lying.
    function suggestedLiteral(message) {
      const tokens = tokeniseInlineMarkdown(message);
      for (let i = 0; i < tokens.length; i++) {
        const prev = tokens[i - 1];
        if (
          tokens[i].tag === "code" &&
          prev &&
          !prev.tag &&
          SUGGESTION_CUE_RE.test(prev.text)
        ) {
          return tokens[i].text;
        }
      }
      return "";
    }

    // Same string with the marks dropped — for title= tooltips, where the
    // markers would just be noise.
    function stripInlineMarkdown(message) {
      return tokeniseInlineMarkdown(message)
        .map((t) => t.text)
        .join("");
    }

    // Divides the bold error-class label from the message. It gets its own
    // dimmed span rather than being baked into the label so it reads as a
    // divider and not as punctuation belonging to either side — swap the
    // string here (" - ", " : ", " · ") to change the whole app's banners.
    const ERROR_LABEL_SEPARATOR = " // ";

    // AI is BYOK-only: with no stored provider credential there is no model to
    // answer, so the Assistant and the provider indicator are absent from the
    // footer entirely. initAssistant() owns this flag (it seeds it from the
    // cached last-known answer, then corrects it once GET /v1/llm/credentials
    // resolves) and re-renders the empty-state guide when it changes, so the
    // guide never names a footer control that isn't there. Declared up here
    // because showError() reads it, and can run before the assistant is built.
    let aiProviderAvailable = false;

    // The error bar's help button asks the assistant, so it exists only while
    // a provider does. Re-synced on every showError and whenever the provider
    // answer changes — credentials resolve after a fast failure can already
    // be on screen.
    function syncErrorHelpButton() {
      const btn = document.getElementById("error-banner-help");
      if (btn) btn.classList.toggle("hidden", !aiProviderAvailable);
    }

    // What the assistant is told when the error bar's help button is pressed.
    // Fenced so the SQL and the error can't be mistaken for instructions, and
    // explicit about the deliverable: the cause in plain terms, then a
    // corrected statement — not a question back, since everything it needs is
    // here and the schema is one tool call away.
    const ERROR_HELP_SQL_LIMIT = 8000;

    function buildErrorHelpPrompt(message, sql) {
      const trimmed = String(sql || "").trim();
      const clipped =
        trimmed.length > ERROR_HELP_SQL_LIMIT
          ? trimmed.slice(0, ERROR_HELP_SQL_LIMIT) + "\n-- (truncated)"
          : trimmed;
      return [
        "My query failed to run. Please help me fix it.",
        "",
        "Error:",
        "```",
        message,
        "```",
        "",
        clipped
          ? "The query that produced it:\n```sql\n" + clipped + "\n```"
          : "(No query text is available.)",
        "",
        "Explain in a sentence or two what caused the error, then give me a " +
          "corrected query that keeps the original intent. Check dataset and " +
          "column names against the actual schema rather than guessing, and " +
          "only change what the error requires.",
      ].join("\n");
    }

    function showError(message) {
      if (!els.errorBanner) return;
      // Write into the message span so the action buttons (siblings) survive.
      const msgEl = els.errorBanner.querySelector("#error-banner-msg");
      const collapseBtn = els.errorBanner.querySelector(
        "#error-banner-collapse",
      );
      const { label, body } = splitErrorType(message);
      const html =
        (label
          ? `<strong class="banner__label">${escapeHtml(label)}</strong>` +
            `<span class="banner__sep">${escapeHtml(ERROR_LABEL_SEPARATOR)}</span>`
          : "") + renderInlineMarkdown(body);
      const plain =
        (label ? label + ERROR_LABEL_SEPARATOR : "") + stripInlineMarkdown(body);
      if (msgEl) {
        msgEl.innerHTML = html;
        msgEl.title = plain;
      } else {
        els.errorBanner.innerHTML = html;
      }
      els.errorBanner.classList.remove("hidden");
      syncErrorHelpButton();
      clearInfo(); // Clear info banner when showing error
      markBannerOverflow(msgEl, collapseBtn);
    }


    // ── Underlining the failure in the editor ────────────────────────────
    // The engine locates the failures it can — a misspelled column, an unknown
    // function, a syntax error — and reports a half-open range over the SQL that
    // was submitted. Drawing it here is the point of carrying it: the banner says
    // WHAT went wrong, the editor says WHERE, and the reader never has to line a
    // "line 3, column 8" up against their own statement by eye.
    //
    // Most failures have no position and never will (a permission, a timeout, a
    // missing dataset has nowhere to point), so every path below no-ops quietly
    // rather than treating its absence as a fault.
    const ERROR_MARKER_OWNER = "opteryx-query-error";

    // What was actually sent, and where it starts in the model. "Run selected"
    // submits a substring, so the engine's offsets are relative to THAT, not to
    // the document — without this the underline would land that far up the file.
    let submitted = null;

    // The offered repair, live while the underline is:
    // { owner, decorations, text }.
    //
    // The range is held as a decorations collection rather than as the plain
    // line/column numbers the marker was built from, because the two diverge
    // the moment anyone types: Monaco slides a decoration along with the edits
    // around it, while marker coordinates stay frozen where they were reported.
    // Reading the decoration back at click time is therefore the difference
    // between replacing the word the user is pointing at and replacing whatever
    // has since drifted under those numbers.
    //
    // One offer at a time, tagged with the marker owner that armed it. Both
    // underlines — the run's and the edit-time /check's — can be on screen at
    // once, and each must be able to tear down its own offer without silently
    // disarming the other's.
    let queryErrorFix = null;

    function clearFixOffer(owner) {
      if (!queryErrorFix) return;
      if (owner && queryErrorFix.owner !== owner) return;
      queryErrorFix.decorations.clear();
      queryErrorFix = null;
    }

    // The line that announces the gesture. It has no visual of its own beyond
    // the cursor, so the marker hover is where it gets said — an affordance
    // nobody is told about may as well not exist.
    function fixHint(suggestion) {
      return suggestion ? `\n\nDouble-click to replace with "${suggestion}".` : "";
    }

    // Arms the double-click repair over [from, to] when `message` names one,
    // and returns the suggested literal (or "") so the caller can fold
    // fixHint() into the marker it is about to draw.
    //
    // Both underline paths go through here rather than each deciding for
    // itself: a "Did you mean `name`?" with a position is the same offer
    // whether it arrived from a run or from the edit-time check, and having
    // only one of the two honour it is the difference the reader experiences
    // as the fix working "sometimes".
    function offerQueryErrorFix(owner, message, from, to) {
      // Unconditionally, not clearFixOffer(owner): there is one slot, so
      // arming replaces whatever was in it, and an offer left behind by the
      // other path would keep its decoration — and its hand cursor — on the
      // model with nothing able to clear it.
      clearFixOffer();
      const suggestion = suggestedLiteral(message);
      if (!suggestion) return "";
      queryErrorFix = {
        owner,
        text: suggestion,
        decorations: editor.createDecorationsCollection([
          {
            range: new monaco.Range(
              from.lineNumber,
              from.column,
              to.lineNumber,
              to.column,
            ),
            options: {
              // Hand cursor over the underlined word, so the gesture is
              // discoverable by the same hover that explains it.
              inlineClassName: "query-error-fix",
              // Typing at either edge extends the word, not the offer: the
              // suggestion answers the token the engine saw, and a range that
              // grew to swallow neighbouring keystrokes would replace text the
              // engine never complained about.
              stickiness:
                monaco.editor.TrackedRangeStickiness
                  .NeverGrowsWhenTypingAtEdges,
            },
          },
        ]),
      };
      return suggestion;
    }

    function clearQueryErrorMarkers() {
      if (!editor || !window.monaco) return;
      const model = editor.getModel();
      if (model) monaco.editor.setModelMarkers(model, ERROR_MARKER_OWNER, []);
      clearFixOffer(ERROR_MARKER_OWNER);
    }

    function markQueryError(position, message) {
      clearQueryErrorMarkers();
      if (!editor || !window.monaco || !position || !submitted) return;
      const model = editor.getModel();
      if (!model) return;

      // The editor is live while a query runs, so the text a position was
      // computed against may no longer be there. Underlining whatever now sits
      // at those offsets would mark innocent text with someone else's error, so
      // check the submitted statement is still where it was and give up if not.
      const start = submitted.offset + position.start_offset;
      const end = submitted.offset + position.end_offset;
      if (model.getValue().slice(submitted.offset, submitted.offset + submitted.text.length) !== submitted.text) {
        return;
      }
      if (!(end >= start) || end > model.getValue().length) return;

      // Offsets, not the line/column fields, precisely because the rebase above
      // is addition on offsets and would be two-dimensional arithmetic on
      // line/column. Monaco converts back for us.
      const from = model.getPositionAt(start);
      // An empty range would render as nothing at all; widen it to one character
      // so "we know where, not how far" still shows the reader a spot.
      const to = model.getPositionAt(end > start ? end : start + 1);

      // "Did you mean `name`?" is the engine naming the repair, and the range
      // above is it naming where to apply it — having both, offering the edit
      // is a shorter path than making the reader retype what they were just
      // told. Absent a suggestion the underline is purely informational: the
      // offer doesn't arm and double-click keeps selecting the word.
      const suggestion = offerQueryErrorFix(
        ERROR_MARKER_OWNER,
        message,
        from,
        to,
      );

      monaco.editor.setModelMarkers(model, ERROR_MARKER_OWNER, [
        {
          severity: monaco.MarkerSeverity.Error,
          // Plain text: the banner's markdown marks are for the banner's
          // renderer, and Monaco's hover would show them as literal characters.
          message:
            stripInlineMarkdown(message || "Query error") + fixHint(suggestion),
          startLineNumber: from.lineNumber,
          startColumn: from.column,
          endLineNumber: to.lineNumber,
          endColumn: to.column,
        },
      ]);
    }

    // Swap the underlined text for the suggestion. Returns whether it fired,
    // so the caller can fall through to normal editor behaviour when it
    // didn't — this must never swallow a double-click aimed at anything else.
    function applyQueryErrorFix(position) {
      if (!queryErrorFix || !editor || !window.monaco || !position) return false;
      const model = editor.getModel();
      if (!model) return false;
      // Live range, not the reported one — see queryErrorFix.
      const range = queryErrorFix.decorations.getRange(0);
      if (!range || !monaco.Range.containsPosition(range, position)) {
        return false;
      }

      const replacement = queryErrorFix.text;
      const startOffset = model.getOffsetAt({
        lineNumber: range.startLineNumber,
        column: range.startColumn,
      });
      // Undo stops either side so one ⌘Z puts the original word back — the
      // suggestion is a guess, and the way out of a wrong guess has to be the
      // reflex the user already has, not a re-edit.
      editor.pushUndoStop();
      editor.executeEdits("query-error-fix", [
        { range, text: replacement, forceMoveMarkers: true },
      ]);
      editor.pushUndoStop();
      // Caret after the word just written, as if it had been typed there.
      editor.setPosition(model.getPositionAt(startOffset + replacement.length));
      editor.focus();
      // Every complaint about that word comes down with it — leaving one up
      // would have the reader hunting for a fault they have already fixed.
      //
      // Both, not just the one that armed the offer: the run and the check can
      // be underlining the same token at once (they routinely are, once a
      // failed run is followed by any cursor move), and which of the two
      // happened to arm the offer is invisible to the reader. The check's
      // underline is already gone — executeEdits above fired the content-change
      // listener that clears it — so this is the banner and the run's.
      clearError();
      return true;
    }

    function clearError() {
      // The banner and the underline are two halves of one message; a stale
      // squiggle under a cleared banner is a failure the reader cannot dismiss.
      clearQueryErrorMarkers();
      if (!els.errorBanner) return;
      els.errorBanner.classList.add("hidden");
      const msgEl = els.errorBanner.querySelector("#error-banner-msg");
      const collapseBtn = els.errorBanner.querySelector(
        "#error-banner-collapse",
      );
      if (msgEl) {
        msgEl.textContent = "";
        msgEl.title = "";
        msgEl.classList.remove("banner__msg--expanded", "banner__msg--truncated");
      } else {
        els.errorBanner.textContent = "";
      }
      if (collapseBtn) collapseBtn.classList.add("hidden");
    }

    // The error bar's two states are asymmetric on purpose, because what the
    // user needs from each is different:
    //
    //   collapsed — a single ellipsized line. Nothing to select, so the whole
    //     bar is the expand target and there is no button competing for the
    //     click.
    //   expanded — the full message, which names identifiers people copy
    //     ("Did you mean `planet_id`?"). Click-to-collapse would yank the bar
    //     out from under a drag-select, so only the collapse button closes it.
    if (els.errorBanner) {
      const errorDismissBtn = els.errorBanner.querySelector(
        "#error-banner-dismiss",
      );
      if (errorDismissBtn) errorDismissBtn.addEventListener("click", clearError);
      const errorMsgEl = els.errorBanner.querySelector("#error-banner-msg");
      const errorCollapseBtn = els.errorBanner.querySelector(
        "#error-banner-collapse",
      );
      if (errorCollapseBtn) {
        errorCollapseBtn.addEventListener("click", () =>
          setBannerExpanded(errorMsgEl, errorCollapseBtn, false),
        );
      }
      // Copies the whole message, not the visible line — the title carries
      // the marker-free plain text showError already built, so a collapsed
      // bar copies just as much as an expanded one.
      const errorCopyBtn = els.errorBanner.querySelector("#error-banner-copy");
      if (errorCopyBtn) {
        errorCopyBtn.addEventListener("click", () => {
          const text = errorMsgEl
            ? errorMsgEl.title || errorMsgEl.textContent || ""
            : "";
          if (!text) return;
          copyTextToClipboard(text).then(
            () => flashCopied(errorCopyBtn),
            () => {
              // Unlike the inline chips, this button outlives the message it
              // sits beside, so a failure can't leave "Copy failed" parked on
              // it for the rest of the session.
              errorCopyBtn.title = "Copy failed";
              window.setTimeout(() => {
                errorCopyBtn.title = "Copy";
              }, 1800);
            },
          );
        });
      }
      // Asks the assistant to diagnose this failure. The prompt carries the
      // error text and the SQL that was actually submitted — which is not
      // necessarily what is in the editor now (the user may have started
      // editing, or run a selection) — so the model is never guessing at
      // either. The bubble shows a one-liner; the full prompt is what's sent.
      const errorHelpBtn = els.errorBanner.querySelector("#error-banner-help");
      if (errorHelpBtn) {
        errorHelpBtn.addEventListener("click", () => {
          if (typeof window.OpteryxAssistantAsk !== "function") {
            showInfo("Assistant isn't ready yet.");
            return;
          }
          const message = errorMsgEl
            ? (errorMsgEl.title || errorMsgEl.textContent || "").replace(
                ERROR_LABEL_SEPARATOR,
                ": ",
              )
            : "";
          if (!message) return;
          const failedSql =
            (submitted && submitted.text) ||
            (editor ? editor.getValue() : "") ||
            "";
          const panel = window.OpteryxAssistantPanel;
          if (panel && !panel.isOpen()) panel.open();
          const sent = window.OpteryxAssistantAsk(
            buildErrorHelpPrompt(message, failedSql),
            {
              newConversation: true,
              // Names the error so the bubble and the recents entry say
              // which failure this was; the full text is in the prompt.
              display:
                "Help me fix this error: " +
                (message.length > 100 ? message.slice(0, 99) + "…" : message),
            },
          );
          if (!sent) showInfo("The assistant is busy — try again in a moment.");
        });
      }
      // One delegated listener on the whole bar: the copy buttons are
      // rewritten on every showError so they can't hold listeners of their
      // own, and the expand target is the bar rather than any one element.
      els.errorBanner.addEventListener("click", (event) => {
        // The icon buttons (dismiss, collapse) own their own clicks.
        if (event.target.closest(".banner__icon-btn")) return;

        const copyBtn = event.target.closest(".banner__copy");
        if (copyBtn) {
          copyTextToClipboard(copyBtn.dataset.copy || "").then(
            () => flashCopied(copyBtn),
            () => {
              copyBtn.title = "Copy failed";
            },
          );
          return;
        }

        if (!errorMsgEl) return;
        const truncated = errorMsgEl.classList.contains(
          "banner__msg--truncated",
        );
        const expanded = errorMsgEl.classList.contains("banner__msg--expanded");
        if (truncated && !expanded) {
          setBannerExpanded(errorMsgEl, errorCollapseBtn, true);
        }
      });
    }

    // Swap the copy button to a tick for a beat. The timer is parked on the
    // element so a second click mid-flash restarts it rather than letting the
    // first timer revert the icon early.
    function flashCopied(btn) {
      window.clearTimeout(btn._copiedTimer);
      // Remember the button's own icon rather than assuming COPY_ICON_SVG:
      // the banner's action-row button draws a larger one than the inline
      // copy chips, and restoring the wrong size is visible.
      if (btn._copyIcon === undefined) {
        btn._copyIcon = btn.innerHTML;
        const svg = btn.querySelector("svg");
        const size = svg && svg.getAttribute("width");
        btn._copiedIcon = size
          ? COPIED_ICON_SVG.replace('width="13" height="13"', `width="${size}" height="${size}"`)
          : COPIED_ICON_SVG;
      }
      btn.innerHTML = btn._copiedIcon;
      btn.title = "Copied";
      btn.classList.add("banner__copy--done");
      btn._copiedTimer = window.setTimeout(() => {
        btn.innerHTML = btn._copyIcon;
        btn.title = "Copy";
        btn.classList.remove("banner__copy--done");
      }, 1800);
    }
    if (els.infoBanner) {
      els.infoBanner.addEventListener("click", () => toggleBannerExpanded(els.infoBanner));
    }

    function showInfo(message) {
      if (!els.infoBanner) return;
      els.infoBanner.textContent = message;
      els.infoBanner.title = message;
      els.infoBanner.classList.remove("hidden");
      markBannerOverflow(els.infoBanner);
    }

    function clearInfo() {
      if (!els.infoBanner) return;
      els.infoBanner.classList.add("hidden");
      els.infoBanner.textContent = "";
      els.infoBanner.title = "";
      els.infoBanner.classList.remove("banner__msg--expanded", "banner__msg--truncated");
    }

    // Show a concise placeholder in the Results panel while a query is running or refreshing.
    // Keep text short and descriptive — avoid animations or generic 'please wait' phrasing.
    function showResultsPlaceholder(primary, secondary, link) {
      if (!els.resultsTable) return;
      const container = document.createElement("div");
      container.className = "p-8 text-center";

      const title = document.createElement("div");
      title.className = "text-sm font-medium text-slate-700";
      title.textContent = primary;
      container.appendChild(title);

      if (secondary) {
        const sub = document.createElement("div");
        sub.className = "text-xs text-slate-500 mt-1";
        sub.textContent = secondary;
        container.appendChild(sub);
      }

      // Optional `{ href, text }`: somewhere to go to fix it, e.g. Billing.
      if (link && link.href) {
        const a = document.createElement("a");
        a.className = "text-xs underline mt-2 inline-block";
        a.href = link.href;
        a.textContent = link.text || link.href;
        container.appendChild(a);
      }

      els.resultsTable.innerHTML = "";
      els.resultsTable.appendChild(container);
    }

    // Verbatim copy of #rail-recent's icon (index.html, bottom-left status
    // bar) — a small clock face. Placeholder copy below pairs this with the
    // "Recent queries" label so a user waiting on a query sees exactly what
    // to look for and where, instead of just being told a feature exists.
    // Keep this in sync if that button's icon ever changes.
    const RECENT_QUERIES_ICON_REF =
      '<span class="ui-icon-ref"><svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4.55a8 8 0 0 1 6 14.9m0 -4.45v5h5"/><path d="M5.63 7.16l0 .01"/><path d="M4.06 11l0 .01"/><path d="M4.63 15.1l0 .01"/><path d="M7.16 18.37l0 .01"/><path d="M11 19.94l0 .01"/></svg>Recent queries</span>';

    // Points at the footer's running-queries pill (#running-queries-chip) the
    // same way RECENT_QUERIES_ICON_REF points at the rail button: a small
    // copy of the pill's own spinner, not a generic bullet, so it can't be
    // mistaken for decoration. The pill itself is spinner + count with no
    // prose, so the label here supplies the words. Uses the pill's real
    // .run-icon class so the spin animation is shared (studio.css keeps
    // both selectors on one rule), but the SVG path is a copy — keep it in
    // sync with #running-queries-chip in index.html.
    const RUNNING_PILL_ICON_REF =
      '<span class="ui-icon-ref" style="color: var(--opteryx-teal)"><svg class="run-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">' +
      RUN_ICON_PATHS +
      "</svg>running queries</span>";

    // Results-pane placeholder shown for the entire time a query is running
    // — from the moment Run is pressed until real rows land, and for any
    // still-running query reopened from history. Same visual language as
    // renderResultsEmptyState()'s first-run "Run your first query" card:
    // this pane is the app's main teaching surface, so a query in flight
    // gets a placeholder as considered as the one a first-time visitor sees,
    // not a bare status line — and, just as importantly, it replaces
    // whatever an earlier query left behind so this tab (and, via the
    // resetDetailsAndPlanPanels() callers pair with this, Details/Plan/
    // Chart) can never be mistaken for showing a different query's results.
    //
    // The footer status bar (rows/scan stats) is reset alongside this by
    // resetDetailsAndPlanPanels() — every call site pairs the two — but that
    // reset is easy to miss since it's out of view below the tabs. Naming
    // the running-queries pill and the Recent queries entry here, and
    // saying they'll update again on completion, is the pane's way of
    // pointing at the two places still visibly alive while everything in
    // this tab sits blank.
    // The journey a run takes, in order. Only "sending" is the page's own
    // knowledge (the POST hasn't returned); the rest map onto the jobs API's
    // states via phaseForStatus. There's no separate "submitted" step on
    // purpose: SUBMITTED means no worker has picked the job up yet, which
    // IS queued — a step for each would be one state drawn twice. "results"
    // is the destination, never the current step: renderResults() replaces
    // this whole pane the moment it's reached.
    const RUN_STEPS = [
      { id: "sending", label: "Sending", title: "Sending your query" },
      { id: "queued", label: "Queued", title: "Your query is queued" },
      { id: "executing", label: "Executing", title: "Your query is executing" },
      { id: "results", label: "Results", title: "Fetching results" },
    ];
    const RUN_STEP_INDEX = Object.fromEntries(
      RUN_STEPS.map((s, i) => [s.id, i]),
    );
    function phaseForStatus(status) {
      const s = String(status || "").toUpperCase();
      if (s === "SUBMITTED") return "queued";
      if (s === "EXECUTING" || s === "RUNNING") return "executing";
      return null;
    }
    // How many lines of the statement the pane shows before summarising the
    // rest — enough to recognise it, not so many it pushes Cancel off-screen.
    const RUN_SQL_PREVIEW_LINES = 5;

    // What the executing pane is drawing: which handle (null while
    // sending), its SQL, the current step and when it began, and how long
    // each finished step took. `since` is null when the start isn't known
    // (a running query reopened from history whose server timestamps are
    // missing) — the step then shows no timer rather than one counting
    // from the click.
    let runProgress = null;
    let runProgressTimer = null;

    function startRunProgress({ handle = null, sql = "", phase, since }) {
      runProgress = {
        handle,
        sql,
        phase,
        since: since === undefined ? Date.now() : since,
        durations: {},
      };
    }

    // Parses a server timestamp into ms, or null. Clamped to the window the
    // client already knows about so clock skew between browser and server
    // can't draw a negative step or one longer than the run itself.
    function serverTime(value, floor) {
      const t = value ? Date.parse(value) : NaN;
      if (!Number.isFinite(t)) return null;
      const now = Date.now();
      return Math.min(now, floor == null ? t : Math.max(floor, t));
    }

    // Moves the stepper forward for `handle` — never backwards (a stale
    // /recent row can still say SUBMITTED after the status poll saw
    // EXECUTING) and never for a handle the pane isn't showing. A step the
    // run jumped straight past is marked done without a time of its own.
    // Repaints only the stepper, in place: the pane itself stays put
    // between poll ticks.
    function advanceRunProgress(handle, phase, at) {
      if (!runProgress || runProgress.handle !== handle || !phase) return;
      if (RUN_STEP_INDEX[phase] <= RUN_STEP_INDEX[runProgress.phase]) return;
      const now = at == null ? Date.now() : at;
      if (runProgress.since != null) {
        runProgress.durations[runProgress.phase] = Math.max(
          0,
          now - runProgress.since,
        );
      }
      runProgress.phase = phase;
      runProgress.since = now;
      paintRunProgress();
    }

    // Under a second reads as "<1s" rather than "0:00": a step that short
    // still happened, it just wasn't the wait.
    function formatStepTime(ms) {
      return ms < 1000 ? "<1s" : formatElapsed(ms / 1000);
    }

    function paintRunProgress() {
      const wrap = els.resultsTable?.querySelector(".run-progress");
      if (!wrap || !runProgress) return;
      const current = RUN_STEP_INDEX[runProgress.phase];
      const title = wrap.querySelector(".results-empty-title");
      if (title) title.textContent = RUN_STEPS[current].title;
      wrap.querySelectorAll(".run-step").forEach((li, i) => {
        const id = RUN_STEPS[i].id;
        li.classList.toggle("is-done", i < current);
        li.classList.toggle("is-current", i === current);
        if (i === current) li.setAttribute("aria-current", "step");
        else li.removeAttribute("aria-current");
        const time = li.querySelector(".run-step-time");
        let text = "";
        if (i < current && runProgress.durations[id] != null) {
          text = formatStepTime(runProgress.durations[id]);
        } else if (i === current && runProgress.since != null) {
          text = formatStepTime(Date.now() - runProgress.since);
        }
        time.textContent = text;
      });
      // Nothing to cancel until the jobs API has handed back an id.
      const cancel = wrap.querySelector('[data-action="cancel-query"]');
      if (cancel && !cancel.dataset.cancelling) {
        cancel.disabled = !runProgress.handle;
      }
    }

    // One 1s tick for whichever executing pane is up; it retires itself
    // once that pane is gone (results landed, another query opened).
    function ensureRunProgressTimer() {
      if (runProgressTimer) return;
      runProgressTimer = setInterval(() => {
        if (!els.resultsTable?.querySelector(".run-progress")) {
          clearInterval(runProgressTimer);
          runProgressTimer = null;
          return;
        }
        paintRunProgress();
      }, 1000);
    }

    // The statement as it was sent, not as the editor now reads: the user
    // is invited to keep editing, so the editor stops describing what's in
    // flight almost immediately — and Cancel should name what it stops.
    function runSqlPreviewHtml(sql) {
      const lines = String(sql || "").trim().split("\n");
      const shown = lines.slice(0, RUN_SQL_PREVIEW_LINES).join("\n");
      const more = lines.length - RUN_SQL_PREVIEW_LINES;
      return (
        highlightSql(shown) +
        (more > 0
          ? `\n<span class="cmt">-- … ${more} more line${more === 1 ? "" : "s"}</span>`
          : "")
      );
    }

    function renderResultsExecutingState() {
      if (!els.resultsTable || !runProgress) return;
      els.resultsTable.innerHTML = "";
      const wrap = document.createElement("div");
      wrap.className = "results-empty-state run-progress";
      const steps = RUN_STEPS.map(
        (s) => `<li class="run-step"><span class="run-step-dot" aria-hidden="true"></span>
          <span class="run-step-label">${s.label}</span><span class="run-step-time"></span></li>`,
      ).join("");
      wrap.innerHTML = `
        <div class="results-empty-title" aria-live="polite"></div>
        <ol class="run-steps">${steps}</ol>
        ${
          runProgress.sql
            ? `<div class="results-empty-card run-progress-card">
          <pre class="results-empty-sql">${runSqlPreviewHtml(runProgress.sql)}</pre>
        </div>`
            : ""
        }
        <p class="results-empty-text">Rows land in this tab the moment they're ready —
          <strong>Details</strong> and <strong>Chart</strong>
          fill in at the same time.</p>
        <p class="results-empty-foot"><button type="button" class="btn btn-cancel-query"
          data-action="cancel-query" disabled><svg width="14" height="14" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"
          aria-hidden="true"><path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0"/><path d="M18.364 5.636l-12.728 12.728"/></svg><span>Cancel query</span></button></p>
        <p class="results-empty-foot">Keep editing or run another. The ${RUNNING_PILL_ICON_REF}
          counter and ${RECENT_QUERIES_ICON_REF} both track this one.</p>`;
      wrap
        .querySelector('[data-action="cancel-query"]')
        .addEventListener("click", (e) => {
          // Read at click time: the button is drawn before the handle exists.
          if (runProgress?.handle) cancelQuery(runProgress.handle, e.currentTarget);
        });
      els.resultsTable.appendChild(wrap);
      paintRunProgress();
      ensureRunProgressTimer();
    }

    // Asks the jobs API to cancel `handle`. The worker stops the statement at its
    // next heartbeat; the status poll then sees CANCELLED and renders it.
    async function cancelQuery(handle, btn) {
      const label = btn.querySelector("span");
      btn.disabled = true;
      // Keeps paintRunProgress's 1s tick from re-enabling it mid-request.
      btn.dataset.cancelling = "1";
      label.textContent = "Cancelling…";
      try {
        await jobsApi.post(`/api/v1/jobs/${handle}/cancel`, {});
      } catch (err) {
        delete btn.dataset.cancelling;
        btn.disabled = false;
        label.textContent = "Cancel query";
        showError(`Could not cancel the query: ${err.message || err}`);
      }
    }

    function renderResultsCancelledState() {
      if (!els.resultsTable) return;
      els.resultsTable.innerHTML = "";
      const wrap = document.createElement("div");
      wrap.className = "results-empty-state";
      wrap.innerHTML = `
        <div class="results-empty-title">Query cancelled</div>
        <p class="results-empty-text">It stopped before it finished, so there are no results.</p>`;
      els.resultsTable.appendChild(wrap);
    }

    // Run is disabled — and styled clearly dull via .btn-orange:disabled —
    // whenever a submit is in flight OR the editor has nothing to run.
    // setRunDisabled keeps its original name/signature (many call sites)
    // but now only toggles the "submitting" half of that; emptiness is
    // tracked separately via the editor's own content-change event so it
    // stays correct even if the user clears the editor mid-run.
    // var, not let: this is read (via updateRunButtonAvailability, called
    // immediately once during editor setup) before this declaration's own
    // line runs in this pass through initApp()'s body — let's temporal
    // dead zone would throw there. var hoists with an initial `undefined`,
    // which is falsy and behaves identically to `false` for this flag.
    var isSubmittingQuery = false;

    function isEditorEmpty() {
      if (!editor) return true;
      const v = editor.getValue();
      return !v || !v.trim();
    }

    function updateRunButtonAvailability() {
      if (!els.runBtn) return;
      els.runBtn.disabled = isSubmittingQuery || isEditorEmpty();
    }

    function setRunDisabled(disabled) {
      isSubmittingQuery = disabled;
      updateRunButtonAvailability();
    }

    function formatValue(value) {
      if (value === null || value === undefined) return "NULL";
      if (Array.isArray(value)) return JSON.stringify(value);
      if (typeof value === "object") return JSON.stringify(value);
      return String(value);
    }

    function formatBytes(bytes, decimals = 2) {
      if (bytes === 0) return "0 Bytes";
      const k = 1024;
      const dm = decimals < 0 ? 0 : decimals;
      const sizes = ["Bytes", "KB", "MB", "GB", "TB", "PB", "EB", "ZB", "YB"];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + " " + sizes[i];
    }

    // Billed bytes, in decimal units as billing counts them (1 GB = 10^9
    // bytes). GB is the home unit: 1000 GB or more steps up to TB (the
    // ceiling — no PB, we don't run at that scale), and a figure under 0.1
    // steps down to MB, then KB, then bytes, so there is never more than one
    // 0 before the first significant digit: "18.5 KB", not "0.0000185 GB"
    // (#584). Every place that shows what a query is billed
    // for — the estimate above the editor, the status bar, Details, the run
    // stamps — uses this, so the quote before the run and the figure after it
    // read the same. formatBytes (1024-based) is for transfer sizes.
    function formatBilledBytes(bytes) {
      const units = ["bytes", "KB", "MB", "GB", "TB"];
      let value = Math.max(0, Number(bytes) || 0) / 1e9;
      let i = 3;
      if (value >= 999.5) { // would round to "1,000 GB"
        value /= 1000;
        i = 4;
      }
      while (i > 0 && value > 0 && value < 0.1) {
        value *= 1000;
        i -= 1;
      }
      if (i === 0) value = Math.round(value);
      const shown = value.toLocaleString(
        undefined,
        value >= 100 ? { maximumFractionDigits: 0 } : { maximumSignificantDigits: 3 },
      );
      return `${shown} ${units[i]}`;
    }

    function formatDuration(seconds) {
      if (seconds === 0) return "0s";
      if (seconds < 1) return (seconds * 1000).toFixed(0) + "ms";
      if (seconds < 60) return seconds.toFixed(3) + "s";
      const h = Math.floor(seconds / 3600);
      const m = Math.floor((seconds % 3600) / 60);
      const s = Math.floor(seconds % 60);
      const parts = [];
      if (h > 0) parts.push(h + "h");
      if (m > 0) parts.push(m + "m");
      if (s > 0) parts.push(s + "s");
      return parts.join(" ");
    }

    // Colorizes pretty-printed JSON by tokenizing it in a single left-to-right
    // pass (rather than the classic "highlight then punctuation-pass" regex,
    // which double-wraps punctuation that happens to sit inside a string
    // value). Reuses the app's existing keyword/string/number/operator
    // palette (--ide-kw/--ide-str/--ide-num/--ide-op) so JSON/XML read as
    // part of the same visual language as the SQL editor and results grid.
    const JSON_TOKEN_RE =
      /"(?:\\.|[^"\\])*"|\btrue\b|\bfalse\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/g;
    function highlightJsonPretty(jsonStr) {
      let out = "";
      let lastIndex = 0;
      let m;
      JSON_TOKEN_RE.lastIndex = 0;
      while ((m = JSON_TOKEN_RE.exec(jsonStr))) {
        out += escapeHtml(jsonStr.slice(lastIndex, m.index));
        const token = m[0];
        let cls;
        if (token[0] === '"') {
          const rest = jsonStr.slice(JSON_TOKEN_RE.lastIndex);
          cls = /^\s*:/.test(rest) ? "sv-json-key" : "sv-json-str";
        } else if (token === "true" || token === "false") {
          cls = "sv-json-bool";
        } else if (token === "null") {
          cls = "sv-json-null";
        } else if (token === ":") {
          cls = "sv-json-colon";
        } else if (token === ",") {
          cls = "sv-json-punct";
        } else if (/^[{}[\]]$/.test(token)) {
          cls = "sv-json-brace";
        } else {
          cls = "sv-json-num";
        }
        out += `<span class="${cls}">${escapeHtml(token)}</span>`;
        lastIndex = JSON_TOKEN_RE.lastIndex;
      }
      out += escapeHtml(jsonStr.slice(lastIndex));
      return out;
    }

    // Same output as highlightJsonPretty(JSON.stringify(value, null, 2)), but
    // built by walking the parsed value so every key and scalar knows where it
    // sits: each carries its path (data-jp, a JSON array of keys/indexes) so
    // the value viewer can turn a click into `col->'a'->>'b'`. The regex
    // tokenizer can't do this — it only ever sees a flat string.
    function renderJsonPathTree(value) {
      const span = (cls, text) => `<span class="${cls}">${escapeHtml(text)}</span>`;
      const pathAttr = (path) => ` data-jp="${escapeHtml(JSON.stringify(path))}"`;
      const walk = (v, path, depth) => {
        const pad = "  ".repeat(depth);
        const inner = pad + "  ";
        if (Array.isArray(v) || (v && typeof v === "object")) {
          const isArr = Array.isArray(v);
          const [open, close] = isArr ? ["[", "]"] : ["{", "}"];
          const keys = isArr ? v.map((_, i) => i) : Object.keys(v);
          if (!keys.length) return span("sv-json-brace", open + close);
          const items = keys.map((k) => {
            const childPath = path.concat(k);
            const child = walk(v[k], childPath, depth + 1);
            if (isArr) return inner + child;
            const isLeaf = v[k] === null || typeof v[k] !== "object";
            return (
              inner +
              `<span class="sv-json-key sv-json-pathable"${pathAttr(childPath)} data-leaf="${isLeaf ? 1 : 0}">` +
              escapeHtml(JSON.stringify(k)) +
              "</span>" +
              span("sv-json-colon", ":") +
              " " +
              child
            );
          });
          return (
            span("sv-json-brace", open) +
            "\n" +
            items.join(span("sv-json-punct", ",") + "\n") +
            "\n" +
            pad +
            span("sv-json-brace", close)
          );
        }
        const cls =
          typeof v === "string"
            ? "sv-json-str"
            : typeof v === "boolean"
              ? "sv-json-bool"
              : v === null
                ? "sv-json-null"
                : "sv-json-num";
        return (
          `<span class="${cls} sv-json-pathable"${pathAttr(path)}` +
          ` data-jv="${escapeHtml(JSON.stringify(v))}">` +
          escapeHtml(JSON.stringify(v)) +
          "</span>"
        );
      };
      return walk(value, [], 0);
    }

    // The Table view's rows: every leaf of the parsed value as { path, value },
    // objects and arrays flattened to their scalars (an empty {} or [] is a
    // leaf in its own right). Capped so a record holding a huge array can't
    // build a 100k-row table; `more` says how many leaves were left out so
    // the view can say so rather than quietly stopping.
    const JSON_TABLE_MAX_ROWS = 1000;
    function flattenJsonLeaves(root) {
      const rows = [];
      let more = 0;
      const walk = (v, path) => {
        if (v && typeof v === "object") {
          const isArr = Array.isArray(v);
          const keys = isArr ? v.map((_, i) => i) : Object.keys(v);
          if (keys.length) {
            keys.forEach((k) => walk(v[k], path.concat(k)));
            return;
          }
        }
        if (rows.length >= JSON_TABLE_MAX_ROWS) more += 1;
        else rows.push({ path, value: v });
      };
      walk(root, []);
      return { rows, more };
    }

    // `address.city`, `tags[2]`, and "(value)" for a bare scalar record.
    function jsonPathLabel(path) {
      if (!path.length) return "(value)";
      return path
        .map((seg, i) => (typeof seg === "number" ? `[${seg}]` : (i ? "." : "") + seg))
        .join("");
    }

    // Markup for the Table view. Each row carries its index in `data-r`; the
    // ⋮ buttons are inline SVG (not setIcon) because this goes in through
    // innerHTML and an async icon loader would leave the buttons blank.
    const KEBAB_SVG =
      '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 12m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M12 19m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/><path d="M12 5m-1 0a1 1 0 1 0 2 0a1 1 0 1 0 -2 0"/></svg>';
    // Field | Value | ⋮ rows: { label, tag, text, cls } — `tag` is a faint
    // suffix on the field name (a column's type), `cls` colours the value.
    function renderFieldTable(rows, more) {
      const body = rows
        .map(
          ({ label, tag, icon, text, cls }, r) =>
            `<tr data-r="${r}"><td class="sv-table-field sv-json-key">` +
            // Record rows follow the catalog's column list: a faint type icon
            // (type name on hover), then the name. JSON leaves keep the text tag.
            (icon
              ? `<span class="sv-field-name"><span class="icon sv-field-type" data-icon="${icon}" title="${escapeHtml(tag)}" aria-label="${escapeHtml(tag)}"></span><span class="sv-field-label">${escapeHtml(label)}</span></span>`
              : escapeHtml(label) + (tag ? ` <span class="sv-table-type">${escapeHtml(tag)}</span>` : "")) +
            `</td><td class="sv-table-value ${cls}"><div class="sv-clip">${escapeHtml(text)}</div></td>` +
            `<td class="sv-table-actions"><button type="button" class="icon-btn sv-table-kebab" aria-haspopup="menu" aria-expanded="false" aria-label="Field actions" title="Field actions">${KEBAB_SVG}</button></td></tr>`,
        )
        .join("");
      const note = more
        ? `<tr><td colspan="3" class="sv-table-more">${more.toLocaleString()} more fields not shown</td></tr>`
        : "";
      return (
        '<table class="sv-table"><thead><tr><th>Field</th><th>Value</th><th></th></tr></thead>' +
        `<tbody>${body}${note}</tbody></table>`
      );
    }

    // Long values are clamped to a few lines (CSS, .sv-clip) with a Show more
    // under them. Only values that actually overflow get the button, which
    // takes a measurement, so call this once the table is in the document.
    // The text is all still there — Copy value and Filter use the entry's
    // full value, never what is visible.
    function fitClips(root) {
      root.querySelectorAll(".sv-clip").forEach((el) => {
        if (el.nextElementSibling || el.scrollHeight <= el.clientHeight + 1) return;
        el.classList.add("is-clipped");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "sv-clip-toggle";
        btn.textContent = "Show more";
        el.after(btn);
      });
    }
    // Fills .icon[data-icon] placeholders written into an HTML string, at
    // the catalog's 14px. setIcon caches by name, so a long record is cheap.
    function hydrateIcons(root) {
      root.querySelectorAll(".icon[data-icon]").forEach((el) => {
        if (!el.firstChild) setIcon(el, el.dataset.icon, 14);
      });
    }
    // An icon-only button: the label is its tooltip and accessible name.
    // flashIconBtn swaps in a check for a moment after a successful copy.
    function iconButton(icon, label) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "icon-btn";
      btn.title = label;
      btn.setAttribute("aria-label", label);
      const glyph = document.createElement("span");
      glyph.className = "icon";
      glyph.dataset.icon = icon;
      glyph.setAttribute("aria-hidden", "true");
      btn.appendChild(glyph);
      setIcon(glyph, icon, 15);
      return btn;
    }
    function flashIconBtn(btn) {
      const glyph = btn.querySelector(".icon");
      if (!glyph) return;
      const icon = glyph.dataset.icon;
      const label = btn.title;
      setIcon(glyph, "check-lg", 15);
      btn.title = "Copied";
      btn.classList.add("is-done");
      clearTimeout(btn._flashTimer);
      btn._flashTimer = setTimeout(() => {
        setIcon(glyph, icon, 15);
        btn.title = label;
        btn.classList.remove("is-done");
      }, 1500);
    }
    function bindClipToggle(root) {
      root.addEventListener("click", (e) => {
        const btn = e.target.closest(".sv-clip-toggle");
        if (!btn) return;
        const open = btn.previousElementSibling.classList.toggle("is-open");
        btn.textContent = open ? "Show less" : "Show more";
      });
    }

    // A JSON leaf as the table shows it: strings quoted (so "5" and 5 differ),
    // an empty container as {} / [].
    const leafText = (v) =>
      Array.isArray(v) ? "[]" : v && typeof v === "object" ? "{}" : JSON.stringify(v);
    const leafClass = (v) =>
      typeof v === "string"
        ? "sv-json-str"
        : typeof v === "boolean"
          ? "sv-json-bool"
          : v === null
            ? "sv-json-null"
            : typeof v === "object"
              ? "sv-json-brace"
              : "sv-json-num";
    // What Copy value puts on the clipboard for a leaf: strings unquoted.
    const leafCopyText = (v) => (typeof v === "string" ? v : leafText(v));

    function renderJsonTable(leaves) {
      return renderFieldTable(
        leaves.rows.map(({ path, value }) => ({
          label: jsonPathLabel(path),
          tag: "",
          text: leafText(value),
          cls: leafClass(value),
        })),
        leaves.more,
      );
    }

    // SQL for a node in the JSON view, rooted at the column. Every hop is a
    // quoted key — array indexes too, as `->'0'`: Opteryx rejects `->0`
    // (VARIANT and INTEGER "do not work together") and subscripting a VARIANT
    // with [0], but accepts the index as a string key. The last hop is `->>`
    // (text) for a scalar and `->` (JSON) for an object/array; `swapLast`
    // flips it (⌥-click).
    function sqlIdentifier(name) {
      return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : '"' + name.replace(/"/g, '""') + '"';
    }
    function sqlStringLiteral(s) {
      return "'" + String(s).replace(/'/g, "''") + "'";
    }
    function jsonSqlPath(colName, path, isLeaf, swapLast) {
      let out = sqlIdentifier(colName);
      path.forEach((seg, i) => {
        let op = "->";
        if (i === path.length - 1) {
          op = isLeaf !== swapLast ? "->>" : "->";
        }
        out += op + sqlStringLiteral(seg);
      });
      return out;
    }
    // A predicate matching a scalar. `->>` yields text, so numbers and
    // booleans need a cast before comparing — `x->>'n' = 2` and
    // `x->>'b' IS TRUE` both error ("NVARCHAR and INTEGER do not work
    // together", "Expected a BOOLEAN value for IS TRUE").
    function jsonSqlPredicate(colName, path, value) {
      const lhs = jsonSqlPath(colName, path, true, false);
      if (value === null) return lhs + " IS NULL";
      if (value === true) return lhs + "::BOOLEAN IS TRUE";
      if (value === false) return lhs + "::BOOLEAN IS FALSE";
      if (typeof value === "number") {
        return lhs + (Number.isInteger(value) ? "::INTEGER" : "::FLOAT64") + " = " + String(value);
      }
      return lhs + " = " + sqlStringLiteral(value);
    }

    // Parses `text` as XML, returning the document only if it's actually
    // well-formed XML — never coerced/converted from something else. A
    // string that merely starts with "<" but isn't valid XML (or isn't
    // XML-shaped at all) yields null, same as a JSON.parse failure does for
    // the JSON view. Browsers don't throw on malformed XML; they hand back
    // a document containing a <parsererror> node instead, so that's what we
    // check for.
    function tryParseXmlDoc(text) {
      const trimmed = (text || "").trim();
      if (!trimmed || trimmed[0] !== "<") return null;
      let doc;
      try {
        doc = new DOMParser().parseFromString(trimmed, "application/xml");
      } catch (e) {
        return null;
      }
      if (!doc || doc.getElementsByTagName("parsererror").length > 0) return null;
      if (!doc.documentElement || doc.documentElement.nodeName === "parsererror")
        return null;
      return doc;
    }

    // Re-serializes an already-parsed XML element tree as indented,
    // colorized HTML — a pretty-printed view of the SAME document, not a
    // conversion from another format (mirrors what highlightJsonPretty does
    // for JSON: reformat, don't reinterpret).
    function highlightXmlDoc(rootEl) {
      const lines = [];
      const openTag = (el) => {
        let s = `<span class="sv-xml-punct">&lt;</span><span class="sv-xml-tag">${escapeHtml(el.tagName)}</span>`;
        Array.from(el.attributes).forEach((attr) => {
          s += ` <span class="sv-xml-attr">${escapeHtml(attr.name)}</span><span class="sv-xml-punct">=</span><span class="sv-xml-str">"${escapeHtml(attr.value)}"</span>`;
        });
        return s;
      };
      const closeTag = (el) =>
        `<span class="sv-xml-punct">&lt;/</span><span class="sv-xml-tag">${escapeHtml(el.tagName)}</span><span class="sv-xml-punct">&gt;</span>`;
      const walk = (el, depth) => {
        const pad = "  ".repeat(depth);
        const childEls = Array.from(el.children);
        const text = el.textContent ? el.textContent.trim() : "";
        if (childEls.length > 0) {
          lines.push(`${pad}${openTag(el)}<span class="sv-xml-punct">&gt;</span>`);
          childEls.forEach((c) => walk(c, depth + 1));
          lines.push(`${pad}${closeTag(el)}`);
        } else if (text) {
          lines.push(
            `${pad}${openTag(el)}<span class="sv-xml-punct">&gt;</span><span class="sv-xml-text">${escapeHtml(text)}</span>${closeTag(el)}`,
          );
        } else {
          lines.push(`${pad}${openTag(el)}<span class="sv-xml-punct"> /&gt;</span>`);
        }
      };
      walk(rootEl, 0);
      return lines.join("\n");
    }

    // Reuses the app's one modal shell (.overlay / .ai-card, see the "AI
    // response overlay" rules in studio.css) rather than a bespoke look.
    // ---- URLs in values ----------------------------------------------------
    // Result values are third-party data (an NVD `references` column is
    // literally a list of links other people wrote), so links are built as
    // DOM nodes with the text assigned through textContent, never by
    // interpolating markup, and only after the scheme has been checked:
    // `javascript:` and `data:` values must never become clickable.
    //
    // Whole-value only, by design. A cell is linkified when everything in it
    // is a URL — one link, or a comma/whitespace separated list of them —
    // so `references` and homepage columns light up while prose that merely
    // mentions a link stays plain text.
    //
    // Security identifiers count as link tokens too: a cell that is wholly
    // CVE / CWE / CAPEC / GHSA IDs (an NVD `cve_id` column, a `cwes` list)
    // links each one to its reference page. CVEs go to our own CVE fieldnote;
    // the rest go where the fieldnotes already send them. Each regex admits
    // only letters, digits and dashes, so the built URL is safe as-is.
    const URL_TOKEN_RE = /^https?:\/\/[^\s<>"']+$/i;
    const ID_LINKS = [
      { re: /^CVE-\d{4}-\d{4,}$/i, href: (t) => `https://fieldnotes.opteryx.app/public/cve?id=${t.toUpperCase()}` },
      { re: /^CWE-(\d+)$/i, href: (t, m) => `https://cwe.mitre.org/data/definitions/${m[1]}.html` },
      { re: /^CAPEC-(\d+)$/i, href: (t, m) => `https://capec.mitre.org/data/definitions/${m[1]}.html` },
      // GitHub's alphabet for advisory IDs omits look-alike characters.
      { re: /^GHSA(?:-[23456789cfghjmpqrvwx]{4}){3}$/i, href: (t) => `https://github.com/advisories/GHSA${t.slice(4).toLowerCase()}` },
    ];
    const ID_HINT_RE = /\b(?:cve|cwe|capec|ghsa)-/i;
    // NVD's stand-ins for a CWE (no information / not in the list) sit in
    // `cwes` lists beside real ones: known tokens that stay plain text, so
    // the rest of the list still links.
    const NO_LINK_RE = /^NVD-CWE-(?:noinfo|Other)$/i;

    // The href for one token, or null when it isn't a link.
    function linkTokenHref(token) {
      for (const { re, href } of ID_LINKS) {
        const m = re.exec(token);
        if (m) return href(token, m);
      }
      return safeHttpUrl(token);
    }

    function safeHttpUrl(token) {
      if (!URL_TOKEN_RE.test(token)) return null;
      try {
        const u = new URL(token);
        // Belt and braces: the regex already anchors on http(s), but the
        // parser is what actually decides what a browser will do with it.
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        return token;
      } catch (e) {
        return null;
      }
    }

    // Returns a DocumentFragment of links + separators, or null when the
    // value isn't wholly URLs (the caller then falls back to plain text).
    function linkifyWholeValue(text) {
      if (!text || text.length > 8000) return null;
      if (text.indexOf("http") === -1 && !ID_HINT_RE.test(text)) return null;
      // Keep the separators so the cell reads exactly as the data does —
      // the original commas and spacing survive round-trip to the clipboard.
      // An ARRAY arrives as its JSON text (`["CWE-79","CWE-787"]`), and the
      // inspector's Table view shows string leaves quoted (`"CWE-79"`), so
      // for list-shaped values brackets and quotes are separators too. URLs
      // can't contain either (URL_TOKEN_RE), so nothing real is lost.
      const listy = /^\s*[\["']/.test(text);
      const parts = text.split(listy ? /((?:\s*[\[\]"',]\s*|\s+)+)/ : /(\s*,\s*|\s+)/);
      let urls = 0;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (i % 2 === 1 || part === "") continue; // separator
        if (NO_LINK_RE.test(part)) continue; // a placeholder: text, but not in the way
        if (!linkTokenHref(part)) return null; // a non-link token: leave it alone
        urls++;
      }
      if (!urls) return null;

      const frag = document.createDocumentFragment();
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part) continue;
        if (i % 2 === 1 || NO_LINK_RE.test(part)) {
          frag.appendChild(document.createTextNode(part));
          continue;
        }
        const a = document.createElement("a");
        a.className = "cell-link";
        a.href = linkTokenHref(part);
        a.textContent = part;
        a.target = "_blank";
        // noopener/noreferrer: the opened page gets no handle on this one.
        // nofollow: these are values from a dataset, not endorsements.
        a.rel = "noopener noreferrer nofollow";
        frag.appendChild(a);
      }
      return frag;
    }

    // The inspector's Field/Value tables go in through innerHTML (see
    // renderFieldTable), so their values are linkified afterwards, in place.
    // Call before fitClips: links don't change a clip's height, but this
    // keeps the measurement last.
    function linkifyClips(root) {
      root.querySelectorAll(".sv-table-value .sv-clip").forEach((clip) => {
        const frag = linkifyWholeValue(clip.textContent);
        if (!frag) return;
        clip.textContent = "";
        clip.appendChild(frag);
      });
    }

    // Fill `node` with `text`, as links when the value is wholly URLs.
    function appendValueText(node, text) {
      const frag = linkifyWholeValue(text);
      if (frag) node.appendChild(frag);
      else node.textContent = text;
    }

    // ---- Filter on this value ----------------------------------------------
    // Rewrites the statement that produced the results so it only returns rows
    // matching one value (see sql-filter.js for what it writes and when it
    // refuses). Writes into the editor and stops there: like "Write query" in
    // the catalog, running it is a separate, deliberate step. One undo stop
    // each side so a single undo puts the original query back.
    // Returns true when the editor was changed.
    const filterBases = []; // earlier values of `submitted`, newest last
    function filterEditorOnPredicate(predicate, table, notify = showInfo) {
      const filterLib = window.OpteryxSqlFilter;
      if (!filterLib || !editor || !submitted) {
        notify("Run a query first, then filter on a value from its results.");
        return false;
      }
      const model = editor.getModel();
      const holdsSubmitted = (q) =>
        model.getValue().slice(q.offset, q.offset + q.text.length) === q.text;
      // The results describe the text that was run. After an undo the editor
      // holds an earlier version of it, so look back through the versions
      // this has written; if none is there the editor has moved on and there
      // is nothing safe to rewrite.
      while (!holdsSubmitted(submitted) && filterBases.length) {
        submitted = filterBases.pop();
      }
      if (!holdsSubmitted(submitted)) {
        notify("The query has changed since these results were produced. Run it again to filter them.");
        return false;
      }
      const start = submitted.offset;
      const end = start + submitted.text.length;
      const columns = table && table.tHead
        ? Array.from(table.tHead.rows[0].cells).filter(isGridDataHead).map((th) => th.textContent)
        : null;
      const result = filterLib.addFilter(submitted.text, predicate, { columns });
      if (!result.ok) {
        notify(result.reason);
        return false;
      }
      editor.pushUndoStop();
      editor.executeEdits("filter-on-value", [
        {
          range: monaco.Range.fromPositions(model.getPositionAt(start), model.getPositionAt(end)),
          text: result.sql,
          forceMoveMarkers: true,
        },
      ]);
      editor.pushUndoStop();
      // The editor now holds this text, so a second filter builds on it; the
      // version before stays on the stack for when this one is undone.
      filterBases.push(submitted);
      if (filterBases.length > 20) filterBases.shift();
      submitted = { text: result.sql, offset: start };
      editor.focus();
      // Success always goes to the page banner, which is what the reader
      // sees next.
      showInfo("Filter added to the query. Run it to apply.");
      return true;
    }

    // Filter on a whole result cell: its column, type and the value shown.
    function filterOnCell(table, th, cell) {
      const filterLib = window.OpteryxSqlFilter;
      if (!filterLib) return false;
      if (cell.dataset.json === "1") {
        showInfo("Use a field's menu in the inspector to filter on a value inside it.");
        return false;
      }
      const isNull = cell.classList.contains("null");
      const text = cell.dataset.fullValue !== undefined ? cell.dataset.fullValue : cell.title;
      const made = filterLib.cellPredicate(th.textContent, th.dataset.colType, text, isNull);
      if (!made.ok) {
        showInfo(made.reason);
        return false;
      }
      return filterEditorOnPredicate(made.predicate, table);
    }

    // The ▲ ▼ and "Row N of M" in a viewer's header. `step(delta)` is called
    // with -1 / +1; update(i, n) sets the label and disables the ends.
    function createRowStepper(step) {
      const el = document.createElement("div");
      el.className = "value-card-nav";
      const count = document.createElement("span");
      count.className = "value-card-nav-count";
      const btn = (label, d, delta) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "icon-btn value-card-nav-btn";
        b.setAttribute("aria-label", label);
        b.title = label;
        b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
        b.addEventListener("click", () => step(delta));
        return b;
      };
      const prev = btn("Previous row (↑)", "M6 15l6-6 6 6", -1);
      const next = btn("Next row (↓)", "M6 9l6 6 6-6", 1);
      el.append(count, prev, next);
      return {
        el,
        update(i, n) {
          count.textContent = `Row ${i + 1} of ${n}`;
          prev.disabled = i <= 0;
          next.disabled = i >= n - 1;
        },
      };
    }

    // The ⋮ menu for one field, shared by the value viewer's Table view and
    // the record view: Filter on this value, Copy path, Copy value.
    //   f = { colName, colType, path, value, text, isNull }
    //   path !== null: a leaf inside a JSON value (`value` is the JS value);
    //   path === null: a whole cell (`text` is the value as the grid shows it).
    //   ctx = { table, notify, close, flash }
    function fieldMenuItems(f, ctx) {
      const filterLib = window.OpteryxSqlFilter;
      const isLeaf = f.path !== null;
      // An empty {} / [] has no single value to match.
      const isScalar = !isLeaf || f.value === null || typeof f.value !== "object";
      const copy = (text) => copyTextToClipboard(text).then(ctx.flash);
      const items = [];
      if (f.colName && isScalar) {
        items.push({
          label: "Filter on this value",
          icon: "filter",
          onSelect: () => {
            let predicate;
            if (isLeaf && f.path.length) {
              predicate = jsonSqlPredicate(f.colName, f.path, f.value);
            } else {
              const made = filterLib
                ? filterLib.cellPredicate(
                    f.colName,
                    f.colType,
                    isLeaf ? String(f.value) : f.text,
                    isLeaf ? f.value === null : f.isNull,
                  )
                : { ok: false, reason: "Filtering isn't available." };
              if (!made.ok) {
                ctx.notify(made.reason);
                return;
              }
              predicate = made.predicate;
            }
            if (filterEditorOnPredicate(predicate, ctx.table, ctx.notify)) ctx.close();
          },
        });
      }
      if (f.colName) {
        items.push({
          label: "Copy path",
          icon: "route",
          onSelect: () =>
            copy(isLeaf ? jsonSqlPath(f.colName, f.path, isScalar, false) : sqlIdentifier(f.colName)),
        });
      }
      items.push({
        label: "Copy value",
        icon: "action-copy",
        onSelect: () => copy(isLeaf ? leafCopyText(f.value) : f.isNull ? "null" : f.text),
      });
      return items;
    }

    // ---- The record view: one result row, a field per column ---------------
    const isGridDataHead = (th) =>
      !th.classList.contains("row-num-head") && !th.classList.contains("row-end-head");

    // A cell as a JSON value, for "Copy row as JSON": numbers and booleans
    // come back typed, JSON columns parsed, everything else as the text shown.
    function cellJsonValue(td, th) {
      if (td.classList.contains("null")) return null;
      const raw = td.dataset.fullValue !== undefined ? td.dataset.fullValue : td.title;
      if (td.dataset.json === "1") {
        try {
          return JSON.parse(raw);
        } catch (e) {
          return raw;
        }
      }
      const type = String(th.dataset.colType || "").toUpperCase();
      if (/BOOL/.test(type)) {
        if (/^true$/i.test(raw)) return true;
        if (/^false$/i.test(raw)) return false;
        return raw;
      }
      if (/INT|FLOAT|DECIMAL/.test(type) && !/INTERVAL/.test(type)) {
        if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(raw)) {
          const n = Number(raw);
          // A 64-bit integer past 2^53 would silently change; keep it as text.
          if (Number.isSafeInteger(n) || !/^-?\d+$/.test(raw)) return n;
        }
      }
      return raw;
    }

    function rowAsJson(table, rowIndex) {
      const row = gridRow(table, rowIndex);
      const out = {};
      Array.from(table.tHead.rows[0].cells).forEach((th, i) => {
        if (isGridDataHead(th)) out[th.textContent] = cellJsonValue(row.cells[i], th);
      });
      return JSON.stringify(out, null, 2);
    }

    // The fields of one row. A JSON column is flattened to its leaves
    // (`labels.region`, `tags[0]`) so each can be copied and filtered on;
    // every other column is one field. `col` is the grid cell index it came
    // from, so the inspector can move its selection to it.
    function recordEntries(table, rowIndex) {
      const row = gridRow(table, rowIndex);
      const entries = [];
      let more = 0;
      Array.from(table.tHead.rows[0].cells).forEach((th, i) => {
        if (!isGridDataHead(th)) return;
        const td = row.cells[i];
        const colName = th.textContent;
        const colType = th.dataset.colType || "";
        const isNull = td.classList.contains("null");
        const raw = td.dataset.fullValue !== undefined ? td.dataset.fullValue : td.title;
        if (!isNull && td.dataset.json === "1") {
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch (e) {
            parsed = undefined;
          }
          if (parsed !== null && typeof parsed === "object") {
            const leaves = flattenJsonLeaves(parsed);
            more += leaves.more;
            leaves.rows.forEach(({ path, value }) => {
              const sub = path.length ? (typeof path[0] === "number" ? "" : ".") + jsonPathLabel(path) : "";
              entries.push({
                colName, colType, path, value, col: i,
                label: colName + sub,
                tag: colType,
                icon: typeIconName(colType),
                text: leafText(value),
                cls: leafClass(value),
              });
            });
            return;
          }
        }
        const type = colType.toUpperCase();
        entries.push({
          colName, colType, path: null, value: null, isNull, col: i,
          text: isNull ? "null" : raw,
          label: colName,
          tag: colType,
          icon: typeIconName(colType),
          cls: isNull
            ? "sv-json-null"
            : /BOOL/.test(type)
              ? "sv-json-bool"
              : /INT|FLOAT|DECIMAL/.test(type) && !/INTERVAL/.test(type)
                ? "sv-json-num"
                : "sv-json-str",
        });
      });
      return { entries, more };
    }

    // ---- The results inspector ---------------------------------------------
    // A panel at the right edge of the Results pane, beside the grid (which
    // narrows to make room — it never covers the cell you picked). Clicking a
    // cell opens it on that cell; it shows the value whole (Raw / JSON / Table
    // / XML) and the rest of its row as a record. Non-modal: the grid stays
    // live, and another click, the record list or the arrow keys move the
    // selection. It replaced the record and cell-value modals.
    //
    // It is mounted INSIDE #results-table, after the grid's .table-wrap, so a
    // new result (which replaces the pane's children) takes it away with the
    // table it described. Nothing has to remember to close it.
    // Design record: static/studio/inspector.preview.html.
    const INSPECTOR_WIDTH_KEY = "opteryx-inspector-width";
    const INSPECTOR_MIN_W = 280;
    let inspector = null;

    // Whether an element is part of the inspector rather than the grid: the
    // grid's delegated handlers (dblclick open, right-click menu, header
    // hover, cell click) all listen on #results-table, which holds both.
    function inInspector(el) {
      return !!(el && el.closest && el.closest(".insp"));
    }
    function inspectorIsOpen() {
      return !!(inspector && inspector.el.isConnected);
    }
    // Cell indexes of the grid's data columns (not the # or the ⋮).
    function dataCellIndexes(table) {
      return Array.from(table.tHead.rows[0].cells)
        .filter(isGridDataHead)
        .map((th) => th.cellIndex);
    }
    function firstDataCellIndex(table) {
      const cols = dataCellIndexes(table);
      return cols.length ? cols[0] : 0;
    }
    // A grid cell's value as the viewer wants it: the full text, not the
    // truncated rendering.
    function gridCellValue(td) {
      if (td.classList.contains("null")) return { value: "null", isNull: true };
      if (td.dataset.fullValue !== undefined) return { value: td.dataset.fullValue, isNull: false };
      return { value: td.title || td.textContent, isNull: false };
    }

    function readInspectorWidth() {
      try {
        const w = Number(localStorage.getItem(INSPECTOR_WIDTH_KEY));
        if (w >= INSPECTOR_MIN_W) return w;
      } catch (e) {
        // storage blocked: the default width is fine
      }
      return 380;
    }

    // The value half of the inspector: one cell, with Raw / JSON / Table /
    // XML views. JSON and XML are offered only when the value really is that
    // format. In the JSON view hovering a key or value previews its SQL on the
    // path line and clicking copies it (⌥ swaps the last -> / ->>). A view
    // picked by hand sticks while the selection moves, if the next value has it.
    function createValueView() {
      const el = document.createElement("section");
      el.className = "insp-section";

      const label = document.createElement("div");
      label.className = "insp-label";
      const nameEl = document.createElement("span");
      nameEl.className = "insp-colname";
      // Catalog convention: faint type icon, then the name; the type's name
      // is the icon's tooltip.
      const typeEl = document.createElement("span");
      typeEl.className = "icon insp-type-icon";
      const spacer = document.createElement("span");
      spacer.className = "insp-spacer";
      const viewToggle = document.createElement("div");
      viewToggle.className = "segmented-toggle insp-views";
      viewToggle.setAttribute("role", "group");
      viewToggle.setAttribute("aria-label", "Value rendering");
      const copyBtn = iconButton("action-copy", "Copy value");
      const filterBtn = iconButton("filter", "Filter on this value");
      label.append(typeEl, nameEl, spacer, viewToggle, copyBtn, filterBtn);

      const pre = document.createElement("pre");
      pre.className = "insp-value";

      const pathLine = document.createElement("div");
      pathLine.className = "value-card-path insp-path is-idle";
      const pathIcon = document.createElement("span");
      pathIcon.className = "icon";
      pathIcon.setAttribute("aria-hidden", "true");
      const pathText = document.createElement("code");
      pathText.className = "value-card-path-text";
      const pathPill = document.createElement("span");
      pathPill.className = "value-card-path-pill";
      pathPill.textContent = "Copied";
      pathPill.hidden = true;
      pathLine.append(pathIcon, pathText, pathPill);

      el.append(label, pre, pathLine);

      let colName = "";
      let colType = "";
      let fullValue = "";
      let cell = null;
      let table = null;
      let preferredView = null;
      let currentViewId = "raw";
      let tableLeaves = null;
      let parsedJson = null;
      let copiedSql = null;
      let pillTimer = null;

      const setPathLine = (text, state) => {
        pathText.textContent = text;
        pathLine.dataset.state = state;
        const iconName = state === "copied" ? "check-lg" : "route";
        if (pathIcon.dataset.icon !== iconName) {
          pathIcon.setAttribute("data-icon", iconName);
          ensureIcon(pathIcon, iconName);
        }
      };
      const restPathLine = () =>
        copiedSql ? setPathLine(copiedSql, "copied") : setPathLine(sqlIdentifier(colName || ""), "idle");
      const sqlForNode = (node, altKey) => {
        const path = JSON.parse(node.dataset.jp);
        if (node.dataset.jv !== undefined) {
          return jsonSqlPredicate(colName, path, JSON.parse(node.dataset.jv));
        }
        return jsonSqlPath(colName, path, node.dataset.leaf === "1", altKey);
      };
      const previewNode = (e) => {
        const node = e.target.closest(".sv-json-pathable");
        if (!node || !pre.classList.contains("sv-highlighted")) {
          restPathLine();
          return;
        }
        setPathLine(sqlForNode(node, e.altKey), "preview");
      };
      pre.addEventListener("mouseover", previewNode);
      pre.addEventListener("mousemove", previewNode);
      pre.addEventListener("mouseleave", restPathLine);
      pre.addEventListener("click", (e) => {
        const node = e.target.closest(".sv-json-pathable");
        if (!node || !pre.classList.contains("sv-highlighted")) return;
        // A drag-select ends in a click too; leave the selection alone.
        if (String(window.getSelection() || "")) return;
        const sql = sqlForNode(node, e.altKey);
        copyTextToClipboard(sql).then(() => {
          copiedSql = sql;
          restPathLine();
          pathPill.hidden = false;
          clearTimeout(pillTimer);
          pillTimer = setTimeout(() => {
            pathPill.hidden = true;
          }, 1500);
        });
      });

      const VIEWS = [
        { id: "raw", label: "Raw", html: null },
        { id: "json", label: "JSON", html: null, disabledTitle: "Value is not valid JSON" },
        { id: "table", label: "Table", html: null, disabledTitle: "Value is not valid JSON" },
        { id: "xml", label: "XML", html: null, disabledTitle: "Value is not valid XML" },
      ];
      const viewBtns = {};
      const activateView = (id) => {
        const view = VIEWS.find((v) => v.id === id);
        if (!view || (view.html === null && view.id !== "raw")) return;
        currentViewId = id;
        // The path line only says something in the JSON view, but keeps its
        // line in the others so switching views doesn't move the buttons.
        pathLine.classList.toggle("is-idle", view.id !== "json");
        pre.classList.toggle("sv-table-view", view.id === "table");
        if (view.id === "raw") {
          pre.classList.remove("sv-highlighted");
          pre.textContent = "";
          appendValueText(pre, fullValue);
        } else {
          pre.classList.add("sv-highlighted");
          pre.innerHTML = view.html;
          if (view.id === "table") {
            linkifyClips(pre);
            fitClips(pre);
          }
        }
        Object.values(viewBtns).forEach((b) => b.classList.remove("active"));
        viewBtns[id].classList.add("active");
      };
      VIEWS.forEach(({ id, label: text }) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "segmented-toggle-btn";
        btn.textContent = text;
        btn.addEventListener("click", () => {
          preferredView = id;
          activateView(id);
        });
        viewBtns[id] = btn;
        viewToggle.appendChild(btn);
      });

      bindClipToggle(pre);
      // Table view: a field's ⋮ offers Filter, its SQL path and its value.
      pre.addEventListener("click", (e) => {
        const kebab = e.target.closest(".sv-table-kebab");
        if (!kebab || !tableLeaves) return;
        e.stopPropagation(); // see the row ⋮ in the results grid
        const tr = kebab.closest("tr");
        const leaf = tableLeaves.rows[Number(tr.dataset.r)];
        if (!leaf) return;
        const flash = () => {
          tr.classList.add("sv-table-copied");
          setTimeout(() => tr.classList.remove("sv-table-copied"), 900);
        };
        openRowMenu(
          kebab,
          fieldMenuItems(
            { colName, colType, path: leaf.path, value: leaf.value },
            { table, notify: showInfo, close: () => {}, flash },
          ),
        );
      });

      copyBtn.addEventListener("click", () => {
        const text =
          currentViewId === "table" ? JSON.stringify(parsedJson, null, 2) : fullValue;
        copyTextToClipboard(text).then(() => flashIconBtn(copyBtn));
      });
      filterBtn.addEventListener("click", () => {
        if (!cell || !table) return;
        filterOnCell(table, table.tHead.rows[0].cells[cell.cellIndex], cell);
      });

      return {
        el,
        load(nextTable, td) {
          table = nextTable;
          cell = td;
          const th = table.tHead.rows[0].cells[td.cellIndex];
          colName = th.textContent;
          colType = th.dataset.colType || "";
          const rec = gridCellValue(td);
          fullValue = rec.value;
          nameEl.textContent = colName;
          const typeIcon = typeIconName(colType);
          if (typeEl.dataset.icon !== typeIcon) {
            typeEl.dataset.icon = typeIcon;
            typeEl.textContent = "";
            setIcon(typeEl, typeIcon, 14);
          }
          typeEl.title = colType;
          typeEl.setAttribute("aria-label", colType || "unknown type");
          // A JSON cell can't be filtered on whole; its fields can (Table
          // view's ⋮, or the record list below).
          filterBtn.hidden = td.dataset.json === "1";

          copiedSql = null;
          clearTimeout(pillTimer);
          pathPill.hidden = true;
          restPathLine();

          let prettyJsonHtml = null;
          let prettyXmlHtml = null;
          let tableHtml = null;
          tableLeaves = null;
          parsedJson = null;
          if (!rec.isNull) {
            try {
              const parsed = JSON.parse(fullValue.trim());
              // A bare number or string parses as JSON too; only objects and
              // arrays are worth a JSON view.
              if (parsed !== null && typeof parsed === "object") {
                parsedJson = parsed;
                prettyJsonHtml = colName
                  ? renderJsonPathTree(parsed)
                  : highlightJsonPretty(JSON.stringify(parsed, null, 2));
                tableLeaves = flattenJsonLeaves(parsed);
                tableHtml = renderJsonTable(tableLeaves);
              }
            } catch (e) {
              // not JSON
            }
            if (!prettyJsonHtml) {
              const xmlDoc = tryParseXmlDoc(fullValue);
              if (xmlDoc) prettyXmlHtml = highlightXmlDoc(xmlDoc.documentElement);
            }
          }
          VIEWS.find((v) => v.id === "json").html = prettyJsonHtml;
          VIEWS.find((v) => v.id === "table").html = tableHtml;
          VIEWS.find((v) => v.id === "xml").html = prettyXmlHtml;
          let offered = 0;
          VIEWS.forEach(({ id, html, disabledTitle }) => {
            if (id === "raw") return;
            viewBtns[id].disabled = !html;
            viewBtns[id].title = html ? "" : disabledTitle;
            if (html) offered += 1;
          });
          // A plain value has nothing to switch between.
          viewToggle.hidden = offered === 0;
          pre.classList.toggle("insp-value--null", rec.isNull);

          const defaultViewId = prettyJsonHtml ? "json" : prettyXmlHtml ? "xml" : "raw";
          const preferred = VIEWS.find((v) => v.id === preferredView);
          activateView(
            preferred && (preferred.id === "raw" || preferred.html) ? preferred.id : defaultViewId,
          );
          pre.scrollTop = 0;
          pre.scrollLeft = 0;
        },
      };
    }

    function closeInspector() {
      if (!inspector) return;
      const { el, table } = inspector;
      table
        .querySelectorAll(".insp-row, .insp-cell")
        .forEach((n) => n.classList.remove("insp-row", "insp-cell"));
      el.remove();
      inspector = null;
    }

    function buildInspector(table) {
      const el = document.createElement("aside");
      el.className = "insp value-card";
      el.setAttribute("aria-label", "Inspector");
      el.style.setProperty("--insp-w", readInspectorWidth() + "px");

      const resize = document.createElement("div");
      resize.className = "insp-resize";
      resize.title = "Drag to resize";

      const head = document.createElement("div");
      head.className = "insp-head";
      const stepper = createRowStepper((d) => stepInspector(d, 0));
      const spacerEl = document.createElement("span");
      spacerEl.className = "insp-spacer";
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "icon-btn insp-close";
      closeBtn.setAttribute("aria-label", "Close inspector");
      closeBtn.title = "Close (Esc)";
      closeBtn.innerHTML =
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
      closeBtn.addEventListener("click", closeInspector);
      head.append(stepper.el, spacerEl, closeBtn);

      const body = document.createElement("div");
      body.className = "insp-body";
      const valueView = createValueView();

      const recordSection = document.createElement("section");
      recordSection.className = "insp-section";
      const recordLabel = document.createElement("div");
      recordLabel.className = "insp-label";
      recordLabel.textContent = "Record";
      const recordCount = document.createElement("span");
      recordCount.className = "insp-type insp-count";
      recordLabel.append(recordCount);
      const record = document.createElement("div");
      record.className = "insp-record sv-highlighted sv-table-view";
      recordSection.append(recordLabel, record);
      body.append(valueView.el, recordSection);

      const foot = document.createElement("div");
      foot.className = "insp-foot";
      const hint = document.createElement("span");
      hint.className = "value-card-hint";
      hint.textContent = "↑↓ row · ←→ field · Esc";
      const copyRowBtn = iconButton("type-jsonb", "Copy row as JSON");
      copyRowBtn.addEventListener("click", () => {
        if (!inspector) return;
        copyTextToClipboard(rowAsJson(inspector.table, inspector.row)).then(() =>
          flashIconBtn(copyRowBtn),
        );
      });
      foot.append(hint, copyRowBtn);

      el.append(resize, head, body, foot);

      bindClipToggle(record);
      record.addEventListener("click", (e) => {
        if (!inspector) return;
        const tr = e.target.closest("tbody tr[data-r]");
        if (!tr) return;
        const entry = inspector.entries[Number(tr.dataset.r)];
        if (!entry) return;
        const kebab = e.target.closest(".sv-table-kebab");
        if (kebab) {
          e.stopPropagation(); // see the row ⋮ in the results grid
          const flash = () => {
            tr.classList.add("sv-table-copied");
            setTimeout(() => tr.classList.remove("sv-table-copied"), 900);
          };
          openRowMenu(
            kebab,
            fieldMenuItems(entry, { table: inspector.table, notify: showInfo, close: () => {}, flash }),
          );
          return;
        }
        if (e.target.closest(".sv-clip-toggle")) return;
        if (String(window.getSelection() || "")) return;
        selectInspectorCell(inspector.row, entry.col);
      });

      // Resize by the left edge; the width is remembered for this browser.
      resize.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        resize.setPointerCapture(e.pointerId);
        resize.classList.add("is-dragging");
        const startX = e.clientX;
        const startW = el.getBoundingClientRect().width;
        const pane = el.parentElement;
        const maxW = Math.max(INSPECTOR_MIN_W, (pane ? pane.clientWidth : 900) - 200);
        let width = startW;
        const onMove = (ev) => {
          width = Math.round(Math.min(maxW, Math.max(INSPECTOR_MIN_W, startW + (startX - ev.clientX))));
          el.style.setProperty("--insp-w", width + "px");
        };
        const onUp = () => {
          resize.classList.remove("is-dragging");
          resize.removeEventListener("pointermove", onMove);
          resize.removeEventListener("pointerup", onUp);
          resize.removeEventListener("pointercancel", onUp);
          try {
            localStorage.setItem(INSPECTOR_WIDTH_KEY, String(width));
          } catch (err) {
            // storage blocked: the width lasts for this panel only
          }
        };
        resize.addEventListener("pointermove", onMove);
        resize.addEventListener("pointerup", onUp);
        resize.addEventListener("pointercancel", onUp);
      });

      return {
        el, table, stepper, valueView, record, recordCount,
        row: 0, col: 0, entries: [],
      };
    }

    // Opens the inspector on one grid cell, or moves it there if it's open.
    function openInspector(table, rowIndex, cellIndex) {
      if (!table || rowIndex < 0 || !gridRowCount()) return;
      if (!inspectorIsOpen() || inspector.table !== table) {
        closeInspector();
        inspector = buildInspector(table);
        const wrap = table.closest(".table-wrap");
        (wrap || table).after(inspector.el);
      }
      selectInspectorCell(rowIndex, cellIndex);
    }

    function selectInspectorCell(rowIndex, cellIndex) {
      if (!inspectorIsOpen()) return;
      const { table } = inspector;
      const count = gridRowCount();
      const cols = dataCellIndexes(table);
      if (!count || !cols.length) return;
      const r = Math.min(count - 1, Math.max(0, rowIndex));
      const c = cols.includes(cellIndex) ? cellIndex : cols[0];
      // Scrolls the row into view first: it may be outside the drawn window.
      const tr = scrollGridToRow(r);
      if (!tr) return;
      const td = tr.cells[c];

      table
        .querySelectorAll(".insp-row, .insp-cell")
        .forEach((n) => n.classList.remove("insp-row", "insp-cell"));
      tr.classList.add("insp-row");
      td.classList.add("insp-cell");

      // The panel's header band matches the grid's sticky header row, which
      // can be taller than one line (type icons, wrapped names).
      // The grid collapses borders, so its header's bottom border straddles
      // the line — half inside the thead's box, half below it. The panel's
      // border sits wholly inside its box, so add that lower half or the two
      // lines miss by half a pixel (one device pixel on a retina screen).
      if (table.tHead) {
        const th = table.tHead.rows[0] && table.tHead.rows[0].cells[0];
        const half =
          th && getComputedStyle(table).borderCollapse === "collapse"
            ? (parseFloat(getComputedStyle(th).borderBottomWidth) || 0) / 2
            : 0;
        inspector.el.style.setProperty(
          "--grid-head-h",
          table.tHead.getBoundingClientRect().height + half + "px",
        );
      }

      const rowChanged = r !== inspector.row || !inspector.entries.length;
      inspector.row = r;
      inspector.col = c;
      inspector.stepper.update(r, count);
      inspector.valueView.load(table, td);

      if (rowChanged) {
        const current = recordEntries(table, r);
        inspector.entries = current.entries;
        inspector.record.innerHTML = renderFieldTable(current.entries, current.more);
        hydrateIcons(inspector.record);
        linkifyClips(inspector.record);
        fitClips(inspector.record);
        const n = cols.length;
        inspector.recordCount.textContent = `${n.toLocaleString()} field${n === 1 ? "" : "s"}`;
      }
      inspector.record.querySelectorAll("tbody tr[data-r]").forEach((row) => {
        const entry = inspector.entries[Number(row.dataset.r)];
        row.classList.toggle("is-selected", !!entry && entry.col === c);
      });
      const selectedField = inspector.record.querySelector("tr.is-selected");
      if (selectedField) selectedField.scrollIntoView({ block: "nearest" });

      // The grid has just narrowed (first open) or the selection moved: keep
      // the chosen cell on screen. After layout, so the new width counts.
      requestAnimationFrame(() => {
        if (td.isConnected) td.scrollIntoView({ block: "nearest", inline: "nearest" });
      });
    }

    function stepInspector(dRow, dCol) {
      if (!inspectorIsOpen()) return;
      const cols = dataCellIndexes(inspector.table);
      const at = Math.max(0, cols.indexOf(inspector.col));
      const nextCol = cols[Math.min(cols.length - 1, Math.max(0, at + dCol))];
      selectInspectorCell(inspector.row + dRow, nextCol);
    }

    // Keys move the selection while the inspector is open — but never while
    // typing (the SQL editor, a search box) or inside a menu or dialog.
    // ⌘C / Ctrl+C copies the selected cell's value — unless text is selected,
    // which the browser copies as usual.
    document.addEventListener("keydown", (e) => {
      if (!inspectorIsOpen() || e.altKey) return;
      const t = e.target;
      if (
        t &&
        t.closest &&
        t.closest("input, textarea, select, [contenteditable=''], [contenteditable='true'], .monaco-editor, .menu, .overlay, [role='dialog']")
      )
        return;
      if (e.ctrlKey || e.metaKey) {
        if (e.shiftKey || e.key.toLowerCase() !== "c") return;
        const selection = window.getSelection && window.getSelection();
        if (selection && !selection.isCollapsed) return;
        const row = gridRow(inspector.table, inspector.row);
        const td = row && row.cells[inspector.col];
        if (!td) return;
        e.preventDefault();
        copyGridCell(td);
        return;
      }
      if (e.key === "Escape") {
        closeInspector();
        return;
      }
      const delta = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[e.key];
      if (!delta) return;
      e.preventDefault();
      stepInspector(delta[0], delta[1]);
    });

    // ---- Find in results ---------------------------------------------------
    // ⌘F in the results pane, or the magnifier in the tab strip. Searches the
    // rows already in the browser — never the server — highlights the matched
    // text, and steps cell by cell with ↵ / ⇧↵. When the inspector is open it
    // follows the current match. Matched text is painted with the CSS Custom
    // Highlight API, so the grid's DOM is never rewritten: no <mark>s to undo,
    // links and temporal spans untouched, cheap to clear. Browsers without it
    // still get the cell tint and the current-cell outline.
    // A new result resets it (resetResultsFind, from renderResults).
    // Design record: static/studio/results-find.preview.html.
    const findEls = {
      open: document.getElementById("results-find-open"),
      bar: document.getElementById("results-find"),
      input: document.getElementById("results-find-input"),
      count: document.getElementById("results-find-count"),
      prev: document.getElementById("results-find-prev"),
      next: document.getElementById("results-find-next"),
      matchCase: document.getElementById("results-find-case"),
      whole: document.getElementById("results-find-whole"),
      close: document.getElementById("results-find-close"),
      scope: document.getElementById("results-find-scope"),
    };
    const findState = {
      table: null, // the grid the index below was built from
      cells: null, // [{ r, c, text }] — one per non-null data cell, in row order
      hits: [], // cells with matches, each with its [start, end] spans, in row order
      cur: -1,
      matchCase: false,
      whole: false,
      timer: null,
    };
    const FIND_DEBOUNCE_MS = 120;
    const canHighlight =
      typeof CSS !== "undefined" && !!CSS.highlights && typeof Highlight === "function";
    let lastResultRowCount = 0;
    let lastResultTotalRows = 0;

    const findGrid = () =>
      els.resultsTable
        ? els.resultsTable.querySelector(":scope > .table-wrap > table.data-table")
        : null;

    // Built on the first search of a result, from every row loaded - not
    // just the rows drawn (see Virtual rows). Each cell's text is the text its
    // drawn cell has: textContent is the whole value even when the cell shows
    // an ellipsis (the clip is CSS), and reads temporal values with T as a
    // space and the column's padded fraction, as they're shown.
    function findIndex(table) {
      if (findState.table === table && findState.cells) return findState.cells;
      const cells = [];
      const v = gridView && gridView.table === table ? gridView : null;
      if (v) {
        for (let r = 0; r < v.count; r += 1) {
          v.columns.forEach((col, i) => {
            const val = col.values[r];
            if (val === null || val === undefined) return;
            const text = buildResultCell(col, val, v.fractionDigitsByCol[i]).textContent;
            cells.push({ r, c: i + 1, text }); // +1: the row-number cell
          });
        }
      }
      findState.table = table;
      findState.cells = cells;
      return cells;
    }

    function findSpans(text, term) {
      if (!term) return [];
      const hay = findState.matchCase ? text : text.toLowerCase();
      const needle = findState.matchCase ? term : term.toLowerCase();
      if (findState.whole) return hay.trim() === needle.trim() ? [[0, text.length]] : [];
      const spans = [];
      let i = 0;
      let j;
      while ((j = hay.indexOf(needle, i)) !== -1) {
        spans.push([j, j + needle.length]);
        i = j + needle.length;
      }
      return spans;
    }

    // Character offsets in root's text -> DOM Ranges, across however many
    // text nodes the cell is split into (links, temporal separators).
    function findRanges(root, spans) {
      if (!spans.length) return [];
      const nodes = [];
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let pos = 0;
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        nodes.push({ n, start: pos });
        pos += n.data.length;
      }
      const at = (off) => {
        for (let k = nodes.length - 1; k >= 0; k -= 1) {
          if (nodes[k].start <= off) {
            return [nodes[k].n, Math.min(off - nodes[k].start, nodes[k].n.data.length)];
          }
        }
        return null;
      };
      const ranges = [];
      spans.forEach(([s, e]) => {
        const a = at(s);
        const b = at(e);
        if (!a || !b) return;
        const range = document.createRange();
        range.setStart(a[0], a[1]);
        range.setEnd(b[0], b[1]);
        ranges.push(range);
      });
      return ranges;
    }

    function clearFindPaint() {
      const table = findState.table;
      if (table && table.isConnected) {
        table
          .querySelectorAll("td.find-hit, td.find-current")
          .forEach((td) => td.classList.remove("find-hit", "find-current"));
      }
      if (canHighlight) {
        CSS.highlights.delete("results-find");
        CSS.highlights.delete("results-find-current");
      }
    }

    // The drawn cell of a match, or null when its row is outside the window.
    function findHitCell(hit) {
      const tr = hit ? gridRowEl(hit.r) : null;
      return tr ? tr.cells[hit.c] || null : null;
    }

    // Paint the matches in the rows now drawn: the tint, the matched text,
    // and the current match (which the inspector shows whole, so it is
    // marked there too). Called on every search and step, and whenever the
    // window moves - matches outside it have no cells to paint.
    function paintFindWindow() {
      const table = findState.table;
      if (!table || !table.isConnected || !gridView || gridView.table !== table) return;
      clearFindPaint();
      const hits = findState.hits;
      if (!hits.length || !findEls.input.value) return;
      // Hits are in row order: start at the first one in the window.
      let lo = 0;
      let hi = hits.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (hits[mid].r < gridView.start) lo = mid + 1;
        else hi = mid;
      }
      const all = canHighlight ? new Highlight() : null;
      for (let k = lo; k < hits.length && hits[k].r < gridView.end; k += 1) {
        const td = findHitCell(hits[k]);
        if (!td) continue;
        td.classList.add("find-hit");
        if (all) findRanges(td, hits[k].spans).forEach((rg) => all.add(rg));
      }
      if (all) CSS.highlights.set("results-find", all);
      const hit = hits[findState.cur];
      const td = findHitCell(hit);
      if (!td) return;
      td.classList.add("find-current");
      if (canHighlight) {
        const ranges = findRanges(td, hit.spans);
        if (inspectorIsOpen() && inspector.table === table) {
          const pre = inspector.el.querySelector(".insp-value");
          if (pre) ranges.push(...findRanges(pre, findSpans(pre.textContent, findEls.input.value)));
        }
        CSS.highlights.set("results-find-current", new Highlight(...ranges));
      }
    }

    function updateFindCount() {
      const term = findEls.input.value;
      const n = findState.hits.length;
      findEls.count.textContent = !term
        ? ""
        : n
          ? `${(findState.cur + 1).toLocaleString()} of ${n.toLocaleString()}`
          : "No matches";
      findEls.count.classList.toggle("is-none", !!term && !n);
      const cutShort = lastResultTotalRows > lastResultRowCount;
      findEls.count.title = term
        ? `${n.toLocaleString()} matching cell${n === 1 ? "" : "s"}` +
          (cutShort ? ` in the ${lastResultRowCount.toLocaleString()} rows shown` : "")
        : "";
      findEls.prev.disabled = findEls.next.disabled = n < 2;
      // Not every row is loaded yet: say exactly what was searched.
      const showScope = !!term && cutShort && !findEls.bar.hidden;
      findEls.scope.hidden = !showScope;
      if (showScope) {
        findEls.scope.textContent =
          `Searched the ${lastResultRowCount.toLocaleString()} rows shown of ` +
          `${lastResultTotalRows.toLocaleString()} — scroll down to load more.`;
      }
    }

    function showFindCurrent() {
      const table = findState.table;
      updateFindCount();
      const hit = findState.hits[findState.cur];
      if (hit && table && table.isConnected) {
        // Bring the match's row on screen (it may not be drawn), and the
        // inspector with it when it's open; both repaint the window.
        if (inspectorIsOpen() && inspector.table === table) selectInspectorCell(hit.r, hit.c);
        else scrollGridToRow(hit.r);
      }
      paintFindWindow();
      const td = findHitCell(hit);
      if (td) td.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    function runFind() {
      clearTimeout(findState.timer);
      findState.timer = null;
      clearFindPaint();
      findState.hits = [];
      findState.cur = -1;
      const term = findEls.input.value;
      const table = findGrid();
      if (table && term) {
        findIndex(table).forEach((cell) => {
          const spans = findSpans(cell.text, term);
          if (spans.length) findState.hits.push({ ...cell, spans });
        });
        // Start from the inspected row when there is one, so typing doesn't
        // throw the panel back to the top of the result.
        const fromRow = inspectorIsOpen() && inspector.table === table ? inspector.row : 0;
        const first = findState.hits.findIndex((h) => h.r >= fromRow);
        findState.cur = findState.hits.length ? Math.max(0, first) : -1;
      }
      showFindCurrent();
    }

    function stepFind(d) {
      if (findState.timer) runFind(); // ↵ before the debounce fired: search first
      const n = findState.hits.length;
      if (!n) return;
      findState.cur = (findState.cur + d + n) % n;
      showFindCurrent();
    }

    function openFind() {
      if (!findEls.bar || !findGrid()) return;
      findEls.open.hidden = true;
      findEls.bar.hidden = false;
      findEls.input.focus();
      findEls.input.select();
      if (findEls.input.value) runFind();
    }

    // Keeps the term, as the editor's find does; ⌘F brings it back selected.
    function closeFind(focusOpen = true) {
      if (!findEls.bar) return;
      clearTimeout(findState.timer);
      findState.timer = null;
      clearFindPaint();
      findState.hits = [];
      findState.cur = -1;
      findEls.bar.hidden = true;
      findEls.open.hidden = false;
      findEls.scope.hidden = true;
      findEls.count.textContent = "";
      if (focusOpen) findEls.open.focus();
    }

    // A new result: the old index and highlights describe rows that are gone.
    function resetResultsFind(rowCount, totalRows) {
      lastResultRowCount = rowCount || 0;
      lastResultTotalRows = totalRows || 0;
      closeFind(false);
      findState.table = null;
      findState.cells = null;
    }

    if (findEls.bar) {
      findEls.open.addEventListener("click", openFind);
      findEls.close.addEventListener("click", () => closeFind());
      findEls.prev.addEventListener("click", () => stepFind(-1));
      findEls.next.addEventListener("click", () => stepFind(1));
      findEls.input.addEventListener("input", () => {
        clearTimeout(findState.timer);
        findState.timer = setTimeout(runFind, FIND_DEBOUNCE_MS);
      });
      const toggles = [
        [findEls.matchCase, "matchCase", "KeyC"],
        [findEls.whole, "whole", "KeyW"],
      ];
      toggles.forEach(([btn, key]) => {
        btn.addEventListener("click", () => {
          findState[key] = !findState[key];
          btn.setAttribute("aria-pressed", String(findState[key]));
          runFind();
          findEls.input.focus();
        });
      });
      findEls.input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          stepFind(e.shiftKey ? -1 : 1);
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation(); // Esc closes find, not the inspector behind it
          closeFind();
        } else if (e.altKey && !e.metaKey && !e.ctrlKey) {
          const t = toggles.find(([, , code]) => code === e.code);
          if (t) {
            e.preventDefault(); // ⌥C would otherwise type ç
            t[0].click();
          }
        }
      });

      // ⌘F belongs to the editor when the editor has focus (Monaco's own
      // find) and to the browser everywhere else — except the results pane,
      // where it opens this. A click in the grid leaves focus on <body>, so
      // where the last click landed decides.
      let lastPointerInResults = false;
      document.addEventListener(
        "pointerdown",
        (e) => {
          lastPointerInResults = !!(e.target && e.target.closest && e.target.closest(".results"));
        },
        true,
      );
      document.addEventListener("keydown", (e) => {
        if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
        if ((e.key || "").toLowerCase() !== "f") return;
        const t = e.target;
        if (t && t.closest && t.closest(".monaco-editor")) return;
        const inResults =
          (t && t.closest && t.closest(".results")) ||
          ((!t || t === document.body) && lastPointerInResults);
        if (!inResults) return;
        if (!findGrid() || (els.panelResults && els.panelResults.classList.contains("hidden"))) return;
        e.preventDefault();
        openFind();
      });
    }

    // Temporal result cells (DATE, TIME, TIMESTAMP). Decided by the column's
    // type, with a shape test only as a fallback for results that arrive
    // without one. INTERVAL contains neither word, so it never lands here.
    const TEMPORAL_SHAPE =
      /^(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?|\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
    function isTemporalCell(colType, val) {
      if (typeof val !== "string") return false;
      if (/TIMESTAMP|DATE|TIME/.test(colType)) return true;
      // A typed string column is text, however its values look.
      if (colType) return false;
      return /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/.test(val);
    }

    // Writes a temporal value with only the - : . separators and the
    // date/time gap faint; digits, fraction zeros and the zone suffix stay at
    // full strength. That faint punctuation is the temporal signature in the grid —
    // no bold, underline or italic (italic is booleans, nulls and intervals).
    // Text nodes only, so textContent still equals the value (with T -> space).
    // Digits after the "." in a temporal value, or 0 when it has none. The
    // serialiser drops the fraction entirely on whole seconds
    // ("13:17:45+00:00" beside "13:17:18.703000+00:00"), so renderResults
    // takes the widest per column and pads every cell out to it.
    function temporalFractionDigits(text) {
      const m = /\d{2}:\d{2}(?::\d{2})?\.(\d+)/.exec(text);
      return m ? m[1].length : 0;
    }

    function appendTemporalText(node, text, fractionDigits = 0) {
      const value = text.replace("T", " ");
      if (!TEMPORAL_SHAPE.test(value)) {
        node.textContent = value;
        return;
      }
      const m = value.match(/^(.*?)(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/);
      const body = m[1];
      let frac = m[2] || "";
      // Pad to the column's widest fraction (full strength, like the real
      // digits) so every row is the same width and reads straight down.
      // Date-only values have no time to carry a fraction.
      if (fractionDigits > 0 && body.includes(":")) {
        frac = (frac || ".").padEnd(fractionDigits + 1, "0");
      }
      const zone = m[3] || "";
      const faint = (s) => {
        const span = document.createElement("span");
        span.className = "tsep";
        span.textContent = s;
        node.appendChild(span);
      };
      for (const part of body.split(/([-: ])/)) {
        if (!part) continue;
        if (/^[-: ]$/.test(part)) faint(part);
        else node.appendChild(document.createTextNode(part));
      }
      if (frac) {
        faint(".");
        node.appendChild(document.createTextNode(frac.slice(1)));
      }
      // Zone: its sign and colon are separators too ("+00:00" -> faint "+",
      // "00", faint ":", "00"); a bare "Z" is a letter, kept full strength.
      for (const part of zone.split(/([+:-])/)) {
        if (!part) continue;
        if (/^[+:-]$/.test(part)) faint(part);
        else node.appendChild(document.createTextNode(part));
      }
    }

    // Cheap shape test (no parse) for text that is probably a JSON object or
    // array: used per cell at render time, so it must stay O(1)-ish. A false
    // positive only means a cell is offered JSON views it can't fill.
    function looksLikeJsonText(s) {
      const t = s.trim();
      return (
        t.length >= 2 &&
        ((t[0] === "{" && t[t.length - 1] === "}") || (t[0] === "[" && t[t.length - 1] === "]"))
      );
    }

    // Sensor keys are the bare node id (no "NODE_" prefix); look up the
    // sensor_data entry for a plan node id, or null if there isn't one.
    function getPlanNodeSensor(nodeId) {
      const sensorData =
        lastExecutionPayload && lastExecutionPayload.sensor_data;
      if (!sensorData) return null;
      return sensorData[String(nodeId)] || null;
    }

    // Curated per-node detail fields. A raw sensor_data entry carries dozens
    // of internal counters (io_ring_*, parquet_latmat_*, teardown timings in
    // nanoseconds, ...) that mean nothing to a user — dumping them all was
    // noise. We instead show a short, ordered whitelist of fields that
    // actually explain what a node did, with friendly labels and units.
    // Fields absent from a given node are skipped, so a scan shows its scan
    // stats while an aggregate/join shows only the universal volume+cost
    // rows. Read (TABLE SCAN) nodes are the one operator on every query, so
    // they get the richest treatment. Zeros are kept — "0 row groups pruned"
    // and "100% selectivity" are themselves the insight.
    const _num = (v) => Number(v).toLocaleString();
    const _ms = (v) => formatNs(v); // ns -> "N.NNms"
    const _msFromMs = (v) => (Number(v) || 0).toFixed(2) + "ms";

    // A relation the user didn't alias still gets one — the planner mints
    // "$view-y9rq" so the binder has a stable name to qualify that relation's
    // columns with (opteryx-core's relation_resolver.rename_relations, prefix
    // "$view-"). That's a compiler detail: shown as-is it reads as an alias
    // the user wrote, and "observations AS $view-y9rq" invites the question
    // of what $view-y9rq is. The logical-plan renderer already suppresses
    // these (logical_planner_renderers._render_bare_reader); the operator
    // telemetry doesn't, so the same names are stripped here. Keyed on the
    // leading "$" — every generated name the engine mints carries it, and no
    // alias a user can write does.
    const _isInternalAlias = (v) => /^\$/.test(String(v == null ? "" : v).trim());

    // "ichnos.landing.observations AS $view-y9rq" -> "ichnos.landing.observations".
    // A user-written alias is left alone, so "orders AS o" still reads as it
    // was typed.
    const _stripInternalAlias = (v) =>
      String(v == null ? "" : v)
        .replace(/\s+AS\s+\$[^\s,)]+/gi, "")
        .trim();

    // Row/byte volume (records_in/out, bytes_in/out) is deliberately absent
    // here — the card's own flow line (qtree-flow) already shows both
    // directions' rows and bytes, so repeating them in the expanded panel
    // would just be the same numbers twice.
    const PLAN_DETAIL_FIELDS = [
      // identity / configuration
      { key: "dataset", label: "Dataset", fmt: _stripInternalAlias },
      { key: "config", label: "Config", fmt: _stripInternalAlias },
      { key: "columns", label: "Columns", fmt: _num },
      { key: "limit", label: "Limit", fmt: _num },
      // cost — CPU vs wall makes IO-bound scans obvious (low CPU, high time)
      { key: "cpu_time_ms", label: "CPU time", fmt: _msFromMs },
      { key: "self_time", label: "Time", fmt: _ms },
    ];

    // Build the inline detail rows (sensor data) for one plan node — used
    // by the PEV-style click-to-expand row, not a separate side panel.
    function buildPlanNodeDetailsEl(nodeId) {
      const wrap = document.createElement("div");
      wrap.className = "qtree-details";

      const sensor = getPlanNodeSensor(nodeId);

      if (!sensor || typeof sensor !== "object" || Array.isArray(sensor)) {
        const none = document.createElement("div");
        none.className = "qtree-details-empty";
        none.textContent = "No additional details available.";
        wrap.appendChild(none);
        return wrap;
      }

      const addRow = (label, text) => {
        const row = document.createElement("div");
        row.className = "qtree-details-row";
        const n = document.createElement("div");
        n.className = "qtree-details-key";
        n.textContent = label;
        const val = document.createElement("div");
        val.className = "qtree-details-val";
        val.textContent = text;
        row.appendChild(n);
        row.appendChild(val);
        wrap.appendChild(row);
      };

      const shownKeys = new Set();

      // PROJECT's column list goes at the top as chips, not as a "Config"
      // row further down — see buildProjectColumnsEl.
      let columnsShown = false;
      if (isProjectOperator(sensor) && sensor.config) {
        const columnsEl = buildProjectColumnsEl(sensor);
        if (columnsEl) {
          wrap.appendChild(columnsEl);
          shownKeys.add("config");
          columnsShown = true;
        }
      }

      // A scan's panel answers the three questions that decide how much work
      // it did: what it filtered on, whether it stopped early, and how much
      // of the table's width it actually read. Filter and Limit are stated
      // even when absent — "none" is the answer to "was anything pushed
      // down?", and a missing row would leave that ambiguous. Everything else
      // it reports (row-group pruning, blob counts, timings) is not shown at
      // all: it is engine bookkeeping.
      if (isScanOperator(sensor)) {
        // The predicate speaks for itself, so it gets the panel's first
        // block with no "Filter" label above it. Only its absence needs
        // saying — "was anything pushed down?" is a real question for a
        // scan, and a missing block would leave it unanswered.
        // A remote scan's statement first: it is the whole of what was pushed,
        // and the rows below it (Filter, Limit) are then read against it —
        // anything present there and absent from the SQL did not go down.
        const remoteSqlEl = buildRemoteSqlEl(sensor);
        if (remoteSqlEl) wrap.appendChild(remoteSqlEl);

        // The rows below restate, for a LOCAL scan, what the statement above
        // already says outright for a remote one: its WHERE is the filter, its
        // LIMIT is the limit, its select list is the columns read. Printing
        // both would say everything twice and invite the reader to look for a
        // difference between two renderings of one fact.
        if (!remoteSqlEl) {
          const filters = planNodeFilters(sensor);
          if (filters.length) wrap.appendChild(buildPredicateBlockEl(filters));
          else addRow("Filter", "none");

          // A join's build keys tested per row inside the scan: run-time, so it is
          // not in Filter above, but it is why rows out can be far below rows in.
          const keyIn = sensor.key_filter_rows_in;
          if (keyIn !== null && keyIn !== undefined) {
            addRow("Join key filter", `${_num(keyIn)} → ${_num(sensor.key_filter_rows_out)} rows`);
          }

          const limit = sensor.limit;
          addRow(
            "Limit",
            limit === null || limit === undefined
              ? "none"
              : `${Number(limit).toLocaleString()} row${Number(limit) === 1 ? "" : "s"}`,
          );

          const read = sensor.columns_read;
          const total = sensor.columns_total;
          if (read !== null && read !== undefined) {
            addRow(
              "Columns read",
              total !== null && total !== undefined
                ? `${_num(read)} of ${_num(total)}`
                : _num(read),
            );
          }
        }
        shownKeys.add("filters");
        shownKeys.add("limit");
        shownKeys.add("columns_read");
        shownKeys.add("columns_total");
        shownKeys.add("key_filter_rows_in");
        shownKeys.add("key_filter_rows_out");
        // Nothing below Columns read: blob counts, row-group pruning and the
        // CPU/wall split are engine bookkeeping, not what a reader came to a
        // scan's panel to find out.
      } else if (
        isAggregateOperator(sensor) &&
        (planNodeList(sensor, "groups").length ||
          planNodeList(sensor, "aggregates").length)
      ) {
        // Groups first: the keys decide the shape of the output, and the
        // functions are computed within them. Nothing else is curated —
        // `config` is these same two lists run together, and Time/CPU time
        // are the duration already in the card header.
        const groupsEl = buildNamedListEl("Groups", planNodeList(sensor, "groups"));
        if (groupsEl) wrap.appendChild(groupsEl);
        const aggsEl = buildNamedListEl(
          "Aggregates",
          planNodeList(sensor, "aggregates"),
        );
        if (aggsEl) wrap.appendChild(aggsEl);
        shownKeys.add("groups");
        shownKeys.add("aggregates");
        shownKeys.add("config");
      } else if (isSortOperator(sensor)) {
        // The keys ARE the sort, so they lead the panel the way a predicate
        // leads a scan's. A top-N (SORT & LIMIT) adds the two numbers that
        // make it one: its limit and offset. Time and CPU time are the
        // duration already in the card header.
        const keysEl = buildSortKeysEl(planNodeList(sensor, "sort_keys"));
        if (keysEl) wrap.appendChild(keysEl);
        shownKeys.add("sort_keys");
        shownKeys.add("config");

        if (sensor.limit !== null && sensor.limit !== undefined) {
          addRow("Limit", _num(sensor.limit));
          shownKeys.add("limit");
          addRow("Offset", _num(sensor.offset || 0));
          shownKeys.add("offset");
        }
      } else if (isJoinOperator(sensor)) {
        // A join's ON is a conjunction like any WHERE, so it gets the same
        // stacked block. Then the two questions a join actually raises: which
        // side was hashed, and how big each side was. `config` says neither —
        // on an inner join it is the strategy name ("draken+carchar").
        const on = planNodeList(sensor, "join_on");
        if (on.length) wrap.appendChild(buildPredicateBlockEl(on));
        shownKeys.add("join_on");
        shownKeys.add("config");

        planJoinLegRows(nodeId, sensor).forEach(({ label, rows, relation }) =>
          addRow(label, relation ? `${rows} (${relation})` : rows),
        );

        if (sensor.columns !== null && sensor.columns !== undefined) {
          addRow("Columns", _num(sensor.columns));
          shownKeys.add("columns");
        }
      } else if (isFilterOperator(sensor) && planNodeFilters(sensor).length) {
        // Same treatment as a scan: the predicate leads the panel, unlabelled
        // and one term per line. `config` is that same expression as a single
        // joined string, so it's suppressed rather than repeated underneath.
        wrap.appendChild(buildPredicateBlockEl(planNodeFilters(sensor)));
        shownKeys.add("filters");
        shownKeys.add("config");

        PLAN_DETAIL_FIELDS.forEach(({ key, label, fmt }) => {
          if (shownKeys.has(key)) return;
          const v = sensor[key];
          if (v === null || v === undefined || v === "") return;
          addRow(label, fmt(v));
          shownKeys.add(key);
        });
      } else {
        // The column list is the whole of a PROJECT's panel. Its curated rows
        // would be the column count (already the "Columns (N)" heading right
        // above, and the card's subtitle) plus Time and CPU time, which are
        // both the duration in the card header. So the panel returns here —
        // no curated rows.
        if (columnsShown) return wrap;

        PLAN_DETAIL_FIELDS.forEach(({ key, label, fmt }) => {
          if (shownKeys.has(key)) return;
          const v = sensor[key];
          if (v === null || v === undefined || v === "") return;
          addRow(label, fmt(v));
          shownKeys.add(key);
        });
      }

      // Node types we haven't curated can leave the panel with nothing in it
      // — the raw sensor keys behind them are engine internals, not something
      // to fall back on showing.
      if (!wrap.firstChild) {
        const none = document.createElement("div");
        none.className = "qtree-details-empty";
        none.textContent = "No additional details available.";
        wrap.appendChild(none);
      }

      return wrap;
    }

    // ---- Execution plan: operator-tree renderer (DuckDB profiler style) ---
    // Built directly from the structured telemetry — payload.sensor_data
    // (per-node stats, keyed by plan node id: opteryx-core's
    // mermaid.collect_plan_telemetry()) and payload.edges (the plan DAG:
    // {from, to, leg}, from = producer, to = consumer). No mermaid string
    // is parsed or rendered anywhere in this pipeline — sensor_data/edges
    // are the definitive per-node/edge record; a rendered diagram was only
    // ever one particular serialization of it.

    // Fallback only — sensor_data.operator (opteryx-core's exact,
    // architect-specified per-class label, e.g. "TABLE SCAN", "INNER JOIN",
    // "OUTER JOIN (LEFT OUTER)") is preferred. This coarse category-bucket mapping
    // only kicks in for telemetry from before that field existed.
    const REL_TYPE_LABELS = {
      ReadRel: "SCAN",
      JoinRel: "JOIN",
      FilterRel: "FILTER",
      ProjectRel: "PROJECT",
      AggregateRel: "AGGREGATE",
      LimitRel: "LIMIT",
      SortRel: "SORT",
      SetRel: "SET OPERATION",
      UnionRel: "UNION",
      DDLRel: "DDL",
    };

    function isProjectOperator(sensor) {
      if (!sensor) return false;
      const op = sensor.operator || REL_TYPE_LABELS[sensor.type];
      return op === "PROJECT";
    }

    function isLimitOperator(sensor) {
      if (!sensor) return false;
      if (sensor.type === "LimitRel") return true;
      return (sensor.operator || REL_TYPE_LABELS[sensor.type]) === "LIMIT";
    }

    // Covers the engine's per-class labels (AGGREGATE, UNGROUPED AGGREGATE)
    // and the coarse "AGGREGATE" category fallback — but not DISTINCT, which
    // shares the AggregateRel category while having neither functions nor
    // keys.
    function isAggregateOperator(sensor) {
      if (!sensor) return false;
      const op = sensor.operator || REL_TYPE_LABELS[sensor.type] || "";
      return /AGGREGATE$/.test(String(op));
    }

    // A list-valued sensor field (aggregates, groups), normalised to strings.
    function planNodeList(sensor, key) {
      const value = sensor && sensor[key];
      if (!Array.isArray(value)) return [];
      return value.filter(Boolean).map((v) => String(v).trim()).filter(Boolean);
    }

    // Every join, whatever its kind: the engine's per-class labels are
    // "INNER JOIN", "OUTER JOIN (LEFT OUTER)", "CROSS JOIN", "ASOF JOIN" and
    // so on, and JoinRel is the category they share.
    function isJoinOperator(sensor) {
      if (!sensor) return false;
      if (sensor.type === "JoinRel") return true;
      const op = sensor.operator || REL_TYPE_LABELS[sensor.type] || "";
      return /(^|\s)JOIN(\s|$)/.test(String(op));
    }

    function isWindowOperator(sensor) {
      if (!sensor) return false;
      if (sensor.type === "WindowRel") return true;
      return (sensor.operator || REL_TYPE_LABELS[sensor.type]) === "WINDOW";
    }

    // SORT, the top-N "SORT & LIMIT" (the engine's HeapSortNode), and the
    // SortRel category they share.
    function isSortOperator(sensor) {
      if (!sensor) return false;
      if (sensor.type === "SortRel") return true;
      const op = String(sensor.operator || REL_TYPE_LABELS[sensor.type] || "");
      return /(^|\s)SORT($|\s)/.test(op);
    }

    function isFilterOperator(sensor) {
      if (!sensor) return false;
      if (sensor.type === "FilterRel") return true;
      return (sensor.operator || REL_TYPE_LABELS[sensor.type]) === "FILTER";
    }

    // Every read node, whatever it reads: the engine's per-class label is
    // "TABLE SCAN" for parquet, but also "SCAN" and "FUNCTION SCAN", and
    // ReadRel is the category all of them share.
    // UNION and the wider SET OPERATION category it belongs to (UnionRel /
    // SetRel).
    // DISTINCT shares the AggregateRel category with real aggregates but is
    // configured by nothing: no keys, no functions. Its panel would be Time
    // and CPU time, both already in the card header, so it never opens.
    function isDistinctOperator(sensor) {
      if (!sensor) return false;
      const op = sensor.operator || REL_TYPE_LABELS[sensor.type] || "";
      return /(^|\s)DISTINCT($|\s)/.test(String(op));
    }

    function isUnionOperator(sensor) {
      if (!sensor) return false;
      if (sensor.type === "UnionRel" || sensor.type === "SetRel") return true;
      const op = sensor.operator || REL_TYPE_LABELS[sensor.type] || "";
      return op === "UNION" || op === "SET OPERATION";
    }

    // One reference to a materialized (multiply-referenced) CTE. The engine
    // labels it "CTE SCAN" — it is registered as a scan, and everything the
    // scan panel says about it is true; only its subtitle differs in shape.
    function isCteRefOperator(sensor) {
      if (!sensor) return false;
      return (sensor.operator || "") === "CTE SCAN";
    }

    function isScanOperator(sensor) {
      if (!sensor) return false;
      if (sensor.type === "ReadRel") return true;
      const op = sensor.operator || REL_TYPE_LABELS[sensor.type] || "";
      return /(^|\s)SCAN$/.test(String(op));
    }

    // A PROJECT node's `config` is the full column list ("id, name, email,
    // created_at, ...") — the least scannable part of the panel as a wall of
    // comma-separated text. Broken into one column per line and pinned to
    // the top of the expanded details, it reads like a schema instead of a
    // sentence. Returns null when there's nothing to show (empty config).
    // The projected columns as {name, type, passthrough} records.
    //
    // `column_details` is the engine's structured list (opteryx-core's
    // _describe_columns in utils/mermaid.py). It carries each column's bound
    // type and flags the pass-through ones — columns this operator computes
    // for a consumer above it (an ORDER BY or HAVING key) that are dropped
    // before the result, so they're part of its work but not of the output.
    //
    // Telemetry predating that field only has `config`, one comma-joined
    // string: fall back to splitting it, which yields names alone. (That
    // split is also why the structured field exists — a name containing a
    // comma, like a two-argument function call, can't be recovered from it.)
    function planProjectColumns(sensor) {
      const details = sensor && sensor.column_details;
      if (Array.isArray(details) && details.length) {
        return details
          .filter((d) => d && d.name)
          .map((d) => ({
            name: String(d.name),
            type: d.type ? String(d.type) : "",
            passthrough: !!d.passthrough,
          }));
      }
      return String((sensor && sensor.config) || "")
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean)
        .map((name) => ({ name, type: "", passthrough: false }));
    }

    // A node's filter terms, one entry per ANDed term — a FILTER's own
    // predicate, or the predicates pushed down into a scan.
    //
    // `filters` is the engine's list (opteryx-core's _format_predicates in
    // utils/mermaid.py). A string is accepted for telemetry predating that
    // list and treated as a single term — it can't be split back apart,
    // since " AND " also occurs inside string literals and BETWEEN.
    function planNodeFilters(sensor) {
      const filters = sensor && sensor.filters;
      if (Array.isArray(filters)) {
        return filters.filter(Boolean).map((f) => String(f).trim()).filter(Boolean);
      }
      const single = filters ? String(filters).trim() : "";
      return single ? [single] : [];
    }

    // Colour one predicate term, reusing the .op/.str/.num/.kw classes the
    // SQL sample card and the editor theme already use, so a comparison
    // reads the same colour here as in the editor above.
    //
    // Written as one pass over a single alternation rather than
    // highlightSql's sequence of replaces: this needs to colour the symbolic
    // operators too, and a `=` regex run over half-built markup would match
    // inside the `class="..."` attributes of spans already emitted.
    const PREDICATE_TOKEN_RE =
      /'(?:[^']|'')*'|\bb?'(?:[^']|'')*'|\b\d+(?:\.\d+)?\b|<=|>=|<>|!=|=|<|>|\b(?:AND|OR|NOT|IN|LIKE|ILIKE|RLIKE|BETWEEN|IS|ANY|ALL)\b|\b(?:NULL|TRUE|FALSE)\b|\b[A-Za-z_][A-Za-z0-9_]*(?=\()/g;

    function highlightPredicate(text) {
      const src = String(text == null ? "" : text);
      let out = "";
      let last = 0;
      let match;
      PREDICATE_TOKEN_RE.lastIndex = 0;
      while ((match = PREDICATE_TOKEN_RE.exec(src)) !== null) {
        const token = match[0];
        out += escapeHtml(src.slice(last, match.index));
        let cls = "op";
        if (/^b?'/.test(token)) cls = "str";
        else if (/^\d/.test(token)) cls = "num";
        else if (/^(NULL|TRUE|FALSE)$/i.test(token)) cls = "kw";
        else if (/^[A-Za-z_]/.test(token) && src[match.index + token.length] === "(")
          cls = "fn";
        out += `<span class="${cls}">${escapeHtml(token)}</span>`;
        last = match.index + token.length;
      }
      return out + escapeHtml(src.slice(last));
    }

    // Stacked layout for a predicate: one term per line, left-aligned, with
    // the AND that joins them in its own column. No heading — the terms are
    // self-describing, and on a scan or a FILTER the predicate is the point
    // of the operator, not one attribute of it among many.
    function buildPredicateBlockEl(filters) {
      const wrap = document.createElement("div");
      wrap.className = "qtree-details-filter";

      const list = document.createElement("div");
      list.className = "qtree-details-filter-list";
      filters.forEach((term, i) => {
        // Two grid children per term, not a wrapper each, so every AND and
        // every expression line up in their own columns.
        const op = document.createElement("span");
        op.className = "qtree-details-filter-op";
        op.textContent = i === 0 ? "" : "AND";
        list.appendChild(op);

        const expr = document.createElement("span");
        expr.className = "qtree-details-filter-expr";
        expr.innerHTML = highlightPredicate(term);
        list.appendChild(expr);
      });
      wrap.appendChild(list);

      return wrap;
    }

    // A sort's keys, stacked like a predicate — one key per line, with the
    // THEN that orders them in the AND column's place. Labelled, unlike a
    // predicate block: "a DESC, b ASC" on its own could be read as a column
    // list, and the label is what says these are the sort's keys.
    function buildSortKeysEl(keys) {
      if (!keys.length) return null;

      const wrap = document.createElement("div");
      wrap.className = "qtree-details-filter";

      const labelEl = document.createElement("div");
      labelEl.className = "qtree-details-columns-label";
      labelEl.textContent = "Sort";
      wrap.appendChild(labelEl);

      const list = document.createElement("div");
      list.className = "qtree-details-filter-list";
      keys.forEach((key, i) => {
        const op = document.createElement("span");
        op.className = "qtree-details-filter-op";
        op.textContent = i === 0 ? "" : "THEN";
        list.appendChild(op);

        const expr = document.createElement("span");
        expr.className = "qtree-details-filter-expr";
        expr.innerHTML = highlightPredicate(key);
        list.appendChild(expr);
      });
      wrap.appendChild(list);

      return wrap;
    }

    // The statement a remote scan actually sent to its server (opteryx-core's
    // `remote_sql` scan fact — the PostgreSQL connector's pushed-down SQL).
    //
    // Its value is showing what was and was NOT pushed: a predicate or LIMIT
    // that appears in the plan but not in this text ran on our side, over rows
    // that crossed the wire first. So it leads the scan's panel — for a remote
    // scan the statement IS the answer to "how much work did this do", the way
    // the predicate is for a local one.
    //
    // `$n` parameters are listed beneath rather than substituted in: the text
    // is exactly what went on the wire, and a reader replaying it needs the
    // bindings separately anyway.
    function buildRemoteSqlEl(sensor) {
      const sql = sensor && sensor.remote_sql ? String(sensor.remote_sql).trim() : "";
      if (!sql) return null;

      const wrap = document.createElement("div");
      wrap.className = "qtree-details-filter";

      const labelEl = document.createElement("div");
      labelEl.className = "qtree-details-columns-label";
      labelEl.textContent = "Remote SQL";
      wrap.appendChild(labelEl);

      const list = document.createElement("div");
      list.className = "qtree-details-filter-list";

      const op = document.createElement("span");
      op.className = "qtree-details-filter-op";
      op.textContent = "";
      list.appendChild(op);

      const expr = document.createElement("span");
      expr.className = "qtree-details-filter-expr";
      // This is a whole statement, not a predicate fragment, so it gets the
      // app's SQL colorizer rather than highlightPredicate — the same one the
      // empty-state sample queries use, on the same .kw/.op/.fn/.str/.num
      // classes as the Monaco theme, so it reads like the editor above it.
      // It escapes &, < and > on the way in; nothing else in a statement can
      // open a tag, so the server's own identifiers cannot inject markup.
      expr.innerHTML = highlightSql(sql);
      list.appendChild(expr);

      const params = sensor.remote_sql_parameters;
      if (Array.isArray(params)) {
        params.forEach((value, i) => {
          const marker = document.createElement("span");
          marker.className = "qtree-details-filter-op";
          // The first binding carries the gap that sets the list apart from
          // the statement it belongs to. It rides on the row rather than on
          // the block so a statement with no parameters gains no trailing
          // space it never uses.
          if (i === 0) marker.classList.add("qtree-details-param-first");
          marker.textContent = `$${i + 1}`;
          list.appendChild(marker);

          const valueEl = document.createElement("span");
          valueEl.className = "qtree-details-filter-expr";
          if (i === 0) valueEl.classList.add("qtree-details-param-first");
          // A NULL parameter arrives as null, and "null" is the honest
          // rendering of it — not an empty cell that reads as "no value".
          valueEl.textContent = value === null || value === undefined ? "null" : String(value);
          list.appendChild(valueEl);
        });
      }

      wrap.appendChild(list);
      return wrap;
    }

    // The plan DAG as the engine emitted it — {from, to, leg}, from =
    // producer. Same lookup shape as getPlanNodeSensor.
    function getPlanEdges() {
      return (lastExecutionPayload && lastExecutionPayload.edges) || [];
    }

    // "Build rows" / "Probe rows" for a join, resolved through the plan DAG:
    // the join's own records_in is both legs summed, so the per-leg counts can
    // only come from what each input produced. Which leg is which is the
    // engine's own answer (`build_leg`/`probe_leg`) — the rule depends on the
    // join kind AND on a plan-time swap decision, so it is not derivable here.
    // Returns [] when the engine didn't say, rather than guessing a side.
    function planJoinLegRows(nodeId, sensor) {
      const buildLeg = sensor.build_leg;
      const probeLeg = sensor.probe_leg;
      if (!buildLeg || !probeLeg) return [];

      const legOf = new Map();
      getPlanEdges().forEach((edge) => {
        if (String(edge.to) !== String(nodeId) || !edge.leg) return;
        legOf.set(String(edge.leg), String(edge.from));
      });

      const rowsFor = (leg) => {
        const childId = legOf.get(leg);
        if (!childId) return null;
        const child = getPlanNodeSensor(childId);
        if (!child) return null;
        const rows = Number(child.records_out);
        if (!Number.isFinite(rows)) return null;
        return { rows: _num(rows), relation: planLegRelation(childId) };
      };

      return [
        ["Build rows", buildLeg],
        ["Probe rows", probeLeg],
      ]
        .map(([label, leg]) => {
          const found = rowsFor(leg);
          return found ? { label, ...found } : null;
        })
        .filter(Boolean);
    }

    // What a join leg reads, for the parenthetical beside its row count. The
    // leg's own node is usually an operator rather than a relation (an
    // aggregate, a union), so this walks down to the first thing that names a
    // dataset. Returns "" when the branch reads nothing nameable — a bare row
    // count is still the answer to "how big was this side".
    function planLegRelation(startId) {
      const childrenOf = new Map();
      getPlanEdges().forEach(({ from, to }) => {
        const key = String(to);
        if (!childrenOf.has(key)) childrenOf.set(key, []);
        childrenOf.get(key).push(String(from));
      });

      const seen = new Set();
      const queue = [String(startId)];
      while (queue.length) {
        const id = queue.shift();
        if (seen.has(id)) continue;
        seen.add(id);
        const s = getPlanNodeSensor(id);
        if (s && s.dataset) {
          const name = _stripInternalAlias(s.dataset);
          if (name) return name.split(".").pop();
        }
        (childrenOf.get(id) || []).forEach((childId) => queue.push(childId));
      }
      return "";
    }

    // A labelled list of names, sharing the PROJECT column list's styling so
    // every list in this panel reads the same. Used for an aggregate's
    // grouping keys and its functions, which are listed without type icons —
    // unlike a projected column, an aggregate's type isn't the point.
    function buildNamedListEl(label, names) {
      if (!names.length) return null;

      const wrap = document.createElement("div");
      wrap.className = "qtree-details-columns";

      const labelEl = document.createElement("div");
      labelEl.className = "qtree-details-columns-label";
      labelEl.textContent = `${label} (${names.length})`;
      wrap.appendChild(labelEl);

      const list = document.createElement("div");
      list.className = "qtree-details-columns-list";
      names.forEach((name) => {
        const item = document.createElement("div");
        item.className = "qtree-details-columns-item";
        const nameEl = document.createElement("span");
        nameEl.className = "qtree-details-columns-name";
        nameEl.textContent = name;
        item.appendChild(nameEl);
        list.appendChild(item);
      });
      wrap.appendChild(list);

      return wrap;
    }

    function buildProjectColumnsEl(sensor) {
      const cols = planProjectColumns(sensor);
      if (!cols.length) return null;

      const wrap = document.createElement("div");
      wrap.className = "qtree-details-columns";

      const label = document.createElement("div");
      label.className = "qtree-details-columns-label";
      // Falls back to sensor.columns (the output-projection count) only when
      // the structured list is absent — with it, cols already spans the
      // pass-through columns too, which sensor.columns deliberately excludes.
      label.textContent = `Columns (${sensor.column_details ? cols.length : (sensor.columns ?? cols.length)})`;
      wrap.appendChild(label);

      const list = document.createElement("div");
      list.className = "qtree-details-columns-list";
      cols.forEach((col) => {
        const item = document.createElement("div");
        item.className = "qtree-details-columns-item";

        if (col.type) {
          // Same glyph vocabulary as the results grid and the dataset
          // Information panel — app.js owns typeIconName, and it already
          // maps parameterised names ("DECIMAL(22, 1)") onto a family icon.
          const iconEl = document.createElement("span");
          iconEl.className = "icon qtree-details-columns-icon";
          iconEl.title = col.type;
          iconEl.setAttribute("aria-label", col.type);
          const iconName = typeIconName(col.type);
          iconEl.dataset.icon = iconName;
          if (typeof ensureIcon === "function") ensureIcon(iconEl, iconName);
          else setIcon(iconEl, iconName);
          item.appendChild(iconEl);
        }

        const nameEl = document.createElement("span");
        nameEl.className = "qtree-details-columns-name";
        nameEl.textContent = col.name;
        item.appendChild(nameEl);

        if (col.passthrough) {
          const tagEl = document.createElement("span");
          tagEl.className = "qtree-details-columns-tag";
          tagEl.textContent = "(pass thru)";
          tagEl.title =
            "Computed for an ORDER BY or HAVING above this operator, then dropped before the result";
          item.appendChild(tagEl);
        }

        list.appendChild(item);
      });
      wrap.appendChild(list);

      return wrap;
    }

    // Node timings render in a single unit — milliseconds — to match the headline
    // seconds and how SQL profilers report. Input is nanoseconds (self_time). Very
    // cheap operators round to 0.00ms; the share-of-total % alongside makes clear
    // they're negligible, and the meaningful nodes (scans, joins) read in real ms.
    function formatNs(ns) {
      return ((Number(ns) || 0) / 1_000_000).toFixed(2) + "ms";
    }

    // Row counts read exact up to 1,000,000 (a user can still eyeball-verify
    // that number) and humanize past it — a card is 350px wide, not a table
    // cell, so "12,483,912" would blow the layout while "12.5M" fits and is
    // just as informative for volumes past the point of digit-by-digit
    // reading anyway.
    function humanizeRowCount(n) {
      n = Number(n) || 0;
      const abs = Math.abs(n);
      if (abs <= 1_000_000) return n.toLocaleString();
      const units = [
        { value: 1e12, suffix: "T" },
        { value: 1e9, suffix: "B" },
        { value: 1e6, suffix: "M" },
      ];
      const unit = units.find((u) => abs >= u.value);
      const scaled = n / unit.value;
      const decimals = Math.abs(scaled) >= 100 ? 0 : 1;
      return scaled.toFixed(decimals).replace(/\.0$/, "") + unit.suffix;
    }

    // Tabler's chevron-right, drawn at the caps height of the title it leads.
    // Rotation to the open state is CSS (.qtree-row.plan-node-selected).
    const PLAN_CHEVRON_SVG =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6l-6 6" /></svg>';

    const PLAN_FLOW_ARROW_SVG =
      '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l14 0" /><path d="M13 18l6 -6" /><path d="M13 6l6 6" /></svg>';

    // One side of the flow line — e.g. "1,000 rows · 3.00KB" — or null when
    // the sensor entry doesn't carry that direction's row count at all (some
    // leaf nodes have no upstream "in" side to report).
    //
    // The card's own header writes durations as "148.20ms", so the value and
    // its unit sit together with no space; the shared formatBytes() puts one
    // in ("3.00 KB") for the Details tab and status bar, where that reads
    // better. Closed up here so both numbers on a node follow one rule.
    function planFlowSideText(rows, bytes) {
      if (rows === undefined || rows === null) return null;
      let text = `${humanizeRowCount(rows)} row${rows === 1 ? "" : "s"}`;
      if (bytes) text += ` · ${formatBytes(bytes).replace(" ", "")}`;
      return text;
    }

    // Build the operator tree structure (parent/child edges + root set)
    // straight from payload.edges — no text parsing. The engine no longer
    // emits the internal EXIT relation or its edge in sensor_data/edges at
    // all (opteryx-core's mermaid.py splices it out server-side), so the
    // node that used to feed EXIT has no outgoing edge and naturally ends up
    // as a root here — no client-side splicing needed.
    function buildPlanTree(sensorData, edges) {
      const nodeIds = Object.keys(sensorData);
      if (!nodeIds.length) return null;

      const childrenOf = new Map(); // parentId (consumer) -> [childId (producer), ...]
      const legOf = new Map(); // "parentId>childId" -> "left" | "right"
      const hasParent = new Set();
      const allIds = new Set(nodeIds);

      edges.forEach((edge) => {
        // sensor_data's keys are strings (JSON object keys always are), but
        // the engine can emit an edge's ends as numbers. Left as-is, `1` and
        // `"1"` are different Set/Map members, so every node renders twice:
        // once as an edgeless root under its string key, once in the real
        // chain under its numeric one.
        const from = String(edge.from);
        const to = String(edge.to);
        const { leg } = edge;
        if (!sensorData[from] || !sensorData[to]) return;
        allIds.add(from);
        allIds.add(to);
        if (!childrenOf.has(to)) childrenOf.set(to, []);
        childrenOf.get(to).push(from);
        hasParent.add(from);
        // Only a join's inputs carry a leg. Kept here rather than dropped
        // because it is what turns the engine's build_leg/probe_leg into a
        // label on the right card.
        if (leg) legOf.set(`${to}>${from}`, String(leg));
      });

      const roots = Array.from(allIds).filter((id) => !hasParent.has(id) && sensorData[id]);
      return {
        childrenOf,
        legOf,
        roots: roots.length ? roots : nodeIds.slice(0, 1),
      };
    }

    // The subtitle line under a node's title should say what that operator is
    // actually configured to do. The engine now emits `config` for every node
    // (opteryx-core mermaid._collect_node_stats) — the filter's predicate, the
    // limit's "N OFFSET M", the projection's column list, the scan's dataset,
    // etc. Prefer it; fall back to reconstructing something useful from the
    // curated fields for telemetry emitted before `config` existed.
    const PLAN_SUBTITLE_MAX = 90;
    function planNodeSubtitle(s) {
      // PROJECT's `config` is the full column list ("id, name, email,
      // created_at, ..."), often the longest and least scannable subtitle in
      // the whole tree. The card just needs the count; the full list moves to
      // the top of the expanded detail panel instead (buildProjectColumnsEl).
      if (isProjectOperator(s)) {
        // With the structured list, the count spans every column this
        // operator emits — including the pass-through ones a consumer above
        // needs — and calls out how many of those never reach the result:
        // "6 columns (2 pass thru only)". Without it, `columns` counts the
        // output projection alone and there's nothing to qualify.
        const cols = planProjectColumns(s);
        if (s.column_details && cols.length) {
          const passthrough = cols.filter((c) => c.passthrough).length;
          const base = `${cols.length} column${cols.length === 1 ? "" : "s"}`;
          return passthrough
            ? `${base} (${passthrough} pass thru only)`
            : base;
        }
        const count =
          s.columns !== undefined && s.columns !== null
            ? s.columns
            : cols.length || null;
        if (count !== null) return `${count} column${count === 1 ? "" : "s"}`;
      }
      // "25 OFFSET 0" is the engine's own shorthand. Both halves are stated,
      // zero offset included: a LIMIT has no expanded panel, so this line is
      // the only place either number appears, and an absent "OFFSET 0" would
      // have to be inferred rather than read.
      if (isLimitOperator(s)) {
        const rows = Number(s.limit);
        if (Number.isFinite(rows)) {
          const offset = Number(s.offset);
          return `LIMIT ${_num(rows)}, OFFSET ${_num(
            Number.isFinite(offset) ? offset : 0,
          )}`;
        }
      }

      // An aggregate's config runs its functions and its grouping keys
      // together into one string; the counts of each are what fits on a
      // card, with the lists themselves in the panel below.
      if (isAggregateOperator(s)) {
        const aggs = planNodeList(s, "aggregates");
        const groups = planNodeList(s, "groups");
        if (aggs.length) {
          const base = `${aggs.length} aggregate${aggs.length === 1 ? "" : "s"}`;
          return groups.length
            ? `${groups.length} group${groups.length === 1 ? "" : "s"}, ${base}`
            : `${base}, ungrouped`;
        }
      }

      // Operators whose configuration is an unbounded list — a sort's keys, a
      // join's ON terms, a window's functions — say nothing here. A query can
      // ORDER BY a thousand columns or join on a dozen; one truncated line of
      // that is unreadable on the card and complete in the panel below. The
      // card keeps what is bounded: the operator name, its cost, its flow.
      if (isSortOperator(s) || isJoinOperator(s) || isWindowOperator(s)) return "";

      // A FILTER's config IS its predicate, which now leads the expanded
      // panel — on the card it was a long expression squeezed into one
      // truncated line. What the card can say that the panel can't is how
      // much work the filter did: the flow line below gives rows in and
      // rows out, but not the ratio, and for a filter that ratio is the
      // whole story. Falls back to the predicate for telemetry with no
      // `filters` list, which is where the count comes from.
      if (isFilterOperator(s)) {
        const terms = planNodeFilters(s);
        if (terms.length) {
          const base = `${terms.length} condition${terms.length === 1 ? "" : "s"}`;
          const rowsIn = Number(s.records_in);
          const rowsOut = Number(s.records_out);
          if (Number.isFinite(rowsIn) && Number.isFinite(rowsOut) && rowsIn > 0) {
            const dropped = (1 - rowsOut / rowsIn) * 100;
            // Guarded at both ends: a filter that removes a handful of rows
            // shouldn't round to "drops 0%" as though it did nothing, and one
            // that removes all but a few shouldn't claim a clean 100% while
            // rows are still getting through.
            let shown = String(Math.round(dropped));
            if (dropped > 0 && dropped < 1) shown = "<1";
            else if (dropped < 100 && Math.round(dropped) === 100) shown = ">99";
            return `${base} (drops ${shown}%)`;
          }
          return base;
        }
      }
      if (s.config) {
        // A CTE reference's config arrives parenthesised — "(monthly AS m)"
        // (cte_ref.pyx's `config` property). Every other operator's config is
        // bare, so the brackets read as punctuation the subtitle didn't ask
        // for rather than as grouping. Stripped only when they wrap the whole
        // string, so a config that legitimately opens and closes on brackets
        // isn't silently reshaped — and before the alias strip below, which
        // would otherwise remove the closing bracket along with a generated
        // alias and leave the opening one behind.
        let config = String(s.config);
        if (isCteRefOperator(s) && /^\(.*\)$/.test(config.trim())) {
          const inner = config.trim().slice(1, -1).trim();
          if (inner) config = inner;
        }
        return _stripInternalAlias(config);
      }
      // Legacy fallback (pre-`config` telemetry): rebuild a hint per type.
      if (s.dataset) return _stripInternalAlias(s.dataset);
      if (s.limit !== undefined && s.limit !== null) return `LIMIT ${s.limit}`;
      if (s.columns !== undefined && s.columns !== null)
        return `${s.columns} column${s.columns === 1 ? "" : "s"}`;
      if (s.has_filters) return "filtered";
      if (s.alias && !_isInternalAlias(s.alias)) return String(s.alias);
      return "";
    }

    // A scan whose rows come from a named external system gets that system's
    // icon beside its title, keyed off the engine's own operator label (the
    // same string the title shows). The catalog panel already owns an icon per
    // kind; this reuses those files rather than introducing a second set.
    //
    // A label with no entry gets NO icon — the tree's cards are otherwise
    // iconless, so a wrong or generic mark is worse than none.
    const PLAN_SOURCE_ICONS = {
      "POSTGRES SCAN": "catalog-postgres",
    };

    function planNodeSourceIcon(sensor) {
      if (!sensor) return null;
      return PLAN_SOURCE_ICONS[String(sensor.operator || "")] || null;
    }

    // Title + duration + subtitle for one node, read straight off its
    // sensor_data entry — no label text to split apart. The subtitle is
    // truncated for the card; the full value stays in the click-to-expand
    // details (PLAN_DETAIL_FIELDS' "Config" row).
    function planNodeParts(sensorData, id) {
      const s = sensorData[id] || {};
      const title =
        s.operator || REL_TYPE_LABELS[s.type] || String(s.type || id).toUpperCase();
      const durationNs = Number(s.self_time ?? s.execution_time ?? 0);
      const full = planNodeSubtitle(s);
      const extra =
        full.length > PLAN_SUBTITLE_MAX
          ? full.slice(0, PLAN_SUBTITLE_MAX - 1).trimEnd() + "…"
          : full;
      return { title, durationNs, extra, extraFull: full };
    }

    // "build" / "probe" for one edge of a join, or "" for every other edge.
    // The edge says which side it is (left/right); the join's own telemetry
    // says which side gets hashed. Both halves are required — without
    // build_leg/probe_leg (older telemetry, or a join shape the engine won't
    // commit on) the card says nothing rather than naming a side on a guess.
    function planLegLabel(parentSensor, tree, parentId, childId) {
      if (!parentSensor || !parentSensor.build_leg || !parentSensor.probe_leg) return "";
      const leg = tree.legOf && tree.legOf.get(`${parentId}>${childId}`);
      if (!leg) return "";
      if (leg === parentSensor.build_leg) return "build";
      if (leg === parentSensor.probe_leg) return "probe";
      return "";
    }

    // Build one card of the operator tree: PEV-style — title + duration/
    // share-of-total on the header row, an optional descriptive subtitle,
    // an "slowest" insight badge on the single most expensive node, and a
    // duration bar sized relative to that node. Multiple children (a join's
    // two inputs) are just sibling cards at the same indent. The tree is
    // always fully expanded — there is no branch collapse — but clicking a
    // card still expands its own raw sensor details inline.
    function buildPlanTreeItem(sensorData, tree, id, seen, ctx, legLabel) {
      if (seen.has(id)) return null;
      seen.add(id);

      const childIds = tree.childrenOf.get(id) || [];
      const isLeaf = childIds.length === 0;
      const { title, durationNs, extra, extraFull } = planNodeParts(sensorData, id);

      const item = document.createElement("div");
      item.className = "qtree-item";

      const row = document.createElement("div");
      row.className = "qtree-row";
      row.dataset.nodeId = id;
      // Indentation comes from .qtree-children's own margin-left cascading
      // through normal box nesting (see CSS) — not a computed depth offset
      // here — so each level's guide line stays in alignment.

      const headerEl = document.createElement("div");
      headerEl.className = "qtree-row-header";

      // The source mark sits before the title, inside the header's flex row, so
      // a card that has one stays aligned with the cards that do not.
      const sourceIconName = planNodeSourceIcon(sensorData[id]);
      if (sourceIconName) {
        const sourceIconEl = document.createElement("span");
        sourceIconEl.className = "icon qtree-source-icon";
        sourceIconEl.title = title;
        sourceIconEl.setAttribute("aria-hidden", "true");
        sourceIconEl.dataset.icon = sourceIconName;
        // Same hydration dance as the type icons in the details panel: these
        // nodes are built after the app's one-shot icon pass has run.
        if (typeof ensureIcon === "function") ensureIcon(sourceIconEl, sourceIconName);
        else setIcon(sourceIconEl, sourceIconName);
        headerEl.appendChild(sourceIconEl);
      }

      const titleEl = document.createElement("span");
      titleEl.className = "qtree-title";
      titleEl.textContent = title;
      headerEl.appendChild(titleEl);

      // "build" / "probe" on a join's two inputs. It rides in the card rather
      // than on the connector line: an out-of-flow chip beside the rail has to
      // push the card across to clear it, which knocks that branch — and every
      // descendant under it — out of alignment with its siblings.
      if (legLabel) {
        const legEl = document.createElement("span");
        legEl.className = "qtree-leg";
        legEl.textContent = legLabel;
        headerEl.appendChild(legEl);
      }

      const durEl = document.createElement("span");
      durEl.className = "qtree-duration";
      const pct =
        ctx.totalNs && ctx.totalNs > 0
          ? ((durationNs / ctx.totalNs) * 100).toFixed(2)
          : null;
      durEl.textContent = formatNs(durationNs) + (pct !== null ? ` · ${pct}%` : "");
      headerEl.appendChild(durEl);
      row.appendChild(headerEl);

      if (extra) {
        const extraEl = document.createElement("div");
        extraEl.className = "qtree-desc";
        extraEl.textContent = extra;
        // The card truncates a long config; keep the full text reachable on hover
        // (the click-to-expand details also show it untruncated).
        if (extraFull && extraFull !== extra) extraEl.title = extraFull;
        row.appendChild(extraEl);
      }

      if (ctx.maxId === id) {
        const badge = document.createElement("span");
        badge.className = "qtree-badge";
        badge.textContent = "slowest";
        row.appendChild(badge);
      }

      if (ctx.maxNs > 0) {
        const barEl = document.createElement("div");
        // Severity tier: the single slowest node is red, anything still
        // taking a meaningful chunk of the total (>25%) is amber, else
        // green — same idea as the "slowest" badge but for every node.
        const shareOfTotal =
          ctx.totalNs && ctx.totalNs > 0 ? durationNs / ctx.totalNs : 0;
        const tier =
          ctx.maxId === id ? "danger" : shareOfTotal > 0.25 ? "warning" : "success";
        barEl.className = `qtree-bar qtree-bar--${tier}`;
        const fillEl = document.createElement("div");
        fillEl.className = "qtree-bar-fill";
        fillEl.style.width = `${Math.max(2, (durationNs / ctx.maxNs) * 100)}%`;
        barEl.appendChild(fillEl);
        row.appendChild(barEl);
      }

      // Read straight from the sensorData this tree was built from (not the
      // global getPlanNodeSensor lookup) so the flow line can never desync
      // from the node the card represents. One bar shows both directions —
      // what came into the operator (left, arrow pointing in) and what it
      // produced (right, arrow pointing onward) — since a single volume
      // number ("records_out") doesn't say whether this operator dropped
      // rows (a filter) or fanned them out (a join).
      const sensor = (sensorData && sensorData[id]) || getPlanNodeSensor(id);
      const inText = sensor && planFlowSideText(sensor.records_in, sensor.bytes_in);
      const outText = sensor && planFlowSideText(sensor.records_out, sensor.bytes_out);
      if (inText || outText) {
        // "in · bytes   →   out · bytes": one arrow between the two sides
        // rather than an arrow hugging each side. Both side spans always
        // render (empty when that direction is absent) so space-between
        // keeps the arrow floating mid-line and the out side flush right.
        const flowEl = document.createElement("div");
        flowEl.className = "qtree-flow";

        const inEl = document.createElement("span");
        inEl.className = "qtree-flow-side qtree-flow-in";
        if (inText) inEl.textContent = inText;
        flowEl.appendChild(inEl);

        const arrowEl = document.createElement("span");
        arrowEl.className = "qtree-flow-arrow";
        arrowEl.innerHTML = PLAN_FLOW_ARROW_SVG;
        flowEl.appendChild(arrowEl);

        const outEl = document.createElement("span");
        outEl.className = "qtree-flow-side qtree-flow-out";
        if (outText) outEl.textContent = outText;
        flowEl.appendChild(outEl);

        row.appendChild(flowEl);
      }

      // Clicking the card expands/collapses its own raw sensor details
      // inline, PEV-style — no separate side panel. Two operators are the
      // exception, and get no listener and no pointer cursor rather than a
      // click that opens an empty panel:
      //   LIMIT — its whole configuration is the subtitle ("Limit 25, offset
      //     10") and its rows/bytes are the flow line.
      //   UNION — it is configured by nothing at all; what it did is entirely
      //     the rows in from each branch and the rows out, which the card and
      //     its two children already show.
      //   DISTINCT — same: it has no keys and no functions, so its panel
      //     would be the duration the card header already states.
      // (Only the listener is skipped — a LIMIT is usually the root of the
      // tree, so the card itself and its children below still render.)
      const isStatic =
        isLimitOperator(sensor) ||
        isUnionOperator(sensor) ||
        isDistinctOperator(sensor);
      if (isStatic) row.classList.add("qtree-row--static");

      // A card that opens says so before it is clicked. The chevron leads the
      // header and turns down when the panel is open; a card with nothing to
      // open has none at all, so the absence reads as "there is nothing here"
      // rather than as a control that failed to respond.
      if (!isStatic) {
        const chevron = document.createElement("span");
        chevron.className = "qtree-chevron";
        chevron.innerHTML = PLAN_CHEVRON_SVG;
        chevron.setAttribute("aria-hidden", "true");
        headerEl.insertBefore(chevron, headerEl.firstChild);
      }

      let detailsEl = null;
      if (!isStatic)
      row.addEventListener("click", () => {
        if (detailsEl) {
          detailsEl.remove();
          detailsEl = null;
          row.classList.remove("plan-node-selected");
          return;
        }
        if (__lastSelectedPlanNode && __lastSelectedPlanNode !== row) {
          __lastSelectedPlanNode.classList.remove("plan-node-selected");
          if (__lastSelectedPlanNodeDetails) {
            __lastSelectedPlanNodeDetails.remove();
            __lastSelectedPlanNodeDetails = null;
          }
        }
        detailsEl = buildPlanNodeDetailsEl(id);
        item.insertBefore(detailsEl, row.nextSibling);
        row.classList.add("plan-node-selected");
        __lastSelectedPlanNode = row;
        __lastSelectedPlanNodeDetails = detailsEl;
      });

      item.appendChild(row);

      if (!isLeaf) {
        const childrenEl = document.createElement("div");
        childrenEl.className = "qtree-children";
        childIds.forEach((childId) => {
          const childEl = buildPlanTreeItem(
            sensorData,
            tree,
            childId,
            seen,
            ctx,
            planLegLabel(sensor, tree, id, childId),
          );
          if (childEl) childrenEl.appendChild(childEl);
        });
        item.appendChild(childrenEl);
      }

      return item;
    }

    // Trace tab — the trace rides along in the verbose /results payload
    // (payload.trace), gated server-side on data_admin, so there's nothing to
    // fetch here: this just renders what renderResults already stashed. Still
    // deferred to first open of the tab rather than done on every query,
    // since building the waterfall DOM isn't free, and still keyed on
    // tracePanelHandle so flipping between tabs doesn't rebuild it.
    //
    // Runs `draw` after the browser has painted the tab switch. Both the
    // waterfall and the replay map are built synchronously, and on a big
    // trace that held the tab highlight back until the build was done — the
    // click looked like it hadn't registered. A frame's rAF fires before
    // that frame paints, so it takes two. `stillWanted` drops the draw if
    // another query or tab switch took the panel in the meantime.
    function afterTabPaint(stillWanted, draw) {
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (stillWanted()) draw();
        }),
      );
    }

    function loadTracePanel() {
      if (!els.panelTrace || !activeHandle) return;
      if (tracePanelHandle === activeHandle) return; // already rendered
      tracePanelHandle = activeHandle;
      if (!activeJobHasTrace) {
        // The statement is the actionable part of this message, so it gets a
        // real code block with a copy chip (the error banner's .banner__copy,
        // handled by the delegated listener below) instead of asking anyone
        // to retype it.
        const TRACE_HINT_SQL = "SET trace TO TRUE;";
        els.panelTrace.innerHTML =
          `<div class="qplan-empty">` +
          `<div>No trace was captured for this job. Run this first, then run the query again:</div>` +
          `<div class="qplan-empty__code"><code>${TRACE_HINT_SQL}</code>${copyButtonHtml(TRACE_HINT_SQL)}</div>` +
          `</div>`;
        return;
      }
      if (!activeJobTrace) {
        // A trace exists for the job but didn't reach us — the caller isn't a
        // data_admin (the tab is hidden for them, so this is near-unreachable),
        // or jobs.opteryx couldn't read/decode the trace objects and dropped
        // the field rather than failing the whole results response.
        els.panelTrace.innerHTML = `<div class="qplan-empty">Couldn't load the execution trace.</div>`;
        return;
      }
      // Blank rather than the intro copy while it builds, so the intro
      // doesn't flash up for a frame between the click and the waterfall.
      els.panelTrace.innerHTML = "";
      const handle = activeHandle;
      const trace = activeJobTrace;
      afterTabPaint(
        () => tracePanelHandle === handle,
        () => renderTracePanel(trace),
      );
    }

    // The empty state's copy chip is rewritten with the panel's innerHTML,
    // so it can't hold a listener of its own — one delegated listener on the
    // panel, same pattern (and same chip class + flash) as the error banner.
    if (els.panelTrace) {
      els.panelTrace.addEventListener("click", (event) => {
        const btn = event.target.closest(".banner__copy");
        if (!btn) return;
        copyTextToClipboard(btn.dataset.copy || "").then(
          () => flashCopied(btn),
          () => {
            btn.title = "Copy failed";
          },
        );
      });
    }

    // Replay tab — the same trace as the Trace tab, drawn as a transit map and
    // played back (see query-replay.js). Nothing to fetch: the trace and the
    // plan (sensor_data + edges) are both already in the /results payload.
    // Built on first open, and keyed on replayPanelHandle so flipping tabs
    // doesn't restart the player.
    function loadReplayPanel() {
      if (!els.panelReplay || !activeHandle) return;
      if (replayPanelHandle === activeHandle) return;
      replayPanelHandle = activeHandle;
      if (!activeJobHasTrace || !activeJobTrace) {
        const TRACE_HINT_SQL = "SET trace TO TRUE;";
        els.panelReplay.innerHTML =
          `<div class="qplan-empty">` +
          `<div>No trace was captured for this job, so there is nothing to replay. Run this first, then run the query again:</div>` +
          `<div class="qplan-empty__code"><code>${TRACE_HINT_SQL}</code>${copyButtonHtml(TRACE_HINT_SQL)}</div>` +
          `</div>`;
        return;
      }
      if (!window.QueryReplay) {
        els.panelReplay.innerHTML = `<div class="qplan-empty">The replay viewer didn't load.</div>`;
        return;
      }
      const isDark = document.documentElement.getAttribute("data-theme") === "dark";
      const handle = activeHandle;
      const payload = { ...(lastExecutionPayload || {}), trace: activeJobTrace };
      els.panelReplay.innerHTML = "";
      afterTabPaint(
        () => replayPanelHandle === handle,
        () =>
          window.QueryReplay.render(els.panelReplay, {
            payload,
            palette: isDark ? CHART_PALETTE_DARK : CHART_PALETTE_LIGHT,
          }),
      );
    }

    // The empty state's copy chip, same delegated listener as the Trace tab.
    if (els.panelReplay) {
      els.panelReplay.addEventListener("click", (event) => {
        const btn = event.target.closest(".banner__copy");
        if (!btn) return;
        copyTextToClipboard(btn.dataset.copy || "").then(
          () => flashCopied(btn),
          () => {
            btn.title = "Copy failed";
          },
        );
      });
    }

    // Rasterises one worker lane's spans into per-pixel-column occupancy.
    //
    // A lane carries one span per morsel pulled through that thread —
    // hundreds of them across a few hundred pixels — so at realistic trace
    // sizes MOST SPANS ARE SUB-PIXEL. One positioned div per span (what the
    // IO waterfall below still does, correctly, since its rows hold three fat
    // segments) breaks down badly there: .trace-seg's min-width:1px floor
    // gives a 0ms span the same ink as a 13ms one, while its border-radius
    // erodes the fill out of every narrow segment. The lane then renders as
    // chunky blocks separated by idle-looking gaps while actually being ~100%
    // occupied by a swarm of short spans — ink tracking span COUNT instead of
    // span DURATION, which is exactly backwards for a timeline.
    //
    // Rasterising fixes that by construction: every span deposits its exact
    // overlap into the columns it touches, so a 20µs span contributes 0.0015
    // of a column rather than being rounded up into a visible box or down to
    // nothing. Values in a column sum to <=1 (a thread runs one thing at a
    // time), so a full-height stack means "busy for the whole 13ms this pixel
    // covers" — occupancy becomes readable at a glance instead of needing the
    // raw trace to establish.
    function rasteriseLane(spans, totalDuration, width) {
      const cols = new Map(); // operator_id -> Float32Array: fraction of each column held
      const counts = new Uint16Array(Math.max(0, width)); // spans touching each column
      if (!(width > 0) || !(totalDuration > 0)) return { cols, counts };
      const secondsPerCol = totalDuration / width;
      for (const op of spans) {
        let a = (op.wall_start || 0) / secondsPerCol;
        let b = (op.wall_end || 0) / secondsPerCol;
        if (b < a) b = a; // defensive: a reversed span must never subtract ink
        if (b <= 0 || a >= width) continue;
        a = Math.max(a, 0);
        b = Math.min(b, width);
        let col = cols.get(op.operator_id);
        if (!col) cols.set(op.operator_id, (col = new Float32Array(width)));
        const first = Math.floor(a);
        const last = Math.min(Math.floor(b), width - 1);
        if (first === last) {
          // Contained in one column — including zero-length spans, which
          // deposit no ink at all yet still register as present in `counts`.
          col[first] += b - a;
          counts[first] += 1;
          continue;
        }
        col[first] += first + 1 - a; // partial head
        counts[first] += 1;
        for (let k = first + 1; k < last; k++) {
          col[k] += 1; // saturated middle
          counts[k] += 1;
        }
        col[last] += b - last; // partial tail
        counts[last] += 1;
      }
      return { cols, counts };
    }

    // Paints a lane canvas from the spans/meta stashed on it by
    // renderTracePanel. Re-entrant: runs on first render and on every resize,
    // re-rasterising at the new width — a raster is pixel-width dependent, so
    // unlike the percentage-positioned IO rows it can't reflow for free.
    function paintTraceLane(canvas) {
      const spans = canvas.__laneSpans;
      const meta = canvas.__laneMeta;
      const host = canvas.parentElement;
      if (!spans || !meta || !host) return;
      const cssW = Math.round(host.clientWidth);
      const cssH = Math.round(host.clientHeight);
      // Both zero while the Trace tab is hidden (display:none); the
      // ResizeObserver fires again once it's shown, so just skip.
      if (!(cssW > 0) || !(cssH > 0)) return;

      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;

      const ctx = canvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0); // author in CSS px, render at device px
      ctx.clearRect(0, 0, cssW, cssH);

      const raster = rasteriseLane(spans, meta.totalDuration, cssW);
      canvas.__raster = raster; // retained for the hover readout

      // Stacked in the legend's operator order rather than per-lane first-seen
      // order, so one operator sits at the same depth in every lane.
      for (let x = 0; x < cssW; x++) {
        let y = 0;
        for (const id of meta.order) {
          const col = raster.cols.get(id);
          if (!col) continue;
          const frac = col[x];
          if (!(frac > 0)) continue;
          ctx.fillStyle = meta.colorFor(id);
          ctx.fillRect(x, y, 1, frac * cssH);
          y += frac * cssH;
        }
      }
    }

    // Hover readout. With no per-span DOM there are no per-span title
    // attributes, so this describes the COLUMN under the cursor — more useful
    // at this density anyway, since one pixel routinely spans several morsels.
    function traceLaneTooltip(canvas, clientX) {
      const raster = canvas.__raster;
      const meta = canvas.__laneMeta;
      if (!raster || !meta || !raster.counts.length) return "";
      const width = raster.counts.length;
      const rect = canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(width - 1, Math.floor(clientX - rect.left)));
      const perCol = meta.totalDuration / width;
      const lines = [`${formatDuration(x * perCol)} + ${formatDuration(perCol)}/px`];
      let busy = 0;
      for (const id of meta.order) {
        const col = raster.cols.get(id);
        const frac = col && col[x];
        if (!(frac > 0)) continue;
        busy += frac;
        lines.push(`${meta.labelFor(id)} — ${formatDuration(frac * perCol)} (${Math.round(frac * 100)}%)`);
      }
      const n = raster.counts[x];
      lines.push(`${Math.round(busy * 100)}% busy · ${n} span${n === 1 ? "" : "s"}`);
      return lines.join("\n");
    }

    // One observer for the whole panel, replaced on each re-render so stale
    // canvases from a previous query don't keep being observed.
    let traceLaneObserver = null;

    function bindTraceLanes(lanes, meta) {
      if (traceLaneObserver) {
        traceLaneObserver.disconnect();
        traceLaneObserver = null;
      }
      if (!els.panelTrace || !lanes.length) return;
      const canvases = els.panelTrace.querySelectorAll(".trace-lane-canvas");
      if (!canvases.length) return;
      traceLaneObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const canvas = entry.target.querySelector(".trace-lane-canvas");
          if (canvas) paintTraceLane(canvas);
        }
      });
      canvases.forEach((canvas) => {
        const lane = lanes[Number(canvas.dataset.lane)];
        if (!lane) return;
        canvas.__laneSpans = lane.spans;
        canvas.__laneMeta = meta;
        // Only rewrite `title` when the cursor crosses into a new column —
        // reassigning it every mousemove makes the native tooltip flicker.
        let lastCol = -1;
        canvas.addEventListener("mousemove", (e) => {
          const x = Math.floor(e.clientX - canvas.getBoundingClientRect().left);
          if (x === lastCol) return;
          lastCol = x;
          canvas.title = traceLaneTooltip(canvas, e.clientX);
        });
        paintTraceLane(canvas);
        if (canvas.parentElement) traceLaneObserver.observe(canvas.parentElement);
      });
    }

    // Renders a waterfall as plain positioned DOM (matching the Execution
    // Plan tab's approach, not a diagram library — see TraceTimelines in
    // opteryx-core for the shape of `trace`). The IO waterfall's bar segments
    // are positioned by percentage of the trace's own duration, not the page's
    // pixel width, so those rows reflow for free; the operator waterfall's
    // worker lanes are canvas rasters instead (see rasteriseLane above for
    // why) and are repainted on resize by bindTraceLanes.
    function renderTracePanel(trace) {
      if (!els.panelTrace) return;
      trace = trace || {};
      const stats = trace.statistics || {};
      const ops = trace.operation_timelines || [];
      const execOps = (trace.exec_timelines && trace.exec_timelines.ops) || [];
      // ExitNode is engine pipeline-teardown bookkeeping, not query work a
      // user would recognise or care about — excluded everywhere execOps
      // feeds the waterfall/legend/time-share bar (and the busy% stat),
      // same spirit as the io_wait exclusion below but total rather than
      // partial, since unlike io_wait it has no useful segment to show.
      const isExitOp = (name) => (name || "").startsWith("ExitNode");
      // Dataset name for scan-type operators: sensor_data (from the
      // /results payload's execution plan, keyed by the same operator_id
      // as the trace) carries a `dataset` field the trace itself doesn't —
      // surfaced in the waterfall label so two ParquetReadNode instances
      // reading different tables aren't indistinguishable. Silently absent
      // if sensor_data isn't loaded yet or the operator has no dataset
      // (non-scan nodes).
      const sensorDataForTrace = (lastExecutionPayload && lastExecutionPayload.sensor_data) || {};
      const datasetFor = (id) => {
        const s = sensorDataForTrace[String(id)];
        return s && s.dataset ? String(s.dataset) : null;
      };
      const totalDuration =
        (trace.exec_timelines && trace.exec_timelines.total_duration) ||
        stats.query_duration_ms / 1000 ||
        Math.max(
          1e-9,
          ...ops.map((o) => o.decode_complete || o.download_complete || 0),
          ...execOps.map((o) => o.wall_end || 0),
        );

      // Peak IO throughput: a fixed-width sweep over the query's own duration,
      // attributing each download's bytes to every bucket it overlaps in
      // proportion to the overlap (not just the bucket it finished in — a
      // handful of long, byte-heavy downloads would otherwise look like a
      // few isolated spikes instead of showing where they actually spent
      // most of their bytes). Peak = the single highest bucket rate.
      const THROUGHPUT_BUCKETS = 40;
      let throughputSeries = [];
      let peakThroughputBps = 0;
      let peakThroughputBucket = 0;
      if (totalDuration > 0) {
        const bucketDur = totalDuration / THROUGHPUT_BUCKETS;
        const bucketBytes = new Array(THROUGHPUT_BUCKETS).fill(0);
        for (const op of ops) {
          const bytes = op.bytes_received || 0;
          if (!bytes || op.download_start == null || op.download_complete == null) continue;
          const s = op.download_start;
          const e = Math.max(op.download_complete, s + 1e-9);
          const dur = e - s;
          const b0 = Math.max(0, Math.min(THROUGHPUT_BUCKETS - 1, Math.floor(s / bucketDur)));
          const b1 = Math.max(0, Math.min(THROUGHPUT_BUCKETS - 1, Math.floor(e / bucketDur)));
          for (let b = b0; b <= b1; b++) {
            const bucketStart = b * bucketDur;
            const bucketEnd = bucketStart + bucketDur;
            const overlap = Math.max(0, Math.min(e, bucketEnd) - Math.max(s, bucketStart));
            bucketBytes[b] += bytes * (overlap / dur);
          }
        }
        throughputSeries = bucketBytes.map((b) => b / bucketDur);
        throughputSeries.forEach((v, i) => {
          if (v > peakThroughputBps) {
            peakThroughputBps = v;
            peakThroughputBucket = i;
          }
        });
      }

      // Queue-wait avg/max — not computed server-side (statistics() only
      // has the peak-concurrency sweep, not per-row durations), so derived
      // here from the same buffer_start/buffer_complete pairs the IO
      // waterfall's queue segments already use.
      const queueDurations = ops
        .filter((op) => op.buffer_start != null && op.buffer_complete != null)
        .map((op) => Math.max(0, op.buffer_complete - op.buffer_start));
      const avgQueueWaitS = queueDurations.length
        ? queueDurations.reduce((a, b) => a + b, 0) / queueDurations.length
        : 0;
      const maxQueueWaitS = queueDurations.length ? Math.max(...queueDurations) : 0;

      // Wall-clock busy time per role (scan/operator/sink): this engine runs
      // pipelines across MULTIPLE CONCURRENT WORKER THREADS — several
      // source-pull spans can be simultaneously in flight (see
      // max_concurrent_downloads), so summing each span's duration_ns
      // directly is thread-seconds, not wall-clock time, and can (does)
      // exceed the query's own duration. Instead: merge each role's
      // intervals (union, not sum) so a role's figure is bounded by
      // totalDuration and means "the wall-clock time during which AT LEAST
      // ONE worker was in this phase". Roles can and do overlap each other
      // in wall-clock time (scan on one thread while sink runs on another)
      // — these are independent coverage percentages, not a 100%-sum split.
      // "io_wait" is excluded: it's a sub-span NESTED inside its enclosing
      // source-pull span (see TraceTimelines.exec_timelines), not a sibling.
      const roleIntervals = { source: [], operator: [], sink: [] };
      for (const op of execOps) {
        if (isExitOp(op.operator_name)) continue;
        const m = /\[(\w+)\]$/.exec(op.operator_name || "");
        const role = m && m[1];
        if (role && role in roleIntervals && op.wall_end > op.wall_start) {
          roleIntervals[role].push([op.wall_start, op.wall_end]);
        }
      }
      const unionDurationS = (intervals) => {
        if (!intervals.length) return 0;
        const sorted = intervals.slice().sort((a, b) => a[0] - b[0]);
        let total = 0, curStart = sorted[0][0], curEnd = sorted[0][1];
        for (let i = 1; i < sorted.length; i++) {
          const [s, e] = sorted[i];
          if (s <= curEnd) {
            curEnd = Math.max(curEnd, e);
          } else {
            total += curEnd - curStart;
            curStart = s;
            curEnd = e;
          }
        }
        total += curEnd - curStart;
        return total;
      };
      const roleBusyS = {
        source: unionDurationS(roleIntervals.source),
        operator: unionDurationS(roleIntervals.operator),
        sink: unionDurationS(roleIntervals.sink),
      };
      const roleBusyKnown =
        roleIntervals.source.length || roleIntervals.operator.length || roleIntervals.sink.length;

      // Reuse the Chart tab's validated, colourblind-safe palette (see
      // CHART_PALETTE_LIGHT/DARK above) rather than inventing separate trace
      // colours — one consistent series-colour system across the app.
      // Queue-wait stays a neutral/muted tone (it's dead time, not a series
      // competing for identification); download/decode take two fixed slots.
      // Each distinct operator (by operator_id — the plan node, not its
      // name, since e.g. two independent FilterNodes must stay visually
      // distinct) gets its OWN slot, assigned in first-seen order and
      // reused across every row/span belonging to that same operator, so
      // one operator's repeated pulls read as one colour across the
      // waterfall instead of a wall of identical amber bars. Cycles if a
      // plan has more distinct operators than palette slots (8) — the
      // palette's adjacent-hue safety guarantee only covers slots within
      // one cycle, an accepted degradation past 8 operators.
      const isDark =
        document.documentElement.getAttribute("data-theme") === "dark";
      const tracePalette = isDark ? CHART_PALETTE_DARK : CHART_PALETTE_LIGHT;
      const TRACE_COLORS = {
        download: tracePalette[0],
        decode: tracePalette[2],
      };
      const traceMutedColor =
        getComputedStyle(document.documentElement)
          .getPropertyValue("--ide-text-muted")
          .trim() || "#5f6b78";

      const operatorColor = new Map();
      const operatorLabel = new Map(); // operator_id -> display label, for the legend
      const operatorDurationNs = new Map(); // operator_id -> summed duration_ns, for the time-share bar
      let operatorDurationTotalNs = 0;
      for (const op of execOps) {
        if (isExitOp(op.operator_name)) continue;
        const id = op.operator_id;
        if (!operatorColor.has(id)) {
          operatorColor.set(id, tracePalette[operatorColor.size % tracePalette.length]);
          const dataset = datasetFor(id);
          operatorLabel.set(id, (op.operator_name || "unknown") + (dataset ? ` — ${dataset}` : ""));
        }
        // io_wait excluded: nested inside its enclosing source-pull span on
        // the same operator_id (see workerLanes below) — summing it in
        // would double-count time already covered by that source span.
        const m = /\[(\w+)\]$/.exec(op.operator_name || "");
        if (m && m[1] === "io_wait") continue;
        const dur = op.duration_ns || 0;
        operatorDurationNs.set(id, (operatorDurationNs.get(id) || 0) + dur);
        operatorDurationTotalNs += dur;
      }

      const PHASE_LABEL = {
        queue: "Queue wait",
        download: "Download",
        decode: "Decode",
      };
      const pct = (s) => `${Math.max(0, Math.min(100, (s / totalDuration) * 100))}%`;
      // `detail` is the extra line (bytes/rows/operator name) appended below
      // the phase + duration every segment already shows — native title
      // tooltip, same mechanism trace-row-label already uses for overflowed
      // labels, so hovering a segment doesn't require a JS tooltip library.
      // IO waterfall only (queue/download/decode) — the operator waterfall
      // below is swimlanes-by-worker-thread, not phase-coloured, and is a
      // canvas raster rather than positioned segments (see rasteriseLane).
      const seg = (startS, endS, cls, detail) => {
        if (startS == null || endS == null) return "";
        const durationMs = Math.max(0, endS - startS) * 1000;
        const tooltip = `${PHASE_LABEL[cls]}: ${formatDuration(durationMs / 1000)}${detail ? `\n${detail}` : ""}`;
        const bg = cls === "queue" ? traceMutedColor : TRACE_COLORS[cls];
        return `<div class="trace-seg trace-seg--${cls}" title="${escapeHtml(tooltip)}" style="left:${pct(startS)};width:${pct(Math.max(0, endS - startS))};background:${bg};opacity:${cls === "queue" ? 0.35 : 1}"></div>`;
      };
      const ioRows = ops
        .map(
          (op) => `
        <div class="trace-row">
          <div class="trace-row-label" title="${escapeHtml(op.label || "")}">${escapeHtml(op.label || `rg ${op.rg_idx ?? ""}`)}</div>
          <div class="trace-row-bar">
            ${seg(op.buffer_start, op.buffer_complete, "queue")}
            ${seg(op.download_start, op.download_complete, "download", formatBytes(op.bytes_received || 0))}
            ${seg(op.decode_start, op.decode_complete, "decode", `${(op.rows_decoded || 0).toLocaleString()} rows`)}
          </div>
        </div>`,
        )
        .join("");

      // Operator waterfall: swimlanes by worker thread (worker_id — see
      // TraceTimelines.exec_timelines() in opteryx-core), not one row per
      // span. Lane count is bounded by MAX_EXECUTION_WORKERS regardless of
      // how many morsels the query pulled through, so the panel height
      // stops growing with query size — that's the point (was one row per
      // span, unbounded and mostly a wall of scrolling for a busy query).
      // "io_wait" is excluded: it's a sub-span NESTED inside its enclosing
      // source-pull span on the SAME worker (see TraceTimelines), so
      // placing both in one lane would visually overlap — a lane's
      // segments are otherwise guaranteed non-overlapping (one thread runs
      // one thing at a time).
      const workerLanes = new Map(); // worker_id -> ops[]
      for (const op of execOps) {
        if (isExitOp(op.operator_name)) continue;
        const m = /\[(\w+)\]$/.exec(op.operator_name || "");
        if (m && m[1] === "io_wait") continue;
        const wid = op.worker_id ?? -1; // -1: pre-worker_id trace data, grouped into one lane
        if (!workerLanes.has(wid)) workerLanes.set(wid, []);
        workerLanes.get(wid).push(op);
      }
      const execLanes = [...workerLanes.keys()]
        .sort((a, b) => a - b)
        .map((wid) => ({ wid, spans: workerLanes.get(wid) }));
      // Everything the canvases need that isn't a span, resolved once here
      // rather than captured per lane — bindTraceLanes runs after innerHTML.
      const execLaneMeta = {
        totalDuration,
        order: [...operatorLabel.keys()], // legend order = stacking order
        colorFor: (id) => operatorColor.get(id) || traceMutedColor,
        labelFor: (id) => operatorLabel.get(id) || String(id),
      };
      const execRows = execLanes
        .map(
          ({ wid }, i) => `
        <div class="trace-row">
          <div class="trace-row-label">${wid === -1 ? "Worker (unknown)" : `Worker ${wid}`}</div>
          <div class="trace-row-bar trace-row-bar--lane"><canvas class="trace-lane-canvas" data-lane="${i}"></canvas></div>
        </div>`,
        )
        .join("");

      const swatch = (color, opacity = 1) =>
        `<span class="trace-legend-swatch" style="background:${color};opacity:${opacity}"></span>`;

      // Minimal inline SVG sparkline — no chart library for something this
      // small, same reasoning as the rest of this tab. Peak bucket gets a
      // dot; hovering the whole sparkline shows the peak rate as a tooltip.
      const sparklineSvg = (series, peakIdx, color) => {
        if (!series.length) return "";
        // Sized to sit inside a details-table row's natural (text-line)
        // height — .details-table td has no fixed row height, it sizes to
        // content, so anything taller than a text line here visibly grows
        // just this one row relative to its neighbours.
        const w = 120, h = 16, pad = 1.5;
        const max = Math.max(...series, 1e-9);
        const stepX = series.length > 1 ? (w - pad * 2) / (series.length - 1) : 0;
        const points = series
          .map((v, i) => {
            const x = pad + i * stepX;
            const y = h - pad - (v / max) * (h - pad * 2);
            return `${x.toFixed(1)},${y.toFixed(1)}`;
          })
          .join(" ");
        const peakX = pad + peakIdx * stepX;
        const peakY = h - pad - (series[peakIdx] / max) * (h - pad * 2);
        return `<svg class="trace-sparkline" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
          <polyline points="${points}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" />
          <circle cx="${peakX.toFixed(1)}" cy="${peakY.toFixed(1)}" r="1.6" fill="${color}" />
        </svg>`;
      };

      const operatorLegend = [...operatorLabel.entries()]
        .map(
          ([id, label]) =>
            `<span class="trace-legend-item">${swatch(operatorColor.get(id))}${escapeHtml(label)}</span>`,
        )
        .join("");

      // Time-share bar: one 100%-width bar, stacked by each operator's
      // share of total operator time (thread-time summed across every
      // worker, same basis as operatorDurationNs above — NOT a wall-clock
      // timeline, so segments are honestly proportions of a whole, not
      // positions in time). Same colours as the swimlanes/legend above, so
      // this reads as "the legend, sized by how much it actually cost."
      const timeShareSegs = [...operatorLabel.entries()]
        .map(([id, label]) => {
          const dur = operatorDurationNs.get(id) || 0;
          if (dur <= 0 || operatorDurationTotalNs <= 0) return "";
          const share = (100 * dur) / operatorDurationTotalNs;
          const tooltip = `${label}: ${share.toFixed(1)}% (${formatDuration(dur / 1e9)} of ${formatDuration(operatorDurationTotalNs / 1e9)} total operator time)`;
          return `<div class="trace-timeshare-seg" title="${escapeHtml(tooltip)}" style="width:${share}%;background:${operatorColor.get(id)}"></div>`;
        })
        .join("");

      const truncatedBanner = trace.truncated
        ? `<div class="trace-truncated-banner">⚠ Trace truncated — a worker's span arena filled up mid-query.
             Every count below is a floor, not a true total, and which spans got dropped is a scheduling race —
             an identical query can undercount differently on each run. This is not the query result being wrong,
             only this diagnostic view of it.</div>`
        : "";

      els.panelTrace.innerHTML = `
        <div class="trace-host">
          ${truncatedBanner}
          <table class="data-table details-table trace-stats-table">
            <tbody>
              <tr><td class="details-label">Host</td><td class="details-value mono">${escapeHtml(trace.host_info || "-")}</td></tr>
              <tr><td class="details-label">Query duration</td><td class="details-value">${formatDuration(totalDuration)}</td></tr>
              <tr><td class="details-label">Files</td><td class="details-value">${stats.total_files ?? 0}</td></tr>
              <tr><td class="details-label">Rows decoded</td><td class="details-value">${(stats.total_rows || 0).toLocaleString()}</td></tr>
              <tr><td class="details-label">Bytes downloaded</td><td class="details-value">${formatBytes(stats.total_bytes || 0)}</td></tr>
              <tr>
                <td class="details-label">Row-group pipeline (peak)</td>
                <td class="details-value">${stats.max_concurrent_queued ?? 0} waiting to be claimed / ${stats.max_concurrent_downloads ?? 0} downloading bytes / ${stats.max_concurrent_decodes ?? 0} decoding to columns</td>
              </tr>
              ${
                throughputSeries.length
                  ? `<tr>
                       <td class="details-label">Peak IO throughput</td>
                       <td class="details-value trace-throughput-cell">
                         <span title="Peak: ${escapeHtml(formatBytes(peakThroughputBps))}/s, bucket ${peakThroughputBucket + 1}/${THROUGHPUT_BUCKETS}">${escapeHtml(formatBytes(peakThroughputBps))}/s</span>
                         ${sparklineSvg(throughputSeries, peakThroughputBucket, TRACE_COLORS.download)}
                       </td>
                     </tr>`
                  : ""
              }
              ${
                queueDurations.length
                  ? `<tr>
                       <td class="details-label" title="Time each row group sat in rugo's pending_items_ deque — from being enqueued to a decode worker actually claiming it (TC_QUEUE_WAIT spans). This only times items that WERE eventually claimed; it says nothing about whether a worker/consumer was ever left with nothing to claim — see Queue stalls below for that.">Queue wait</td>
                       <td class="details-value">${formatDuration(avgQueueWaitS)} avg / ${formatDuration(maxQueueWaitS)} max</td>
                     </tr>`
                  : ""
              }
              <tr>
                <td class="details-label" title="Consumer found both the work queue AND result queue empty and had to block waiting for a worker to produce something. 0 = queue never ran dry (healthy). If not captured, tracing may not have been enabled.">Queue stalls</td>
                <td class="details-value">${stats.queue_stall_events != null ? (stats.queue_stall_events ? `${stats.queue_stall_events.toLocaleString()} events — ${formatDuration((stats.avg_queue_stall_ms || 0) / 1000)} avg / ${formatDuration((stats.max_queue_stall_ms || 0) / 1000)} max` : "0 events") : "not captured"}</td>
              </tr>
              ${
                stats.total_download_ops || stats.total_decode_ops
                  ? `<tr><td class="details-label">Avg latency</td><td class="details-value">${formatDuration((stats.avg_download_time_ms || 0) / 1000)} download / ${formatDuration((stats.avg_decode_time_ms || 0) / 1000)} decode</td></tr>`
                  : ""
              }
              ${
                roleBusyKnown && totalDuration > 0
                  ? `<tr>
                       <td class="details-label">Wall-clock busy: scan / ops / sink</td>
                       <td class="details-value" title="% of the query's wall-clock duration during which at least one worker thread was in this phase. This engine runs concurrent worker threads, so phases overlap each other in wall-clock time (e.g. scan on one thread while sink runs on another) — these are independent coverage figures, not a 100%-sum split.">${Math.round((100 * roleBusyS.source) / totalDuration)}% / ${Math.round((100 * roleBusyS.operator) / totalDuration)}% / ${Math.round((100 * roleBusyS.sink) / totalDuration)}%</td>
                     </tr>`
                  : ""
              }
            </tbody>
          </table>
          ${
            ioRows
              ? `<details class="trace-collapsible">
                   <summary class="trace-section-title">IO waterfall <span class="trace-section-count">${ops.length.toLocaleString()} row group${ops.length === 1 ? "" : "s"}</span></summary>
                   <div class="trace-legend">
                     <span class="trace-legend-item">${swatch(traceMutedColor, 0.35)}Queue wait</span>
                     <span class="trace-legend-item">${swatch(TRACE_COLORS.download)}Download</span>
                     <span class="trace-legend-item">${swatch(TRACE_COLORS.decode)}Decode</span>
                   </div>
                   <div class="trace-rows">${ioRows}</div>
                 </details>`
              : ""
          }
          ${
            execRows
              ? `<div class="trace-section-title">Operator waterfall — by worker thread</div>
                 <div class="trace-legend">${operatorLegend}</div>
                 <div class="trace-rows">${execRows}</div>`
              : ""
          }
          ${
            timeShareSegs
              ? `<div class="trace-section-title">Time by operator</div>
                 <div class="trace-timeshare-bar">${timeShareSegs}</div>`
              : ""
          }
          ${!ioRows && !execRows ? `<div class="qplan-empty">No trace activity recorded.</div>` : ""}
        </div>
      `;

      // Deferred to here because the lane canvases only exist once the markup
      // above is in the DOM, and rasterising needs their laid-out width.
      bindTraceLanes(execLanes, execLaneMeta);
    }

    // ---- Details tab ------------------------------------------------------
    // Modelled on a warehouse job page's summary (Dremio's job Overview): who
    // and when, where the time went, how much data, which datasets. Every
    // figure is already on the verbose /results payload — nothing is fetched.
    // Only COMPLETED jobs reach renderResults, so the status is always that.

    // The time breakdown. Every timing is in SECONDS: the payload's own
    // time_*_s fields, and engine_timings, which opteryx-core's
    // QueryTelemetry.as_dict converts from ns like every time_* reading.
    function jobTimingParts(payload, times) {
      const num = (v) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? n : 0;
      };
      const et = (payload && payload.engine_timings) || {};
      const planning = num(payload.time_planning_s);
      const executing = num(payload.time_executing_s);
      const engineTotal = num(payload.time_taken_s) || planning + executing;
      const valid = (d) => d instanceof Date && !Number.isNaN(d.getTime());
      const { createdAt, startedAt, finishedAt } = times || {};
      // created_at is stamped by jobs.opteryx and started/finished_at by the
      // worker — two clocks — so a small negative gap is skew, clamped to 0.
      const queued =
        valid(createdAt) && valid(startedAt)
          ? Math.max(0, (startedAt - createdAt) / 1000)
          : 0;
      const wall =
        valid(createdAt) && valid(finishedAt)
          ? Math.max(0, (finishedAt - createdAt) / 1000)
          : 0;
      // What the wall clock holds beyond queue + engine: the worker's own
      // work around the query, broken down from worker_timings.
      const other = wall ? Math.max(0, wall - queued - engineTotal) : 0;
      const wt = (payload && payload.worker_timings) || {};
      // The worker writes the result parquet while the engine's clock is still
      // running: parts flushed mid-stream land in time_executing, the final part
      // between it and time_total (which stops at the session.telemetry read).
      // Both are taken back out so Execution and the engine figure are the
      // engine's alone, and shown as their own segment.
      const resultsInStream = num(wt.write_results_in_stream);
      const results = resultsInStream + num(wt.write_results_after_stream);
      const otherSteps = [
        ["visibility filters", wt.visibility_filters],
        ["session", wt.session],
        ["telemetry", wt.telemetry],
        ["manifest", wt.write_manifest],
        ["statement reads", wt.statement_reads],
      ].map(([label, s]) => [label, num(s)]);
      // The Firestore commits stamping started_at/finished_at can't time
      // themselves, so they are what's left. Jobs from before the worker
      // recorded its steps have no worker_timings, and no breakdown.
      const otherUnmeasured = Object.keys(wt).length
        ? Math.max(0, other - otherSteps.reduce((sum, [, s]) => sum + s, 0))
        : 0;
      const teardown = Object.keys(et)
        .filter((k) => k.startsWith("time_engine_teardown_"))
        .reduce((sum, k) => sum + num(et[k]), 0);
      return {
        planning,
        executing: Math.max(0, executing - resultsInStream),
        engineTotal,
        engineOwn: Math.max(0, engineTotal - results),
        results,
        queued,
        wall,
        other,
        otherSteps,
        otherUnmeasured,
        catalog: num(et.time_binding_catalog),
        metadata: num(et.time_binding_metadata),
        connector: num(et.time_binding_connector),
        compile: num(et.time_engine_compile),
        firstRows: num(et.time_engine_first_morsel),
        teardown,
      };
    }

    // One entry per dataset the plan scanned, from the scan nodes in
    // sensor_data (the same nodes the Explain tab draws). A table scanned
    // twice (a self-join) is one entry with scans: 2. CTE references are
    // scans of the plan's own output, not datasets, so they're skipped.
    // A scan is a source, so opteryx-core's plan_telemetry fills its "in"
    // side with what it READ: records_in is the row count after row-group
    // pruning and before any pushed-down filter, and bytes_in is the bytes
    // the scan READ (read_bytes_by_scan; on telemetry older than
    // opteryx.app#588 it was the billed share). The scan's billed figure,
    // with the per-dataset minimum, is beside it as billed_bytes.
    // records_out is only a fallback for older telemetry.
    function jobScannedDatasets(sensorData) {
      const byName = new Map();
      Object.values(sensorData || {}).forEach((s) => {
        if (!isScanOperator(s) || isCteRefOperator(s)) return;
        // A Reader's config is "<dataset>" or "<dataset> AS <alias>"; only
        // the dataset belongs in a list of datasets.
        const raw = s.dataset || s.config || "";
        const name = String(raw).replace(/\s+AS\s+\S+\s*$/i, "").trim();
        if (!name) return;
        const entry = byName.get(name) || {
          name,
          scans: 0,
          rows: 0,
          bytes: 0,
          columnsRead: null,
          columnsTotal: null,
        };
        entry.scans += 1;
        entry.rows += Number(s.records_in) || Number(s.records_out) || 0;
        entry.bytes += Number(s.bytes_in) || 0;
        if (s.columns_read !== null && s.columns_read !== undefined)
          entry.columnsRead = Math.max(entry.columnsRead || 0, Number(s.columns_read) || 0);
        if (s.columns_total !== null && s.columns_total !== undefined)
          entry.columnsTotal = Number(s.columns_total) || null;
        byName.set(name, entry);
      });
      return [...byName.values()].sort((a, b) => b.rows - a.rows);
    }

    // Who wrote a job's description. The agent service records `describer`
    // as "rules" for its rule-based describer and as the provider's
    // "<name>:<model>" for an AI one; "no-one" is the default before either
    // has run. /jobs/recent also sends `llm_described`, which is all an
    // older jobs service gives. null when there's nothing to say.
    function describerKind(describer, llmDescribed) {
      const d = typeof describer === "string" ? describer.trim() : "";
      if (d === "rules")
        return { kind: "rules", icon: "list-check", label: "Described by rules" };
      if (d && d !== "no-one" && d !== "unconfigured")
        return { kind: "ai", icon: "agent", label: `Described by AI (${d})` };
      if (llmDescribed === true)
        return { kind: "ai", icon: "agent", label: "Described by AI" };
      return null;
    }

    // The description shown on the Details tab, and who wrote it. The
    // describer runs after the job is submitted, alongside it, so the
    // results payload can predate the description; the history row is
    // refreshed by the recents poll and may already have it. Whichever of
    // the two has a real description wins, the payload first.
    function jobDescriptionFor(payload) {
      const handle = payload && payload.execution_id;
      const item = handle
        ? recentCache.find((it) => it.execution_id === handle)
        : null;
      const fromPayload = meaningfulDescription(payload && payload.description);
      if (fromPayload)
        return {
          text: fromPayload,
          by: describerKind(
            payload.describer || (item && item.describer),
            item && item.llm_described,
          ),
        };
      const fromItem = meaningfulDescription(item && item.description);
      if (fromItem)
        return {
          text: fromItem,
          by: describerKind(item.describer, item.llm_described),
        };
      return { text: "", by: null };
    }

    function jobDescriptionHtml(desc) {
      if (!desc.text) return "-";
      const mark = desc.by
        ? `<span class="details-describer is-${desc.by.kind}" role="img" aria-label="${escapeHtml(desc.by.label)}" title="${escapeHtml(desc.by.label)}"><span class="icon" data-icon="${desc.by.icon}" aria-hidden="true"></span></span>`
        : "";
      return `${mark}<span class="details-description-text">${escapeHtml(desc.text)}</span>`;
    }

    function paintJobDescription(cell, desc) {
      cell.innerHTML = jobDescriptionHtml(desc);
      cell.dataset.description = desc.text;
      cell.dataset.describer = desc.by ? desc.by.label : "";
      const ic = cell.querySelector(".icon[data-icon]");
      try {
        if (ic && typeof setIcon === "function") setIcon(ic, ic.dataset.icon, 14);
      } catch (e) {
        /* non-fatal */
      }
    }

    // A recents poll can bring the description (or a better one) after the
    // Details tab was drawn. Repaint just that cell when what it would show
    // has changed; the rest of the tab is the job's and doesn't move.
    function refreshJobDescription() {
      if (!els.panelJobInfo) return;
      const cell = els.panelJobInfo.querySelector("[data-job-description]");
      if (!cell) return;
      const desc = jobDescriptionFor({
        execution_id: cell.dataset.handle,
        description: cell.dataset.payloadDescription,
        describer: cell.dataset.payloadDescriber,
      });
      if (
        desc.text === (cell.dataset.description || "") &&
        (desc.by ? desc.by.label : "") === (cell.dataset.describer || "")
      )
        return;
      paintJobDescription(cell, desc);
    }

    // Which size of host ran the job, from the CPU count the worker stamps on
    // it. Sizes by vCPU: tiny 2, small 4, regular 16, large 32; any other
    // count is shown as the bare number. "" for jobs run before it was stamped.
    function jobHostLabel(payload) {
      const host = (payload && payload.worker_host) || {};
      const vcpu = Number(host.vcpu);
      if (!vcpu) return "";
      const names = { 2: "tiny", 4: "small", 16: "regular", 32: "large" };
      const ram = Number(host.ram_gb);
      return (
        (names[vcpu] ? `${names[vcpu]} ` : "") +
        `<span class="details-muted">${names[vcpu] ? "· " : ""}${vcpu} CPU${ram ? ` · ${ram.toLocaleString(undefined, { maximumFractionDigits: 1 })} GB RAM` : ""}</span>`
      );
    }

    function renderJobDetails(payload, columns, times) {
      if (!els.panelJobInfo) return;
      const t = jobTimingParts(payload, times);
      const datasets = jobScannedDatasets(payload.sensor_data);
      const { createdAt, startedAt } = times || {};
      // bytes_processed is the BILLED figure (jobs fills it from billing_bytes);
      // read_bytes is what the plan read, absent on jobs run before #588.
      const bytesProcessed = payload.bytes_processed || 0;
      const readBytes = payload.read_bytes == null ? null : Number(payload.read_bytes);
      const sizeEstimate = payload.total_size_estimate || 0;
      const totalRows = payload.total_rows || 0;
      const count = (n, word) =>
        `${Number(n).toLocaleString()} ${word}${Number(n) === 1 ? "" : "s"}`;
      const row = (label, value, opts = {}) =>
        `<tr><td class="details-label"${opts.title ? ` title="${escapeHtml(opts.title)}"` : ""}>${label}</td><td class="details-value${opts.mono ? " mono" : ""}">${value}</td></tr>`;
      const muted = (parts) => {
        const kept = parts.filter(Boolean);
        return kept.length
          ? ` <span class="details-muted">· ${kept.join(" · ")}</span>`
          : "";
      };
      const part = (label, s) => (s > 0 ? `${label} ${formatDuration(s)}` : "");

      // Total is the wall clock from submit to results ready when both
      // stamps exist; the engine's own share is then stated beside it.
      const total = t.wall || t.queued + t.engineTotal;
      const engineNote =
        t.wall && t.wall - t.engineOwn > 0.005
          ? muted([`${formatDuration(t.engineOwn)} in the engine`])
          : "";

      const segments = [
        {
          key: "queued",
          label: "Queued",
          s: t.queued,
          title: "From submitting the query to a worker picking it up.",
          detail: "",
        },
        {
          key: "planning",
          label: "Planning",
          s: t.planning,
          title: "Parsing, binding and optimising the query, including catalog and metadata lookups.",
          detail: muted([
            part("catalog", t.catalog),
            part("metadata", t.metadata),
            part("connector", t.connector),
          ]),
        },
        {
          key: "execution",
          label: "Execution",
          s: t.executing,
          title: "Running the plan: compiling it, reading data and computing the result.",
          detail: muted([
            part("compile", t.compile),
            t.firstRows > 0 ? `first rows after ${formatDuration(t.firstRows)}` : "",
            part("teardown", t.teardown),
          ]),
        },
        {
          key: "results",
          label: "Writing results",
          s: t.results,
          title: "The worker writing the result to storage as parquet files.",
          detail: "",
        },
        {
          key: "other",
          label: "Other",
          s: t.other > 0.001 ? t.other : 0,
          title: "Time the worker spent outside the query engine: setting up the session, writing the results manifest and recording the job.",
          detail: muted([
            ...t.otherSteps.map(([label, s]) => part(label, s)),
            part("unmeasured", t.otherUnmeasured),
          ]),
        },
      ];
      // Planning and Execution always get a row (a 0 is itself an answer);
      // Queued, Writing results and Other only when there's something in them.
      const shown = segments.filter(
        (seg) => seg.s > 0 || seg.key === "planning" || seg.key === "execution",
      );
      const barTotal = shown.reduce((sum, seg) => sum + seg.s, 0);
      const bar = barTotal
        ? `<div class="details-timebar" role="img" aria-label="${escapeHtml(
            shown.map((seg) => `${seg.label} ${formatDuration(seg.s)}`).join(", "),
          )}">${shown
            .filter((seg) => seg.s > 0)
            .map(
              (seg) =>
                `<span class="tb-${seg.key}" style="flex-grow:${seg.s / barTotal}" title="${seg.label} ${formatDuration(seg.s)}"></span>`,
            )
            .join("")}</div>`
        : "";
      const timeRows = shown
        .map((seg) =>
          row(
            `<span class="details-swatch tb-${seg.key}" aria-hidden="true"></span>${seg.label}`,
            `${formatDuration(seg.s)}${seg.detail}`,
            { title: seg.title },
          ),
        )
        .join("");

      const rowsRead = datasets.reduce((sum, d) => sum + d.rows, 0);
      const datasetRows = datasets
        .map((d) =>
          row(
            `<span class="details-name">${escapeHtml(d.name)}</span>`,
            `${count(d.rows, "row")}${muted([
              d.bytes ? formatBilledBytes(d.bytes) : "",
              d.columnsRead !== null && d.columnsTotal
                ? `${d.columnsRead.toLocaleString()} of ${count(d.columnsTotal, "column")}`
                : "",
              d.scans > 1 ? `scanned ${d.scans} times` : "",
            ])}`,
          ),
        )
        .join("");

      els.panelJobInfo.innerHTML = `
          <table class="data-table details-table">
            <tbody>
              <tr><td class="details-label">Description</td><td class="details-value details-description" data-job-description data-handle="${escapeHtml(payload.execution_id || "")}" data-payload-description="${escapeHtml(payload.description || "")}" data-payload-describer="${escapeHtml(payload.describer || "")}"></td></tr>
              ${row("Status", `<span class="status-pill ok"><span class="dot"></span>Completed</span>`)}
              ${row("Job ID", escapeHtml(payload.execution_id || "-"), { mono: true })}
              ${row("User", escapeHtml(payload.submitted_by || "-"))}
              ${row("Started", formatDateTime(startedAt || createdAt))}
              ${row("Total time", `${formatDuration(total)}${engineNote}`)}
              ${jobHostLabel(payload) ? row("Host", jobHostLabel(payload), { title: "The size of host that ran this query: tiny 2 CPU, small 4, regular 16, large 32." }) : ""}
            </tbody>
          </table>
          <div class="details-section">Where the time went</div>
          ${bar}
          <table class="data-table details-table">
            <tbody>${timeRows}</tbody>
          </table>
          <div class="details-section">Data</div>
          <table class="data-table details-table">
            <tbody>
              ${row("Data billed", formatBilledBytes(bytesProcessed), { title: "What this run counts against your allowance and is charged. Each dataset a query reads is billed at least 10 MB." })}
              ${readBytes != null && readBytes !== bytesProcessed ? row("Data read", formatBilledBytes(readBytes)) : ""}
              ${datasets.length ? row("Rows read", rowsRead.toLocaleString(), { title: "Rows the scans read: after skipping row groups that couldn't match, before filtering." }) : ""}
              ${row("Result", `${count(totalRows, "row")} · ${count(columns.length, "column")} · ${formatBytes(sizeEstimate)}`)}
            </tbody>
          </table>
          ${
            datasets.length
              ? `<div class="details-section">Datasets</div>
          <table class="data-table details-table">
            <tbody>${datasetRows}</tbody>
          </table>`
              : ""
          }
          <div class="details-actions">
            <button type="button" class="btn btn-ghost" data-download-profile title="Everything on this tab and the Explain tab, as JSON — without the result rows">
              <span class="icon" data-icon="download" aria-hidden="true"></span>Download profile
            </button>
          </div>
        `;

      const descCell = els.panelJobInfo.querySelector("[data-job-description]");
      if (descCell) paintJobDescription(descCell, jobDescriptionFor(payload));

      const btn = els.panelJobInfo.querySelector("[data-download-profile]");
      if (btn) {
        const ic = btn.querySelector(".icon[data-icon]");
        try {
          if (ic && typeof setIcon === "function") setIcon(ic, ic.dataset.icon, 14);
        } catch (e) {
          /* non-fatal */
        }
        btn.addEventListener("click", () => downloadJobProfile(payload));
      }
    }

    // The verbose /results payload minus the result rows — the job's
    // timings, plan telemetry (sensor_data/edges), IO diagnostics and, for a
    // data_admin, its trace. Saved locally; nothing is fetched.
    function downloadJobProfile(payload) {
      const { data, next_page, ...profile } = payload || {};
      const blob = new Blob([JSON.stringify(profile, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `opteryx-profile-${profile.execution_id || "job"}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }

    function renderExecutionPlan(payload) {
      if (!els.panelGraph) return;
      const sensorData = (payload && payload.sensor_data) || {};
      const edges = (payload && payload.edges) || [];

      // A single-operator plan (e.g. a bare "SELECT * FROM x LIMIT n" with
      // no filter/join/sort to connect) legitimately has zero edges — only
      // an empty sensorData means there's really no plan to show.
      if (!Object.keys(sensorData).length) {
        els.panelGraph.innerHTML = `<div class="qplan-empty"><span class="inline-block icon" data-icon="diagram-2" aria-hidden="true" style="display:block;margin:0 auto 8px;width:36px;height:36px;transform:rotate(90deg)"></span><div>No execution plan available.</div></div>`;
        try {
          const ic = els.panelGraph.querySelector(".icon[data-icon]");
          if (ic && typeof setIcon === "function") setIcon(ic, ic.dataset.icon);
        } catch (e) {}
        return;
      }

      const tree = buildPlanTree(sensorData, edges);
      if (!tree) {
        els.panelGraph.innerHTML = `<div class="qplan-empty">Couldn't build the execution plan tree.</div>`;
        return;
      }

      els.panelGraph.innerHTML = `
          <div class="qplan-host execution-graph-host">
            <div class="qtree-wrap"></div>
          </div>
        `;

      // Total is the sum of every node's own harvested self_time — the
      // definitive per-operator record, not a value parsed out of a
      // diagram string. The duration bar is relative to the single
      // slowest node instead, so that node's bar reads full.
      let totalNs = 0;
      let maxId = null;
      let maxNs = 0;
      Object.keys(sensorData).forEach((id) => {
        const { durationNs } = planNodeParts(sensorData, id);
        totalNs += durationNs;
        if (durationNs > maxNs) {
          maxNs = durationNs;
          maxId = id;
        }
      });
      const ctx = { totalNs, maxId, maxNs };

      const viewport = els.panelGraph.querySelector(".qtree-wrap");
      const seen = new Set();
      __lastSelectedPlanNode = null;
      __lastSelectedPlanNodeDetails = null;
      tree.roots.forEach((rootId) => {
        const el = buildPlanTreeItem(sensorData, tree, rootId, seen, ctx);
        if (el) viewport.appendChild(el);
      });
    }

    // opts.focusResults — force the Results tab to the front. Only explicit
    // user actions (opening a recent query) set this. A run that completes in
    // the background must NOT steal the view: the user may have moved to the
    // Chart or Job Info tab while it executed, and yanking them back to
    // Results mid-read is the same "view jumped" bug that runSql() already
    // takes care to avoid on submit. Results is the default-active tab, so the
    // ordinary first-run flow still lands there without any switch.
    function flushSecondaryPanels() {
      const draw = pendingSecondaryPanels;
      pendingSecondaryPanels = null;
      if (draw) {
        try {
          draw();
        } catch (e) {
          console.error("Drawing Details/Explain failed", e);
        }
      }
    }

    function renderResults(payload, handle, opts = {}) {
      if (!els.resultsTable) return;
      // Results are about to fill a panel that's collapsed while the editor is
      // maximized. Drop out of that state here, when rows actually land,
      // rather than on run — the view isn't supposed to jump the moment you
      // press Run.
      // Not for a re-read of the same result at a new row limit: nothing new
      // landed, so the view stays as the user left it.
      if (!opts.sameResult) setEditorMaximized(false);
      // Only reached with a fetched, non-expired results payload — the one
      // reliable point to flip the download/copy actions back on.
      setResultsActionsAvailable(true);
      // Normalize once so the many `payload.<field>` reads below can't throw on
      // a null/undefined payload (e.g. a failed fetchResultsByUrl); they were a
      // mix of `payload?.x` and bare `payload.x` before.
      payload = payload || {};
      const columns = Array.isArray(payload.data) ? payload.data : [];
      lastResultsPayload = payload;
      const rowCount = columns.length
        ? Math.max(...columns.map((c) => (c.values || []).length))
        : 0;
      const totalRows = payload?.total_rows || rowCount;
      lastResultColumns = columns;
      populateChartFieldPickers(columns);

      // First rows for a shared link that carried a chart: show the chart,
      // which is what the sender was looking at. Only for that statement —
      // edit the SQL first and it's a different query with no chart attached.
      if (
        pendingSharedChartTab &&
        sharedLinkChart &&
        editor &&
        chartConfigKeyFor(editor.getValue()) ===
          chartConfigKeyFor(sharedLinkChart.sql)
      ) {
        pendingSharedChartTab = false;
        try {
          switchTab("chart");
        } catch (e) {}
      } else if (opts.focusResults) {
        try {
          switchTab("results");
        } catch (e) {}
      } else if (
        els.panelChart &&
        !els.panelChart.classList.contains("hidden")
      ) {
        // Staying put on the Chart tab — redraw it against the new rows,
        // which switchTab("chart") would otherwise have done for us. The
        // Job Info and Execution Plan panels are rewritten unconditionally
        // further down, so they need no equivalent.
        try {
          renderChart();
        } catch (e) {
          /* non-fatal */
        }
      }
      const createdAt = payload?.created_at
        ? new Date(payload.created_at)
        : null;
      const startedAt = payload?.started_at
        ? new Date(payload.started_at)
        : null;
      const finishedAt = payload?.finished_at
        ? new Date(payload.finished_at)
        : null;

      const timePart =
        createdAt && !Number.isNaN(createdAt)
          ? createdAt.toLocaleTimeString("en-US", {
              hour12: false,
              hour: "2-digit",
              minute: "2-digit",
            })
          : "just now";

      if (els.resultsMeta) {
        els.resultsMeta.textContent = `Refreshed ${timePart}`;
        els.resultsMeta.className =
          "text-xs font-bold text-slate-500 uppercase tracking-wide";
      }

      if (els.resultsFooter) {
        els.resultsFooter.classList.remove("hidden");
      }

      // Populate page-footer status bar
      const colCount = columns.length;
      const statusSepRowsEl = document.getElementById("status-sep-rows");
      const statusSepEl = document.getElementById("status-sep-scan");
      if (els.statusRows) {
        setResultsStatusRows(rowCount, totalRows, colCount);
        // Show separator between query-status and status-rows if query-status has content
        if (statusSepRowsEl) {
          const qs = document.getElementById("query-status");
          statusSepRowsEl.style.display = qs && qs.textContent ? "" : "none";
        }
      }
      if (els.statusScan) {
        // The engine's whole time (planning + execution), the same figure
        // the Details tab calls "in the engine" — not execution alone.
        const engineTime =
          Number(payload.time_taken_s) ||
          (Number(payload.time_planning_s) || 0) +
            (Number(payload.time_executing_s) || 0);
        const bytesProcessed = payload.bytes_processed || 0;
        const parts = [];
        if (engineTime) parts.push(formatDuration(engineTime));
        if (bytesProcessed) parts.push(formatBilledBytes(bytesProcessed));
        parts.push(`Refreshed ${timePart}`);
        els.statusScan.textContent = parts.join(" · ");
        // The run just billed against today's allowance; the bar above the
        // editor should show what is left now.
        document.dispatchEvent(new CustomEvent("opteryx:estimate-inputs-changed"));
        if (statusSepEl) statusSepEl.style.display = "";
      }

      // Details and Explain are drawn AFTER the results table has painted.
      // Results is why the query was run; someone reading the plan is
      // already in an exception flow and can wait a frame. If one of those
      // tabs is the one open, draw it now instead; and switchTab flushes the
      // pending draw if either is opened before it runs (see
      // flushSecondaryPanels). Each render replaces the previous pending one,
      // so a stale job's panels are never drawn over a newer job's.
      const drawSecondaryPanels = () => {
        if (els.panelJobInfo) {
          renderJobDetails(payload, columns, { createdAt, startedAt, finishedAt });
        }
        if (els.panelGraph) renderExecutionPlan(payload);
      };
      if (els.panelGraph) lastExecutionPayload = payload;
      const secondaryVisible = [els.panelJobInfo, els.panelGraph].some(
        (p) => p && !p.classList.contains("hidden"),
      );
      if (secondaryVisible) {
        pendingSecondaryPanels = null;
        drawSecondaryPanels();
      } else {
        pendingSecondaryPanels = drawSecondaryPanels;
        requestAnimationFrame(() => setTimeout(flushSecondaryPanels, 0));
      }

      // Handle Messages (Warnings) — once per result, not again when the
      // same result is re-read at a new row limit.
      if (!opts.sameResult && payload.messages && payload.messages.length > 0) {
        const msgText = payload.messages
          .map((m) => {
            if (typeof m === "string") return m;
            if (m && m.message) return m.message;
            return JSON.stringify(m);
          })
          .join("\n");
        showInfo(msgText); // Amber banner for warnings
      }

      // Trace tab — visible to every data_admin regardless of this job (see
      // app.js's /me handling, which toggles #tab-trace's hidden class once
      // entitlements are known — independent of any query having run).
      // has_trace only decides what THIS job's tab shows once clicked: a
      // real waterfall, or "no trace captured for this job". The waterfall's
      // data arrives here too — jobs.opteryx splices it into the verbose
      // results payload for data_admins, so opening the tab costs no extra
      // request. A new query invalidates whatever was previously shown so a
      // stale trace can't linger for a job that has none.
      if (els.panelTrace) els.panelTrace.innerHTML = initialPanelTraceHTML;
      tracePanelHandle = null;
      if (els.panelReplay) els.panelReplay.innerHTML = initialPanelReplayHTML;
      replayPanelHandle = null;
      activeJobHasTrace = !!payload.has_trace;
      activeJobTrace = payload.trace || null;
      // Staying put on Trace/Replay (results landed without focusResults) —
      // redraw for this job, the way the Chart tab does above. Without this
      // the panel sat on its intro copy until the tab was clicked again.
      if (els.panelTrace && !els.panelTrace.classList.contains("hidden")) loadTracePanel();
      if (els.panelReplay && !els.panelReplay.classList.contains("hidden")) loadReplayPanel();

      resetResultsFind(rowCount, totalRows);
      els.resultsTable.innerHTML = "";

      if (!columns.length) {
        const emptyState = document.createElement("div");
        emptyState.className = "p-8 text-center text-sm text-slate-400";
        emptyState.textContent =
          "Query completed but no rows were returned to display. ";
        els.resultsTable.appendChild(emptyState);
        return;
      }

      if (rowCount === 0) {
        // Columns came back (it's a SELECT-shaped result), just zero rows —
        // distinct from the no-columns case above: this is a successful
        // query, not an empty/no-result-set one, so say so explicitly rather
        // than rendering a table with headers and no body.
        const emptyState = document.createElement("div");
        emptyState.className = "p-8 text-center text-sm text-slate-400";
        emptyState.textContent =
          "Query ran successfully — no records matched.";
        els.resultsTable.appendChild(emptyState);
        return;
      }

      // Whether a value right-aligns as a cell (numbers, booleans, and
      // timestamp-like strings — see the identical checks in the per-row
      // loop below). Headers use this on a representative value so a
      // column's label lines up with its own cells instead of always
      // sitting left-aligned over right-aligned numbers.
      const isRightAlignedValue = (val, colType) => {
        if (val === null || val === undefined) return false;
        if (typeof val === "boolean" || typeof val === "number") return true;
        if (typeof val === "object") return false;
        return isTemporalCell(colType, val);
      };

      const table = document.createElement("table");
      table.className = "data-table";

      const thead = document.createElement("thead");
      const headerRow = document.createElement("tr");

      // Row counter header
      const thCounter = document.createElement("th");
      thCounter.className = "row-num-head";
      thCounter.textContent = "";
      headerRow.appendChild(thCounter);

      const sortHere =
        resultsSort && resultsSort.handle === handle ? resultsSort : null;
      columns.forEach((col) => {
        const th = document.createElement("th");
        th.textContent = col.name || "column";
        th.dataset.colType = col.type || "";
        th.style.cursor = "pointer";
        // Click to sort (see sortResultsBy). The arrow is CSS on aria-sort,
        // so th.textContent stays the bare name.
        if (isSortableColumnName(col.name)) {
          th.classList.add("is-sortable");
          th.title = "Sort by this column";
          if (sortHere && sortHere.column === col.name)
            th.setAttribute("aria-sort", sortHere.desc ? "descending" : "ascending");
        }
        const firstValue = Array.isArray(col.values)
          ? col.values.find((v) => v !== null && v !== undefined)
          : undefined;
        if (isRightAlignedValue(firstValue, (col.type || "").toUpperCase()))
          th.classList.add("num-head");
        // Copy-the-name button, shown on header hover. Empty (the glyph is a
        // CSS mask) so th.textContent stays the bare column name — the
        // filter, inspector and copy-row code all read it.
        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "th-copy";
        copyBtn.title = "Copy column name";
        copyBtn.setAttribute("aria-label", "Copy column name");
        th.appendChild(copyBtn);
        headerRow.appendChild(th);
      });
      // Trailing cell of every row: the open-in-inspector icon (see .row-end
      // in studio.css).
      const thEnd = document.createElement("th");
      thEnd.className = "row-end-head";
      headerRow.appendChild(thEnd);
      thead.appendChild(headerRow);

      const tbody = document.createElement("tbody");
      columns.forEach((col, colIndex) => {
        if (!Array.isArray(col.values)) columns[colIndex].values = [];
      });
      // Widest fraction per temporal column, so whole-second values (which
      // arrive with no fraction) pad out and the column reads as one width.
      const fractionDigitsByCol = columns.map((col) => {
        const colType = (col.type || "").toUpperCase();
        let widest = 0;
        for (let r = 0; r < rowCount; r += 1) {
          const v = col.values[r];
          if (isTemporalCell(colType, v))
            widest = Math.max(widest, temporalFractionDigits(v));
        }
        return widest;
      });
      resultsPaging = {
        handle,
        payload,
        fractionDigitsByCol,
        loading: false,
        done: rowCount === 0 || rowCount >= totalRows,
      };

      table.appendChild(thead);
      table.appendChild(tbody);
      const wrap = document.createElement("div");
      wrap.className = "table-wrap";
      wrap.appendChild(table);
      els.resultsTable.appendChild(wrap);
      startGridView({ table, tbody, wrap, columns, fractionDigitsByCol, count: rowCount });
      // A pane taller than the first page wants the next one without a scroll.
      requestAnimationFrame(maybeLoadMoreResults);
    }

    // ---- Virtual rows ----------------------------------------------------------
    // The grid's <tbody> holds only the rows near the viewport, between two
    // spacer rows that stand in for the rest at the measured row height (rows
    // are one line: cells don't wrap). Every row's values stay in `columns`,
    // so a row off screen can still be read: gridRow builds it, unattached, for
    // the code that reads a row's cells (the inspector, copy as JSON), and
    // Find indexes the values rather than the page. Anything that marks rows -
    // the inspector's selection, Find's matches - is re-applied each time the
    // window moves (decorateGridWindow).
    const GRID_OVERSCAN = 40; // rows drawn past each edge of the viewport
    const GRID_DEFAULT_ROW_HEIGHT = 30; // until the first row is measured
    let gridView = null;
    let gridFrame = 0;

    function startGridView({ table, tbody, wrap, columns, fractionDigitsByCol, count }) {
      gridView = {
        table,
        tbody,
        wrap,
        columns,
        fractionDigitsByCol,
        count,
        start: 0,
        end: 0,
        rowHeight: GRID_DEFAULT_ROW_HEIGHT,
        measured: false,
      };
      renderGridWindow(true);
    }

    function gridRowCount() {
      return gridView && gridView.table.isConnected ? gridView.count : 0;
    }

    // The result row a grid <tr> draws, or -1 for a spacer (or anything else).
    function gridRowIndex(tr) {
      const r = tr && tr.dataset ? Number(tr.dataset.row) : NaN;
      return Number.isInteger(r) && tr.dataset.row !== "" ? r : -1;
    }

    // The drawn <tr> of row `r`, or null when it is outside the window.
    function gridRowEl(r) {
      const v = gridView;
      if (!v || r < v.start || r >= v.end) return null;
      return v.tbody.rows[r - v.start + 1] || null; // +1: the top spacer
    }

    // Row `r` of `table`, drawn or not: a row outside the window is built for
    // the caller and never attached.
    function gridRow(table, r) {
      const v = gridView;
      if (!v || v.table !== table) return (table.tBodies[0] && table.tBodies[0].rows[r]) || null;
      if (r < 0 || r >= v.count) return null;
      return gridRowEl(r) || buildResultRow(v.columns, r, v.fractionDigitsByCol);
    }

    function gridSpacer(height, span) {
      const tr = document.createElement("tr");
      tr.className = "grid-spacer";
      tr.setAttribute("aria-hidden", "true");
      const td = document.createElement("td");
      td.colSpan = span;
      td.style.height = `${height}px`;
      tr.appendChild(td);
      return tr;
    }

    // Draw the rows around the viewport, unless they are drawn already.
    function renderGridWindow(force = false) {
      const v = gridView;
      if (!v || !v.table.isConnected) return;
      const rh = v.rowHeight;
      const head = v.table.tHead ? v.table.tHead.offsetHeight : 0;
      const top = Math.max(0, v.wrap.scrollTop - head);
      const first = Math.min(v.count, Math.floor(top / rh));
      const last = Math.min(v.count, Math.ceil((top + v.wrap.clientHeight) / rh) + 1);
      if (!force && first >= v.start && last <= v.end) return;
      const start = Math.max(0, first - GRID_OVERSCAN);
      const end = Math.min(v.count, last + GRID_OVERSCAN);
      const span = v.columns.length + 2;
      const frag = document.createDocumentFragment();
      frag.appendChild(gridSpacer(start * rh, span));
      for (let r = start; r < end; r += 1)
        frag.appendChild(buildResultRow(v.columns, r, v.fractionDigitsByCol));
      frag.appendChild(gridSpacer((v.count - end) * rh, span));
      v.tbody.replaceChildren(frag);
      v.start = start;
      v.end = end;
      // The real row height, from the first drawn row; drawn again at it, as
      // every spacer and offset is in rows of this height.
      if (!v.measured && end > start) {
        const h = v.tbody.rows[1].getBoundingClientRect().height;
        v.measured = true;
        if (h > 0 && Math.abs(h - rh) > 0.5) {
          v.rowHeight = h;
          renderGridWindow(true);
          return;
        }
      }
      if (!v.widthsHeld) holdGridColumnWidths(v);
      decorateGridWindow();
    }

    // Columns size to the rows drawn, which change as the window moves; hold
    // each at no less than its first width so scrolling doesn't make the grid
    // twitch. A wider value further down can still widen its column.
    function holdGridColumnWidths(v) {
      v.widthsHeld = true;
      if (!v.table.tHead) return;
      Array.from(v.table.tHead.rows[0].cells).forEach((th) => {
        const w = th.getBoundingClientRect().width;
        if (w > 0) th.style.minWidth = `${Math.ceil(w)}px`;
      });
    }

    // The grid has grown (infinite scroll): the bottom spacer is now taller.
    function growGridView(count) {
      if (!gridView) return;
      gridView.count = count;
      renderGridWindow(true);
    }

    // Bring row `r` into the viewport and draw it; its <tr>, or null.
    function scrollGridToRow(r) {
      const v = gridView;
      if (!v || r < 0 || r >= v.count) return null;
      const head = v.table.tHead ? v.table.tHead.offsetHeight : 0;
      const rowTop = head + r * v.rowHeight;
      const rowBottom = rowTop + v.rowHeight;
      if (rowTop < v.wrap.scrollTop + head) v.wrap.scrollTop = rowTop - head;
      else if (rowBottom > v.wrap.scrollTop + v.wrap.clientHeight)
        v.wrap.scrollTop = rowBottom - v.wrap.clientHeight;
      renderGridWindow();
      return gridRowEl(r);
    }

    // Infinite scroll asks for the next page once the bottom of the viewport is
    // this far into the last page loaded, so the page has usually arrived by
    // the time the reader gets to the end of this one.
    const LOAD_MORE_AT = 0.7;

    function nearLoadedEnd(wrap) {
      const v = gridView;
      if (!v || v.wrap !== wrap || !v.count) return false;
      const head = v.table.tHead ? v.table.tHead.offsetHeight : 0;
      const lastVisible = (wrap.scrollTop + wrap.clientHeight - head) / v.rowHeight;
      const page = Math.min(v.count, resultPageSize(v.count - RESULT_FIRST_PAGE));
      return lastVisible >= v.count - page * (1 - LOAD_MORE_AT);
    }

    function maybeLoadMoreResults() {
      if (gridView && nearLoadedEnd(gridView.wrap)) loadMoreResults();
    }

    function scheduleGridWindow() {
      if (gridFrame) return;
      gridFrame = requestAnimationFrame(() => {
        gridFrame = 0;
        renderGridWindow();
      });
    }

    // Marks that belong to rows, put back on whichever rows are now drawn.
    function decorateGridWindow() {
      const v = gridView;
      if (!v) return;
      if (inspectorIsOpen() && inspector.table === v.table) {
        const tr = gridRowEl(inspector.row);
        if (tr) {
          tr.classList.add("insp-row");
          if (tr.cells[inspector.col]) tr.cells[inspector.col].classList.add("insp-cell");
        }
      }
      paintFindWindow();
    }

    // One body row of the results grid: row `r` of `columns`. Used by
    // renderResults and by infinite scroll's appendResultRows, so a row looks
    // the same whichever page brought it.
    function buildResultRow(columns, r, fractionDigitsByCol) {
      const tr = document.createElement("tr");
      tr.dataset.row = String(r);

      // Row counter cell
      const tdCounter = document.createElement("td");
      tdCounter.className = "row-num";
      tdCounter.textContent = String(r + 1).padStart(2, "0");
      tr.appendChild(tdCounter);

      columns.forEach((col, colIndex) => {
        const val = col.values && col.values.length > r ? col.values[r] : null;
        tr.appendChild(buildResultCell(col, val, fractionDigitsByCol[colIndex]));
      });
      const tdEnd = document.createElement("td");
      tdEnd.className = "row-end";
      tdEnd.title = "Open row in inspector";
      tr.appendChild(tdEnd);
      return tr;
    }

    // A severity value gets Explore's mark: a small square in the severity
    // scale's colour beside the word, which stays as stored. Only in a
    // column whose name says it's a severity (severity, cvss_v4_severity,
    // priority, risk, …), so an attribute that happens to read HIGH --
    // privileges_required, attack_complexity -- stays plain, as in Explore.
    const SEVERITY_RANK = { CRITICAL: 5, HIGH: 4, MEDIUM: 3, MODERATE: 3, LOW: 2, INFO: 1, INFORMATIONAL: 1, NONE: 0 };
    const SEVERITY_COL = /(^|_)(severity|sev|priority|risk|level|rating)$/i;
    function severityRank(col, val) {
      if (typeof val !== "string" || !SEVERITY_COL.test(col.name || "")) return null;
      const r = SEVERITY_RANK[val.trim().toUpperCase()];
      return r === undefined ? null : r;
    }

    // One data cell: `val` of column `col`, drawn as the grid draws it. Find's
    // index reads a cell's text from here too, so it matches what is shown.
    function buildResultCell(col, val, fractionDigits) {
      const td = document.createElement("td");

      const colType = (col.type || "").toUpperCase();
      let displayVal = String(val);
      let isNum = false;
      let isTruncatable = false;
      let isJson = false;
      let fullValue = null;
      let isTemporal = false;

      if (val === null || val === undefined) {
        displayVal = "null";
        td.className = "null";
      } else if (typeof val === "boolean") {
        td.className = "num-cell italic";
        isNum = true;
      } else if (typeof val === "number") {
        td.className = "num-cell";
        isNum = true;
      } else if (typeof val === "object") {
        // STRUCT/JSON/ARRAY values: same truncate-with-expand-icon
        // treatment as long VARCHAR, otherwise these dump as one huge
        // unbroken line that blows out the row height. Modal gets the
        // pretty-printed form since it has room to show structure.
        displayVal = JSON.stringify(val);
        isTruncatable = true;
        isJson = true;
        fullValue = JSON.stringify(val, null, 2);
      } else if (isTemporalCell(colType, val)) {
        // DATE, TIME and TIMESTAMP: numbers' treatment (mono, right-
        // aligned) plus faint separators — see appendTemporalText.
        isTemporal = true;
        isNum = true;
        displayVal = displayVal.replace("T", " ");
      } else if (
        typeof val === "string" &&
        (/VARIANT|ARRAY|JSON|STRUCT/.test(colType) || looksLikeJsonText(val))
      ) {
        // JSON that arrives as text — a VARIANT column, or a VARCHAR
        // holding a serialized object/array — gets the same inspector
        // views as a native struct.
        isTruncatable = true;
        isJson = true;
        fullValue = displayVal;
      } else if (
        colType.includes("VARBINARY") ||
        colType.includes("BINARY")
      ) {
        td.className = "bin-cell";
        isTruncatable = true;
        fullValue = displayVal;
      } else if (colType.includes("VARCHAR") || colType.includes("NVARCHAR")) {
        isTruncatable = true;
        fullValue = displayVal;
      } else if (colType.includes("INTERVAL")) {
        td.className = "italic";
      }

      if (isTemporal) {
        appendTemporalText(td, displayVal, fractionDigits);
      } else if (isTruncatable) {
        // Every cell in a truncatable column gets the same max-width
        // box, whether or not THIS row's value is long enough to
        // overflow it — a table column has one shared width. A long
        // value ends in an ellipsis; clicking the cell shows it whole in
        // the inspector, which reads data-full-value.
        td.className = (td.className ? td.className + " " : "") + "truncated-cell";
        td.dataset.fullValue = fullValue;
        td.dataset.colName = col.name || "";
        td.dataset.colType = col.type || "";
        if (isJson) td.dataset.json = "1";

        // Text + icon live in an inner flex row; the td itself must
        // stay a table-cell (see .truncated-cell in studio.css).
        const inner = document.createElement("div");
        inner.className = "truncated-cell-inner";
        const sev = severityRank(col, val);
        if (sev !== null) {
          const mark = document.createElement("i");
          mark.className = `sev-mark r${sev}`;
          mark.setAttribute("aria-hidden", "true");
          inner.appendChild(mark);
        }
        const textSpan = document.createElement("span");
        textSpan.className = "truncated-cell-text";
        appendValueText(textSpan, displayVal);
        inner.appendChild(textSpan);
        td.appendChild(inner);
      } else {
        appendValueText(td, displayVal);
      }

      td.title = displayVal; // Hover to show full value
      if (isNum && !td.className) td.className = "num-cell";
      td.style.cursor = "pointer";
      // Double-click (open in the inspector) and the right-click menu are
      // delegated listeners on els.resultsTable (see setup near the els
      // object), not attached here.
      return td;
    }

    function normalizeApiPath(urlOrPath) {
      if (!urlOrPath) return null;
      try {
        const base = (
          typeof jobsBaseURL !== "undefined" ? jobsBaseURL : ""
        ).replace(/\/$/, "");
        const u = new URL(urlOrPath, base);
        return `${u.pathname}${u.search || ""}`;
      } catch (e) {
        return urlOrPath;
      }
    }

    async function fetchStatus(handle, statusUrl) {
      const path = statusUrl
        ? normalizeApiPath(statusUrl)
        : `/api/v1/jobs/${handle}/status`;
      return await jobsApi.get(path);
    }

    // A finished job's rows come from odata (/api/v4/job/{id}), which reads
    // them in the job's own order; jobs.opteryx's /results answers the rest -
    // status, columns, timings, plan - asked for with num_rows=0. This puts
    // odata's rows into that payload in the shape /results gives them: each
    // column of `data` with its `values`. Rows are never read from the jobs
    // API: when odata cannot read a job, `null` here means the page fails.
    // The column the worker numbers a result's rows in, 0-based, and that
    // odata orders an unsorted read by (and hides). Paging on it lets odata
    // skip whole files below the cut, where $skip reads everything before it.
    const RESULT_ROW_NUMBER_COLUMN = "__opteryx_row_number";

    // One page of a job's rows from odata, as row objects, or null if odata
    // could not read them. `after`: the number of rows already shown, for the
    // next page (see loadMoreResults).
    async function fetchOdataRows(handle, after = 0) {
      try {
        const odataBase =
          OPTERYX_CONFIG.ODATA_BASE_URL || "https://odata.opteryx.app/api/v4";
        let url = `${odataBase}/job/${encodeURIComponent(handle)}?$top=${resultPageSize(after)}`;
        const sort =
          resultsSort && resultsSort.handle === handle ? resultsSort : null;
        if (sort)
          url += `&$orderby=${encodeURIComponent(`${sort.column} ${sort.desc ? "desc" : "asc"}`)}`;
        if (after > 0)
          url += sort
            ? `&$skip=${after}`
            : `&$filter=${encodeURIComponent(`${RESULT_ROW_NUMBER_COLUMN} ge ${after}`)}`;
        const resp = await authedFetch(url, {
          method: "GET",
          headers: { Accept: "application/json" },
        });
        if (!resp.ok) {
          console.warn("odata job read failed", resp.status);
          return null;
        }
        const body = await resp.json();
        return Array.isArray(body?.value) ? body.value : [];
      } catch (err) {
        console.warn("odata job read failed", err);
        return null;
      }
    }

    async function withOdataRows(handle, payload) {
      if (!payload || !Array.isArray(payload.data)) return payload;
      const rows = await fetchOdataRows(handle);
      if (rows === null) return null;
      if (!rows.length) return payload;
      const has = Object.prototype.hasOwnProperty;
      return Object.assign({}, payload, {
        data: payload.data.map((column) =>
          Object.assign({}, column, {
            values: rows.map((row) =>
              has.call(row, column.name) ? row[column.name] : null,
            ),
          }),
        ),
      });
    }

    // Infinite scroll: the next page of rows, appended to the grid as it is
    // (no re-render, so scroll position, column widths and an open inspector
    // stay put). Runs once at a time; stops at the result's end, or for good
    // on a job odata cannot page (results stored before row numbers were).
    async function loadMoreResults() {
      const paging = resultsPaging;
      const handle = activeHandle;
      if (!paging || paging.handle !== handle || paging.loading || paging.done || isPolling)
        return;
      const columns = paging.payload.data || [];
      const shown = lastResultRowCount;
      paging.loading = true;
      const rows = await fetchOdataRows(handle, shown);
      paging.loading = false;
      // A re-render (new run, sort, limit) replaced what this page was for.
      if (resultsPaging !== paging || activeHandle !== handle) return;
      if (!rows || !rows.length) {
        paging.done = true;
        return;
      }
      appendResultRows(paging, columns, rows);
      const total = paging.payload.total_rows || lastResultRowCount;
      paging.done = rows.length < resultPageSize(shown) || lastResultRowCount >= total;
      // A tall pane may still be showing past the trigger point.
      maybeLoadMoreResults();
    }

    function appendResultRows(paging, columns, rows) {
      if (!findGrid()) {
        paging.done = true;
        return;
      }
      const has = Object.prototype.hasOwnProperty;
      const from = lastResultRowCount;
      columns.forEach((column) => {
        if (!Array.isArray(column.values)) column.values = [];
        rows.forEach((row) =>
          column.values.push(has.call(row, column.name) ? row[column.name] : null),
        );
      });
      lastResultRowCount = from + rows.length;
      growGridView(lastResultRowCount);
      setResultsStatusRows(
        lastResultRowCount,
        paging.payload.total_rows || lastResultRowCount,
        columns.length,
      );
      // Find searches the rows shown: re-run an open search over the new ones.
      findState.table = null;
      findState.cells = null;
      if (findEls.bar && !findEls.bar.hidden && findEls.input.value) runFind();
    }

    // "1 to 2,000 of 50,000 rows · 3 columns" in the page footer.
    function setResultsStatusRows(rowCount, totalRows, colCount) {
      if (!els.statusRows) return;
      if (rowCount > 0) {
        const rowPart = `1 to ${rowCount.toLocaleString()} of ${totalRows.toLocaleString()} rows`;
        const colPart = colCount
          ? ` · ${colCount} column${colCount === 1 ? "" : "s"}`
          : "";
        els.statusRows.textContent = rowPart + colPart;
      } else {
        els.statusRows.textContent = `0 rows`;
      }
    }

    // Names odata's $orderby takes as they are. Anything else (spaces,
    // punctuation) is simply not offered for sorting.
    function isSortableColumnName(name) {
      return typeof name === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
    }

    // Header click: the job's order -> ascending -> descending -> the job's
    // order. Re-reads the page from odata, which sorts the whole result, not
    // just the rows on screen. A job odata cannot read (results written before
    // it could) cannot be sorted; the grid is left as it was.
    async function sortResultsBy(column) {
      const handle = activeHandle;
      const payload = lastResultsPayload;
      if (!handle || !payload || isPolling || !isSortableColumnName(column))
        return;
      const previous = resultsSort;
      const current =
        previous && previous.handle === handle && previous.column === column
          ? previous
          : null;
      resultsSort = !current
        ? { handle, column, desc: false }
        : !current.desc
          ? { handle, column, desc: true }
          : null;
      const request = ++resultsSortRequest;
      const page = await withOdataRows(handle, payload);
      if (request !== resultsSortRequest || activeHandle !== handle) return;
      if (!page) {
        resultsSort = previous;
        showError("These results can't be sorted.");
        return;
      }
      renderResults(page, handle, { sameResult: true });
    }

    // A finished job's results page: metadata from /results, rows from odata.
    // There is no fallback to rows from /results: odata is how data is read.
    async function fetchJobResultsPage(handle, metadata) {
      const withRows = await withOdataRows(handle, metadata);
      if (!withRows) throw new Error("These results couldn't be read.");
      return withRows;
    }

    async function fetchResultsByUrl(resultsUrl) {
      const jobMatch = /\/api\/v1\/jobs\/([^/?]+)\/results(?:\?|$)/.exec(
        normalizeApiPath(resultsUrl) || "",
      );
      if (jobMatch) {
        const handle = decodeURIComponent(jobMatch[1]);
        const metadata = await jobsApi.get(
          `/api/v1/jobs/${handle}/results`,
          null,
          { num_rows: 0, offset: 0, verbose: "true" },
        );
        return await fetchJobResultsPage(handle, metadata);
      }
      let path = normalizeApiPath(resultsUrl);
      if (!path)
        return await jobsApi.get(path, null, {
          num_rows: RESULT_FALLBACK_ROWS,
          offset: 0,
        });

      // Split existing path into pathname and query string
      const [pathname, queryString] = path.split("?");

      // Parse existing query params into an object
      const params = {};
      if (queryString) {
        queryString.split("&").forEach((pair) => {
          const [k, v] = pair.split("=");
          if (k)
            params[decodeURIComponent(k)] =
              v === undefined ? "" : decodeURIComponent(v);
        });
      }

      // Ensure verbose flag is present
      if (!params.hasOwnProperty("verbose")) params.verbose = "true";

      // Merge with paging options expected by the API adapter
      const options = Object.assign(
        { num_rows: RESULT_FALLBACK_ROWS, offset: 0 },
        params,
      );

      // Call API with clean pathname and merged options so adapter can serialize properly
      return await jobsApi.get(pathname, null, options);
    }

    // One long-poll: a 202 status body while the job runs, or the first page of
    // results once it has completed. Results carry no `status` field; a 202
    // body always does.
    //
    // `seen` is the status this page last saw. Without it the server measures
    // "changed" from its own first read, so a worker claiming the job between
    // the submit response and this request (the usual case — claims are fast)
    // turns it EXECUTING unseen: the server then holds for COMPLETED and the
    // stepper sits on Queued for the whole run.
    async function longPollResults(handle, seen) {
      const options = {
        // Everything but the rows, which come from odata (fetchJobResultsPage).
        num_rows: 0,
        offset: 0,
        verbose: "true",
        wait: LONG_POLL_WAIT_S,
      };
      if (seen) options.seen = seen;
      const resp = await jobsApi.get(
        `/api/v1/jobs/${handle}/results`,
        null,
        options,
      );
      if (resp && typeof resp.status === "string") {
        return { statusResp: resp, results: null };
      }
      return {
        statusResp: { status: "COMPLETED" },
        results: await fetchJobResultsPage(handle, resp),
      };
    }

    async function pollForCompletion(handle, statusUrl) {
      const start = Date.now();
      let pollInterval = 0; // seeded to POLL_FIRST_MS by the first tick
      let lastState = null;
      isPolling = true;
      while (Date.now() - start < POLL_TIMEOUT_MS) {
        // The user may have clicked a different query while this one was
        // still polling. If the active selection has moved on, this poll no
        // longer owns the pane — stop quietly and let the recent-list
        // background poll keep tracking this handle. Without this guard a
        // late-completing query would clobber whatever the user switched to.
        if (activeHandle !== handle) {
          isPolling = false;
          return;
        }
        try {
          const askedAt = Date.now();
          const { statusResp, results } = await longPollResults(
            handle,
            lastState || activeHandleLastStatus,
          );
          const held = Date.now() - askedAt >= LONG_POLL_HELD_MS;
          if (activeHandle !== handle) {
            isPolling = false;
            return;
          }
          const state = (statusResp?.status || "").toUpperCase();
          activeHandleLastStatus = state;
          // The engine's started_at beats the tick that noticed it: polls
          // stretch out on long runs, so "first seen executing" can trail
          // the real start by seconds.
          const phase = phaseForStatus(state);
          advanceRunProgress(
            handle,
            phase,
            phase === "executing"
              ? serverTime(statusResp?.started_at, runProgress?.since)
              : null,
          );
          if (results) {
            // Refresh, paging and downloads re-read from here later.
            activeResultsUrl = `/api/v1/jobs/${handle}/results`;
          }
          // This single-job status endpoint is the one channel that's NOT
          // subject to /recent's bulk-list flakiness, so it's the source of
          // truth for keeping the locally-tracked in-flight record current
          // (and, on a terminal state below, for retiring it).
          if (inFlightJobs.has(handle) && state) {
            inFlightJobs.set(handle, {
              ...inFlightJobs.get(handle),
              status: state,
            });
          }

          if (state === "COMPLETED" && results) {
            clearInFlightJob(handle);
            if (activeHandle !== handle) {
              isPolling = false;
              return;
            }
            renderResults(results, handle);
            setStatus("Complete", "success");
            // A restored job reopened mid-run lands here, not in
            // loadHistoryQuery.
            applyPendingViewRestore(handle);
            isPolling = false;
            return;
          }

          if (state === "CANCELLED") {
            isPolling = false;
            clearInFlightJob(handle);
            renderResultsCancelledState();
            setStatus("Cancelled", "muted");
            return;
          }

          if (state === "FAILED") {
            isPolling = false;
            clearInFlightJob(handle);
            const errorMsg =
              statusResp?.error_message || `Query ${state.toLowerCase()}.`;
            const failure = new Error(errorMsg);
            // Where in the SQL it went wrong, when the engine could say. Hung
            // on the Error so it survives the throw to handleError(), which is
            // the only place that knows the editor.
            failure.position = statusResp?.error_position || null;
            throw failure;
          }

          const statusLabel = state || "Executing";
          // Map backend states to user-friendly labels
          const labelMap = {
            SUBMITTED: "Submitted",
            EXECUTING: "Executing",
            RUNNING: "Executing",
          };
          const displayLabel = labelMap[statusLabel] || statusLabel;
          // Progress is info-level: setStatus suppresses it, and this loop
          // itself never re-renders the Results pane on a tick — a caller
          // starting a brand-new query sets the "executing" placeholder once
          // before the loop begins (see runSql), while a silent refresh
          // (refreshResults) sets nothing at all and leaves the prior
          // results on screen throughout. Either way the pane stays put
          // between ticks.
          setStatus(displayLabel, "info");

          // Ask again at once when the server held the request or the state
          // just moved; otherwise fall back to the adaptive interval, which
          // grows from POLL_FIRST_MS on each tick this query survives, so a
          // query that finishes quickly is never made to wait out an
          // interval sized for a slow one.
          const changed = state !== lastState;
          lastState = state;
          if (held || changed) {
            pollInterval = 0;
          } else {
            pollInterval = nextPollingInterval(pollInterval);
            await sleep(pollInterval);
          }
        } catch (err) {
          isPolling = false;
          throw err;
        }
      }
      // Client-side poll budget exhausted while the query is still running.
      // This is NOT a failure: the query keeps executing server-side and the
      // recent-queries background poll continues tracking it, so the user can
      // reopen it once it finishes. Stop quietly rather than throwing — a
      // dangling poll must never surface a "took too long" error banner
      // minutes later while the user is doing something else.
      isPolling = false;
      setStatus("Executing", "info");
    }

    // Single status check for a query selected from history. Unlike
    // pollForCompletion this NEVER loops: if the query is already finished we
    // load its results, otherwise we just reflect its current state and return
    // immediately. Clicking a still-running history item therefore blocks the
    // Run button only for the one status fetch (not for the query's whole
    // remaining runtime) and can't trip the client-side poll timeout. The
    // recent-queries background poll keeps the row's state current, so the user
    // can reopen the query to pull results once it completes.
    async function loadHistoryQuery(handle, statusUrl) {
      const statusResp = await fetchStatus(handle, statusUrl);
      // Every await below is a window in which the user can click another
      // row (or Run). A slow answer for a query that's no longer selected
      // must not land on top of the newer one — the editor and the row
      // highlight already say the newer one, so the pane would disagree.
      if (activeHandle !== handle) return;
      const state = (statusResp?.status || "").toUpperCase();
      activeHandleLastStatus = state;
      activeResultsUrl = statusResp?.results_url || activeResultsUrl;

      if (state === "COMPLETED" && activeResultsUrl) {
        const results = await fetchResultsByUrl(activeResultsUrl);
        if (activeHandle !== handle) return;
        // Explicit user action (opening a recent query) — bring Results to
        // the front, unlike the background completion poll.
        renderResults(results, handle, { focusResults: true });
        setStatus("Complete", "success");
        applyPendingViewRestore(handle);
        return;
      }

      if (state === "CANCELLED") {
        try {
          switchTab("results");
        } catch (e) {}
        renderResultsCancelledState();
        resetDetailsAndPlanPanels();
        return;
      }

      if (state === "FAILED") {
        const failure = new Error(
          statusResp?.error_message || `Query ${state.toLowerCase()}.`,
        );
        failure.position = statusResp?.error_position || null;
        throw failure;
      }

      if (state === "COMPLETED") {
        // Completed, but its results are no longer available (expired/evicted)
        // — the editor still gets the query text (handled by the caller), but
        // Results/Details/Plan can't show data that isn't there anymore.
        try {
          switchTab("results");
        } catch (e) {}
        showResultsPlaceholder(
          "Results no longer available",
          "This query's results have expired. Rerun it to see them again.",
        );
        resetDetailsAndPlanPanels();
        return;
      }

      // Still running (SUBMITTED / EXECUTING / RUNNING, or an unrecognised
      // in-flight state) — Details/Plan have nothing to show yet, and the
      // footer stays silent (see the status-bar contract): the "running"
      // message belongs in the Results tab, not as footer progress chatter.
      try {
        switchTab("results");
      } catch (e) {}
      // Reopened mid-run, so the steps before this one happened out of
      // sight: they show as done without times, and the current step's
      // clock starts from the server's timestamp or not at all.
      const phase = phaseForStatus(state) || "executing";
      // Already on screen (the recents poll re-checking a reopened query
      // that moved on): step it forward, keeping the time already counted.
      if (
        runProgress?.handle === handle &&
        els.resultsTable?.querySelector(".run-progress")
      ) {
        advanceRunProgress(
          handle,
          phase,
          phase === "executing"
            ? serverTime(statusResp?.started_at, runProgress.since)
            : null,
        );
        return;
      }
      const item = recentCache.find((it) => it.execution_id === handle);
      startRunProgress({
        handle,
        sql: statusResp?.sql_text || item?.sql_text || submitted?.text || "",
        phase,
        since: serverTime(
          phase === "executing"
            ? statusResp?.started_at || item?.started_at
            : statusResp?.created_at || item?.created_at || item?.updated_at,
        ),
      });
      renderResultsExecutingState();
      resetDetailsAndPlanPanels();
    }

    async function submitQuery(sql_text) {
      const payload = {
        sql_text,
        parameters: getVariableParameters(),
        client_info: { application_name: "opteryx-web" },
      };
      // Where this user first came to Opteryx from (attribution.js), for the
      // acquisition funnel; jobs puts a sanitised copy on the audit record.
      const firstTouch = window.OpteryxAttribution && window.OpteryxAttribution.get();
      if (firstTouch) payload.client_info.attribution = firstTouch;
      const response = await jobsApi.post("/api/v1/jobs", payload);
      if (!response || !response.execution_id) {
        throw new Error("Could not start query.");
      }
      activeHandle = response.execution_id;
      activeStatusUrl =
        response.status_url || `/api/v1/jobs/${response.execution_id}/status`;
      activeResultsUrl = null;
      setResultsActionsAvailable(false);
      activeHandleLastStatus = (response.status || "SUBMITTED").toUpperCase();
      const createdAt = response.created_at
        ? new Date(response.created_at)
        : new Date();
      if (els.lastRun) {
        els.lastRun.textContent = `Last submitted ${createdAt.toLocaleTimeString()}`;
      }
      // Show the query in the recent list immediately (highlighted, since it's
      // now the active handle) rather than waiting for the /jobs/recent fetch.
      upsertInFlightJob({
        execution_id: response.execution_id,
        sql_text: sql_text,
        status: (response.status || "SUBMITTED").toUpperCase(),
        created_at: response.created_at || createdAt.toISOString(),
      });
      return response.execution_id;
    }

    function handleError(err) {
      const detail =
        err?.body?.detail || err?.message || "Something went wrong.";
      // 402 from jobs: the query was refused before it ran because its billing
      // account is over a limit - today's free allowance, a spending cap, or an
      // unpaid invoice. jobs' message says which and when it lifts; nothing
      // about the SQL is wrong, so this is not offered as a query to fix.
      if (err?.statusCode === 402) {
        handleUsageLimit(detail);
        return;
      }
      showError(detail);
      // The banner says what; the editor says where. Absent for most failures -
      // a permission, a timeout, a missing dataset has nowhere to point - and
      // markQueryError no-ops rather than guessing at a range.
      markQueryError(err?.position, detail);
      setStatus("Error", "error");
      // Show a concise error placeholder in the Results tab and activate it so users see next steps
      try {
        switchTab("results");
      } catch (e) {}
      showResultsPlaceholder(
        "Error",
        "Review the message above and try running the query again.",
      );
      resetDetailsAndPlanPanels();
    }

    function handleUsageLimit(detail) {
      // "UsageLimit:" is read by splitErrorType as the banner's bold label.
      showError(`UsageLimit: ${detail}`);
      // The assistant can't lift a billing limit; don't offer it.
      document.getElementById("error-banner-help")?.classList.add("hidden");
      setStatus("Error", "error");
      try {
        switchTab("results");
      } catch (e) {}
      // jobs refuses for one of two reasons: the account is already over, or
      // (free accounts) this query's planned bytes would take it over. The
      // adapter doesn't expose the X-Billing-Block header, so the second is
      // told apart by jobs' own wording (allowance.decide, shared-services).
      const thisQuery = /^This query would process/.test(String(detail));
      showResultsPlaceholder(
        "Query not run",
        thisQuery
          ? "This query would process more than is left of today's allowance."
          : "This billing account is over a usage limit.",
        { href: "/studio/billing.html", text: "Open Billing" },
      );
      resetDetailsAndPlanPanels();
    }

    // Runs a SQL string: submits it, polls for completion, and updates UI.
    // Options: saveLastQuery (boolean) — when true, save full editor contents to localStorage.
    async function runSql(sql, opts = { saveLastQuery: false }) {
      clearError();
      clearInfo();
      // Remember what is being sent and where it sits in the document. The
      // engine reports positions relative to the statement it was GIVEN, and
      // "Run selected" gives it a substring - so without this the underline
      // would land that many characters up the file.
      submitted = { text: sql, offset: opts.sourceOffset || 0 };
      if (!sql || !sql.trim()) {
        showError("Please enter a SQL statement to run.");
        setStatus("Ready", "muted");
        return;
      }
      // Optionally save the full editor contents (not just selection)
      if (opts.saveLastQuery && editor) {
        try {
          localStorage.setItem("opteryx_last_query", editor.getValue());
        } catch (e) {
          /* ignore */
        }
      }

      setRunDisabled(true);
      try {
        // Retire whatever the Results/Details/Plan/Chart tabs were showing
        // (a previous, now-superseded query's rows) in favour of the
        // progress placeholder, without switching tabs: renderResults()
        // activates the Results tab when rows actually arrive, so the view
        // still doesn't jump on submit — it just can't be mistaken for a
        // different query's output while this one runs. Drawn before the
        // POST so a slow submit reads as "Sending", not as nothing.
        startRunProgress({ sql, phase: "sending" });
        renderResultsExecutingState();
        resetDetailsAndPlanPanels();
        const handle = await submitQuery(sql);
        // Job accepted — safe to submit again while it runs.
        runProgress.handle = handle;
        advanceRunProgress(handle, phaseForStatus(activeHandleLastStatus));
        setRunDisabled(false);
        // We know a query just started — refresh now and switch the poll
        // to its tight interval immediately rather than waiting for
        // whatever's left of a possibly-60s-away idle tick.
        loadRecentQueries(currentRecentFilter).then(() =>
          scheduleRecentPoll(RECENT_POLL_ACTIVE_MS),
        );
        await pollForCompletion(handle, activeStatusUrl);
        // refresh recent list after a successful run
        loadRecentQueries(currentRecentFilter);
        // A statement that changed the catalog leaves the Datasets tree
        // describing the state before it — the CREATE's dataset missing, the
        // DROP's still listed. Only on a state pollForCompletion actually
        // observed as COMPLETED, and only while this run still owns the pane:
        // an early return because the user clicked another query says nothing
        // about whether this one did anything.
        if (
          activeHandle === handle &&
          activeHandleLastStatus === "COMPLETED" &&
          changesDatasetTree(sql)
        ) {
          refreshDatasetTree();
          // ADD CONSTRAINT / DROP CONSTRAINT are ALTERs, and a DROP takes its
          // table's relationships with it: what join completion holds for the
          // workspace is now out of date, so let it be read again.
          if (relationshipStore) relationshipStore.clear();
        }
      } catch (err) {
        handleError(err);
      } finally {
        // Guarantee the button is usable again on every exit path.
        setRunDisabled(false);
      }
    }

    /* ---- Catalog-changing statements ---------------------------------------
       DDL rewrites what the Datasets tree is meant to show, so a completed
       one asks app.js for exactly the re-fetch its refresh button does (see
       refreshDatasetsTree there) rather than duplicating the OData read here.
       Same first-keyword classification as the recent list's management
       filter, narrowed to the verbs that change what the listing CONTAINS:
       GRANT / REVOKE change it too, but only once a new access token carries
       the new policies claim — that's the cross-tab BroadcastChannel path,
       and re-reading OData with the current token would just redraw the tree
       as it already is. */
    const TREE_CHANGING_KEYWORDS = new Set(["CREATE", "DROP", "ALTER"]);
    function changesDatasetTree(sql) {
      const stripped = String(sql || "").replace(
        /^(\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/,
        "",
      );
      const first = (stripped.match(/^[A-Za-z]+/) || [""])[0].toUpperCase();
      return TREE_CHANGING_KEYWORDS.has(first);
    }

    // Same signal the uploader posts, so both arrive at one listener.
    function refreshDatasetTree() {
      try {
        window.postMessage(
          { type: "refresh-datasets" },
          window.location.origin,
        );
      } catch (e) {
        /* non-fatal — the panel's refresh button still works */
      }
    }

    async function handleRun() {
      // Run the full editor contents and save it as the last query
      let sql = "";
      if (editor) sql = editor.getValue();
      setRunDisabled(true);
      await runSql(sql, { saveLastQuery: true });
    }

    async function refreshResults() {
      clearError();
      clearInfo();
      if (!activeHandle) {
        showInfo("No query to refresh yet.");
        return;
      }
      if (isPolling) return;
      // Refresh silently in place — no tab switch or placeholder. Existing
      // results stay visible until the fresh ones replace them.
      setRunDisabled(true);
      try {
        await pollForCompletion(activeHandle, activeStatusUrl);
      } catch (err) {
        handleError(err);
      } finally {
        setRunDisabled(false);
      }
    }

    // Inline SVG markup for the recent-list status glyphs. Injected directly
    // (not via the app.js icon loader, which lives in a different IIFE and
    // only hydrates .icon[data-icon] on one-shot passes — it never sees these
    // dynamically-rendered rows). Plain, borderless glyphs — a bold tick,
    // cross, hollow ring and open arc — read far better at 14px than a
    // circle-in-circle badge; currentColor lets the .recent-dot tone class
    // colour each one, and the distinct shapes carry the status without relying
    // on colour. All strokes so their weight is a single number to tune; at
    // 14px the stock filled Bootstrap tick renders too light to register as
    // the success state at a glance.
    //
    // The arc is a copy of the footer running-pill's spinner
    // (#running-queries-chip in index.html) so a running row and the pill
    // read as the same thing — keep them in sync. The ring is that same
    // circle closed up (identical viewBox/radius/stroke), so the in-flight
    // progression reads as one shape: ring (submitted, waiting) starts
    // spinning (running) and resolves to a tick (completed).
    const RECENT_STATUS_SVG = {
      "check-lg":
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.25 8.5 6.4 11.65 12.75 4.6"/></svg>',
      "x-lg":
        '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" aria-hidden="true"><path d="M3.75 3.75 12.25 12.25M12.25 3.75 3.75 12.25"/></svg>',
      ring: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/></svg>',
      // Tabler "cancel": a cancelled query, told apart from a failed one's cross.
      cancel:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0"/><path d="M18.364 5.636l-12.728 12.728"/></svg>',
      // .run-icon: picks up the shared run-spin animation (studio.css keeps
      // this selector on the same rule as the footer pill's, so the two
      // spinners can't drift apart).
      arc:
        '<svg class="run-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">' +
        RUN_ICON_PATHS +
        "</svg>",
    };

    // Format bytes compactly for recents: use short lowercase units with no space (e.g. '747b', '1kb', '2.5mb')
    function formatBytesCompact(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return "";
      const b = Math.abs(bytes);
      const K = 1024;
      if (b < K) return `${Math.round(b)}b`;
      const units = ["kb", "mb", "gb", "tb"];
      let i = Math.floor(Math.log(b) / Math.log(K));
      i = Math.min(i, units.length); // cap
      if (i === 0) return `${Math.round(b)}b`;
      const value = b / Math.pow(K, i);
      const rounded =
        value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
      // Remove trailing .0 if present (e.g. 1.0 -> 1)
      const valStr =
        Number(rounded) % 1 === 0
          ? String(Math.round(rounded))
          : String(rounded);
      return `${valStr}${units[i - 1]}`;
    }

    // Compact humanized relative time for recents.
    // Rules: <10s -> 'just now'; 10s-59s -> '11s'; mins -> '4m ago'; hours -> '1h ago'; days -> '2d ago'
    function timeAgoShort(date) {
      if (!date) return "—";
      const now = Date.now();
      const diff = Math.floor((now - date.getTime()) / 1000);
      if (diff < 10) return "just now";
      if (diff < 60) return `${diff}s`;
      const mins = Math.floor(diff / 60);
      if (mins < 60) return `${mins}m ago`;
      const hrs = Math.floor(mins / 60);
      if (hrs < 24) return `${hrs}h ago`;
      const days = Math.floor(hrs / 24);
      return `${days}d ago`;
    }

    // Recent queries cache so we can filter locally while new API requests run
    let recentCache = [];
    let currentRecentFilter = (
      els.recentFilterInput ? els.recentFilterInput.value : ""
    ).trim();
    let recentsLoading = false;
    // Searching recents is server-side, not just a filter over recentCache
    // (the cache only holds the last 50 rows), so a term with no local match
    // may still have hits arriving. Hold the term we're still waiting on so
    // the empty state can say "Searching" instead of falsely claiming there
    // are no matches while the request is in flight — including during the
    // throttle delay before it's even been sent.
    let pendingRecentSearchTerm = null;

    // How many rows /api/v1/jobs/recent will ever hand back in one response.
    // The server hardcodes this — the endpoint takes only `filter`, so there
    // is no page size to ask for and no cursor to page with. It's mirrored
    // here purely so the footer note can tell a truncated list ("you're at
    // the cap, there's more behind it") from a complete one ("this is all of
    // it"), which is the whole difference between the two states a user
    // otherwise can't distinguish.
    const RECENT_PAGE_SIZE = 50;

    // How far back a *filtered* request looks: the server scans the newest
    // 1000 job documents and returns the first RECENT_PAGE_SIZE matches. So
    // search genuinely reaches much further than the 50 rows on screen —
    // which the UI never used to say — but it is not the full 14-day
    // retention window either, and the note must not claim it is.
    const RECENT_SEARCH_DEPTH = 1000;

    // How long a finished job's stored results stay retrievable. ONE number,
    // used by both the footer note and the click-to-reload gate in
    // activateHistoryItem — those disagreed (10 vs 5) and the footer was the
    // one telling the truth, so a row could promise a reload the code then
    // declined to attempt.
    const RESULT_RETENTION_DAYS = 10;

    // Row count of the most recent /recent response, and the search term it
    // was for ("" = unfiltered). The term matters because the list re-filters
    // locally on every keystroke while the matching server request is still
    // being debounced: during that gap the rows on screen are a local subset
    // of a response fetched for a *different* term, so its count says nothing
    // about whether what you're looking at is truncated. The note falls back
    // to its neutral text until the two agree, rather than describing the
    // wrong request. Count stays null until the first response lands.
    let lastRecentResponseCount = null;
    let lastRecentResponseTerm = "";

    // The real API leaves both created_at AND started_at null for a job
    // that's SUBMITTED but not yet picked up (confirmed from a live
    // /api/v1/jobs/recent response) — updated_at is the only timestamp it
    // populates unconditionally. Without it here, such a row's sort key
    // collapses to 0/epoch and it sorts to the very bottom of the list the
    // instant the server's (null-timestamp) row overwrites the locally
    // time-stamped optimistic one in the merge — LOOKING like the row
    // vanished, when it was actually just sorted off-screen below everything
    // with a real timestamp. It "reappears" at the top once the job starts
    // and gets a real started_at.
    function recentKey(item) {
      const sqlText = item.sql_text || item.sql || item.query || "";
      const created =
        item.created_at ||
        item.createdAt ||
        item.created_at_utc ||
        item.started_at ||
        item.updated_at ||
        "";
      return (
        item.execution_id ||
        item.id ||
        item.handle ||
        `${created}:${sqlText.slice(0, 64)}`
      );
    }

    function recentTimestamp(item) {
      const raw =
        item.created_at ||
        item.createdAt ||
        item.created_at_utc ||
        item.started_at ||
        item.updated_at;
      const ts = raw ? new Date(raw).getTime() : 0;
      return Number.isFinite(ts) ? ts : 0;
    }

    // Local source of truth for jobs we know are not yet terminal, keyed by
    // execution_id. /recent is not trustworthy for presence: a job still
    // waiting in the queue has no row there at all until a worker picks it
    // up, and even once it does, a later poll (or a replaceCache:true
    // refresh, which rebuilds recentCache from nothing but that one
    // response) can come back without it — observed in practice as a row
    // that gets added, disappears, then reappears on some later refresh.
    // Anything in this map is force-merged into recentCache — not merely
    // checked against it — on every load AND the instant it's submitted, so
    // the row's presence never depends on what any single /recent response
    // happened to contain. It only comes out once the job's OWN status poll
    // (pollForCompletion, a single-job endpoint rather than the bulk list)
    // directly observes a terminal state.
    const inFlightJobs = new Map();

    // Add or update a locally-tracked in-flight job and immediately fold it
    // into recentCache + re-render, so it's visible before any network round
    // trip completes.
    function upsertInFlightJob(job) {
      inFlightJobs.set(job.execution_id, { ...job, _isPendingOverlay: true });
      mergeInFlightIntoCache();
      applyRecentFilter(currentRecentFilter);
      updateRunningQueriesPill();
    }

    // Remove a job from local tracking once its own status poll has directly
    // observed a terminal state. Left IN recentCache (now just an ordinary,
    // no-longer-force-merged row) — the next /recent response supplies the
    // authoritative completed/failed data for it.
    function clearInFlightJob(executionId) {
      inFlightJobs.delete(executionId);
    }

    // Force-add any locally-tracked in-flight job that isn't already present
    // in recentCache (by key) — regardless of WHY it's missing, whether never
    // indexed yet or dropped by a flaky/replaceCache refresh. Mutates
    // recentCache in place, re-sorted consistently with loadRecentQueries.
    function mergeInFlightIntoCache() {
      if (!inFlightJobs.size) return;
      const existingKeys = new Set(recentCache.map((it) => recentKey(it)));
      const toAdd = [];
      inFlightJobs.forEach((job, id) => {
        if (!existingKeys.has(id)) toAdd.push(job);
      });
      if (toAdd.length) {
        recentCache = toAdd
          .concat(recentCache)
          .sort((a, b) => recentTimestamp(b) - recentTimestamp(a));
      }
    }

    function matchesRecentFilter(item, term) {
      if (!term) return true;
      const needle = term.toLowerCase();
      const fields = [
        item.description,
        item.sql_text,
        item.sql,
        item.query,
        item.execution_id,
        item.id,
      ].filter(Boolean);
      return fields.some((f) => String(f).toLowerCase().includes(needle));
    }

    // The list is capped at RECENT_PAGE_SIZE with no way to page past it, but
    // the footer used to say only "Queries are kept here for 10 days" — a
    // statement about *retention* sitting under a list truncated by *count*.
    // Read together they imply the list is the 10 days, so hitting the bottom
    // of 50 rows is ambiguous: you can't tell whether that's the end of your
    // history or the end of a page. This makes the note describe the list
    // that's actually on screen, so those two cases read differently.
    //
    // Two lines, always in the same roles: what you're looking at, then the
    // boundary that bounds it. Keeping the second line fixed per mode is what
    // lets the first one be read as a *count* rather than as a claim about
    // coverage — "Showing the first 50 matches" over "Search covers your last
    // 1,000 queries" can't be misread as 50 being all there is.
    //
    // `shown` is the number of rows rendered (which can exceed the response
    // count by a locally-tracked in-flight job); whether we're truncated is
    // decided by the response itself, since that's what the cap applies to.
    function updateRecentRetentionNote(shown) {
      const note = els.recentRetentionNote;
      if (!note) return;

      // Rendered as a real line break by .recent-retention-note's
      // white-space: pre-line — textContent rather than innerHTML so a search
      // term echoed into the note could never be markup.
      const RETENTION_LINE = `Query history is kept for ${RESULT_RETENTION_DAYS} days.`;
      // Stands in for RETENTION_LINE while filtering, because a filtered
      // request only scans back RECENT_SEARCH_DEPTH jobs. Pairing a match
      // count with the 10-day line would read as "these are all the matches
      // in 10 days", which is a promise the server doesn't keep for anyone
      // above that volume.
      const SEARCH_DEPTH_LINE = `Search covers your last ${RECENT_SEARCH_DEPTH.toLocaleString()} queries.`;
      const plural = (n, one, many) =>
        `${n.toLocaleString()} ${n === 1 ? one : many}`;

      let text;
      // Nothing on screen: the empty state already explains itself ("Your
      // query history starts here" / "No matches for X"), and a count of
      // zero next to it would just be noise. Same for "no response yet", and
      // for a response fetched under a different search term than the one
      // the visible rows were filtered by — in both cases we have no count
      // that describes this list, so don't invent one.
      if (
        !shown ||
        lastRecentResponseCount === null ||
        lastRecentResponseTerm !== currentRecentFilter
      ) {
        text = RETENTION_LINE;
      } else {
        // Every count in the note is `shown`, never RECENT_PAGE_SIZE: the
        // number in the sentence has to be the number of rows you can count
        // above it, or the note reintroduces exactly the doubt it exists to
        // remove. The cap only chooses the *phrasing* ("the first N" vs "all
        // N"), and the second clause here keeps even that honest — a response
        // at the cap whose rows don't all survive local filtering must not be
        // described as truncated when a short list is what's on screen.
        const truncated =
          lastRecentResponseCount >= RECENT_PAGE_SIZE &&
          shown >= RECENT_PAGE_SIZE;
        const count = shown.toLocaleString();

        if (currentRecentFilter) {
          const matches = truncated
            ? `Showing the first ${count} matches.`
            : `Showing ${plural(shown, "match", "matches")}.`;
          text = `${matches}\n${SEARCH_DEPTH_LINE}`;
        } else {
          const queries = truncated
            ? `Showing your ${count} most recent queries.`
            : shown === 1
              ? // "Showing all 1 of your queries" — don't.
                "Showing your only query."
              : `Showing all ${count} of your queries.`;
          text = `${queries}\n${RETENTION_LINE}`;
        }
      }

      // Appended in EVERY branch, the zero-rows one included — a list
      // emptied entirely by the category filter must say so, or the empty
      // state would lie. This line is what keeps the shorter list from ever
      // being a mystery; it points straight at the filter that explains it.
      if (hiddenByCategoryCount > 0) {
        text += `\n${plural(hiddenByCategoryCount, "statement", "statements")} hidden by the filter.`;
      }
      note.textContent = text;
    }

    function renderRecentList(items) {
      if (!els.recentsList || !els.recentsEmpty) return;
      updateRecentRetentionNote(items.length);

      // The background poll re-renders this list every few seconds, which
      // would silently drop keyboard focus mid-navigation. Remember which row
      // was focused (by job handle, and by position as a fallback for rows
      // without one) and put focus back on the equivalent row afterwards.
      const focusedRow =
        document.activeElement &&
        document.activeElement.closest &&
        document.activeElement.closest(".recent-row");
      const keepFocus = !!(focusedRow && els.recentsList.contains(focusedRow));
      const focusedHandle = keepFocus ? focusedRow.dataset.handle || null : null;
      const focusedIndex = keepFocus
        ? Array.prototype.indexOf.call(
            els.recentsList.querySelectorAll(".recent-row"),
            focusedRow,
          )
        : -1;

      els.recentsList.innerHTML = "";

      if (!items.length) {
        const emptyMessage = pendingRecentSearchTerm
          ? `<div class="empty-panel-row"><span class="icon empty-panel-icon animate-spin" data-icon="action-reload" aria-hidden="true"></span><span>Searching recent queries&hellip;</span></div>`
          : currentRecentFilter
            ? `<div class="empty-panel-row"><span class="icon empty-panel-icon" data-icon="info-circle" aria-hidden="true"></span><span>No recent queries match &ldquo;${escapeHtml(currentRecentFilter)}&rdquo;.</span></div>`
            : hiddenByCategoryCount > 0
              ? // History exists, the filter is hiding all of it — the intro
                // below ("starts here") would be a lie.
                `<div class="empty-panel-row"><span class="icon empty-panel-icon" data-icon="info-circle" aria-hidden="true"></span><span>Every recent statement is hidden by the filter.</span></div>`
              : `<div class="empty-panel-intro">
                 <span class="empty-panel-icon-badge" aria-hidden="true"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4.55a8 8 0 0 1 6 14.9m0 -4.45v5h5"/><path d="M5.63 7.16l0 .01"/><path d="M4.06 11l0 .01"/><path d="M4.63 15.1l0 .01"/><path d="M7.16 18.37l0 .01"/><path d="M11 19.94l0 .01"/></svg></span>
                 <div class="empty-panel-title">Your query history starts here</div>
                 <p class="empty-panel-text">Every query you run lands here with its status, a short description, and how long ago you ran it. Click any entry to load it back into the editor.</p>
               </div>`;
        els.recentsEmpty.innerHTML = emptyMessage;
        els.recentsEmpty.classList.remove("hidden");
        // Ensure icons in the empty message initialize
        try {
          els.recentsEmpty.querySelectorAll("[data-icon]").forEach((el) => {
            const name = el.dataset.icon;
            if (name && typeof ensureIcon === "function") ensureIcon(el, name);
            else if (name && typeof setIcon === "function") setIcon(el, name);
          });
        } catch (e) {}
        return;
      }

      els.recentsEmpty.classList.add("hidden");
      const frag = document.createDocumentFragment();
      items.forEach((item) => frag.appendChild(renderRecentItem(item)));
      els.recentsList.appendChild(frag);

      // The empty-list branch above already covers "searching, nothing
      // local yet" via pendingRecentSearchTerm. This covers the other half:
      // the local cache already has matches to show, but the server-side
      // search for the current term hasn't come back yet, so there could be
      // more. Without this the list just silently grows when the response
      // lands, with no cue that it was ever incomplete.
      if (pendingRecentSearchTerm) {
        const searchingRow = document.createElement("li");
        // Reuses .empty-panel-icon rather than sizing its own — that class
        // already pins the async-loaded SVG to a fixed box (setIcon stamps
        // an inline 16px on whatever it injects, ignoring any size a new
        // class here would ask for), which is what kept this row's spin
        // wobbling off-center against a mismatched container.
        searchingRow.className = "recent-searching-more empty-panel-row";
        searchingRow.innerHTML =
          '<span class="icon empty-panel-icon animate-spin" data-icon="action-reload" aria-hidden="true"></span><span>Searching&hellip;</span>';
        els.recentsList.appendChild(searchingRow);
      }

      if (keepFocus) {
        const rows = els.recentsList.querySelectorAll(".recent-row");
        let target = null;
        if (focusedHandle) {
          target = els.recentsList.querySelector(
            `.recent-row[data-handle="${
              window.CSS && CSS.escape ? CSS.escape(focusedHandle) : focusedHandle
            }"]`,
          );
        }
        // Handle gone from the list (filtered out, aged off) — fall back to
        // the same position, clamped, so focus lands somewhere sensible.
        if (!target && rows.length) {
          target = rows[Math.min(Math.max(focusedIndex, 0), rows.length - 1)];
        }
        if (target) target.focus({ preventScroll: true });
      }

      // Ensure any icon placeholders added during render are initialized (use ensureIcon fallback)
      try {
        // immediate pass
        els.recentsList.querySelectorAll("[data-icon]").forEach((el) => {
          const name = el.dataset.icon;
          if (!name) return;
          if (typeof ensureIcon === "function") ensureIcon(el, name);
          else if (typeof setIcon === "function") setIcon(el, name);
        });
      } catch (e) {}

      // safety deferred pass in case icons need to be resolved after painting
      setTimeout(() => {
        try {
          els.recentsList.querySelectorAll("[data-icon]").forEach((el) => {
            const name = el.dataset.icon;
            if (!name) return;
            if (typeof ensureIcon === "function") ensureIcon(el, name);
            else if (typeof setIcon === "function") setIcon(el, name);
          });
        } catch (e) {}
      }, 100);
    }

    /* ---- Statement-category filter ----------------------------------------
       The recent list's job is reload-and-rerun, and nobody reloads a DROP —
       so each statement is sorted into a category and the filter menu beside
       the search box turns categories on and off. Default shows what you'd
       rerun (queries, data changes) and hides the rest, keeping a burst of
       grants or definitions from flushing the analysis queries off the
       visible list. The choice persists per browser.
       LISTS ONLY: the footer chip's running count, the finished tally, and
       the Query Monitor's Running section all still include every category —
       an in-flight CREATE TABLE AS SELECT is real work, and a failed GRANT is
       exactly what the red tally exists to surface. Only this list and the
       Monitor's Recent three are filtered.
       Never "DDL" in anything a user reads — jargon, and imprecise jargon at
       that (GRANT and COMMENT aren't DDL). */
    const RECENT_CATEGORIES = [
      {
        id: "query",
        label: "Queries",
        hint: "SELECT, EXPLAIN, SET",
        on: true,
        // SET belongs with the queries it configures — rerunning one without
        // its SET silently changes the result.
        keywords: ["SELECT", "WITH", "EXPLAIN", "VALUES", "ANALYZE", "SET"],
      },
      {
        id: "metadata",
        label: "Metadata",
        hint: "SHOW, DESCRIBE",
        on: false,
        keywords: ["SHOW", "DESCRIBE", "DESC"],
      },
      {
        id: "maintain",
        label: "Maintain",
        hint: "INSERT, UPDATE, DELETE, OPTIMIZE",
        on: true,
        keywords: ["INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "LOAD", "COPY", "OPTIMIZE"],
      },
      {
        id: "definition",
        label: "Data definition",
        hint: "CREATE, ALTER, DROP, GRANT",
        on: false,
        keywords: ["CREATE", "ALTER", "DROP", "COMMENT", "GRANT", "REVOKE"],
      },
      {
        id: "automation",
        label: "Automation",
        hint: "REFRESH, EXECUTE, TRIGGER",
        on: false,
        keywords: ["REFRESH", "EXECUTE"],
      },
    ];
    const RECENT_KEYWORD_CATEGORY = new Map();
    RECENT_CATEGORIES.forEach((c) =>
      c.keywords.forEach((k) => RECENT_KEYWORD_CATEGORY.set(k, c.id)),
    );

    // First-keyword classification, on the statement with leading comments
    // stripped. Anything unrecognised counts as a query, not the reverse:
    // misclassifying some future query form as hidden would make rows
    // silently vanish, while the worst a missed keyword does here is show a
    // row the filter would have hidden. One look past the verb: CREATE /
    // ALTER / DROP of a TRIGGER or TASK is automation, not a definition —
    // it's what sets up the work that runs on its own.
    function recentCategoryOf(item) {
      const sql = item.sql_text || item.sql || item.query || "";
      const stripped = sql.replace(/^(\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/, "");
      const words = stripped
        .slice(0, 80)
        .toUpperCase()
        .match(/[A-Z]+/g) || [""];
      const first = words[0];
      if (first === "CREATE" || first === "ALTER" || first === "DROP") {
        const object = words.find(
          (w, i) => i > 0 && !["OR", "REPLACE", "IF", "NOT", "EXISTS"].includes(w),
        );
        if (object === "TRIGGER" || object === "TASK") return "automation";
      }
      return RECENT_KEYWORD_CATEGORY.get(first) || "query";
    }

    // Menu, persistence and the button's state are category-filter.js's;
    // what each category MEANS is the table and classifier above.
    const recentFilter = window.OpteryxCategoryFilter.create({
      button: els.recentFilterBtn,
      menu: els.recentFilterMenu,
      noun: "recent queries",
      categories: RECENT_CATEGORIES,
      storageKey: "opteryx_recent_categories",
      // The old single toggle's key: "1" meant "show everything", which is
      // All.
      initial: (() => {
        try {
          if (localStorage.getItem("opteryx_show_management_statements") === "1")
            return RECENT_CATEGORIES.map((c) => c.id);
        } catch (e) {}
        return undefined;
      })(),
      // Re-render everything the filter touches — the rail list (whose
      // retention note carries the hidden count) and, if it's open, the
      // Query Monitor's Recent section.
      onChange: () => {
        applyRecentFilter(currentRecentFilter);
        if (isRunningPopoverOpen()) renderRunningQueriesPopover();
      },
    });
    function isRecentVisible(item) {
      return recentFilter.has(recentCategoryOf(item));
    }

    // How many rows the CURRENT list render dropped — feeds the retention
    // note and the empty state, so a shorter-than-expected list always says
    // why.
    let hiddenByCategoryCount = 0;

    function applyRecentFilter(filterText) {
      currentRecentFilter = (filterText || "").trim();
      const term = currentRecentFilter.toLowerCase();
      // Render even while the first load is in flight if there's a locally
      // tracked in-flight job to show — otherwise the just-submitted row
      // would wait on the network. Those jobs are already folded directly
      // into recentCache (see mergeInFlightIntoCache), so no separate overlay
      // step is needed here.
      if (recentsLoading && !recentCache.length && !inFlightJobs.size) return;
      const matches = recentCache.filter((item) =>
        matchesRecentFilter(item, term),
      );
      const list = matches.filter(isRecentVisible);
      hiddenByCategoryCount = matches.length - list.length;
      renderRecentList(list);
    }

    // Format date-time as "18 DEC 2025, 14:23:50"
    function formatDateTime(d) {
      if (!d) return "-";
      const day = d.getDate();
      const month = d.toLocaleString("en-US", { month: "short" }).toUpperCase();
      const year = d.getFullYear();
      const hours = String(d.getHours()).padStart(2, "0");
      const minutes = String(d.getMinutes()).padStart(2, "0");
      const seconds = String(d.getSeconds()).padStart(2, "0");
      return `${day} ${month} ${year}, ${hours}:${minutes}:${seconds}`;
    }

    // The jobs API defaults `description` to the literal "SQL Statement"
    // when none is set — treat that as "no description" rather than a real
    // one.
    function meaningfulDescription(description) {
      return description && description !== "SQL Statement"
        ? String(description).trim()
        : "";
    }

    function computeQueryTitle(item, sql) {
      let title = "Query";
      const rows = item.total_rows ?? item.row_count ?? item.rows ?? null;
      const desc = meaningfulDescription(item && item.description);
      if (desc) return desc;
      try {
        const m = (sql || "").match(/from\s+([\w\."`]+(?:\.[\w\."`]+)*)/i);
        if (m) {
          const tableFull = m[1].replace(/["'`]/g, "");
          const parts = tableFull.split(".");
          const table = parts.pop();
          const container = parts.pop();
          let t = "";
          if (rows != null) t += `${rows} `;
          t += `${table}`;
          if (container) t += ` in ${container}`;
          return t;
        } else if (rows != null) {
          const rnum = Number(rows);
          return rnum === 0 ? "no rows" : `${rnum} rows`;
        }
      } catch (e) {}
      return title;
    }

    // Highlight the recent-queries row whose stored results are currently
    // loaded in the main pane, clearing the mark from any other row. Called
    // after a history click and whenever activeHandle changes; safe to call
    // with a null/absent handle (just clears the highlight). The render path
    // sets .is-active directly from activeHandle, so this only needs to run
    // when the list isn't being re-rendered.
    function markActiveRecent(handle) {
      if (!els.recentsList) return;
      els.recentsList.querySelectorAll(".recent-row.is-active").forEach((el) => {
        if (!handle || el.dataset.handle !== handle)
          el.classList.remove("is-active");
      });
      if (!handle) return;
      const match = els.recentsList.querySelector(
        `.recent-row[data-handle="${(window.CSS && CSS.escape ? CSS.escape(handle) : handle)}"]`,
      );
      if (match) match.classList.add("is-active");
    }

    // Results-pane stand-in while a history item's stored results are being
    // fetched. Deliberately NOT a "Loading…" message: it names the run that
    // was picked (when it ran, and what it returned if the row knows), which
    // is the thing that tells two runs of identical SQL apart — the grid
    // says "this is the 14:32 run" rather than "please wait".
    const HISTORY_STAMP_DELAY_MS = 150;
    let historyStampTimer = null;
    // Built from the same pieces as Welcome back and the running-query pane
    // (title, then a card whose head carries the status/meta and whose body
    // is the statement), so it reads as one of the Results tab's states
    // rather than a one-off.
    function showRunStamp(item, createdAt) {
      if (!els.resultsTable) return;
      const valid = createdAt && !Number.isNaN(createdAt.getTime());
      let title = "Results from this run";
      if (valid) {
        const time = createdAt.toLocaleTimeString("en-GB", { hour12: false });
        const today = new Date();
        const yesterday = new Date(today);
        yesterday.setDate(today.getDate() - 1);
        const sameDay = (a, b) => a.toDateString() === b.toDateString();
        if (sameDay(createdAt, today)) title = `Results from ${time} today`;
        else if (sameDay(createdAt, yesterday))
          title = `Results from ${time} yesterday`;
        else
          title = `Results from ${createdAt.toLocaleDateString("en-GB", {
            weekday: "short",
            day: "numeric",
            month: "short",
          })}, ${time}`;
      }

      // Same icon the clicked history row wears.
      const status = (item.status || "").toUpperCase();
      let tone = "is-muted";
      let icon = "ring";
      if (status === "COMPLETED") {
        tone = "is-success";
        icon = "check-lg";
      } else if (status === "FAILED" || status === "CANCELLED") {
        tone = "is-error";
        icon = status === "CANCELLED" ? "cancel" : "x-lg";
      } else if (RUNNING_STATUSES.has(status)) {
        tone = "is-running";
        icon = status === "SUBMITTED" ? "ring" : "arc";
      }
      const statusWord = status
        ? status.charAt(0) + status.slice(1).toLowerCase()
        : "";

      // The run's own numbers — what tells this run from another of the
      // same SQL once the time alone isn't enough.
      const parts = statusWord ? [`<strong>${escapeHtml(statusWord)}</strong>`] : [];
      const rows = item.total_rows ?? item.row_count ?? item.rows ?? null;
      if (rows != null && !Number.isNaN(Number(rows))) {
        const n = Number(rows);
        parts.push(`${n.toLocaleString()} ${n === 1 ? "row" : "rows"}`);
      }
      const started = item.started_at ? new Date(item.started_at) : null;
      const finished = item.finished_at ? new Date(item.finished_at) : null;
      if (started && finished) {
        const ms = finished - started;
        if (ms >= 0 && Number.isFinite(ms))
          parts.push(ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
      }
      const t = item.telemetry || {};
      const bytes = Number(t.billing_bytes || t.bytes_processed || 0);
      if (bytes > 0) parts.push(`${escapeHtml(formatBilledBytes(bytes))} billed`);

      const sql = item.sql_text || item.sql || item.query || "";
      const wrap = document.createElement("div");
      wrap.className = "results-empty-state run-stamp";
      wrap.innerHTML = `
        <div class="results-empty-title">${escapeHtml(title)}</div>
        <div class="results-empty-card">
          <div class="results-empty-card-head">
            <span class="wb-meta"><span class="recent-dot ${tone}">${RECENT_STATUS_SVG[icon]}</span>${parts.join('<span class="wb-sep">·</span>')}</span>
          </div>
          ${sql ? `<pre class="results-empty-sql wb-sql">${highlightSql(sql)}</pre>` : ""}
        </div>`;
      els.resultsTable.innerHTML = "";
      els.resultsTable.appendChild(wrap);
    }

    // Load a history item back into the editor and, for jobs recent enough
    // that their results are still retrievable, the results pane. One path
    // shared by the recent-list rows and the Query Monitor popover rows, so
    // clicking a query means the same thing wherever the query is listed.
    function activateHistoryItem(item) {
      const sql = item.sql_text || item.sql || item.query || "";
      const handle = item.execution_id || item.id;
      const createdAtRaw =
        item.created_at ||
        item.createdAt ||
        item.created_at_utc ||
        item.started_at ||
        item.updated_at ||
        null;
      const createdAt = createdAtRaw ? new Date(createdAtRaw) : null;
      const validCreated = createdAt && !Number.isNaN(createdAt.getTime());
      // Matches the retention the footer note promises ("Query history is
      // kept for 10 days"), NOT a separate client-side limit. This used to be
      // five days for no recorded reason, which made every row between five
      // and ten days old look broken: the click landed, the SQL appeared, and
      // the results pane silently stayed on whatever was there before.
      const RESULT_RETENTION_MS = RESULT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
      const canReload = !!(
        handle &&
        validCreated &&
        new Date() - createdAt < RESULT_RETENTION_MS
      );
      if (editor) {
        editor.setValue(sql);
        editor.focus();
        // This text IS the statement that execution was given, so it becomes
        // the one an error range is measured against — whole document,
        // offset 0. Without this the underline could never appear on a query
        // opened from history: `submitted` would still describe whatever was
        // last RUN in this tab (or nothing at all on a fresh load), and
        // markQueryError would correctly refuse to mark a range it could no
        // longer vouch for.
        submitted = { text: sql, offset: 0 };
      }
      if (canReload) {
        // Switching the active selection — including away from a query that
        // is still polling. Point all active-* state at the clicked query so
        // the in-flight poll (which checks activeHandle) yields the pane to
        // this one instead of overwriting it when it finishes.
        activeHandle = handle;
        activeStatusUrl = `/api/v1/jobs/${handle}/status`;
        activeResultsUrl = null;
        setResultsActionsAvailable(false);
        // Mark this row as the loaded query immediately so the highlight
        // tracks the click even before the status fetch resolves.
        markActiveRecent(handle);
        clearError();
        clearInfo();
        // Everything below the editor still describes the PREVIOUS query
        // until the status + results fetches land, and with the same SQL
        // rerun at a different time nothing on screen tells the two apart.
        // Details/Plan/Chart/footer stats go now; the grid gets a stamp
        // naming the run that was picked, but only if the fetch is slow
        // enough to notice — a quick one swaps straight to the new rows
        // without a flash of placeholder in between.
        resetDetailsAndPlanPanels();
        clearTimeout(historyStampTimer);
        historyStampTimer = setTimeout(() => {
          if (activeHandle === handle) showRunStamp(item, createdAt);
        }, HISTORY_STAMP_DELAY_MS);
        setRunDisabled(true);
        loadHistoryQuery(handle, activeStatusUrl)
          .catch((err) => {
            // A newer click (or a fresh Run) owns the pane now — this
            // query's failure is no longer what the user is looking at.
            if (activeHandle === handle) handleError(err);
          })
          .finally(() => {
            if (activeHandle !== handle) return;
            clearTimeout(historyStampTimer);
            setRunDisabled(false);
          });
      } else if (sql) {
        // Past retention (or a row with no usable handle/timestamp): the SQL
        // is all that's left, and it is already in the editor. Say so, rather
        // than leaving the click looking like it did nothing — the results
        // pane still shows the PREVIOUS query, which is the reading a silent
        // failure invites. Run is the way to get rows back.
        clearError();
        showInfo(
          validCreated
            ? `Results for this query have expired after ${RESULT_RETENTION_DAYS} days — the SQL is loaded, run it to get rows again.`
            : "Stored results for this query aren't available — the SQL is loaded, run it to get rows again.",
        );
      }
    }

    /* ── The view a management page closes back to ──────────────────────
     * Settings, Billing, Permissions and the rest are full page loads, so
     * leaving for one unloads Studio. On the way out (pagehide, whatever the
     * route: menu, link, redirect) the view is written down; when that
     * page's ✕ brings us back (return-to.js's closeToStudio) it is put back.
     * What isn't here already survives on its own: the open rail panes
     * (studio-app-shell.js's layout store) and the Home tab (?home=, in the
     * address that is saved). Results come back through the same path a
     * history click uses — refetched by job id, not rerun. */
    let pendingViewRestore = null;

    function currentResultsTab() {
      const tabs = [
        [els.tabResults, "results"],
        [els.tabChart, "chart"],
        [els.tabJobInfo, "job-info"],
        [els.tabGraph, "graph"],
        [els.tabTrace, "trace"],
        [els.tabReplay, "replay"],
      ];
      const hit = tabs.find(([tab]) => tab && tab.classList.contains("active"));
      return hit ? hit[1] : "results";
    }

    function captureStudioView() {
      const state = {};
      if (editor) {
        state.sql = editor.getValue();
        state.selection = editor.getSelection();
        state.editorScrollTop = editor.getScrollTop();
      }
      // Only when the pane is showing that job — not Welcome back over a
      // handle left behind by an earlier run.
      if (activeHandle && !showingResultsPlaceholder()) {
        const item = recentCache.find(
          (it) => (it.execution_id || it.id) === activeHandle,
        );
        state.handle = activeHandle;
        state.createdAt =
          (item && (item.created_at || item.createdAt || item.started_at)) ||
          new Date().toISOString();
        state.submitted = submitted;
        state.tab = currentResultsTab();
        const wrap = els.resultsTable
          ? els.resultsTable.querySelector(":scope > .table-wrap")
          : null;
        if (wrap) state.resultsScroll = { top: wrap.scrollTop, left: wrap.scrollLeft };
      }
      const details = document.getElementById("table-details-panel");
      if (details && details.dataset.fullName) state.dataset = details.dataset.fullName;
      return state;
    }

    // Called wherever a restored job's rows land: loadHistoryQuery, or the
    // poll when it was reopened still running. Only then is there a Chart or
    // Details tab worth switching to, or a table to scroll.
    //
    // Not cleared on first use: on load the restored job's own status fetch
    // races the first recents load, and syncActivePaneWithRecents can render
    // the same job a second time, which brings Results to the front again.
    // So it holds for that job until the user picks a tab themselves (the
    // listener below) or something else becomes the active job.
    function applyPendingViewRestore(handle) {
      const pending = pendingViewRestore;
      if (!pending) return;
      if (pending.handle !== handle) {
        pendingViewRestore = null;
        return;
      }
      if (pending.tab && pending.tab !== "results") switchTab(pending.tab);
      if (pending.scroll) {
        requestAnimationFrame(() => {
          const wrap = els.resultsTable
            ? els.resultsTable.querySelector(":scope > .table-wrap")
            : null;
          if (!wrap) return;
          wrap.scrollTop = pending.scroll.top || 0;
          wrap.scrollLeft = pending.scroll.left || 0;
        });
      }
    }

    // The tree is drawn from OData after Studio loads, so the dataset row may
    // not exist yet: try now, and again each time the tree is redrawn until
    // it turns up.
    function restoreDatasetSelection(fullName) {
      const pick = () => {
        const tree = document.getElementById("available-tables");
        if (!tree) return false;
        const row = Array.from(tree.querySelectorAll("li.tree-row.leaf")).find(
          (li) => li.dataset.fullName === fullName,
        );
        if (!row) return false;
        const list = row.parentElement;
        if (list && list.classList.contains("hidden")) {
          const header = list.previousElementSibling;
          if (header) header.click();
        }
        row.click();
        row.scrollIntoView({ block: "nearest" });
        return true;
      };
      if (pick()) return;
      const onListed = () =>
        setTimeout(() => {
          if (pick()) document.removeEventListener("opteryx:datasets-listed", onListed);
        }, 0);
      document.addEventListener("opteryx:datasets-listed", onListed);
    }

    [els.tabResults, els.tabChart, els.tabJobInfo, els.tabGraph, els.tabTrace, els.tabReplay]
      .filter(Boolean)
      .forEach((tab) =>
        tab.addEventListener("click", (ev) => {
          if (ev.isTrusted) pendingViewRestore = null;
        }),
      );

    function restoreStudioView(state) {
      if (!state || !editor) return;
      if (state.handle) {
        pendingViewRestore = {
          handle: state.handle,
          tab: state.tab,
          scroll: state.resultsScroll,
        };
        activateHistoryItem({
          execution_id: state.handle,
          created_at: state.createdAt,
          sql_text: state.submitted ? state.submitted.text : state.sql || "",
        });
      }
      // After activateHistoryItem, which puts the job's SQL in the editor:
      // what was in the editor may have moved on since the run, and that is
      // what has to come back.
      if (typeof state.sql === "string") editor.setValue(state.sql);
      if (state.handle) submitted = state.submitted || null;
      if (state.selection) editor.setSelection(state.selection);
      if (state.editorScrollTop) editor.setScrollTop(state.editorScrollTop);
      if (state.dataset) restoreDatasetSelection(state.dataset);
    }

    window.addEventListener("pagehide", () => {
      try {
        if (!window.OpteryxReturnTo) return;
        window.OpteryxReturnTo.saveStudioView(
          window.location.pathname + window.location.search + window.location.hash,
          captureStudioView(),
        );
      } catch (e) {
        /* the page is going either way; ✕ just closes to /studio/ */
      }
    });

    function renderRecentItem(item) {
      // Compact two-line row (design-system form): a status dot + generated
      // title with a relative age on the first line, and a single-line SQL
      // preview on the second. Full SQL is the row tooltip; run metadata lives
      // in the Details tab. Clicking the row loads the SQL into the editor and,
      // for recent jobs, reloads the stored results.
      const sql = item.sql_text || item.sql || item.query || "";
      const status = (item.status || "UNKNOWN").toUpperCase();
      const createdAtRaw =
        item.created_at ||
        item.createdAt ||
        item.created_at_utc ||
        item.started_at ||
        item.updated_at ||
        null;
      const createdAt = createdAtRaw ? new Date(createdAtRaw) : null;
      const validCreated = createdAt && !Number.isNaN(createdAt.getTime());

      const previewSingle = (sql || "SQL text unavailable")
        .replace(/\s+/g, " ")
        .trim();

      const li = document.createElement("li");
      li.className = "recent-row";
      li.title = previewSingle;
      li.style.cursor = "pointer";
      // Programmatically focusable but out of the tab order — the list uses
      // roving focus (see the keyboard-navigation block further down) so Tab
      // shouldn't have to walk through every row to leave the panel.
      li.tabIndex = -1;
      // Tag the row with its job handle so it can be highlighted as the
      // currently-loaded query — both here on (re)render and later via
      // markActiveRecent() after a history click.
      const rowHandle = item.execution_id || item.id;
      if (rowHandle) {
        li.dataset.handle = rowHandle;
        if (rowHandle === activeHandle) li.classList.add("is-active");
      }

      // Status is conveyed by icon shape, not colour — the whole non-failed
      // family is one green (see .recent-dot tone classes), so the shapes
      // alone carry the state: hollow ring (submitted, waiting), spinning
      // arc (running — the footer pill's own spinner), tick (done), cross
      // (failed). A muted ring covers unknown states.
      let toneClass = "is-muted";
      let dotIcon = "ring";
      if (status === "COMPLETED") {
        toneClass = "is-success";
        dotIcon = "check-lg";
      } else if (status === "FAILED") {
        toneClass = "is-error";
        dotIcon = "x-lg";
      } else if (status === "CANCELLED") {
        toneClass = "is-error";
        dotIcon = "cancel";
      } else if (status === "EXECUTING" || status === "RUNNING") {
        toneClass = "is-running";
        dotIcon = "arc";
      } else if (status === "SUBMITTED") {
        toneClass = "is-running";
        dotIcon = "ring";
      }
      // The optimistic row pinned the instant Run is pressed, before the
      // server has echoed it back in /recent — visually identical to a
      // confirmed SUBMITTED row (hollow ring): "submitting" vs "submitted"
      // is a distinction only the tooltip needs to make.
      if (item._isPendingOverlay) {
        toneClass = "is-running";
        dotIcon = "ring";
      }

      // Line 1: dot + title + age
      const line = document.createElement("div");
      line.className = "recent-row-line";

      const dot = document.createElement("span");
      dot.className = "recent-dot " + toneClass;
      // Humanised status for the tooltip / screen-reader label, e.g. "Completed".
      dot.title = item._isPendingOverlay
        ? "Submitting"
        : status.charAt(0) + status.slice(1).toLowerCase();
      dot.setAttribute("aria-label", dot.title);
      dot.innerHTML = RECENT_STATUS_SVG[dotIcon] || RECENT_STATUS_SVG.ring;
      line.appendChild(dot);

      const titleEl = document.createElement("span");
      titleEl.className = "recent-row-title";
      titleEl.textContent = computeQueryTitle(item, sql);
      line.appendChild(titleEl);

      if (validCreated) {
        const age = document.createElement("span");
        age.className = "recent-row-age";
        age.textContent = timeAgoShort(createdAt);
        line.appendChild(age);
      }
      li.appendChild(line);

      // Line 2: SQL preview
      const sqlEl = document.createElement("div");
      sqlEl.className = "recent-row-sql sql";
      sqlEl.textContent =
        previewSingle.length > 96
          ? `${previewSingle.slice(0, 96)}…`
          : previewSingle;
      li.appendChild(sqlEl);

      // Shared by the click handler and by Enter/Space in the keyboard nav
      // below. Both end up in the editor via activateHistoryItem (the same
      // path the Query Monitor popover rows use); the keyboard path
      // additionally closes the panel on its way there.
      li._activate = function () {
        activateHistoryItem(item);
      };

      li.addEventListener("click", () => li._activate());

      return li;
    }

    // Statuses that mean "still executing" for the purposes of the
    // running-queries pill and the adaptive poll interval below.
    const RUNNING_STATUSES = new Set(["SUBMITTED", "EXECUTING", "RUNNING"]);

    // recentCache already has every locally-tracked in-flight job force-merged
    // into it (see mergeInFlightIntoCache) at every point this is called, so
    // no separate accounting for jobs missing from /recent is needed here.
    function countRunningQueries() {
      return recentCache.filter((item) =>
        RUNNING_STATUSES.has((item.status || "").toUpperCase()),
      ).length;
    }

    // Since-you-last-looked tally for the pill: how many queries reached
    // COMPLETED / FAILED since the popover was last opened. Counts only
    // transitions this page actually OBSERVED — a row must have been seen
    // running here before its terminal status lands. That is what keeps the
    // history back-fill on page load (50 rows, almost all terminal) from
    // greeting every session with a 9+ badge, at the cost of missing a
    // query so fast it was born and finished between two polls of a list
    // this page wasn't watching — which wasn't this session's work anyway.
    // CANCELLED deliberately counts as neither: it's not a success, but
    // badging your own deliberate cancel as a red failure would be a lie.
    // Statuses come from recentCache (every terminal transition flows
    // through its /recent merges — pollForCompletion retires the in-flight
    // overlay but never rewrites the cached row), so diffing here, in the
    // one function every cache change already calls, sees them all.
    const finishedTally = { done: 0, fail: 0, lastStatus: new Map() };

    function updateFinishedTally() {
      recentCache.forEach((item) => {
        const key = recentKey(item);
        if (!key) return;
        const status = (item.status || "").toUpperCase();
        const prev = finishedTally.lastStatus.get(key);
        if (prev && RUNNING_STATUSES.has(prev) && !RUNNING_STATUSES.has(status)) {
          if (status === "COMPLETED") finishedTally.done += 1;
          else if (status === "FAILED") finishedTally.fail += 1;
        }
        finishedTally.lastStatus.set(key, status);
      });
      // With the popover up the user is already looking: finishes land in
      // the list in front of them, so they're seen the moment they happen.
      if (isRunningPopoverOpen()) markFinishedTallySeen();
    }

    function markFinishedTallySeen() {
      finishedTally.done = 0;
      finishedTally.fail = 0;
      renderFinishedTally();
    }

    // Displayed counts clamp at 9+ — the chip answers "worth a look?", not
    // "exactly how many"; the tooltip and the popover carry real numbers.
    function tallyDisplay(n) {
      return n > 9 ? "9+" : String(n);
    }

    function renderFinishedTally() {
      if (!els.runningTally) return;
      const { done, fail } = finishedTally;
      els.runningTally.hidden = done === 0 && fail === 0;
      if (els.runningTallyDone) els.runningTallyDone.hidden = done === 0;
      if (els.runningTallyFail) els.runningTallyFail.hidden = fail === 0;
      if (els.runningTallyDoneN)
        els.runningTallyDoneN.textContent = tallyDisplay(done);
      if (els.runningTallyFailN)
        els.runningTallyFailN.textContent = tallyDisplay(fail);
    }

    // Draws the favicon onto an offscreen canvas, with a small orange dot
    // badged onto the bottom-right corner when a query is running, and swaps
    // the <link rel="icon"> to the resulting data URL. The base favicon is
    // loaded once and cached; re-badging on every poll just redraws canvas.
    const faviconState = { baseImage: null, loading: false, badged: null };
    function setFaviconBadge(showBadge) {
      const link = document.querySelector('link[rel="icon"]');
      if (!link) return;
      if (faviconState.badged === showBadge) return;

      const draw = () => {
        const size = 64;
        const canvas = document.createElement("canvas");
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(faviconState.baseImage, 0, 0, size, size);
        if (showBadge) {
          const r = size * 0.2;
          const cx = size - r - 2;
          const cy = size - r - 2;
          ctx.beginPath();
          ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.fillStyle = "#ffffff";
          ctx.fill();
          ctx.beginPath();
          ctx.arc(cx, cy, r * 0.7, 0, Math.PI * 2);
          // --opteryx-orange (style.css) — canvas can't read CSS custom
          // properties, so the brand hex is duplicated here.
          ctx.fillStyle = "#ca4c00";
          ctx.fill();
        }
        link.href = canvas.toDataURL("image/png");
        faviconState.badged = showBadge;
      };

      if (faviconState.baseImage) {
        draw();
        return;
      }
      if (faviconState.loading) return;
      faviconState.loading = true;
      const img = new Image();
      img.onload = () => {
        faviconState.baseImage = img;
        faviconState.loading = false;
        draw();
      };
      img.src = link.getAttribute("href");
    }

    // The visible feedback that a query is in flight: a pill in the footer
    // status bar, just right of the platform-status dot. Spinner plus a
    // bare count — the prose ("2 queries running") moved to the tooltip so
    // the chip's width doesn't jitter as the count changes. Hidden at zero.
    // Running a query still deliberately doesn't jump the view — this pill
    // (and the favicon badge, visible even when the tab isn't focused) is
    // the whole signal.
    function updateRunningQueriesPill() {
      const n = countRunningQueries();
      updateFinishedTally();
      setFaviconBadge(n > 0);
      if (!els.runningQueriesChip || !els.runningQueriesLabel) return n;
      // Always shown, 0 included: the button is a fixed landmark in the bar,
      // and one that came and went would shuffle its neighbours and be
      // missing exactly when someone goes looking for it. The accent, not the
      // presence, is what says work is in flight.
      els.runningQueriesLabel.textContent = String(n);
      els.runningQueriesChip.classList.toggle("chip--running-idle", n === 0);
      renderFinishedTally();
      // Exact numbers, unclamped — the tooltip is where 9+ resolves.
      const tallyBits = [];
      if (finishedTally.done > 0)
        tallyBits.push(`${finishedTally.done} completed`);
      if (finishedTally.fail > 0) tallyBits.push(`${finishedTally.fail} failed`);
      const tallyText = tallyBits.length
        ? ` · ${tallyBits.join(", ")} recently`
        : "";
      els.runningQueriesChip.title =
        n > 0
          ? `${n} ${n === 1 ? "query" : "queries"} running${tallyText} — click to open the Query Monitor`
          : `No queries running${tallyText}`;
      // An open panel tracks the count: a query finishing while the list is up
      // should take its row with it rather than leave a stale id. It stays
      // open at zero — the button is still there to anchor it, and it says so.
      if (isRunningPopoverOpen()) renderRunningQueriesPopover();
      return n;
    }

    /* ---- Query Monitor panel -----------------------------------------------
       Quick access to what's moving and what just finished, without giving
       up the data tree in the left rail. Rows are identified by the start of
       their SQL (the execution id lives in the row tooltip, where support
       can still find it); running rows carry a live stopwatch ticked at 1s
       while the panel is open; Recent always shows the latest three finished
       queries, seen or not — the chip tally answers "while you weren't
       looking", this list "what just happened". Clicking a row goes through
       activateHistoryItem, the exact path a recent-list click takes. */
    function runningQueryRows() {
      return recentCache.filter((item) =>
        RUNNING_STATUSES.has((item.status || "").toUpperCase()),
      );
    }

    // Newest-first is recentCache's own sort order, so the first three
    // terminal rows ARE the latest three finished queries. Respects the
    // category filter — same list semantics as the rail; the Running
    // section above it deliberately does not (see RECENT_CATEGORIES).
    const MONITOR_RECENT_COUNT = 3;
    function recentFinishedRows() {
      return recentCache
        .filter((item) => {
          const status = (item.status || "").toUpperCase();
          if (!status || RUNNING_STATUSES.has(status)) return false;
          return isRecentVisible(item);
        })
        .slice(0, MONITOR_RECENT_COUNT);
    }

    function isRunningPopoverOpen() {
      return !!(
        els.runningQueriesPopover && !els.runningQueriesPopover.hidden
      );
    }

    // Stopwatch text at 1-second resolution: m:ss until an hour, h:mm:ss
    // after — a long-runner should read as alarmingly long, not wrap oddly.
    function formatElapsed(seconds) {
      const s = Math.max(0, Math.floor(seconds));
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const sec = String(s % 60).padStart(2, "0");
      return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
    }

    // Runtime for a finished row, from the engine's own telemetry; falls
    // back to how long ago it ran when telemetry is missing.
    function monitorRowTime(item) {
      const t = item.telemetry && Number(item.telemetry.time_total);
      if (Number.isFinite(t) && t > 0)
        return t >= 10 ? `${Math.round(t)}s` : `${t.toFixed(1)}s`;
      const ts = recentTimestamp(item);
      return ts ? timeAgoShort(new Date(ts)) : "";
    }

    function makeMonitorRow(item, running) {
      const sql = (
        item.sql_text ||
        item.sql ||
        item.query ||
        "SQL text unavailable"
      )
        .replace(/\s+/g, " ")
        .trim();
      const status = (item.status || "").toUpperCase();
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "qm-row";
      const id = item.execution_id || item.id || "";
      btn.title = id ? `Click to open — execution id ${id}` : "Click to open";

      const icon = document.createElement("span");
      let tone = "qm-st--run";
      let glyph = "arc";
      if (!running) {
        if (status === "COMPLETED") {
          tone = "qm-st--ok";
          glyph = "check-lg";
        } else {
          tone = "qm-st--bad";
          glyph = status === "CANCELLED" ? "cancel" : "x-lg";
        }
      } else if (status === "SUBMITTED" || item._isPendingOverlay) {
        // Same submitted-vs-executing distinction the rail draws: hollow
        // ring until a worker picks the job up, then the spinning arc.
        glyph = "ring";
      }
      icon.className = tone;
      icon.innerHTML = RECENT_STATUS_SVG[glyph];
      btn.appendChild(icon);

      const sqlEl = document.createElement("span");
      sqlEl.className = "qm-sql";
      sqlEl.textContent = sql;
      btn.appendChild(sqlEl);

      const time = document.createElement("span");
      if (running) {
        time.className = "qm-time qm-time--live";
        const ts = recentTimestamp(item);
        if (ts) {
          // The ticker re-reads this to advance the clock without a rebuild.
          time.dataset.startMs = String(ts);
          time.textContent = formatElapsed((Date.now() - ts) / 1000);
        } else {
          // SUBMITTED rows can have no timestamp at all (the server leaves
          // every field but updated_at null until a worker starts) — show a
          // placeholder rather than a clock counting up from 1970.
          time.textContent = "—";
        }
      } else {
        time.className = "qm-time";
        time.textContent = monitorRowTime(item);
      }
      btn.appendChild(time);

      btn.addEventListener("click", () => {
        closeRunningQueriesPopover();
        activateHistoryItem(item);
      });
      li.appendChild(btn);
      return li;
    }

    function renderRunningQueriesPopover() {
      if (!els.runningQueriesPopList || !els.runningQueriesPopRecent) return;
      const running = runningQueryRows();
      const finished = recentFinishedRows();

      if (els.runningQueriesPopCount)
        els.runningQueriesPopCount.textContent = String(running.length);

      els.runningQueriesPopList.innerHTML = "";
      if (!running.length) {
        const li = document.createElement("li");
        li.className = "sys-popover__item";
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = "Nothing running";
        li.appendChild(name);
        els.runningQueriesPopList.appendChild(li);
      } else {
        running.forEach((item) =>
          els.runningQueriesPopList.appendChild(makeMonitorRow(item, true)),
        );
      }

      els.runningQueriesPopRecent.innerHTML = "";
      if (!finished.length) {
        const li = document.createElement("li");
        li.className = "sys-popover__item";
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = "Nothing finished yet";
        li.appendChild(name);
        els.runningQueriesPopRecent.appendChild(li);
      } else {
        finished.forEach((item) =>
          els.runningQueriesPopRecent.appendChild(makeMonitorRow(item, false)),
        );
      }
    }

    // Advances the stopwatches in place between the (slower) recent-list
    // polls that rebuild the rows. Runs only while the panel is open; clocks
    // derive from each row's own timestamp, so a tick and a rebuild can
    // never disagree about the elapsed time.
    let monitorTicker = null;
    function startMonitorTicker() {
      if (monitorTicker) return;
      monitorTicker = setInterval(() => {
        if (!isRunningPopoverOpen()) return;
        els.runningQueriesPopList
          .querySelectorAll("[data-start-ms]")
          .forEach((el) => {
            el.textContent = formatElapsed(
              (Date.now() - Number(el.dataset.startMs)) / 1000,
            );
          });
      }, 1000);
    }
    function stopMonitorTicker() {
      if (!monitorTicker) return;
      clearInterval(monitorTicker);
      monitorTicker = null;
    }

    function positionRunningQueriesPopover() {
      if (!els.runningQueriesChip || !els.runningQueriesPopover) return;
      const r = els.runningQueriesChip.getBoundingClientRect();
      const w = els.runningQueriesPopover.offsetWidth || 264;
      // Right-aligned to the chip, unlike the platform-status popover on the
      // far side of the bar which aligns left: this one sits by the right
      // rail, so anchoring the other edge would push it off screen.
      const left = Math.min(
        Math.max(8, r.right - w),
        window.innerWidth - w - 8,
      );
      els.runningQueriesPopover.style.left = left + "px";
      els.runningQueriesPopover.style.bottom =
        window.innerHeight - r.top + 10 + "px";
    }

    function openRunningQueriesPopover() {
      if (!els.runningQueriesPopover) return;
      // The platform-status popover and the notification menus open into the
      // same corner; announce this one so they close, exactly as they do.
      // Both events, because the two listeners are not symmetric:
      // studio-app-shell.js closes its menus on `popover-open`, while
      // system-status.js closes itself on `menu-open`. Announcing only one
      // would leave the other panel stacked under this one. Neither module
      // reaches into another's DOM to do this, which is the point.
      document.dispatchEvent(
        new CustomEvent("opteryx:popover-open", { bubbles: true }),
      );
      document.dispatchEvent(
        new CustomEvent("opteryx:menu-open", { bubbles: true }),
      );
      els.runningQueriesPopover.hidden = false;
      els.runningQueriesChip.setAttribute("aria-expanded", "true");
      // One pass through the pill updater now that the panel counts as open:
      // it fills the list, zeroes the since-you-last-looked tally (opening
      // the panel is what "I've seen it" means — no separate dismiss), and
      // rewrites the tooltip so it can't keep claiming unseen finishes.
      updateRunningQueriesPill();
      positionRunningQueriesPopover();
      startMonitorTicker();
    }

    function closeRunningQueriesPopover() {
      if (!els.runningQueriesPopover || els.runningQueriesPopover.hidden) return;
      els.runningQueriesPopover.hidden = true;
      stopMonitorTicker();
      if (els.runningQueriesChip)
        els.runningQueriesChip.setAttribute("aria-expanded", "false");
    }

    if (els.runningQueriesChip && els.runningQueriesPopover) {
      els.runningQueriesChip.addEventListener("click", (e) => {
        e.stopPropagation();
        if (isRunningPopoverOpen()) closeRunningQueriesPopover();
        else openRunningQueriesPopover();
      });
      // Hand-off to the full history: anything older than the monitor's
      // three recent rows lives in the RECENT QUERIES rail.
      if (els.runningQueriesPopAll) {
        els.runningQueriesPopAll.addEventListener("click", (e) => {
          e.preventDefault();
          closeRunningQueriesPopover();
          openRecentQueriesPanel();
        });
      }
      document.addEventListener("click", (e) => {
        if (!isRunningPopoverOpen()) return;
        if (e.target.closest("#running-queries-popover")) return;
        closeRunningQueriesPopover();
      });
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && isRunningPopoverOpen()) {
          closeRunningQueriesPopover();
          els.runningQueriesChip.focus();
        }
      });
      // Symmetry with system-status.js: whichever of these corner panels
      // opens, the others close.
      document.addEventListener("opteryx:menu-open", closeRunningQueriesPopover);
      window.addEventListener("resize", () => {
        if (isRunningPopoverOpen()) positionRunningQueriesPopover();
      });
    }

    // loadRecentQueries has no mutex: a submit-triggered refresh, the
    // adaptive poll timer, and a filter-debounced (replaceCache) refresh can
    // all be in flight at once, and network timing means they can resolve
    // out of order. A stale response — especially a replaceCache:true one,
    // which wipes recentCache before rebuilding it from just that response —
    // was able to land AFTER a newer response had already merged in a
    // just-submitted job, blowing the row away until the next poll's
    // response happened to include it again. Only the most recently
    // *initiated* call is allowed to apply its result; anything that
    // resolves after a newer call has already started is discarded whole.
    let recentRequestSeq = 0;

    // Detects when the currently-open query's status has moved on since we
    // last rendered it — most commonly a history item opened while still
    // running (loadHistoryQuery's one-shot check, not the foreground
    // pollForCompletion loop) finishing in the background. isPolling means a
    // foreground poll already owns the pane for activeHandle, so this only
    // acts when nothing else is actively driving it.
    function syncActivePaneWithRecents() {
      if (!activeHandle || isPolling) return;
      const item = recentCache.find((it) => it.execution_id === activeHandle);
      if (!item) return;
      const status = (item.status || "").toUpperCase();
      if (!status || status === activeHandleLastStatus) return;
      activeHandleLastStatus = status;
      loadHistoryQuery(activeHandle, activeStatusUrl).catch((err) =>
        handleError(err),
      );
    }

    // Clear the "Searching..." state once a response for that exact term has
    // landed. A response for a stale term (the user kept typing) leaves it
    // set, so the placeholder stays up until the current term is answered.
    function resolvePendingRecentSearch(effectiveFilter) {
      const term = (effectiveFilter || "").trim();
      if (pendingRecentSearchTerm !== null && term === pendingRecentSearchTerm)
        pendingRecentSearchTerm = null;
    }

    async function loadRecentQueries(filterText, options = {}) {
      if (!els.recentsList || !els.recentsEmpty) return;
      const { showLoading = false, replaceCache = false } = options;
      const effectiveFilter =
        filterText !== undefined ? filterText : currentRecentFilter;

      if (showLoading && !recentCache.length) {
        els.recentsList.innerHTML = "";
        els.recentsEmpty.textContent = "Loading...";
        els.recentsEmpty.classList.remove("hidden");
      }

      const seq = ++recentRequestSeq;
      recentsLoading = true;
      try {
        // `filter` is the endpoint's only parameter. A `limit` used to be
        // sent alongside it and was silently ignored — the server hardcodes
        // the page size (RECENT_PAGE_SIZE) — so it's gone rather than left
        // implying the cap is ours to set.
        const params = {};
        if (effectiveFilter && effectiveFilter.trim())
          params.filter = effectiveFilter.trim();
        const response = await jobsApi.get("/api/v1/jobs/recent", null, params);
        if (seq !== recentRequestSeq) return; // superseded — drop it silently
        const items = Array.isArray(response)
          ? response
          : Array.isArray(response?.items)
            ? response.items
            : [];

        // Captured before the stale-running repair below pushes extra rows
        // into `items` — the footer note asks "did the server hit its cap?",
        // which only the server's own row count can answer.
        lastRecentResponseCount = items.length;
        lastRecentResponseTerm = (effectiveFilter || "").trim();

        if (replaceCache) {
          recentCache = [];
        }

        // A server-side search filter (params.filter above) can exclude a
        // row that's still RUNNING from this response — its title/SQL just
        // doesn't match the search term. The merge below is additive, never
        // evicting, so without this that row's cached status would freeze
        // at whatever it was the moment the filter started excluding it:
        // every later poll is filtered the same way, so nothing ever tells
        // us it finished, and the recents pill / active pane (see
        // syncActivePaneWithRecents) keep reporting it as running forever
        // — even long after it actually completed. Fetch it directly
        // instead, the same single-job status channel pollForCompletion and
        // loadHistoryQuery use, which isn't subject to /recent's filtering.
        if (effectiveFilter && effectiveFilter.trim()) {
          const returnedKeys = new Set(
            items.map((it) => recentKey(it)).filter(Boolean),
          );
          const staleRunning = recentCache.filter((it) => {
            const key = recentKey(it);
            return (
              key &&
              !returnedKeys.has(key) &&
              RUNNING_STATUSES.has((it.status || "").toUpperCase())
            );
          });
          if (staleRunning.length) {
            const refreshed = await Promise.all(
              staleRunning.map(async (it) => {
                const handle = it.execution_id || it.id;
                if (!handle) return it;
                try {
                  const fresh = await fetchStatus(handle);
                  return fresh?.status ? { ...it, status: fresh.status } : it;
                } catch (e) {
                  return it; // transient failure — leave as-is, retry next poll
                }
              }),
            );
            items.push(...refreshed);
          }
        }

        const merged = new Map();
        recentCache.forEach((item) => {
          const key = recentKey(item);
          if (key) merged.set(key, item);
        });
        items.forEach((item) => {
          const key = recentKey(item);
          if (key) merged.set(key, item);
        });

        recentCache = Array.from(merged.values()).sort(
          (a, b) => recentTimestamp(b) - recentTimestamp(a),
        );
        recentsLoading = false;
        resolvePendingRecentSearch(effectiveFilter);
        // Re-add any locally-tracked in-flight job this response omitted —
        // whether it's simply not indexed yet, or a flaky/replaceCache
        // refresh dropped a row that was there before. This is what keeps a
        // just-submitted job from vanishing on some later refresh.
        mergeInFlightIntoCache();
        applyRecentFilter(currentRecentFilter);
        updateRunningQueriesPill();
        syncActivePaneWithRecents();
        refreshJobDescription();
        if (recentsSettled) refreshWelcomeIfShowing();
      } catch (err) {
        if (seq !== recentRequestSeq) return; // superseded — drop it silently
        recentsLoading = false;
        resolvePendingRecentSearch(effectiveFilter);
        mergeInFlightIntoCache();
        if (!recentCache.length) {
          els.recentsEmpty.textContent =
            "Recent queries are unavailable right now.";
          els.recentsEmpty.classList.remove("hidden");
          return;
        }
        applyRecentFilter(currentRecentFilter);
        updateRunningQueriesPill();
        if (isDebug) console.error("Failed to load recents", err);
      }
    }

    // Poll /api/v1/jobs/recent (refreshing both the recent-queries list and
    // the running-queries pill together — they're driven by the same data)
    // on an adaptive interval: tight while we know something is running,
    // relaxed otherwise. Uses setTimeout rather than setInterval so the
    // delay can change between ticks based on what the last poll found.
    const RECENT_POLL_ACTIVE_MS = 5000;
    const RECENT_POLL_IDLE_MS = 60000;
    let recentPollTimer = null;

    function scheduleRecentPoll(delayMs) {
      if (recentPollTimer) clearTimeout(recentPollTimer);
      recentPollTimer = setTimeout(async () => {
        await loadRecentQueries(currentRecentFilter);
        scheduleRecentPoll(
          countRunningQueries() > 0
            ? RECENT_POLL_ACTIVE_MS
            : RECENT_POLL_IDLE_MS,
        );
      }, delayMs);
    }

    // ---- Variables panel ---------------------------------------------------
    // Saved server-side (jobs.opteryx, `auth_clients/{identity}/variables`),
    // so they survive reload and follow the signed-in user across sessions —
    // see getVariableParameters, used by submitQuery below, which sends
    // them as named parameters alongside sql_text, matched
    // against `:name` placeholders in the SQL. That's what lets a shared
    // query stay generic (`WHERE department = :department`) while each
    // person supplies their own value here instead of editing the SQL.
    let getVariableParameters = () => ({});
    // Kept in sync with the variables panel's `variables` list (see
    // renderVariables below) so the SQL completion provider can suggest
    // declared `:name` placeholders without reaching into the panel's
    // closure.
    let variableSuggestions = [];
    (function initVariablesPanel() {
      const addBtn = document.getElementById("add-variable-btn");
      const form = document.getElementById("variable-add-form");
      const nameInput = document.getElementById("variable-name-input");
      const typeSelect = document.getElementById("variable-type-select");
      const valueInput = document.getElementById("variable-value-input");
      const valueBoolSelect = document.getElementById(
        "variable-value-bool-select",
      );
      const cancelBtn = document.getElementById("variable-add-cancel-btn");
      const submitBtn = document.getElementById("variable-add-submit-btn");
      const listEl = document.getElementById("variable-list");
      const emptyEl = document.getElementById("variables-empty");
      const errorEl = document.getElementById("variables-error");
      if (!addBtn || !form || !listEl || !emptyEl) return;

      const DEFAULT_EMPTY_TEXT =
        "No variables defined. Use + in the panel header to add one.";
      const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
      const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

      // Glyph per variable type, shown instead of a text pill on each row.
      // These name the SAME static/icons/type-*.svg files the column list in
      // the dataset details panel resolves to, so a string variable and a
      // VARCHAR column carry an identical glyph. They were previously
      // hand-inlined SVGs, which quietly drifted from the shared set.
      const VARIABLE_TYPE_ICONS = {
        VARCHAR: "type-varchar",
        INT64: "type-integer",
        FLOAT64: "type-double",
        DECIMAL: "type-decimal",
        BOOL: "type-boolean",
        DATE: "type-date",
        TIMESTAMP: "type-timestamp",
      };

      // Type list for both the add form (static markup in index.html) and
      // every row's edit form (built below) — kept here so the two can't
      // drift apart.
      const VARIABLE_TYPES = [
        ["VARCHAR", "VARCHAR"],
        ["INT64", "INT64"],
        ["FLOAT64", "FLOAT64"],
        ["DECIMAL", "DECIMAL"],
        ["BOOL", "BOOL"],
        ["DATE", "DATE"],
        ["TIMESTAMP", "TIMESTAMP"],
      ];

      let variables = [];

      // Every parameter is typed: the engine binds it as CAST(value AS type).
      getVariableParameters = function () {
        const params = {};
        variables.forEach((variable) => {
          params[variable.name] = { type: variable.type, value: variable.value };
        });
        return params;
      };

      function showError(message) {
        if (!errorEl) return;
        errorEl.textContent = message;
        errorEl.classList.toggle("hidden", !message);
      }

      // number → a stepper, date → the native date picker (which also pins
      // the value to ISO `YYYY-MM-DD`, the only form the ::TIMESTAMP cast can
      // rely on), everything else → plain text.
      function valueInputType(type) {
        if (type === "INT64" || type === "FLOAT64") return "number";
        if (type === "DATE") return "date";
        if (type === "TIMESTAMP") return "datetime-local";
        return "text";
      }

      function syncValueControl() {
        const isBoolean = typeSelect.value === "BOOL";
        valueInput.classList.toggle("hidden", isBoolean);
        valueBoolSelect.classList.toggle("hidden", !isBoolean);
        valueInput.type = valueInputType(typeSelect.value);
      }

      function resetForm() {
        form.reset();
        syncValueControl();
      }

      function openForm() {
        showError("");
        form.classList.remove("hidden");
        addBtn.classList.add("active");
        addBtn.setAttribute("aria-expanded", "true");
        nameInput.focus();
      }

      function closeForm() {
        form.classList.add("hidden");
        addBtn.classList.remove("active");
        addBtn.setAttribute("aria-expanded", "false");
        resetForm();
      }

      addBtn.addEventListener("click", () => {
        if (form.classList.contains("hidden")) {
          openForm();
        } else {
          closeForm();
        }
      });

      cancelBtn.addEventListener("click", () => closeForm());
      typeSelect.addEventListener("change", syncValueControl);

      // What a variable looks like in SQL. Its type travels with the
      // parameter, so no cast is needed.
      // DECIMAL has no default precision, so a saved DECIMAL carries the
      // precision and scale of its own value: "1.50" is DECIMAL(3,2).
      const DECIMAL_PATTERN = /^-?\d+(\.\d+)?$/;
      function savedType(type, value) {
        if (type !== "DECIMAL") return type;
        const [whole, fraction = ""] = value.replace("-", "").split(".");
        const scale = fraction.length;
        return `DECIMAL(${Math.max(whole.length + scale, 1)},${scale})`;
      }
      function baseType(type) {
        return type.startsWith("DECIMAL") ? "DECIMAL" : type;
      }

      function variableInsertText(variable) {
        return `:${variable.name}`;
      }

      function renderVariables() {
        variableSuggestions = variables.map((v) => ({
          name: v.name,
          type: v.type,
          // The completion provider inserts this after the `:` the user
          // already typed, so it's the insert text minus that leading colon.
          insertText: variableInsertText(v).slice(1),
        }));
        // Variables are the statement's parameters, so the estimate is stale.
        document.dispatchEvent(new CustomEvent("opteryx:estimate-inputs-changed"));
        listEl.innerHTML = "";
        emptyEl.classList.toggle("hidden", variables.length > 0);
        if (!variables.length) return;

        const frag = document.createDocumentFragment();
        variables.forEach((variable) => frag.appendChild(renderVariableRow(variable)));
        listEl.appendChild(frag);
      }

      // Writes the variable's SQL form over the editor's current selection (an
      // empty selection is just the caret, so this inserts there). Bracketed
      // by undo stops so one Cmd-Z takes the whole token back out rather than
      // merging it into whatever the user typed before.
      function insertVariableAtCursor(variable) {
        if (!editor || typeof monaco === "undefined") return false;
        const range = editor.getSelection();
        if (!range) return false;
        editor.pushUndoStop();
        editor.executeEdits("variables-panel", [
          { range, text: variableInsertText(variable), forceMoveMarkers: true },
        ]);
        editor.pushUndoStop();
        editor.focus();
        return true;
      }

      function renderVariableRow(variable) {
        const li = document.createElement("li");
        li.className = "var-row";
        li.dataset.name = variable.name;

        // One line: glyph, name, value, then the hover actions. The value is
        // muted and truncates, so a long value can't push the actions out of
        // the row.
        const line = document.createElement("div");
        line.className = "var-row-line";

        const typeEl = document.createElement("span");
        typeEl.className = "var-row-type";
        typeEl.title = `${variable.type} variable`;
        const iconName =
          VARIABLE_TYPE_ICONS[baseType(variable.type)] || "type-unknown";
        const iconEl = document.createElement("span");
        iconEl.className = "icon";
        iconEl.dataset.icon = iconName;
        iconEl.setAttribute("aria-hidden", "true");
        typeEl.appendChild(iconEl);
        // Size is passed explicitly: setIcon stamps width/height as an inline
        // style on the injected <svg>, which outranks the .var-row-type rule.
        setIcon(iconEl, iconName, 13);
        line.appendChild(typeEl);

        const nameEl = document.createElement("span");
        nameEl.className = "var-row-name";
        nameEl.textContent = variable.name;
        line.appendChild(nameEl);

        const valueEl = document.createElement("span");
        valueEl.className = "var-row-value";
        valueEl.textContent = String(variable.value);
        valueEl.title = String(variable.value);
        line.appendChild(valueEl);

        const actions = document.createElement("div");
        actions.className = "var-row-actions";

        // No Edit button: the row itself is the affordance — clicking
        // anywhere on the line expands/collapses the inline editor, which
        // holds everything destructive or type-changing. The line carries
        // button semantics so keyboard users get the same toggle.
        line.setAttribute("role", "button");
        line.tabIndex = 0;
        line.title = `Edit :${variable.name}`;
        line.setAttribute("aria-expanded", "false");

        // Drops `:name` into the editor so the placeholder never has to be
        // retyped (and can't be mistyped — a typo'd `:nmae` isn't a syntax
        // error, it just silently goes unbound). Same .icon-btn primitive and
        // action-query glyph as the dataset list's "Load query into editor",
        // so the studio has one icon for "put this into the editor". Sits
        // last in the row so it's the button nearest the editor edge.
        const insertBtn = document.createElement("button");
        insertBtn.type = "button";
        insertBtn.className = "icon-btn var-row-btn";
        insertBtn.title = `Load ${variableInsertText(variable)} into the editor`;
        insertBtn.setAttribute("aria-label", insertBtn.title);
        const insertIcon = document.createElement("span");
        insertIcon.className = "icon";
        insertIcon.dataset.icon = "action-query";
        insertIcon.setAttribute("aria-hidden", "true");
        insertBtn.appendChild(insertIcon);
        setIcon(insertIcon, "action-query", 16);
        insertBtn.addEventListener("click", (e) => {
          // Load must not also toggle the row's editor open.
          e.stopPropagation();
          showError("");
          if (!insertVariableAtCursor(variable))
            showError("The editor isn't ready yet — try again in a moment.");
        });
        actions.appendChild(insertBtn);

        line.appendChild(actions);
        li.appendChild(line);

        const editForm = buildEditForm(variable, li, line);
        li.appendChild(editForm);

        const toggleEditForm = () => {
          const opening = editForm.classList.contains("hidden");
          closeAllEditForms();
          if (opening) openEditForm(li, editForm, line);
        };
        line.addEventListener("click", toggleEditForm);
        line.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleEditForm();
          }
        });

        return li;
      }

      // Inline editor for one row: type, value, Save/Cancel, and the Delete
      // that used to sit on the row itself. Name isn't editable — it's the
      // key the API stores under, so a rename is a delete plus an add, and
      // any SQL already referencing `:name` would silently go unbound.
      function buildEditForm(variable, li, lineEl) {
        const form = document.createElement("form");
        form.className = "var-edit-form hidden";

        const typeField = document.createElement("div");
        typeField.className = "var-field";
        const typeLabel = document.createElement("label");
        typeLabel.className = "var-label";
        typeLabel.textContent = "Type";
        const rowTypeSelect = document.createElement("select");
        rowTypeSelect.className = "var-control";
        VARIABLE_TYPES.forEach(([value, label]) => {
          const opt = document.createElement("option");
          opt.value = value;
          opt.textContent = label;
          rowTypeSelect.appendChild(opt);
        });
        rowTypeSelect.value = baseType(variable.type);
        typeLabel.htmlFor = rowTypeSelect.id = `var-edit-type-${variable.name}`;
        typeField.appendChild(typeLabel);
        typeField.appendChild(rowTypeSelect);
        form.appendChild(typeField);

        const valueField = document.createElement("div");
        valueField.className = "var-field";
        const valueLabel = document.createElement("label");
        valueLabel.className = "var-label";
        valueLabel.textContent = "Value";
        const rowValueInput = document.createElement("input");
        rowValueInput.className = "var-control";
        rowValueInput.autocomplete = "off";
        const rowBoolSelect = document.createElement("select");
        rowBoolSelect.className = "var-control";
        [true, false].forEach((b) => {
          const opt = document.createElement("option");
          opt.value = String(b);
          opt.textContent = String(b);
          rowBoolSelect.appendChild(opt);
        });
        valueLabel.htmlFor = rowValueInput.id = `var-edit-value-${variable.name}`;
        valueField.appendChild(valueLabel);
        valueField.appendChild(rowValueInput);
        valueField.appendChild(rowBoolSelect);
        form.appendChild(valueField);

        // Seeds whichever control the chosen type uses, so switching type
        // never leaves the value box holding something the type rejects.
        function syncRowValueControl(initial) {
          const isBoolean = rowTypeSelect.value === "BOOL";
          rowValueInput.classList.toggle("hidden", isBoolean);
          rowBoolSelect.classList.toggle("hidden", !isBoolean);
          rowValueInput.type = valueInputType(rowTypeSelect.value);
          if (!initial) return;
          if (isBoolean) rowBoolSelect.value = String(variable.value === true);
          else rowValueInput.value = String(variable.value);
        }
        syncRowValueControl(true);
        rowTypeSelect.addEventListener("change", () => syncRowValueControl(false));

        const btns = document.createElement("div");
        btns.className = "var-form-btns";

        // Delete sits apart from Save/Cancel (margin-right:auto in CSS) so
        // it can't be hit while reaching for the confirm button.
        const deleteBtn = document.createElement("button");
        deleteBtn.type = "button";
        deleteBtn.className = "var-btn-danger";
        deleteBtn.textContent = "Delete";
        deleteBtn.addEventListener("click", async () => {
          showError("");
          deleteBtn.disabled = true;
          try {
            await jobsApi.delete(
              `/api/v1/variables/${encodeURIComponent(variable.name)}`,
            );
            variables = variables.filter((v) => v.name !== variable.name);
            renderVariables();
          } catch (err) {
            deleteBtn.disabled = false;
            showError(
              err?.body?.detail ||
                err?.message ||
                `Couldn't remove "${variable.name}".`,
            );
          }
        });
        btns.appendChild(deleteBtn);

        const saveBtn = document.createElement("button");
        saveBtn.type = "submit";
        saveBtn.className = "var-btn-primary";
        saveBtn.textContent = "Save";
        btns.appendChild(saveBtn);

        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "var-btn-ghost";
        cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", () => {
          syncRowValueControl(true);
          rowTypeSelect.value = baseType(variable.type);
          syncRowValueControl(true);
          closeEditForm(li, form, lineEl);
        });
        btns.appendChild(cancelBtn);

        form.appendChild(btns);

        form.addEventListener("submit", async (e) => {
          e.preventDefault();
          showError("");
          const value = parseTypedValue(
            rowTypeSelect.value,
            rowValueInput.value,
            rowBoolSelect.value,
          );
          if (value === null || value === "") {
            showError(invalidValueMessage(rowTypeSelect.value));
            return;
          }
          saveBtn.disabled = true;
          saveBtn.textContent = "Saving…";
          try {
            const resp = await jobsApi.put(
              `/api/v1/variables/${encodeURIComponent(variable.name)}`,
              { type: savedType(rowTypeSelect.value, value), value },
            );
            variables = (resp && resp.variables) || variables;
            renderVariables();
          } catch (err) {
            saveBtn.disabled = false;
            saveBtn.textContent = "Save";
            showError(
              err?.body?.detail ||
                err?.message ||
                `Couldn't save "${variable.name}".`,
            );
          }
        });

        return form;
      }

      function openEditForm(li, form, lineEl) {
        showError("");
        form.classList.remove("hidden");
        li.classList.add("is-editing");
        lineEl.setAttribute("aria-expanded", "true");
      }

      function closeEditForm(li, form, lineEl) {
        form.classList.add("hidden");
        li.classList.remove("is-editing");
        lineEl.setAttribute("aria-expanded", "false");
      }

      // Only one row edits at a time — two open forms in a panel this narrow
      // read as one confusing block rather than two rows.
      function closeAllEditForms() {
        listEl.querySelectorAll(".var-row.is-editing").forEach((row) => {
          const form = row.querySelector(".var-edit-form");
          const line = row.querySelector(".var-row-line");
          if (form && line) closeEditForm(row, form, line);
        });
      }

      // Parses a value control into the JSON value its declared type implies —
      // the jobs API binds it exactly as a query will and rejects a value the
      // type cannot hold with a 422.
      // Shared by the add form and every row's edit form, so the two can't
      // drift into disagreeing about what a "number" is.
      function parseTypedValue(type, rawValue, rawBool) {
        if (type === "BOOL") return rawBool === "true";
        if (type === "INT64" || type === "FLOAT64") {
          const n = Number(rawValue);
          if (rawValue === "" || Number.isNaN(n)) return null;
          return type === "INT64" && !Number.isInteger(n) ? null : n;
        }
        // DATE is checked here because a browser without the picker lets
        // anything be typed; DECIMAL and TIMESTAMP travel as strings, and the
        // server binds every value exactly as a query will, refusing what
        // the type cannot hold.
        if (type === "DATE") {
          return DATE_PATTERN.test(rawValue) ? rawValue : null;
        }
        if (type === "DECIMAL") {
          return DECIMAL_PATTERN.test(rawValue) ? rawValue : null;
        }
        return rawValue;
      }

      // Message for a value the declared type rejects.
      function invalidValueMessage(type) {
        if (type === "INT64") return "Enter a whole number.";
        if (type === "FLOAT64") return "Enter a valid number.";
        if (type === "DATE") return "Enter a valid date (YYYY-MM-DD).";
        if (type === "DECIMAL") return "Enter a decimal number, e.g. 12.50.";
        return "Enter a value.";
      }

      function parseFormValue() {
        return parseTypedValue(
          typeSelect.value,
          valueInput.value,
          valueBoolSelect.value,
        );
      }

      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        showError("");
        const name = nameInput.value.trim();
        if (!name) return;
        if (!NAME_PATTERN.test(name)) {
          showError(
            "Name must start with a letter or underscore, and contain only letters, numbers, and underscores.",
          );
          return;
        }
        const value = parseFormValue();
        if (value === null || value === "") {
          showError(invalidValueMessage(typeSelect.value));
          return;
        }

        submitBtn.disabled = true;
        submitBtn.textContent = "Adding…";
        try {
          const resp = await jobsApi.put(
            `/api/v1/variables/${encodeURIComponent(name)}`,
            { type: savedType(typeSelect.value, value), value },
          );
          variables = (resp && resp.variables) || variables;
          renderVariables();
          closeForm();
        } catch (err) {
          showError(
            err?.body?.detail || err?.message || `Couldn't save "${name}".`,
          );
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = "Add";
        }
      });

      async function loadVariables() {
        emptyEl.textContent = "Loading variables…";
        emptyEl.classList.remove("hidden");
        try {
          const resp = await jobsApi.get("/api/v1/variables");
          variables = (resp && resp.variables) || [];
          emptyEl.textContent = DEFAULT_EMPTY_TEXT;
          renderVariables();
        } catch (err) {
          emptyEl.textContent = DEFAULT_EMPTY_TEXT;
          showError(
            err?.body?.detail ||
              err?.message ||
              "Couldn't load your variables.",
          );
          renderVariables();
        }
      }

      syncValueControl();
      loadVariables();
    })();

    // ---- Help drawer: Function reference (generated from JSON) ------------
    // The Function reference list in the Help drawer is built from
    // /js/sql_function_signatures_v2.json rather than hardcoded markup, so it
    // stays in sync with the engine's actual function catalogue.
    async function populateHelpFunctions() {
      const content = document.getElementById("reference-content");
      if (!content) return;
      const list = content.querySelector(".fn-list");
      if (!list) return;
      let data;
      try {
        const resp = await fetch(
          "/js/sql_function_signatures_v2.json?v=" +
            (window.__APP_VERSION || "0"),
        );
        if (!resp.ok) return;
        data = await resp.json();
      } catch (e) {
        return; // leave the fallback markup in place on failure
      }

      const names = Object.keys(data).sort();
      list.innerHTML = "";
      const frag = document.createDocumentFragment();

      names.forEach((name) => {
        const entry = data[name] || [];
        const overload = entry[0] || {};
        const desc = overload.documentation || "";
        const signature = overload.label || name;
        const params = Array.isArray(overload.parameters)
          ? overload.parameters
          : [];
        const returns =
          (overload.returns && overload.returns.type) ||
          overload.return_type ||
          "";

        const item = document.createElement("div");
        item.className = "fn-item";

        const head = document.createElement("div");
        head.className = "fn-item-head";
        const kw = document.createElement("span");
        kw.className = "kw";
        kw.textContent = name;
        const expand = document.createElement("span");
        expand.className = "fn-expand";
        expand.textContent = "+";
        head.appendChild(kw);
        head.appendChild(expand);

        const descEl = document.createElement("div");
        descEl.className = "fn-desc";
        descEl.textContent = desc;

        // Expandable detail: signature, parameters, return type.
        const detail = document.createElement("div");
        detail.className = "fn-detail hidden";
        let detailHtml = `<div class="fn-signature">${escapeHtml(signature)}</div>`;
        if (params.length) {
          detailHtml += '<dl class="fn-params">';
          params.forEach((p) => {
            detailHtml += `<dt>${escapeHtml(p.label || "")}${
              p.type ? ` <span class="fn-ptype">${escapeHtml(p.type)}</span>` : ""
            }</dt>`;
            if (p.documentation)
              detailHtml += `<dd>${escapeHtml(p.documentation)}</dd>`;
          });
          detailHtml += "</dl>";
        }
        if (returns)
          detailHtml += `<div class="fn-returns">Returns <span class="fn-ptype">${escapeHtml(returns)}</span></div>`;
        detail.innerHTML = detailHtml;

        const toggle = () => {
          const open = detail.classList.toggle("hidden");
          expand.textContent = open ? "+" : "−"; // + / −
        };
        // The whole card is the hit target and hover surface (see
        // .fn-item:hover / cursor in CSS) — not just the "+" glyph, which
        // read as the only clickable spot.
        item.addEventListener("click", toggle);

        item.appendChild(head);
        if (desc) item.appendChild(descEl);
        item.appendChild(detail);
        item.dataset.fnName = name.toLowerCase();
        item.dataset.fnDesc = desc.toLowerCase();
        frag.appendChild(item);
      });

      list.appendChild(frag);

      // Wire the drawer's "Search functions" box to filter the list.
      const search = content.querySelector(
        '.help-section .panel-search input',
      );
      const searchClear = document.getElementById("fn-search-clear");
      const applyFnFilter = (raw) => {
        const q = (raw || "").trim().toLowerCase();
        list.querySelectorAll(".fn-item").forEach((it) => {
          const hit =
            !q ||
            (it.dataset.fnName || "").includes(q) ||
            (it.dataset.fnDesc || "").includes(q);
          it.classList.toggle("hidden", !hit);
        });
        if (searchClear) {
          searchClear.classList.toggle("hidden", !q);
        }
      };
      if (search && !search.dataset.wired) {
        search.dataset.wired = "1";
        search.addEventListener("input", (e) => {
          applyFnFilter(e.target.value);
        });
      }
      if (searchClear && !searchClear.dataset.wired) {
        searchClear.dataset.wired = "1";
        searchClear.addEventListener("click", () => {
          if (!search) return;
          search.value = "";
          search.focus();
          applyFnFilter("");
        });
      }
    }
    populateHelpFunctions();

    if (els.runBtn) els.runBtn.addEventListener("click", handleRun);
    if (els.copyQueryBtn)
      els.copyQueryBtn.addEventListener("click", () => {
        closeEditorMenu();
        const sql = editor ? editor.getValue() : "";
        if (!sql.trim()) {
          showInfo("Nothing to copy — the editor is empty.");
          return;
        }
        copyTextToClipboard(sql)
          .then(() => showInfo("Query copied to clipboard."))
          .catch(() => showInfo("Copy failed."));
      });

    // Share query: a link to this statement (/studio/?q=…[&chart=…]), and
    // the same link as an "Open in Opteryx" badge for a blog post or README.
    // Whoever opens it gets the SQL in their editor — never run for them —
    // and runs it with their own access, signing in first if they need to
    // (return-to.js brings them back). Only a single read-only SELECT can be
    // shared; the chart rides along when one is set up for this statement.
    async function shareCurrentQuery() {
        const sql = editor ? editor.getValue() : "";
        if (!sql.trim()) {
          showInfo("Nothing to share — the editor is empty.");
          return;
        }
        const linkCheck = window.OpteryxSqlReadOnly
          ? window.OpteryxSqlReadOnly.check(sql)
          : { ok: false };
        if (!linkCheck.ok) {
          showInfo(
            "Only a single SELECT can be shared as a link — this statement would change something.",
          );
          return;
        }
        let url;
        try {
          url = await buildShareLink(sql);
        } catch (e) {
          showInfo("Couldn't build a link for this query.");
          return;
        }
        showShareDialog(url);
    }
    const copyLinkBtn = document.getElementById("copy-link-btn");
    if (copyLinkBtn)
      copyLinkBtn.addEventListener("click", () => {
        closeEditorMenu();
        shareCurrentQuery();
      });

    // Open the editor's query in Power BI / Excel / Sheets as an OData feed.
    // Whether it can be one is odata.opteryx's call, not ours: $translate binds
    // the SQL as this user, writes the OData URL, and proves it returns the
    // same rows (or says why it can't). Asked on click, never as the user
    // types: the check reads the catalog. When there's no feed, the dialog
    // offers Save query as view, whose feed always exists.
    // See ODATA-SHARE-DESIGN.md and js/spreadsheet-connect.js.
    function connectQueryToTool() {
      const sql = editor ? editor.getValue() : "";
      if (!sql.trim()) {
        showInfo("Nothing to connect — the editor is empty.");
        return;
      }
      const readOnly = window.OpteryxSqlReadOnly
        ? window.OpteryxSqlReadOnly.check(sql)
        : { ok: false };
      if (!readOnly.ok) {
        showInfo(
          "Only a single SELECT can be opened in Excel or Power BI — this statement would change something.",
        );
        return;
      }
      if (!window.OpteryxSpreadsheets || !window.OpteryxSpreadsheets.showQuery)
        return;
      const base =
        OPTERYX_CONFIG.ODATA_BASE_URL || "https://odata.opteryx.app/api/v4";
      window.OpteryxSpreadsheets.showQuery({
        base,
        translate: async () => {
          const resp = await authedFetch(`${base}/$translate`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sql }),
          });
          if (!resp.ok) throw new Error(`$translate ${resp.status}`);
          return resp.json();
        },
        onSaveAsView: () => {
          if (els.saveAsViewBtn) els.saveAsViewBtn.click();
        },
      });
    }
    const connectToolBtn = els.connectToolBtn;
    if (connectToolBtn)
      connectToolBtn.addEventListener("click", () => {
        closeEditorMenu();
        closeMenu(els.saveResultsDropdown);
        connectQueryToTool();
      });
    function showShareDialog(url) {
      document.querySelectorAll(".share-query-overlay").forEach((n) => n.remove());
      const make = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
      };
      const overlay = make("div", "overlay load-sample-overlay share-query-overlay");
      const card = make("div", "ai-card load-sample-card sc-card");
      card.setAttribute("role", "dialog");
      card.setAttribute("aria-modal", "true");
      card.setAttribute("aria-labelledby", "share-query-title");
      const onKey = (e) => {
        if (e.key === "Escape") close();
      };
      const close = () => {
        overlay.remove();
        document.removeEventListener("keydown", onKey);
      };
      overlay.addEventListener("click", close);
      card.addEventListener("click", (e) => e.stopPropagation());
      document.addEventListener("keydown", onKey);

      const head = make("div", "ai-card-head");
      const title = make("h4", null, "Share query");
      title.id = "share-query-title";
      head.appendChild(title);
      const body = make("div", "ai-card-body sc-body");
      body.appendChild(
        make(
          "p",
          null,
          "Anyone who opens the link gets this query in their editor, unrun, and runs it with their own access. It shares the SQL, not your results.",
        ),
      );
      const row = (heading, value) => {
        body.appendChild(make("h5", "sc-heading", heading));
        const r = make("div", "sc-copy-row");
        const input = make("input", "load-sample-scale mono sc-copy-value");
        input.type = "text";
        input.readOnly = true;
        input.value = value;
        input.addEventListener("focus", () => input.select());
        const btn = make("button", "btn btn-ghost", "Copy");
        btn.type = "button";
        btn.addEventListener("click", () =>
          copyTextToClipboard(value)
            .then(() => {
              btn.textContent = "Copied";
              setTimeout(() => (btn.textContent = "Copy"), 1500);
            })
            .catch(() => input.focus()),
        );
        r.appendChild(input);
        r.appendChild(btn);
        body.appendChild(r);
      };
      row("Link", url);
      if (window.OpteryxShareLink) {
        row("Markdown badge, for a README or blog", window.OpteryxShareLink.markdownBadge(url));
        row("HTML badge", window.OpteryxShareLink.htmlBadge(url));
      }
      if (url.length > 8000)
        body.appendChild(
          make("p", "save-dataset-note sc-intro", "This link is long, so some chat apps may cut it short."),
        );
      const foot = make("div", "ai-card-foot");
      const actions = make("div", "value-card-actions");
      const done = make("button", "btn btn-ghost", "Done");
      done.type = "button";
      done.addEventListener("click", close);
      actions.appendChild(done);
      foot.appendChild(actions);
      card.appendChild(head);
      card.appendChild(body);
      card.appendChild(foot);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      const first = body.querySelector("input");
      if (first) first.focus();
    }

    // /studio/?q=…[&chart=…] (share-link.js), or the readable ?query= form
    // where the browser can't compress.
    async function buildShareLink(sql) {
      const key = chartConfigKeyFor(sql);
      const config = key ? readChartConfigs()[key] : null;
      if (window.OpteryxShareLink && window.OpteryxShareLink.supported()) {
        return window.OpteryxShareLink.studioLink(sql, config || null, window.location.origin, "share");
      }
      const params = new URLSearchParams();
      params.set("query", sql);
      const encoded = config ? encodeSharedChart(config) : "";
      if (encoded) params.set("chart", encoded);
      return window.location.origin + "/studio/?" + params.toString();
    }

    // The Describe item exists only while an AI provider does. Re-checked on
    // every menu open rather than once at init: fetchProviders() resolves
    // after this runs, and a provider can be added or removed from Settings
    // while the page is up.
    const editorMenu = document.getElementById("editor-menu-dropdown");
    if (editorMenu)
      editorMenu.addEventListener("opteryx:menu-open", () => {
        const describeItem = document.getElementById("describe-query-btn");
        const aiDivider = document.getElementById("editor-menu-ai-divider");
        if (describeItem)
          describeItem.classList.toggle("hidden", !aiProviderAvailable);
        if (aiDivider) aiDivider.classList.toggle("hidden", !aiProviderAvailable);
      });

    const describeBtn = document.getElementById("describe-query-btn");
    if (describeBtn)
      describeBtn.addEventListener("click", () => {
        closeEditorMenu();
        const panel = window.OpteryxAssistantPanel;
        if (panel && !panel.isOpen()) panel.open();
        // The drawer is un-hidden synchronously by open(), so the question can
        // go straight out — but the ask entry point is only defined once the
        // assistant has initialized, which needs a provider. Absent it the
        // item wouldn't have been shown at all; the guard is for the gap
        // between the two.
        if (typeof window.OpteryxAssistantAsk !== "function") {
          showInfo("Assistant isn't ready yet.");
          return;
        }
        window.OpteryxAssistantAsk("Explain the query in my editor", {
          newConversation: true,
          withEditorContext: true,
        });
      });

    if (els.clearBtn)
      els.clearBtn.addEventListener("click", () => {
        closeEditorMenu();
        if (editor) {
          editor.setValue("");
          editor.focus();
        }
      });

    if (els.refreshResultsBtn)
      els.refreshResultsBtn.addEventListener("click", refreshResults);

    if (els.refreshRecentsBtn) {
      els.refreshRecentsBtn.addEventListener("click", async () => {
        const btn = els.refreshRecentsBtn;
        const origHtml = btn.innerHTML;
        try {
          // Immediate feedback: disable and show spinning icon
          btn.disabled = true;
          btn.setAttribute("aria-busy", "true");
          btn.innerHTML =
            '<span class="inline-block icon animate-spin" data-icon="action-reload" style="width:16px;height:16px"></span>';

          const value = els.recentFilterInput
            ? els.recentFilterInput.value
            : currentRecentFilter;
          pendingRecentSearchTerm = (value || "").trim() || null;
          applyRecentFilter(value);
          await loadRecentQueries(value, {
            showLoading: true,
            replaceCache: true,
          });
        } catch (err) {
          console.error("Failed to refresh recents", err);
          if (typeof showInfo === "function")
            showInfo("Failed to refresh recent queries.");
        } finally {
          btn.disabled = false;
          btn.removeAttribute("aria-busy");
          btn.innerHTML = origHtml;
          // Ensure icon re-initializes
          try {
            const el = btn.querySelector(".icon[data-icon]");
            if (el && typeof setIcon === "function")
              setIcon(el, el.dataset.icon);
          } catch (e) {}
        }
      });
    }

    // Recent filter: throttle input so we don't send more than 1 request every 500ms
    function throttleTrailing(fn, wait) {
      let lastCall = 0;
      let timeout = null;
      let lastArgs = null;
      return function (...args) {
        const now = Date.now();
        const remaining = wait - (now - lastCall);
        lastArgs = args;
        if (remaining <= 0) {
          if (timeout) {
            clearTimeout(timeout);
            timeout = null;
          }
          lastCall = now;
          fn.apply(this, args);
          lastArgs = null;
        } else if (!timeout) {
          timeout = setTimeout(() => {
            timeout = null;
            lastCall = Date.now();
            if (lastArgs) {
              fn.apply(this, lastArgs);
              lastArgs = null;
            }
          }, remaining);
        }
      };
    }

    function syncRecentFilterClear() {
      if (els.recentFilterClear) {
        els.recentFilterClear.classList.toggle(
          "hidden",
          !els.recentFilterInput || !els.recentFilterInput.value,
        );
      }
    }

    if (els.recentFilterInput) {
      const throttledLoad = throttleTrailing(
        (val) => loadRecentQueries(val),
        500,
      );
      els.recentFilterInput.addEventListener("input", (e) => {
        // Mark the search pending now, not when the throttled request fires,
        // so the list never flashes "no matches" during the throttle window.
        const term = (e.target.value || "").trim();
        pendingRecentSearchTerm = term || null;
        applyRecentFilter(e.target.value);
        throttledLoad(e.target.value);
        syncRecentFilterClear();
      });
    }

    if (els.recentFilterClear) {
      els.recentFilterClear.addEventListener("click", () => {
        if (!els.recentFilterInput) return;
        els.recentFilterInput.value = "";
        els.recentFilterInput.focus();
        pendingRecentSearchTerm = null;
        applyRecentFilter("");
        loadRecentQueries("");
        syncRecentFilterClear();
      });
    }

    syncRecentFilterClear();

    // ── Recent queries: keyboard navigation ─────────────────────────────
    // ⇧⌘R / Ctrl+Shift+R opens the Recent queries panel and drops focus on the
    // first row; ↑/↓ move between rows, Enter loads the query and reloads its
    // stored results, Escape hands focus back to the editor. Rows carry
    // tabindex="-1" (see renderRecentItem) so this is roving focus rather than
    // a tab stop per query.
    function recentRows() {
      return els.recentsList
        ? Array.from(els.recentsList.querySelectorAll(".recent-row"))
        : [];
    }

    function focusRecentRow(index) {
      const rows = recentRows();
      if (!rows.length) {
        // Nothing to land on yet (first load still in flight, or a filter
        // matched nothing) — the filter box is the only useful target.
        if (els.recentFilterInput) els.recentFilterInput.focus();
        return false;
      }
      const row = rows[Math.min(Math.max(index, 0), rows.length - 1)];
      row.focus();
      // focus() alone won't always centre a row inside the scrolling panel.
      if (row.scrollIntoView) row.scrollIntoView({ block: "nearest" });
      return true;
    }

    // Reveal the Recent queries pane and put focus on the first row. Shared by
    // the document-level ⇧⌘R handler below and the Monaco action of the same
    // name (Monaco owns keydown while the editor has focus).
    function openRecentQueriesPanel() {
      const railBtn = document.getElementById("rail-recent");
      if (!railBtn) return;
      // studio-app-shell.js owns pane visibility and layout persistence — go
      // through the rail button rather than un-hiding the pane here, which
      // would leave the button state and saved layout out of sync. That
      // handler toggles, so only click when the pane isn't already showing.
      if (!railBtn.classList.contains("active")) railBtn.click();
      focusRecentRow(0);
    }

    // Inverse of the above — same reasoning about routing through the rail
    // button rather than hiding the pane directly.
    function closeRecentQueriesPanel() {
      const railBtn = document.getElementById("rail-recent");
      if (railBtn && railBtn.classList.contains("active")) railBtn.click();
    }

    if (els.recentsList) {
      els.recentsList.addEventListener("keydown", (e) => {
        const row = e.target.closest && e.target.closest(".recent-row");
        if (!row) return;
        const rows = recentRows();
        const i = rows.indexOf(row);
        if (i === -1) return;

        if (e.key === "ArrowDown") {
          e.preventDefault();
          focusRecentRow(i + 1);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          // Above the first row is the filter box, so ↑ from the top steps
          // into it rather than dead-ending or wrapping to the bottom.
          if (i === 0 && els.recentFilterInput) els.recentFilterInput.focus();
          else focusRecentRow(i - 1);
        } else if (e.key === "Home") {
          e.preventDefault();
          focusRecentRow(0);
        } else if (e.key === "End") {
          e.preventDefault();
          focusRecentRow(rows.length - 1);
        } else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (typeof row._activate === "function") row._activate();
          // Reaching a query by keyboard and committing to it says this user
          // is driving from the keyboard, so get the panel out of the way and
          // hand the full width back to the editor and results — the same
          // thing a mouse user would do next with a second click on the rail.
          // A click on a row deliberately does NOT do this: pointing at one
          // query is often a prelude to pointing at the next.
          closeRecentQueriesPanel();
        } else if (e.key === "Escape") {
          e.preventDefault();
          if (editor) editor.focus();
        }
      });
    }

    // ↓ out of the filter box continues into the list, so filtering and
    // picking a result is one uninterrupted keyboard motion.
    if (els.recentFilterInput) {
      els.recentFilterInput.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" || e.key === "Enter") {
          if (!recentRows().length) return;
          e.preventDefault();
          focusRecentRow(0);
        }
      });
    }

    // ⇧⌘R / Ctrl+Shift+R — the same chord shape as Format (⇧⌘F), one letter
    // over, so the Studio's shortcuts stay a set rather than a collection of
    // one-offs. This shadows the browser's HARD reload; plain ⌘R / Ctrl+R
    // reload, which is the one people actually reach for, is left alone.
    document.addEventListener("keydown", (e) => {
      // Match on e.code rather than e.key so the physical key is what counts,
      // independent of keyboard layout or what Shift does to the character.
      if (e.code !== "KeyR") return;
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return;
      if (!document.getElementById("rail-recent")) return;
      e.preventDefault();
      openRecentQueriesPanel();
    });

    // Curated sample queries for the empty state and "Run Now" button
    const sampleQueries = [
      {
        title: "Which planets have the largest mass?",
        sql: `SELECT
  name,
  mass
FROM
  public.astronomy.planets
WHERE
  mass IS NOT NULL
ORDER BY
  mass DESC
LIMIT
  5;`,
      },
      {
        title: "Which order statuses and priorities have the most orders?",
        sql: `SELECT
  status,
  priority,
  COUNT(*) AS orders
FROM
  public.sales.orders
GROUP BY ALL
ORDER BY
  orders DESC
LIMIT
  10;`,
      },
      {
        title: "Which products and suppliers generate the most revenue?",
        sql: `SELECT
  product_id,
  supplier_id,
  SUM(net_price) AS revenue,
  SUM(quantity) AS units
FROM
  public.sales.sales
GROUP BY ALL
ORDER BY
  revenue DESC
LIMIT
  10;`,
      },
      {
        title: "Which planets have the most known moons?",
        sql: `SELECT
  planet,
  COUNT(*) AS moons
FROM
  public.astronomy.moons
GROUP BY ALL
ORDER BY
  moons DESC
LIMIT
  10;`,
      },
      {
        title: "How do the largest moons compare to their planets?",
        sql: `SELECT
  p.name AS planet,
  m.satellite AS moon,
  m.mean_radius_km,
  p.diameter / 2 AS planet_radius_km
FROM
  public.astronomy.moons AS m
INNER JOIN
  public.astronomy.planets AS p
  ON m.planet = p.name
ORDER BY
  m.mean_radius_km DESC
LIMIT
  10;`,
      },
      {
        title: "Which methods have found the most exoplanets?",
        sql: `SELECT
  discoverymethod,
  COUNT(*) AS discoveries
FROM
  public.astronomy.exoplanets
GROUP BY ALL
ORDER BY
  discoveries DESC
LIMIT
  10;`,
      },
      {
        title: "Which years saw the most exoplanet discoveries?",
        sql: `SELECT
  disc_year,
  COUNT(*) AS discoveries
FROM
  public.astronomy.exoplanets
GROUP BY ALL
ORDER BY
  disc_year DESC
LIMIT
  10;`,
      },
      {
        title: "What are the brightest stars in the sky?",
        sql: `SELECT
  HIP,
  Vmag,
  SpType
FROM
  public.astronomy.stars
WHERE
  Vmag IS NOT NULL
ORDER BY
  Vmag ASC
LIMIT
  10;`,
      },
    ];

    // A shuffled queue of sample indices, refilled (and reshuffled) once
    // exhausted — every example is seen once before any repeat, unlike
    // picking a fresh Math.random() index each time (which can show the
    // same one twice in a row or skip others for a while).
    let sampleQueue = [];
    function nextSampleIndex() {
      if (sampleQueue.length === 0) {
        sampleQueue = sampleQueries.map((_, i) => i);
        for (let i = sampleQueue.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [sampleQueue[i], sampleQueue[j]] = [sampleQueue[j], sampleQueue[i]];
        }
      }
      return sampleQueue.pop();
    }
    const pickSample = () => sampleQueries[nextSampleIndex()];
    let currentSample = pickSample();

    // Escapes then colorizes a sample query for display only — not a real
    // tokenizer, just enough to make the placeholder read like the editor
    // above it. Reuses the .kw/.op/.fn/.str/.num/.cmt classes (studio.css)
    // so colors always match the live Monaco theme's design tokens. The
    // kw/op split mirrors Monaco's own sql.js: "operator.sql" words
    // (word-operators like AND/LIKE/JOIN) get teal, everything else
    // ("keyword.sql", e.g. SELECT/FROM/WHERE) gets purple — see the
    // opteryx-theme-light/dark rules above.
    const SQL_OPERATOR_WORDS =
      /\b(ALL|AND|ANY|BETWEEN|EXISTS|IN|LIKE|NOT|OR|SOME|EXCEPT|INTERSECT|UNION|APPLY|CROSS|FULL|INNER|JOIN|LEFT|OUTER|RIGHT|CONTAINS|FREETEXT|IS|NULL|PIVOT|UNPIVOT|MATCHED)\b/g;
    const SQL_KEYWORD_WORDS =
      /\b(SELECT|FROM|WHERE|GROUP|BY|ORDER|LIMIT|ON|AS|DISTINCT|DESC|ASC|HAVING)\b/g;
    // Only &, < and > need escaping on the way into a <pre>. The shared
    // escapeHtml() also turns ' into &#39;, and the number rule below then
    // wraps the "39" inside that entity in a <span> — which broke the entity
    // and rendered quoted strings as literal &#39; text. Leaving quotes alone
    // fixes that and lets the string rule match, so 'Block' gets the string
    // colour it was always meant to have.
    const escapeSqlText = (text) =>
      String(text ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
    function highlightSql(sql) {
      let out = escapeSqlText(sql);
      out = out.replace(/^--.*$/gm, '<span class="cmt">$&</span>');
      out = out.replace(/'(?:[^'\\]|\\.)*'/g, '<span class="str">$&</span>');
      out = out.replace(/\b\d+(?:\.\d+)?\b/g, '<span class="num">$&</span>');
      out = out.replace(
        /\b([A-Za-z_][A-Za-z0-9_]*)(?=\()/g,
        '<span class="fn">$1</span>',
      );
      out = out.replace(SQL_OPERATOR_WORDS, '<span class="op">$1</span>');
      out = out.replace(SQL_KEYWORD_WORDS, '<span class="kw">$1</span>');
      return out;
    }

    // Verbatim copies of the status-bar rail icons (index.html) — paired
    // here with each panel's name so the placeholder points at exactly the
    // button that opens it. Keep in sync if those icons ever change.
    // `status` reuses the real .sys-dot classes rather than a copied SVG so
    // it can't drift from the actual dot; `summary` stands in for the
    // rows/scanned metrics text, which has no icon of its own.
    const GUIDE_ICONS = {
      // display:block + margins: .sys-dot sizes itself with width/height but
      // sets no display, which works inside the footer's flex button; here
      // the icon cell is a plain inline span, so an inline dot would
      // collapse to nothing. Centred in the 15px cell.
      status:
        '<span class="sys-dot sys-dot--ok" style="display:block;margin:3px auto 0" aria-hidden="true"></span>',
      summary:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 16v2a1 1 0 0 1 -1 1h-11l6 -7l-6 -7h11a1 1 0 0 1 1 1v2"/></svg>',
      datasets:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>',
      help: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 9l-10 -4l-10 4l10 4l10 -4v6"/><path d="M6 10.6v5.4a6 3 0 0 0 12 0v-5.4"/></svg>',
      upload:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18a4.6 4.4 0 0 1 0 -9a5 4.5 0 0 1 11 2h1a3.5 3.5 0 0 1 0 7h-1"/><path d="M9 15l3 -3l3 3"/><path d="M12 12l0 9"/></svg>',
      assistant:
        '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><path d="M10.72,3.5 H13.38 A2.33,2.78 0 0 1 15.71,6.28 V6.28 A2.33,2.78 0 0 1 13.38,9.06 H10.72 A2.33,2.78 0 0 1 8.39,6.28 V6.28 A2.33,2.78 0 0 1 10.72,3.5 Z M5.78,5.42 H18.22 A3.78,4.51 0 0 1 22,9.93 V15.99 A3.78,4.51 0 0 1 18.22,20.5 H5.78 A3.78,4.51 0 0 1 2,15.99 V9.93 A3.78,4.51 0 0 1 5.78,5.42 Z M18.1,8.37 H5.9 A1.35,1.61 0 0 0 4.54,9.99 V16.08 A1.35,1.61 0 0 0 5.9,17.69 H18.1 A1.35,1.61 0 0 0 19.46,16.08 V9.99 A1.35,1.61 0 0 0 18.1,8.37 Z M8.43,11.09 H8.43 A0.95,1.14 0 0 1 9.38,12.23 V13.87 A0.95,1.14 0 0 1 8.43,15 H8.43 A0.95,1.14 0 0 1 7.48,13.87 V12.23 A0.95,1.14 0 0 1 8.43,11.09 Z M15.52,11.09 H15.52 A0.95,1.14 0 0 1 16.47,12.23 V13.87 A0.95,1.14 0 0 1 15.52,15 H15.52 A0.95,1.14 0 0 1 14.57,13.87 V12.23 A0.95,1.14 0 0 1 15.52,11.09 Z"/></svg>',
      recent:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4.55a8 8 0 0 1 6 14.9m0 -4.45v5h5"/><path d="M5.63 7.16l0 .01"/><path d="M4.06 11l0 .01"/><path d="M4.63 15.1l0 .01"/><path d="M7.16 18.37l0 .01"/><path d="M11 19.94l0 .01"/></svg>',
      variables:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4c-2.5 5 -2.5 10 0 16m14 -16c2.5 5 2.5 10 0 16m-10 -11h1c1 0 1 1 2.016 3.527c.984 2.473 .984 3.473 1.984 3.473h1"/><path d="M8 16c1.5 0 3 -2 4 -3.5s2.5 -3.5 4 -3.5"/></svg>',
    };

    // The AI-provider button (#status-provider-btn) is the one footer control
    // whose icon isn't fixed: it shows the mark of whichever provider is
    // currently answering, written in by the assistant's updateModelLabel()
    // once fetchProviders() resolves. This card can render before that
    // round-trip lands, so read the live icon and fall back to the generic
    // assistant glyph until the real brand mark arrives.
    function providerGuideIcon() {
      const live = document.getElementById("status-provider-icon");
      const markup = live ? live.innerHTML.trim() : "";
      return markup || GUIDE_ICONS.assistant;
    }

    const guideIcon = (name) =>
      name === "provider" ? providerGuideIcon() : GUIDE_ICONS[name];

    // `keys` is optional — a rendered .kbd-keys row for panels that have a
    // shortcut, sitting on the name line so the two read as one label.
    const guideRow = (icon, name, desc, keys) =>
      `<li><div class="empty-panel-row">
        <span class="empty-panel-icon">${guideIcon(icon)}</span>
        <div><span class="results-empty-guide-name">${name}${keys ? ` ${keys}` : ""}</span>${desc}</div>
      </div></li>`;

    // Individual physical-key glyphs (Tabler icons) for the empty-state's
    // shortcut hints below — rendered as separate key-cap boxes so a combo
    // like Format's reads as three keys pressed together, not one merged
    // pill of mixed text and symbols.
    const KEY_ICONS = {
      command:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 9a2 2 0 1 1 2 -2v10a2 2 0 1 1 -2 -2h10a2 2 0 1 1 -2 2v-10a2 2 0 1 1 2 2h-10"/></svg>',
      shift:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 20v-8h-3.586a1 1 0 0 1 -.707 -1.707l6.586 -6.586a1 1 0 0 1 1.414 0l6.586 6.586a1 1 0 0 1 -.707 1.707h-3.586v8a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1"/></svg>',
      letterF:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 4h-10v16"/><path d="M7 12l8 0"/></svg>',
      letterR:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 20v-16h5a4 4 0 0 1 0 8h-5"/><path d="M12 12l5 8"/></svg>',
      letterE:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 4h-10v16h10"/><path d="M7 12l8 0"/></svg>',
      letterM:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 20v-16l6 14l6 -14v16"/></svg>',
      // Tabler's single-arrow "corner-down-left" — the standard physical
      // Return/Enter key glyph. (Its "-double" sibling is a different icon
      // for a two-line jump, not a better/edited Enter key — this one is
      // already the exact match, no editing needed.)
      enter:
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6v6a3 3 0 0 1 -3 3h-10l4 -4m0 8l-4 -4"/></svg>',
    };
    const keyIcon = (name) => `<span class="key-cap">${KEY_ICONS[name]}</span>`;
    const keyText = (text) => `<span class="key-cap">${text}</span>`;
    const keyRow = (...caps) => `<span class="kbd-keys">${caps.join("")}</span>`;

    const runKeys = isMac
      ? keyRow(keyIcon("command"), keyIcon("enter"))
      : keyRow(keyText("Ctrl"), keyIcon("enter"));
    const formatKeys = isMac
      ? keyRow(keyIcon("shift"), keyIcon("command"), keyIcon("letterF"))
      : keyRow(keyText("Ctrl"), keyIcon("shift"), keyIcon("letterF"));
    const recentKeys = isMac
      ? keyRow(keyIcon("shift"), keyIcon("command"), keyIcon("letterR"))
      : keyRow(keyText("Ctrl"), keyIcon("shift"), keyIcon("letterR"));
    // ⇧⌘E and ⇧⌘M are the two chords with no button to hang a cap on —
    // focus-the-editor answers from anywhere on the page, and the maximize
    // toggle's own button is a bare corner icon whose tooltip is the only
    // place it was ever written down. The placeholder is where the rest of
    // the set is taught, so they belong here or nowhere.
    const editorKeys = isMac
      ? keyRow(keyIcon("shift"), keyIcon("command"), keyIcon("letterE"))
      : keyRow(keyText("Ctrl"), keyIcon("shift"), keyIcon("letterE"));
    // The assistant answers to ⇧⌘? (Shift is part of the chord — plain ⌘/ is
    // Monaco's comment toggle), so write the Shift cap in rather than leaning
    // on "?" already implying it.
    const assistantKeys = isMac
      ? keyRow(keyIcon("shift"), keyIcon("command"), keyText("?"))
      : keyRow(keyText("Ctrl"), keyIcon("shift"), keyText("?"));
    const maximizeKeys = isMac
      ? keyRow(keyIcon("shift"), keyIcon("command"), keyIcon("letterM"))
      : keyRow(keyText("Ctrl"), keyIcon("shift"), keyIcon("letterM"));

    // ── Home: the Results pane before anything has run ──────────────────
    // Three tabs, in this order: Home · Your data · Grow (OPX-2). The first
    // is still keyed and called "Welcome back" below, as its design record is.
    // Design record: static/studio/home-tabs.preview.html.
    //
    //   Welcome back  the last query and the few before it, starred
    //                 workspaces — or, for someone with no history yet, the
    //                 runnable example and the tour of the window.
    //   Your data     shortcuts to bring data in, make it and read it; the
    //                 workspaces you own; today's allowance.
    //   Grow          teammates, billing, service accounts, automation, docs.
    //
    // The tab row is a pill segmented control rather than tabs, because the
    // pane above already has a tab row (Results / Explain / Details / Chart).
    // The chosen tab goes in ?home= so it can be linked; Welcome back is the
    // default and leaves the URL bare.
    //
    // Everything is drawn from data this page already holds (recents, the
    // OData listing app.js publishes, the policy claim) except the allowance,
    // which is one GET /api/v1/usage made the first time Your data is shown.
    //
    // The placeholder carries data-placeholder so callers that re-render it
    // (provider changes, the first recents load) can tell it apart from the
    // executing state, which shares .results-empty-state.
    //
    // A returning user's editor already holds their saved query, so the
    // first-run body would be the wrong greeting — but whether they have
    // history isn't known until /jobs/recent answers. Until then the pane is
    // left blank rather than flashing the first-run body and swapping it out.
    const HOME_TABS = [
      // "Home", not "Welcome back": the label is the same for everyone, and
      // on a first visit there is nobody to welcome back. The returning
      // panel's own heading still says it, to someone it is true of.
      { key: "welcome", label: "Home" },
      { key: "data", label: "Your data" },
      { key: "grow", label: "Grow" },
    ];
    let homeTab = (() => {
      try {
        const asked = new URLSearchParams(window.location.search).get("home");
        return HOME_TABS.some((t) => t.key === asked) ? asked : "welcome";
      } catch (e) {
        return "welcome";
      }
    })();
    // Whether the first-run guide's "along the bottom" fold is open, so
    // "Another example" (which re-renders the state) doesn't snap it shut.
    let firstRunGuideOpen = false;
    let recentsSettled = false;
    let homeShownKey = "";
    // GET /api/v1/usage: undefined until asked, null if it failed, else the
    // response. Asked once per page load, and only once Your data is shown.
    let homeUsage;
    let homeUsageAsked = false;

    function hasSavedEditorQuery() {
      try {
        const saved = localStorage.getItem("opteryx_last_query");
        return !!(saved && saved.trim());
      } catch (e) {
        return false;
      }
    }
    function lastRunForWelcome() {
      return recentCache.find((it) => !it._isPendingOverlay) || null;
    }
    function welcomeKey(item) {
      return item ? `${recentKey(item)}|${(item.status || "").toUpperCase()}` : "";
    }
    function showingResultsPlaceholder() {
      return !!(
        els.resultsTable &&
        els.resultsTable.querySelector(":scope > [data-placeholder]")
      );
    }
    function renderResultsEmptyState() {
      if (!els.resultsTable) return;
      const last = lastRunForWelcome();
      if (!last && !recentsSettled && hasSavedEditorQuery()) {
        els.resultsTable.innerHTML = "";
        const pending = document.createElement("div");
        pending.dataset.placeholder = "pending";
        els.resultsTable.appendChild(pending);
        return;
      }
      renderHomeState(last);
    }
    // Recents changed under the placeholder: redraw only when the query
    // Welcome back describes changed (a new head row, or the running one
    // finished), so an idle poll doesn't rebuild the pane under the pointer.
    function refreshWelcomeIfShowing() {
      if (!showingResultsPlaceholder()) return;
      const kind = els.resultsTable.querySelector(":scope > [data-placeholder]")
        .dataset.placeholder;
      const key = welcomeKey(lastRunForWelcome());
      if (kind === "home" && key === homeShownKey) return;
      renderResultsEmptyState();
    }

    function homeWrap() {
      return els.resultsTable
        ? els.resultsTable.querySelector(':scope > [data-placeholder="home"]')
        : null;
    }

    function selectHomeTab(key, remember) {
      const wrap = homeWrap();
      if (!wrap) return;
      homeTab = key;
      wrap.querySelectorAll(".hm-tab").forEach((tab) => {
        const on = tab.dataset.home === key;
        tab.setAttribute("aria-selected", String(on));
        tab.tabIndex = on ? 0 : -1;
        const panel = document.getElementById(tab.getAttribute("aria-controls"));
        if (panel) panel.hidden = !on;
      });
      if (remember) {
        try {
          const params = new URLSearchParams(window.location.search);
          if (key === "welcome") params.delete("home");
          else params.set("home", key);
          const qs = params.toString();
          window.history.replaceState(
            window.history.state,
            "",
            window.location.pathname + (qs ? "?" + qs : "") + window.location.hash,
          );
        } catch (e) {
          /* a URL that can't be rewritten just isn't linkable */
        }
      }
      if (key === "data") loadHomeUsage();
    }

    function renderHomeState(last) {
      homeShownKey = welcomeKey(last);
      els.resultsTable.innerHTML = "";
      const wrap = document.createElement("div");
      wrap.className = "results-empty-state hm";
      wrap.dataset.placeholder = "home";

      const tabs = document.createElement("div");
      tabs.className = "hm-tabs";
      tabs.setAttribute("role", "tablist");
      tabs.setAttribute("aria-label", "Start here");
      tabs.innerHTML = HOME_TABS.map(
        (t) =>
          `<button type="button" class="hm-tab" role="tab" id="home-tab-${t.key}" aria-controls="home-panel-${t.key}" data-home="${t.key}">${t.label}</button>`,
      ).join("");
      wrap.appendChild(tabs);

      wrap.appendChild(last ? welcomeBackPanel(last) : firstQueryPanel());
      wrap.appendChild(yourDataPanel());
      wrap.appendChild(growPanel());

      tabs.addEventListener("click", (e) => {
        const tab = e.target.closest && e.target.closest(".hm-tab");
        if (tab) selectHomeTab(tab.dataset.home, true);
      });
      tabs.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const all = Array.from(tabs.querySelectorAll(".hm-tab"));
        const i = all.indexOf(document.activeElement);
        if (i < 0) return;
        e.preventDefault();
        const next = all[(i + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length];
        next.focus();
        selectHomeTab(next.dataset.home, true);
      });

      els.resultsTable.appendChild(wrap);
      selectHomeTab(homeTab, false);
      // The Load sample tile in Your data is shown or hidden by
      // load-sample.js, which owns whether this account has data of its own
      // and is called from both sides of the dataset-listing race.
      if (window.OpteryxLoadSample) window.OpteryxLoadSample.sync();
    }

    function homePanel(key) {
      const panel = document.createElement("section");
      panel.className = "hm-panel";
      panel.id = `home-panel-${key}`;
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", `home-tab-${key}`);
      panel.hidden = true;
      return panel;
    }

    // ── Welcome back, returning ──
    // The query they last ran (status, rows, scan), the few before it, and
    // their starred workspaces.
    function welcomeBackPanel(last) {
      const sql = last.sql_text || last.sql || last.query || "";
      const status = (last.status || "").toUpperCase();
      const running = RUNNING_STATUSES.has(status);
      const failed = status === "FAILED";
      const cancelled = status === "CANCELLED";
      const createdTs = recentTimestamp(last);
      const ago = createdTs ? timeAgoShort(new Date(createdTs)) : "";

      const userDisplay = document.getElementById("user-display");
      const who =
        userDisplay && userDisplay.textContent.trim() !== "User"
          ? userDisplay.textContent.trim()
          : "";
      const editorMatches =
        !!editor && editor.getValue().trim() === sql.trim();

      let lede;
      let metaHtml;
      if (running) {
        lede = `Your last query is still running. Its rows will land here when it finishes — the ${RUNNING_PILL_ICON_REF} counter in the status bar tracks it.`;
        metaHtml = `<span class="recent-dot is-running">${RECENT_STATUS_SVG.arc}</span><strong>Started ${escapeHtml(ago)}</strong>`;
      } else if (failed || cancelled) {
        lede = failed
          ? "Your last query failed. Here’s why, so you can pick up from there."
          : "You cancelled your last query. Run it again to pick up from there.";
        metaHtml = `<span class="recent-dot is-error">${RECENT_STATUS_SVG[failed ? "x-lg" : "cancel"]}</span><strong>${failed ? "Failed" : "Cancelled"} ${escapeHtml(ago)}</strong>`;
      } else {
        lede = editorMatches
          ? "Your last query is back in the editor, ready to pick up where you left off."
          : "Pick up where you left off.";
        const rows = last.total_rows ?? last.row_count ?? last.rows ?? null;
        const t = last.telemetry || {};
        const bytes = Number(t.billing_bytes || t.bytes_processed || 0);
        const parts = [`<strong>${escapeHtml(ago)}</strong>`];
        if (rows != null) {
          const n = Number(rows);
          parts.push(`${n.toLocaleString()} ${n === 1 ? "row" : "rows"}`);
        }
        if (bytes > 0) parts.push(`${escapeHtml(formatBilledBytes(bytes))} billed`);
        metaHtml =
          `<span class="recent-dot is-success">${RECENT_STATUS_SVG["check-lg"]}</span>` +
          parts.join('<span class="wb-sep">·</span>');
      }

      // Open results only where there are rows to open: a finished query
      // still inside the retention window activateHistoryItem honours.
      const withinRetention =
        createdTs && Date.now() - createdTs < RESULT_RETENTION_DAYS * 86400000;
      const actions = [];
      if (status === "COMPLETED" && withinRetention)
        actions.push(
          '<button type="button" class="btn btn-navy-outline" data-wb="open">Open results</button>',
        );
      if (!running)
        actions.push(
          '<button type="button" class="btn btn-orange" data-wb="run">Run again</button>',
        );

      const errorText = failed && last.error ? String(last.error) : "";

      const earlier = recentCache
        .filter((it) => !it._isPendingOverlay && it !== last)
        .slice(0, 4);
      const starred =
        window.OpteryxFavourites && window.OpteryxFavourites.list
          ? window.OpteryxFavourites.list()
          : [];

      const panel = homePanel("welcome");
      panel.classList.add("wb");
      panel.innerHTML = `
        <div class="results-empty-title">${who ? `Welcome back, ${escapeHtml(who)}` : "Welcome back"}</div>
        <p class="results-empty-text">${lede}</p>
        <div class="results-empty-card">
          <div class="results-empty-card-head">
            <span class="wb-meta">${metaHtml}</span>
            ${actions.length ? `<span class="results-empty-card-actions">${actions.join("")}</span>` : ""}
          </div>
          <pre class="results-empty-sql wb-sql">${highlightSql(sql)}</pre>
          ${
            errorText
              ? `<div class="wb-error"><span class="wb-error-text"></span><button type="button" class="btn btn-ghost" data-wb="error">Show error</button></div>`
              : ""
          }
        </div>
        ${
          earlier.length
            ? `<div class="wb-section">
                <div class="wb-section-head"><span>Recent queries</span>
                  <button type="button" class="wb-link" data-wb="recents">All recent queries</button></div>
                <ul class="wb-recent"></ul>
              </div>`
            : ""
        }
        ${
          starred.length
            ? `<div class="wb-section">
                <div class="wb-section-head"><span>Starred workspaces</span>
                  <button type="button" class="wb-link" data-wb="catalog">Open Catalog</button></div>
                <div class="wb-stars"></div>
              </div>`
            : ""
        }`;

      const errEl = panel.querySelector(".wb-error-text");
      if (errEl) errEl.textContent = errorText;

      const recentList = panel.querySelector(".wb-recent");
      earlier.forEach((item) => {
        const itemSql = (item.sql_text || item.sql || item.query || "")
          .replace(/\s+/g, " ")
          .trim();
        const s = (item.status || "").toUpperCase();
        let tone = "is-muted";
        let icon = "ring";
        if (s === "COMPLETED") {
          tone = "is-success";
          icon = "check-lg";
        } else if (s === "FAILED" || s === "CANCELLED") {
          tone = "is-error";
          icon = s === "CANCELLED" ? "cancel" : "x-lg";
        } else if (RUNNING_STATUSES.has(s)) {
          tone = "is-running";
          icon = s === "SUBMITTED" ? "ring" : "arc";
        }
        const ts = recentTimestamp(item);
        const li = document.createElement("li");
        li.tabIndex = 0;
        li.title = itemSql;
        li.innerHTML = `
          <span class="recent-dot ${tone}" aria-label="${escapeHtml(s.charAt(0) + s.slice(1).toLowerCase())}">${RECENT_STATUS_SVG[icon]}</span>
          <span class="wb-recent-sql">${highlightSql(itemSql.length > 160 ? `${itemSql.slice(0, 160)}…` : itemSql)}</span>
          <span class="wb-recent-when">${ts ? escapeHtml(timeAgoShort(new Date(ts))) : ""}</span>`;
        li.addEventListener("click", () => activateHistoryItem(item));
        li.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            activateHistoryItem(item);
          }
        });
        recentList.appendChild(li);
      });

      const starsEl = panel.querySelector(".wb-stars");
      starred.forEach((ws) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "wb-chip";
        chip.innerHTML =
          '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8.243 7.34l-6.38 .925l-.113 .023a1 1 0 0 0 -.44 1.684l4.622 4.499l-1.09 6.355l-.013 .11a1 1 0 0 0 1.464 .944l5.706 -3l5.693 3l.1 .046a1 1 0 0 0 1.352 -1.1l-1.091 -6.355l4.624 -4.5l.078 -.085a1 1 0 0 0 -.633 -1.62l-6.38 -.926l-2.852 -5.78a1 1 0 0 0 -1.794 0l-2.853 5.78z"/></svg>';
        chip.appendChild(document.createTextNode(ws));
        chip.addEventListener("click", () => revealWorkspaceInCatalog(ws));
        starsEl.appendChild(chip);
      });

      panel.addEventListener("click", (e) => {
        const btn = e.target.closest && e.target.closest("[data-wb]");
        if (!btn) return;
        const what = btn.dataset.wb;
        if (what === "run") {
          if (editor) editor.setValue(sql);
          handleRun();
        } else if (what === "open" || what === "error") {
          activateHistoryItem(last);
        } else if (what === "recents") {
          openRecentQueriesPanel();
        } else if (what === "catalog") {
          revealWorkspaceInCatalog(null);
        }
      });

      return panel;
    }

    // Open the Catalog through its rail button (studio-app-shell.js owns pane
    // state — see openRecentQueriesPanel) and, given a workspace, expand and
    // scroll to its row.
    function revealWorkspaceInCatalog(workspace) {
      const railBtn = document.getElementById("rail-datasets");
      if (railBtn && !railBtn.classList.contains("active")) railBtn.click();
      if (!workspace) return;
      const name = String(workspace).toLowerCase();
      const row = Array.from(
        document.querySelectorAll("#available-tables > li[data-workspace]"),
      ).find((li) => li.dataset.workspace === name);
      if (!row) return;
      const children = row.querySelector(":scope > ul");
      const title = row.querySelector(":scope > .tree-row.root");
      if (children && children.classList.contains("hidden") && title) {
        const label = title.querySelector(":scope > span:not(.tree-star)");
        (label || title).click();
      }
      row.scrollIntoView({ block: "nearest" });
    }

    // ── Welcome back, first visit ──
    // Same tab, first-run body: the runnable example (it reads public data,
    // so it works before anything else is done) and what each panel along
    // the bottom is for. Panels are named, never described by their screen
    // position — the rails move.
    function firstQueryPanel() {
      const sample = currentSample || pickSample();
      const panel = homePanel("welcome");
      panel.classList.add("hm-first");
      panel.innerHTML = `
        <div class="results-empty-title">Run your first query</div>
        <p class="results-empty-text">Write SQL in the editor above, then press
          <strong>Run</strong> (${runKeys}).
          Rows land in this tab. <strong>Details</strong> shows timings and how much data was
          scanned, and <strong>Chart</strong> plots any numeric columns it returned.</p>
        <p class="results-empty-text" data-ft-offer hidden>No data of your own yet.
          <button type="button" class="btn btn-secondary" data-ex="sample">Load sample data</button>
          TPC-H, about a minute.</p>
        <div class="results-empty-card">
          <div class="results-empty-card-head">
            <span class="results-empty-card-title">${escapeHtml(sample.title || "Example query")}</span>
            <button type="button" class="btn btn-orange" data-ex="run">Run example</button>
          </div>
          <pre class="results-empty-sql">${highlightSql(sample.sql)}</pre>
          <div class="results-empty-card-foot">
            <button type="button" class="btn btn-ghost" data-ex="copy"><span class="icon" data-icon="action-copy" aria-hidden="true" style="width:16px;height:16px;vertical-align:middle"></span>Copy</button>
            <button type="button" class="btn btn-navy-outline" data-ex="next">Another example</button>
          </div>
        </div>
        <p class="results-empty-foot">
          <strong>Format</strong> (${formatKeys}) tidies the SQL.
          ${editorKeys} puts the caret at the end of the SQL from anywhere on the page, and
          ${maximizeKeys} fills the page with the editor.</p>
        <details class="ft-guide"${firstRunGuideOpen ? " open" : ""}>
        <summary>What’s along the bottom of the window</summary>
        <ul class="results-empty-guide">
          ${guideRow("datasets", "Catalog", "Browse every dataset you can query and copy its full name straight into the editor.")}
          ${guideRow("recent", "Recent queries", "Your recent queries, with their status. Click one to load it back, or open the list from the keyboard and pick with the arrow keys.", recentKeys)}
          ${guideRow("summary", "Query summary", "How many rows your last query returned and how much data it scanned.")}
          ${aiProviderAvailable ? guideRow("provider", "AI provider", "The model behind the Assistant's answers — one of the provider keys you've added in Settings.") : ""}
          ${guideRow("help", "Learn", "The SQL Opteryx supports, plus a searchable reference for all its built-in functions.")}
          ${aiProviderAvailable ? guideRow("assistant", "Assistant", "Ask questions about your data, SQL syntax, or how to use Opteryx.", assistantKeys) : ""}
        </ul>
        <p class="results-empty-foot">Left to right, in this order.</p>
        </details>`;

      const guide = panel.querySelector(".ft-guide");
      if (guide)
        guide.addEventListener("toggle", () => {
          firstRunGuideOpen = guide.open;
        });
      const copyIcon = panel.querySelector('[data-icon="action-copy"]');
      if (copyIcon) ensureIcon(copyIcon, "action-copy");

      panel.addEventListener("click", (e) => {
        const btn = e.target.closest && e.target.closest("[data-ex]");
        if (!btn) return;
        const what = btn.dataset.ex;
        if (what === "run") {
          if (editor) editor.setValue(sample.sql);
          handleRun();
        } else if (what === "copy") {
          copyTextToClipboard(sample.sql)
            .then(() => {
              if (typeof showInfo === "function") showInfo("Copied to clipboard.");
            })
            .catch(() => {
              if (typeof showInfo === "function") showInfo("Copy failed.");
            });
        } else if (what === "sample") {
          if (window.OpteryxLoadSample) window.OpteryxLoadSample.show();
        } else if (what === "next") {
          // Cycle to a different sample without running anything — one
          // example is a demo, several are a hint at what the engine can do.
          if (sampleQueries.length > 1) {
            let next = currentSample;
            while (next === currentSample) next = pickSample();
            currentSample = next;
          }
          renderResultsEmptyState();
        }
      });
      return panel;
    }

    // ── Your data ──
    // Shortcuts first (bring data in, make some, read it), then the
    // workspaces you own, then the allowance it all counts against.

    // The CREATE TABLE … AS SELECT the "Create a table" shortcut puts in the
    // editor — the one docs' "Your first table" walks through, so the two
    // agree. Not run: it's a starting point to edit.
    const CREATE_TABLE_TEMPLATE = `-- A new table from a query: change the name and the SELECT, then Run.
CREATE TABLE personal.$me.planet_notes AS
SELECT name,
       'unreviewed' AS review_status
  FROM public.astronomy.planets`;

    const homeChevron =
      '<svg class="ft-way-chev" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
    const homeIcon = (icon) =>
      icon.startsWith("<")
        ? icon
        : `<span class="icon" data-icon="${icon}" aria-hidden="true"></span>`;

    function homeHasBilling() {
      const billing = window.OpteryxBilling;
      return billing && typeof billing.hasBillingAccount === "function"
        ? billing.hasBillingAccount() // true, false, or null when unknown
        : null;
    }

    // Workspaces the caller owns outright (`acme` or `acme.*` owner grants),
    // plus their personal collection, which every identity owns implicitly.
    // Dataset counts come from the tree's own listing; null until it lands.
    function ownedWorkspaceRows() {
      const lower = (v) => String(v || "").trim().toLowerCase();
      const owned = new Set();
      (window.opteryx_policies || []).forEach((p) => {
        if (!p || lower(p.role) !== "owner") return;
        const parts = String(p.pattern || "").split(".");
        const ws = lower(parts[0]);
        if (!ws || ws === "*") return;
        if (parts.length > 1 && parts[1].trim() !== "*") return;
        owned.add(ws);
      });
      const rows = Array.from(owned)
        .sort()
        .map((ws) => ({ label: ws, workspace: ws, collection: null }));
      const me =
        window.OpteryxLoadSample && window.OpteryxLoadSample.personalTarget
          ? window.OpteryxLoadSample.personalTarget()
          : null;
      if (me && !owned.has(me[0]))
        rows.unshift({ label: `${me[0]}.${me[1]}`, workspace: me[0], collection: me[1] });

      const datasets = Array.isArray(window.opteryx_datasets) ? window.opteryx_datasets : null;
      rows.forEach((row) => {
        row.count = datasets
          ? datasets.filter(
              (d) =>
                lower(d.workspace) === row.workspace &&
                (!row.collection || lower(d.schema) === row.collection),
            ).length
          : null;
      });
      return rows;
    }

    function yourDataPanel() {
      const panel = homePanel("data");
      fillYourDataPanel(panel);
      panel.addEventListener("click", onYourDataClick);
      return panel;
    }

    function fillYourDataPanel(panel) {
      const canLink = homeHasBilling() === true;
      const rows = ownedWorkspaceRows();
      const listed = rows.every((r) => r.count !== null);
      const ownsData = rows.some((r) => r.count > 0);
      const marks = window.OpteryxCatalogMarks || null;

      const tile = (key, icon, title, text, extra = "") =>
        `<li${extra}><button type="button" class="hm-shortcut" data-sc="${key}"><span class="hm-sc-icon">${homeIcon(icon)}</span><span class="hm-sc-title">${title}</span><span class="hm-sc-text">${text}</span></button></li>`;
      const gate = '<span class="hm-sc-gate">Needs a billing account</span>';

      const wsRows = rows
        .map((r) => {
          const mark = marks && !r.collection ? marks.markHtmlFor(r.workspace, "hm-ws-mark") : "";
          return `<tr data-ws="${escapeHtml(r.workspace)}">
            <td><span class="hm-ws-name">${mark}${escapeHtml(r.label)}</span></td>
            <td class="num">${r.count === null ? "…" : r.count.toLocaleString()}</td>
            <td class="hm-row-act"><button type="button" class="wb-link" data-sc="browse" data-ws="${escapeHtml(r.workspace)}">Browse</button></td>
          </tr>`;
        })
        .join("");

      panel.innerHTML = `
        <div class="results-empty-title">Your data</div>
        <p class="results-empty-text">${
          listed && !ownsData
            ? "Nothing of your own yet. Bring some in, or make a table from the public workspaces, open to every account."
            : "Bring data in, make new tables from what’s there, and read what you have."
        }</p>
        <ul class="hm-shortcuts">
          ${tile("upload", "cloud-upload", "Upload a file", "CSV, JSON or Parquet")}
          ${tile("bucket", "object-external-table", "Read object storage", "S3 or GCS, where it sits")}
          ${tile("postgres", "catalog-postgres", "Link PostgreSQL", canLink ? "A workspace on your database" : gate)}
          ${tile("iceberg", "catalog-iceberg", "Link Iceberg", canLink ? "A workspace on your catalog" : gate)}
          ${tile("create", "database-plus", "Create a table", "From a query, in the editor")}
          ${tile("query", "action-query", "Query a table", "Pick one in the Catalog")}
          ${tile("sample", "object-table", "Load sample data", "TPC-H, about a minute", " data-ft-sample")}
        </ul>
        ${
          rows.length
            ? `<div class="wb-section">
                <div class="wb-section-head"><span>Workspaces you own</span>
                  <a class="wb-link" href="/studio/permissions.html">Manage workspaces</a></div>
                <table class="hm-ws">
                  <thead><tr><th scope="col">Workspace</th><th scope="col" class="num">Datasets</th><th scope="col" aria-label="Actions"></th></tr></thead>
                  <tbody>${wsRows}</tbody>
                </table>
              </div>`
            : ""
        }
        <div class="wb-section hm-allowance" hidden>
          <div class="wb-section-head"><span>Today’s allowance</span>
            <a class="wb-link" href="/studio/billing.html">Usage and billing</a></div>
          <div class="hm-allowance-body"></div>
        </div>`;

      panel.querySelectorAll(".hm-sc-icon [data-icon]").forEach((el) =>
        ensureIcon(el, el.dataset.icon),
      );
      renderHomeUsage(panel);
    }

    function onYourDataClick(e) {
      const btn = e.target.closest && e.target.closest("[data-sc]");
      if (!btn) return;
      const what = btn.dataset.sc;
      if (what === "upload") openImportDatasetPanel();
      else if (what === "bucket") {
        if (window.OpteryxConnectBucket) window.OpteryxConnectBucket.show();
      } else if (what === "sample") {
        if (window.OpteryxLoadSample) window.OpteryxLoadSample.show();
      } else if (what === "postgres" || what === "iceberg") {
        // A workspace's catalog is fixed when it is created, so linking one
        // IS creating a workspace, which needs a billing account to bill.
        window.location.href =
          homeHasBilling() === true
            ? `/studio/permissions.html?view=new-workspace&kind=${what}`
            : "/studio/billing.html";
      } else if (what === "create") {
        if (!editor) return;
        // An edit, not setValue, so ⌘Z puts back what was in the editor.
        const model = editor.getModel();
        editor.pushUndoStop();
        editor.executeEdits("home-create-table", [
          { range: model.getFullModelRange(), text: CREATE_TABLE_TEMPLATE },
        ]);
        editor.pushUndoStop();
        editor.focus();
        if (typeof showInfo === "function")
          showInfo(`Template in the editor — ${isMac ? "⌘Z" : "Ctrl+Z"} brings back what was there.`);
      } else if (what === "query") {
        revealWorkspaceInCatalog(null);
      } else if (what === "browse") {
        revealWorkspaceInCatalog(btn.dataset.ws);
      }
    }

    // Today's processed bytes against the daily allowance, from jobs — the
    // same counters a submission is refused against. A paying account isn't
    // metered (no allowance to show), and a failed read just leaves the
    // section out.
    function loadHomeUsage() {
      if (homeUsageAsked || !jobsApi) return;
      homeUsageAsked = true;
      jobsApi
        .get("/api/v1/usage")
        .then((r) => {
          homeUsage = r || null;
        })
        .catch(() => {
          homeUsage = null;
        })
        .then(() => {
          const panel = document.getElementById("home-panel-data");
          if (panel) renderHomeUsage(panel);
        });
    }

    function renderHomeUsage(panel) {
      const section = panel.querySelector(".hm-allowance");
      const body = panel.querySelector(".hm-allowance-body");
      if (!section || !body) return;
      if (homeUsage === undefined) {
        section.hidden = true;
        return;
      }
      if (!homeUsage) {
        section.hidden = true;
        return;
      }
      section.hidden = false;
      const limit = homeUsage.allowance && homeUsage.allowance.bytes_processed;
      if (!homeUsage.metered || !limit) {
        body.innerHTML =
          '<p class="hm-allowance-note">Billed as you go — there’s no daily cap on this account.</p>';
        return;
      }
      const used = Number((homeUsage.today && homeUsage.today.bytes_processed) || 0);
      const pct = Math.min(100, (used / limit) * 100);
      let resets = "";
      const at = homeUsage.resets_at ? new Date(homeUsage.resets_at) : null;
      if (at && !Number.isNaN(at.getTime())) {
        const mins = Math.max(1, Math.round((at.getTime() - Date.now()) / 60000));
        const h = Math.floor(mins / 60);
        resets = `Resets in ${h ? `${h}h ` : ""}${mins % 60}m`;
      }
      body.innerHTML = `
        <div class="hm-meter${pct >= 100 ? " is-used" : pct >= 80 ? " is-near" : ""}">
          <div class="hm-meter-label">Data processed today</div>
          <div class="hm-meter-value">${escapeHtml(formatBilledBytes(used))} <small>of ${escapeHtml(formatBilledBytes(limit))}</small></div>
          <div class="hm-bar"><span style="width:${pct}%"></span></div>
          <div class="hm-meter-foot">${escapeHtml(resets)}</div>
        </div>`;
    }

    // The dataset listing lands (or refreshes) after the home state may
    // already be drawn: refresh Your data's counts in place rather than
    // rebuilding the whole placeholder under the pointer.
    document.addEventListener("opteryx:datasets-listed", () => {
      const panel = document.getElementById("home-panel-data");
      if (panel && homeWrap()) {
        fillYourDataPanel(panel);
        if (window.OpteryxLoadSample) window.OpteryxLoadSample.sync();
      }
    });

    // ── Grow ──
    // What comes after the editor. Billing-dependent rows follow the same
    // rules the first-run card used: "Add a billing account" until there is
    // one (offered on unknown too — billing.html explains itself); service
    // accounts only with one, since the page can't create one without an
    // account to bill. Automation needs only AUTOMATE on a workspace, which a
    // new user has on their own.
    function growPanel() {
      const hasBilling = homeHasBilling();
      // The service-account bot is inline, byte-for-byte the glyph of
      // static/icons/identity-bot.svg, so it can't come back from a cached
      // file as a filled square.
      const botGlyph =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7m0 2a2 2 0 0 1 2 -2h12a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2z" /><path d="M9 7v-3" /><path d="M15 7v-3" /><path d="M9 12v2" /><path d="M15 12v2" /><path d="M9 17h6" /></svg>';
      // Tabler user-plus.
      const inviteGlyph =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 7a4 4 0 1 0 8 0a4 4 0 0 0 -8 0"/><path d="M16 19h6"/><path d="M19 16v6"/><path d="M6 21v-2a4 4 0 0 1 4 -4h4"/></svg>';
      const way = (key, icon, title, text) =>
        `<li><button type="button" class="ft-way" data-grow="${key}"><span class="ft-way-icon">${homeIcon(icon)}</span><span class="ft-way-copy"><span class="ft-way-title">${title}</span><span class="ft-way-text">${text}</span></span>${homeChevron}</button></li>`;
      const doc = (path, label) =>
        `<a href="https://docs.opteryx.app/docs/${path}" target="_blank" rel="noopener">${label}</a>`;

      const panel = homePanel("grow");
      panel.innerHTML = `
        <div class="results-empty-title">Grow</div>
        <p class="results-empty-text">Take Opteryx past the editor: bring people in,
          give your scripts and tools their own access, and keep tables up to date
          without rerunning anything.</p>
        <ul class="ft-ways hm-ways">
          ${way("invite", inviteGlyph, "Invite a teammate", "Give someone access to a workspace you own.")}
          ${hasBilling !== true ? way("billing", "action-billing", "Add a billing account", "Five times the free allowance, and it unlocks linked databases and service accounts.") : ""}
          ${hasBilling === true ? way("service-account", botGlyph, "Create a service account", "An identity of its own for scripts, pipelines and BI tools, with only the access you grant it.") : ""}
          ${way("automate", "object-task", "Automate a query", "Run SQL on a schedule as a task, to keep tables up to date without you.")}
        </ul>
        <div class="wb-section">
          <div class="wb-section-head"><span>Docs and guides</span></div>
          <div class="hm-docs">
            ${doc("getting-started/quick-start", "Quick start")}
            ${doc("getting-started/your-first-table", "Your first table")}
            ${doc("getting-started/connect-your-bucket", "Connect your bucket")}
            ${doc("reference/sql/supported-sql", "SQL reference")}
            ${doc("core-concepts/cost-model", "Cost model")}
          </div>
        </div>`;

      panel.querySelectorAll(".ft-way-icon [data-icon]").forEach((el) =>
        ensureIcon(el, el.dataset.icon),
      );
      panel.addEventListener("click", (e) => {
        const btn = e.target.closest && e.target.closest("[data-grow]");
        if (!btn) return;
        const to = {
          invite: "/studio/permissions.html",
          billing: "/studio/billing.html",
          "service-account": "/studio/service-accounts.html",
          automate: "/studio/tasks-and-triggers.html",
        }[btn.dataset.grow];
        if (to) window.location.href = to;
      });
      return panel;
    }

    // Show it on load (only if nothing has rendered into the pane yet).
    if (els.resultsTable && !els.resultsTable.firstElementChild) {
      renderResultsEmptyState();
    }

    // Export Results dropdown toggle
    if (els.saveResultsBtn && els.saveResultsDropdown) {
      // No query has run yet on page load, so the results-dependent actions
      // start disabled — runSql()/history clicks re-disable on every new
      // submission, renderResults() re-enables once results actually land.
      setResultsActionsAvailable(false);

      els.saveResultsBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        // Whether a chart exists changes with every run, tab switch and
        // control change — cheaper and more honest to settle it as the menu
        // opens than to keep a flag in sync with all three.
        els.chartExportItems.forEach((item) => {
          item.disabled = !chartInstance;
        });
        toggleMenu(els.saveResultsDropdown);
      });

      // Click-outside and Escape are the shell's (see the row-limit menu).

      // Load icons for export button and dropdown items
      const loadExportIcons = () => {
        try {
          // Load export button icon
          const exportIcon = els.saveResultsBtn
            ? els.saveResultsBtn.querySelector('[data-icon="download"]')
            : null;
          if (exportIcon && typeof ensureIcon === "function") {
            ensureIcon(exportIcon, "download");
          } else if (exportIcon && typeof setIcon === "function") {
            setIcon(exportIcon, "download");
          }

          // Load chevron down icon
          const chevronIcon = els.saveResultsBtn
            ? els.saveResultsBtn.querySelector('[data-icon="chevron-down"]')
            : null;
          if (chevronIcon && typeof ensureIcon === "function") {
            ensureIcon(chevronIcon, "chevron-down");
          } else if (chevronIcon && typeof setIcon === "function") {
            setIcon(chevronIcon, "chevron-down");
          }

          // Load dropdown item icons
          const dropdownItems =
            els.saveResultsDropdown.querySelectorAll("[data-icon]");
          dropdownItems.forEach((el) => {
            const name = el.dataset.icon;
            if (name && typeof ensureIcon === "function") {
              ensureIcon(el, name);
            } else if (name && typeof setIcon === "function") {
              setIcon(el, name);
            }
          });
        } catch (e) {}
      };
      loadExportIcons();
      setTimeout(loadExportIcons, 100);
    }

    // Create View button
    // (icon is loaded by the generic loadExportIcons() pass over
    // #save-results-dropdown [data-icon] elements, set up above)
    if (els.saveAsViewBtn) {
      els.saveAsViewBtn.addEventListener("click", () => {
        if (!editor) return;

        const currentSql = editor.getValue().trim();
        if (!currentSql) return;

        // Find the first non-comment, non-whitespace content to check if it's SELECT
        const lines = currentSql.split("\n");
        let firstStatement = "";
        for (const line of lines) {
          const trimmed = line.trim();
          // Skip empty lines and comment lines
          if (
            !trimmed ||
            trimmed.startsWith("--") ||
            trimmed.startsWith("/*")
          ) {
            continue;
          }
          firstStatement = trimmed;
          break;
        }

        // Check if it's a SELECT query
        if (!firstStatement.toUpperCase().startsWith("SELECT")) {
          return;
        }

        // Get username from window (set by app.js)
        const username = window.opteryx_username || "user";

        // Generate unique view name
        const viewNumber = String(Math.floor(Math.random() * 1000)).padStart(
          3,
          "0",
        );
        const viewName = `personal.${username}.view_${viewNumber}`;

        // Prefix the query with CREATE VIEW
        editor.setValue(`CREATE VIEW ${viewName} AS\n${currentSql}`);

        // Select the view name "view_XXX" so typing replaces it
        const startPosition = `CREATE VIEW personal.${username}.`.length;
        const endPosition = startPosition + `view_${viewNumber}`.length;
        const startPos = editor.getModel().getPositionAt(startPosition);
        const endPos = editor.getModel().getPositionAt(endPosition);
        editor.setSelection(
          new monaco.Range(
            startPos.lineNumber,
            startPos.column,
            endPos.lineNumber,
            endPos.column,
          ),
        );
        editor.focus();
      });
    }

    // Copy to Clipboard button
    if (els.copyClipboardBtn) {
      els.copyClipboardBtn.addEventListener("click", async () => {
        if (!activeHandle || !activeResultsUrl) {
          showError("No query results to copy.");
          return;
        }

        try {
          // Fetch results data from activeResultsUrl
          const results = await fetchResultsByUrl(activeResultsUrl);
          const columns = Array.isArray(results?.data) ? results.data : [];
          const rowCount = columns.length
            ? Math.max(...columns.map((c) => (c.values || []).length))
            : 0;
          const limitedRowCount = Math.min(rowCount, 1000);

          if (!columns.length || !limitedRowCount) {
            showError("No data to copy.");
            return;
          }

          // Build HTML table
          let html =
            '<table border="1" cellpadding="4" cellspacing="0" style="border-collapse: collapse; font-family: Arial, sans-serif; font-size: 12px;">';

          // Header row
          html +=
            '<thead><tr style="background-color: #f0f0f0; font-weight: bold;">';
          columns.forEach((col) => {
            html += `<th style="border: 1px solid #ccc; padding: 4px;">${escapeHtml(col.name || "column")}</th>`;
          });
          html += "</tr></thead>";

          // Data rows
          html += "<tbody>";
          for (let r = 0; r < limitedRowCount; r++) {
            html += "<tr>";
            columns.forEach((col) => {
              const value = (col.values || [])[r];
              const displayValue = formatValue(value);
              html += `<td style="border: 1px solid #ccc; padding: 4px;">${escapeHtml(displayValue)}</td>`;
            });
            html += "</tr>";
          }
          html += "</tbody></table>";

          // Create plain text version as fallback
          let plainText =
            columns.map((col) => col.name || "column").join("\t") + "\n";
          for (let r = 0; r < limitedRowCount; r++) {
            const row = columns.map((col) => {
              const value = col.values[r];
              return formatValue(value);
            });
            plainText += row.join("\t") + "\n";
          }

          // Copy both HTML and plain text to clipboard
          try {
            const htmlBlob = new Blob([html], { type: "text/html" });
            const textBlob = new Blob([plainText], { type: "text/plain" });
            const clipboardItem = new ClipboardItem({
              "text/html": htmlBlob,
              "text/plain": textBlob,
            });
            await navigator.clipboard.write([clipboardItem]);
          } catch (clipErr) {
            // Fallback to plain text only if HTML fails
            await navigator.clipboard.writeText(plainText);
          }

          showInfo(
            `Copied ${limitedRowCount.toLocaleString()} rows to clipboard.`,
          );
          closeMenu(els.saveResultsDropdown);
        } catch (err) {
          console.error("Copy failed:", err);
          showError("Failed to copy to clipboard.");
        }
      });
    }

    // Authenticated fetch with a single refresh-and-retry on 401/403. The raw
    // access token from getAccessToken() is frequently expired, so a bare
    // bearer fetch fails (this is why CSV/JSON download and the assistant
    // 401'd). Mirrors app.js's fetchWithAuth, which lives in a different IIFE
    // we can't reach from here.
    async function refreshAccessTokenSafely() {
      if (typeof tokenManager === "undefined") return;
      const fn =
        tokenManager.requestRefresh ||
        tokenManager.refreshAccessToken ||
        tokenManager.refresh ||
        tokenManager.attemptRefresh ||
        tokenManager.initialize;
      if (typeof fn === "function") {
        try {
          await fn.call(tokenManager);
        } catch (e) {
          /* caller handles the resulting error status */
        }
      }
    }
    async function authedFetch(url, init) {
      init = init || {};
      const build = () => {
        const headers = Object.assign({}, init.headers || {});
        const token =
          typeof tokenManager !== "undefined" && tokenManager.getAccessToken
            ? tokenManager.getAccessToken()
            : null;
        if (token) headers["Authorization"] = `Bearer ${token}`;
        return Object.assign({}, init, { headers });
      };
      let resp = await fetch(url, build());
      if (resp.status === 401 || resp.status === 403) {
        await refreshAccessTokenSafely();
        resp = await fetch(url, build());
      }
      return resp;
    }

    // ---- Save results as a dataset ----------------------------------------
    // The results of an ad-hoc query live for 10 days and then go, which is
    // fine until the one query you wanted to keep is 11 days old. This copies
    // them into a real dataset instead. It is NOT a re-run: the API copies the
    // parquet the query already produced, so the saved rows are exactly the
    // rows on screen — a CREATE TABLE AS SELECT would re-execute, re-bill, and
    // could return something different if the source data moved underneath.
    //
    // Default target is `personal.{username}.{name}`, the one place a caller
    // always has rights to write. Anything else needs a granted policy and
    // jobs.opteryx will say so with a 403.
    const SAVE_DATASET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/;

    // The copy runs as a background job, so the 202 only means "accepted". The
    // answer that matters — including "that dataset already exists", which the
    // API can only check for certain at the moment it creates it — arrives when
    // that job finishes.
    const SAVE_POLL_INTERVAL_MS = 1500;
    const SAVE_POLL_TIMEOUT_MS = 120000;

    async function pollSaveJob(saveHandle, target) {
      const deadline = Date.now() + SAVE_POLL_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, SAVE_POLL_INTERVAL_MS));
        let resp;
        try {
          resp = await authedFetch(
            `https://jobs.opteryx.app/api/v1/jobs/${saveHandle}/status`,
            { method: "GET" },
          );
        } catch (err) {
          console.error("save status poll failed", err);
          continue; // a dropped poll is not a failed save
        }
        if (!resp.ok) continue;
        const body = await resp.json().catch(() => null);
        if (!body) continue;
        if (body.status === "COMPLETED") {
          showInfo(`Saved to ${target}.`);
          return;
        }
        if (body.status === "FAILED" || body.status === "CANCELLED") {
          showError(body.error_message || `Could not save to ${target}.`);
          return;
        }
      }
      // Not a failure — the job may still land. Say what is actually known
      // rather than claiming either outcome.
      showInfo(`Still saving to ${target}; check your datasets shortly.`);
    }

    function showSaveAsDatasetModal() {
      const existing = document.querySelector(".save-dataset-overlay");
      if (existing) existing.remove();

      const username = window.opteryx_username || "user";

      const overlay = document.createElement("div");
      overlay.className = "overlay save-dataset-overlay";
      const close = () => {
        overlay.remove();
        document.removeEventListener("keydown", onKeydown);
      };
      overlay.addEventListener("click", close);
      const onKeydown = (e) => {
        if (e.key === "Escape") close();
      };
      document.addEventListener("keydown", onKeydown);

      const card = document.createElement("div");
      card.className = "ai-card";
      card.addEventListener("click", (e) => e.stopPropagation());

      const head = document.createElement("div");
      head.className = "ai-card-head";
      const heading = document.createElement("h4");
      heading.textContent = "Save to your personal space";
      head.appendChild(heading);

      const body = document.createElement("div");
      body.className = "ai-card-body";

      const blurb = document.createElement("p");
      blurb.textContent =
        "Copies the rows this query returned into a new dataset. The dataset must not already exist.";
      body.appendChild(blurb);

      const label = document.createElement("label");
      label.textContent = "Dataset name";
      label.setAttribute("for", "save-dataset-name");
      body.appendChild(label);

      // The prefix is shown, not typed: the workspace and collection are the
      // caller's own and offering them as free text would only invite a 403.
      const row = document.createElement("div");
      row.className = "save-dataset-row";
      const prefix = document.createElement("span");
      prefix.className = "save-dataset-prefix mono";
      prefix.textContent = `personal.${username}.`;
      const input = document.createElement("input");
      input.type = "text";
      input.id = "save-dataset-name";
      input.className = "save-dataset-input mono";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.placeholder = "my_results";
      row.appendChild(prefix);
      row.appendChild(input);
      body.appendChild(row);

      const note = document.createElement("p");
      note.className = "save-dataset-note";
      note.textContent =
        "Letters, digits, underscore and hyphen; starts with a letter or underscore.";
      body.appendChild(note);

      const errorEl = document.createElement("p");
      errorEl.className = "save-dataset-error hidden";
      body.appendChild(errorEl);

      const foot = document.createElement("div");
      foot.className = "ai-card-foot";
      const actions = document.createElement("div");
      actions.className = "value-card-actions";
      const cancelBtn = document.createElement("button");
      cancelBtn.className = "btn btn-ghost";
      cancelBtn.type = "button";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", close);
      const saveBtn = document.createElement("button");
      saveBtn.className = "btn btn-primary";
      saveBtn.type = "button";
      saveBtn.textContent = "Save";
      actions.appendChild(cancelBtn);
      actions.appendChild(saveBtn);
      foot.appendChild(actions);

      const setError = (message) => {
        errorEl.textContent = message;
        errorEl.classList.remove("hidden");
      };

      const submit = async () => {
        const name = input.value.trim();
        if (!SAVE_DATASET_NAME_RE.test(name)) {
          setError(
            "Use letters, digits, underscore or hyphen, starting with a letter or underscore.",
          );
          input.focus();
          return;
        }
        const target = `personal.${username}.${name}`;
        saveBtn.disabled = true;
        cancelBtn.disabled = true;
        saveBtn.textContent = "Saving…";
        let resp;
        try {
          resp = await authedFetch(
            `https://jobs.opteryx.app/api/v1/jobs/${activeHandle}/save`,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ dataset: name }),
            },
          );
        } catch (err) {
          console.error("save to dataset failed", err);
          setError("Could not reach the service. Try again.");
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
          saveBtn.textContent = "Save";
          return;
        }

        if (!resp.ok) {
          const detail = await resp
            .json()
            .then((b) => b && b.detail)
            .catch(() => null);
          // 409 is the case worth spelling out: the API will not overwrite, so
          // the way forward is to drop the existing dataset or pick another
          // name, and the message should say which.
          const message =
            detail ||
            (resp.status === 409
              ? `${target} already exists. Drop it first, or choose another name.`
              : resp.status === 410
                ? "These results have expired and can no longer be saved."
                : `Could not save results (${resp.status}).`);
          setError(message);
          saveBtn.disabled = false;
          cancelBtn.disabled = false;
          saveBtn.textContent = "Save";
          return;
        }

        const accepted = await resp.json().catch(() => null);
        close();
        showInfo(`Saving results to ${target}…`);
        if (accepted && accepted.execution_id) {
          pollSaveJob(accepted.execution_id, target);
        }
      };

      saveBtn.addEventListener("click", submit);
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") submit();
      });

      card.appendChild(head);
      card.appendChild(body);
      card.appendChild(foot);
      overlay.appendChild(card);
      document.body.appendChild(overlay);
      input.focus();
    }

    // Explore reads the finished job's results through odata (/api/v4/job/{id}),
    // the same way the grid does, so it is a link rather than a copy of rows.
    if (els.exploreResultsBtn) {
      els.exploreResultsBtn.addEventListener("click", () => {
        if (!activeHandle) {
          showError("No query results to explore.");
          return;
        }
        closeMenu(els.saveResultsDropdown);
        window.open(
          `/studio/explore.html?job=${encodeURIComponent(activeHandle)}`,
          "_blank",
          "noopener",
        );
      });
    }

    if (els.saveAsDatasetBtn) {
      els.saveAsDatasetBtn.addEventListener("click", () => {
        if (!activeHandle || !activeResultsUrl) {
          showError("No query results to save.");
          return;
        }
        closeMenu(els.saveResultsDropdown);
        showSaveAsDatasetModal();
      });
    }

    // Download CSV / JSON / Parquet buttons.
    //
    // A finished job's results are read from odata.opteryx, at
    // `/api/v4/job/{handle}`, as a whole file: the same filterable dataset any
    // other OData client reads. "JSON" is JSON Lines, one row per line. The
    // jobs API's /download is deprecated: results are read from odata only.
    [
      [els.downloadCsvBtn, "csv", "csv", "CSV"],
      [els.downloadJsonBtn, "jsonl", "jsonl", "JSON"],
      [els.downloadParquetBtn, "parquet", "parquet", "Parquet"],
    ].forEach(([btn, odataFormat, ext, label]) => {
      if (!btn) return;
      btn.addEventListener("click", async () => {
        if (!activeHandle || !activeResultsUrl) {
          showError("No query results to download.");
          return;
        }

        try {
          const odataBase =
            OPTERYX_CONFIG.ODATA_BASE_URL || "https://odata.opteryx.app/api/v4";
          const odataUrl = `${odataBase}/job/${encodeURIComponent(activeHandle)}?$format=${odataFormat}`;

          // Authenticated fetch (refreshes + retries once on 401/403).
          const response = await authedFetch(odataUrl, { method: "GET" });

          if (!response.ok) {
            const text = await response.text().catch(() => "<no body>");
            console.error(`${label} download failed`, response.status, text);
            throw new Error(`Download failed: ${response.status} ${text}`);
          }

          // Create blob and download
          const blob = await response.blob();
          const url = window.URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          const shortId = activeHandle.slice(-12);
          a.download = `${shortId}.${ext}`;
          document.body.appendChild(a);
          a.click();
          window.URL.revokeObjectURL(url);
          document.body.removeChild(a);

          closeMenu(els.saveResultsDropdown);
        } catch (err) {
          console.error(`${label} download failed:`, err);
          showError(`Failed to download ${label}.`);
        }
      });
    });

    // SQL Reference Panel
    if (els.sqlReferenceLink) {
      els.sqlReferenceLink.addEventListener("click", async (e) => {
        e.preventDefault();
        if (!els.sqlReferencePanel) return;

        // Set title for full SQL Reference view
        const titleEl = document.getElementById("reference-title");
        if (titleEl) titleEl.textContent = "SQL Reference";

        els.sqlReferencePanel.classList.remove("hidden");

        // Load content if not already loaded
        if (els.referenceContent && !els.referenceContent.dataset.loaded) {
          try {
            // Stamped like every other runtime fetch: the page carries the
            // operator list's loader, so an unstamped (cached) copy would keep
            // rendering a stale reference after a deploy.
            const response = await fetch(
              "/sql-reference.html?v=" + (window.__APP_VERSION || "0"),
            );
            if (response.ok) {
              const html = await response.text();
              els.referenceContent.innerHTML = html;
              // run any <script> tags embedded in the HTML since innerHTML does
              // not execute them automatically.  this ensures populateFunctionReference
              // defined in the page actually runs and downloads the JSON list.
              const scripts = els.referenceContent.querySelectorAll("script");
              scripts.forEach((old) => {
                const s = document.createElement("script");
                if (old.src) {
                  s.src = old.src;
                } else {
                  s.textContent = old.textContent;
                }
                // copy attributes (e.g. type) if needed
                Array.from(old.attributes).forEach((attr) =>
                  s.setAttribute(attr.name, attr.value),
                );
                old.parentNode.replaceChild(s, old);
              });
              // If the injected script defined the helper, call it now. DOMContentLoaded
              // already fired on the parent document, so the listener inside the HTML
              // would never run.
              if (typeof window.populateFunctionReference === "function") {
                try {
                  window.populateFunctionReference();
                } catch (e) {
                  console.error("sql-reference: manual call failed", e);
                }
              }

              // Mark that the SQL Reference content is loaded specifically (so other views can clear it)
              els.referenceContent.dataset.loaded = "sql-reference";

              // Set up search functionality after content is loaded
              const searchInput = document.getElementById("reference-search");
              if (searchInput) {
                searchInput.addEventListener("input", function (e) {
                  const query = e.target.value.toLowerCase();
                  const categories =
                    document.querySelectorAll(".function-category");

                  if (!query) {
                    categories.forEach((cat) => (cat.style.display = ""));
                    document
                      .querySelectorAll(".function-item")
                      .forEach((item) => (item.style.display = ""));
                    return;
                  }

                  categories.forEach((category) => {
                    const items = category.querySelectorAll(".function-item");
                    let hasVisible = false;

                    items.forEach((item) => {
                      const text = item.textContent.toLowerCase();
                      if (text.includes(query)) {
                        item.style.display = "";
                        hasVisible = true;
                      } else {
                        item.style.display = "none";
                      }
                    });

                    category.style.display = hasVisible ? "" : "none";
                  });
                });
              }
            } else {
              els.referenceContent.innerHTML =
                '<div class="text-center text-red-600 py-8"><span class="inline-block icon text-2xl" data-icon="exclamation-triangle" aria-hidden="true"></span><p class="text-sm mt-2">Failed to load reference content.</p></div>';
            }
          } catch (err) {
            console.error("Failed to load SQL reference:", err);
            els.referenceContent.innerHTML =
              '<div class="text-center text-red-600 py-8"><span class="inline-block icon text-2xl" data-icon="exclamation-triangle" aria-hidden="true"></span><p class="text-sm mt-2">Failed to load reference content.</p></div>';
          }
        }
      });
    }

    // ── column statistics, as the Information panel words them ──────────────
    //
    // The service emits per-column statistics as Custom.Statistics.* annotations
    // on each <Property>. Distinct counts come from a 32-hash KMV sketch, so the
    // service says which it is IN THE TERM NAME: DistinctValueCount is exact,
    // DistinctValueCountEstimate is a sketch whose relative standard error is
    // around 18% — a value that can be a third out either way. Everything below
    // exists to keep those two apart on screen, because a reader cannot tell
    // them apart from the number alone.

    // An annotation's Int attribute, or null when the term was absent. Null is
    // load-bearing: the service omits a statistic it has no value for, and
    // "not known" must never render as zero.
    function statInt(value) {
      if (value === null || value === undefined || value === "") return null;
      const n = parseInt(value, 10);
      return Number.isFinite(n) ? n : null;
    }

    // A distinct-value count, worded for its own confidence. An exact count is
    // printed digit for digit; an estimate is rounded to two significant
    // figures and prefixed "~", so 103,421 reads "~100k" — spelling out digits
    // the sketch cannot support would be a precision the number does not have.
    // Deliberately coarser than humanizeRowCount(), which prints exact counts
    // up to a million and is right for row counts, which ARE exact.
    function formatDistinctCount(count, isEstimate) {
      if (count === null) return null;
      if (!isEstimate) return count.toLocaleString();
      if (count < 100) return `~${count}`;
      // Round BEFORE abbreviating, and to two significant figures, so this
      // agrees with the sidebar Details panel's roundEstimate() on the same
      // number — 512,000 has to read "~510K" in both, not "~510K" in one and
      // "~512k" in the other. Suffix case follows app.js's abbreviateCountShort
      // for the same reason.
      const magnitude = Math.pow(10, Math.floor(Math.log10(count)) - 1);
      const rounded = Math.round(count / magnitude) * magnitude;
      const units = [
        { value: 1e12, suffix: "T" },
        { value: 1e9, suffix: "B" },
        { value: 1e6, suffix: "M" },
        { value: 1e3, suffix: "K" },
      ];
      const unit = units.find((u) => rounded >= u.value);
      if (!unit) return `~${rounded}`;
      const scaled = rounded / unit.value;
      return `~${scaled.toFixed(scaled >= 10 ? 0 : 1).replace(/\.0$/, "")}${unit.suffix}`;
    }

    // How to turn a column's Min/Max annotation into something a reader
    // recognises, or null when it cannot be done.
    //
    // Bounds are the manifest's ORDINAL encoding of the column, and only some
    // encodings are the value. Integers (signed and unsigned) ordinalize to
    // themselves; TIMESTAMP is microseconds since epoch, DATE a day number and
    // INTERVAL a microsecond count, all decodable here. The rest are NOT: a
    // FLOAT64 ordinalizes to an IEEE-754 sort key (-10.0 becomes
    // -4621819117588971521), a DECIMAL to its unscaled integer (12.34 becomes
    // 1234), a VARCHAR to an 8-byte content prefix, and a TIME to a unit this
    // panel cannot pin down. Those columns show their distinct count and no
    // range — printing the ordinal shows a number that looks like data and is
    // not. IPv4 is absent because it is handled separately: the service
    // renders its bounds as addresses and sends the enclosing block alongside.
    //
    // The sidebar Details panel (app.js) decodes the same set the same way;
    // the two panels must not disagree about the same column.
    function boundDecoderFor(type) {
      const t = String(type || "").toUpperCase();
      if (t.includes("INTERVAL")) return formatIntervalDuration;
      if (t.includes("TIMESTAMP")) return formatEpochMonth;
      if (t.includes("DATE") && !t.includes("TIME")) return formatDayMonth;
      if (t.includes("TIME")) {
        // TIME32 counts SECONDS from midnight, TIME64 MICROSECONDS. The
        // service spells the unit when it has one (TIME[s], TIME[us]);
        // otherwise fall back on the width, then on opteryx's canonical
        // microseconds.
        const unit = t.match(/\[(S|MS|US|NS)\]/);
        const micros = unit
          ? { S: 1e6, MS: 1e3, US: 1, NS: 0.001 }[unit[1]]
          : t.includes("TIME32")
            ? 1e6
            : 1;
        return (v) => formatTimeOfDay(v, micros);
      }
      if (t.includes("INT")) return formatStatInteger;
      // DECIMAL, FLOAT and DOUBLE render as numbers now. They used to return
      // null here -- not an oversight, a workaround: the service published the
      // manifest's ORDINAL KEY rather than the value, so a DECIMAL(6,1) maximum
      // of 1898.0 arrived as 18980 and a float as a 19-digit integer, and no
      // range at all beat a wrong one. The service de-ordinalises now
      // (opteryx-catalog `_from_ordinal`), so the number is the value.
      if (t.includes("DECIMAL") || t.includes("FLOAT") || t.includes("DOUBLE") || t.includes("REAL"))
        return formatStatNumber;
      return null;
    }

    // An integer bound, grouped. Via BigInt, NOT Number: an INT64 bound can
    // exceed 2^53 (a hash, a snowflake id), and Number would silently round the
    // last digits off it. Anything that is not a plain integer -- an older feed
    // that sent a float here -- falls through to the numeric formatter rather
    // than being dropped.
    function formatStatInteger(value) {
      const text = String(value).trim();
      if (!/^[+-]?\d+$/.test(text)) return formatStatNumber(value);
      return BigInt(text).toLocaleString();
    }

    // A numeric bound, trimmed of the noise a raw JS number prints. The service
    // sends these as strings, so "1898.0" must survive as 1898 and 0.007 must
    // not become 7e-3.
    function formatStatNumber(value) {
      const n = Number(value);
      if (!isFinite(n)) return null;
      // toPrecision, not toFixed: these span orbital eccentricities (0.007) and
      // orbital periods (90560.0) in the same table, and a fixed number of
      // decimal places rounds one of them to nothing. Grouped either way, so a
      // range does not read "-5832.5 – 90,560" with the separator on one end.
      return Number(n.toPrecision(6)).toLocaleString(undefined, {
        maximumFractionDigits: 20,
      });
    }

    // Midnight-relative microseconds as a wall clock, seconds dropped when
    // they are zero.
    function formatTimeOfDay(value, microsPerUnit) {
      const n = Number(value);
      if (!isFinite(n)) return null;
      const totalSeconds = Math.floor((n * microsPerUnit) / 1e6);
      if (totalSeconds < 0 || totalSeconds >= 86400) return null;
      const hh = String(Math.floor(totalSeconds / 3600)).padStart(2, "0");
      const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0");
      const ss = totalSeconds % 60;
      return ss ? `${hh}:${mm}:${String(ss).padStart(2, "0")}` : `${hh}:${mm}`;
    }

    // A microsecond count as a duration: 86400000000 -> "24h". draken
    // normalises an INTERVAL's months at 30 days before ordinalizing, so this
    // is exact.
    //
    // NOT `formatDuration` — that name is already taken, in this same scope, by
    // the SECONDS formatter used by every timing readout in the app. A second
    // `function formatDuration` here does not shadow it locally, it replaces it
    // for the whole of initApp(), so the job-info panel rendered its seconds as
    // microseconds and reported a 2s query as "2µs". The unit belongs in the
    // name of anything that formats a duration in this file.
    function formatIntervalDuration(micros) {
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
    }

    // A Unix epoch (s/ms/us/ns, auto-detected by magnitude) as YYYY-MM.
    function formatEpochMonth(epoch) {
      let n = Number(epoch);
      if (!isFinite(n) || n === 0) return null;
      const abs = Math.abs(n);
      if (abs >= 1e17) n = Math.round(n / 1e6);
      else if (abs >= 1e14) n = Math.round(n / 1e3);
      else if (abs < 1e11) n = Math.round(n * 1000);
      const d = new Date(n);
      if (Number.isNaN(d.getTime())) return null;
      const yr = d.getFullYear();
      if (yr < 1800 || yr > new Date().getFullYear() + 5) return null;
      return `${yr}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    }

    // A DATE32 bound is a DAY NUMBER, not an epoch — 2024-01-01 is 19723,
    // which formatEpochMonth's magnitude sniffing would read as milliseconds
    // and answer "1970-08".
    function formatDayMonth(days) {
      const n = Number(days);
      if (!isFinite(n)) return null;
      return formatEpochMonth(n * 86400 * 1000);
    }

    // The one-line summary under a column name, or null when the feed carried
    // no statistics for it (older services, views, an unrefreshed manifest).
    //
    // An address column reads "~100 unique in 10.10.0.0/16": the CIDR is the
    // smallest block enclosing the column's min and max, which is the form an
    // address range is actually read in. A numeric column gets its range as
    // "min – max". Nulls are only mentioned when there are some -- "0 nulls" is
    // noise on the majority of columns that have none.
    function columnStatsText(stats, type) {
      if (!stats) return null;
      const parts = [];
      const distinct = formatDistinctCount(
        stats.distinct,
        stats.distinctIsEstimate,
      );

      // "unique elements", not "unique": an array column's count is over the
      // pooled elements, and a bare "unique" would read as distinct lists.
      const elements = formatDistinctCount(
        stats.elements,
        stats.elementsAreEstimate,
      );

      // A /0 block is the whole address space -- naming it as the enclosing
      // block conveys nothing, so just report the count. Matched on the
      // prefix length, whatever the service spelled the base address as
      // ("0.0.0.0/0", "::/0", "0:0:0:0:0:0:0:0/0").
      const wholeSpace = stats.cidr ? /\/0\s*$/.test(stats.cidr) : false;
      if (stats.cidr && !wholeSpace) {
        parts.push(distinct ? `${distinct} unique in ${stats.cidr}` : stats.cidr);
      } else if (stats.cidr) {
        // With no count either, the whole space leaves nothing worth saying.
        if (distinct) parts.push(`${distinct} unique`);
      } else {
        if (elements) parts.push(`${elements} unique elements`);
        else if (distinct) parts.push(`${distinct} unique`);
        const decode =
          stats.min !== null && stats.max !== null ? boundDecoderFor(type) : null;
        if (decode) {
          const lo = decode(stats.min);
          const hi = decode(stats.max);
          if (lo !== null && hi !== null) {
            parts.push(stats.min === stats.max ? String(lo) : `${lo} – ${hi}`);
          }
        } else if (stats.minPrefix || stats.maxPrefix) {
          // Text. The ellipsis is the point: these are the first few characters
          // of the lowest and highest value, not the values, and the range is
          // shown as "a… – z…" so nobody reads "Venus" as the whole string.
          // One bound alone still says something, so a missing other half
          // renders as the one that is there rather than nothing at all.
          const lo = stats.minPrefix ? `${stats.minPrefix}…` : null;
          const hi = stats.maxPrefix ? `${stats.maxPrefix}…` : null;
          if (lo && hi) parts.push(lo === hi ? lo : `${lo} – ${hi}`);
          else parts.push(lo || hi);
        }
      }

      if (stats.nulls) {
        parts.push(`${stats.nulls.toLocaleString()} null${stats.nulls === 1 ? "" : "s"}`);
      }

      return parts.length ? parts.join(" · ") : null;
    }

    // Expose helper to show the Information panel for a table and fetch metadata from metadata API
    window.showSqlReference = async function (name) {
      if (!els.sqlReferencePanel || !els.referenceContent) return;
      // Show panel and render a minimal view containing the table name and a loading state
      const titleEl = document.getElementById("reference-title");
      if (titleEl) titleEl.textContent = "Information";
      els.sqlReferencePanel.classList.remove("hidden");
      els.referenceContent.innerHTML = `
        <div class="p-4">
          <h3 class="text-sm font-semibold text-slate-900">Information</h3>
          <div class="mt-2 font-code text-slate-700">${escapeHtml(name)}</div>
          <div id="info-loading" class="mt-4 text-sm text-slate-500">Loading…</div>
          <div id="info-content" class="mt-3 text-sm text-slate-700"></div>
        </div>
      `;
      // We're showing an information view — clear any 'sql-reference' flag so the SQL Reference can be reloaded later
      delete els.referenceContent.dataset.loaded;

      const infoLoading = document.getElementById("info-loading");
      const infoContent = document.getElementById("info-content");

      try {
        // Parse fully-qualified name: workspace.schema.table (fallbacks supported)
        const parts = name.split(".");
        let workspace = null;
        let schema = null;
        let table = null;
        if (parts.length === 3) {
          [workspace, schema, table] = parts;
        } else if (parts.length === 2) {
          [schema, table] = parts;
        } else {
          table = parts[0];
        }

        const enc = (s) => encodeURIComponent(String(s));
        let res = null;
        // Why `res` stayed null, if it does — carries the HTTP status that turns
        // into the message the reader sees.
        let metadataError = null;

        // Try OData $metadata endpoint for both tables and views
        if (workspace && schema && table) {
          try {
            const odataUrl = `https://odata.opteryx.app/api/v4/${enc(workspace)}/${enc(schema)}/${enc(table)}/$metadata`;
            const odataToken =
              typeof tokenManager !== "undefined" && tokenManager.getAccessToken
                ? tokenManager.getAccessToken()
                : null;
            const headers = odataToken
              ? { Authorization: `Bearer ${odataToken}` }
              : {};

            console.debug("[OData] fetch $metadata (sql_ide):", odataUrl);
            // Throws on a real failure, which the enclosing catch already
            // handles by rendering "No metadata available".
            const xmlText = await fetchODataMetadata(
              odataUrl,
              (url, init) =>
                fetch(url, {
                  ...init,
                  headers: { ...headers, ...(init && init.headers) },
                }),
            );

            // Block kept (rather than de-indented) so this stays a small diff:
            // it was `if (odataResp.ok)`, and the fetch above now throws instead
            // of returning a non-ok response, so the body is unconditional.
            {
              // Parse OData XML metadata
              const parser = new DOMParser();
              const xmlDoc = parser.parseFromString(xmlText, "text/xml");

              // Check for parse error
              if (xmlDoc.getElementsByTagName("parsererror").length === 0) {
                // Columns carrying a declared relationship. Same shared
                // reader the Details panel uses, so the two cannot disagree
                // about which columns are marked.
                const foreignKeyColumns =
                  typeof readODataForeignKeyColumns === "function"
                    ? readODataForeignKeyColumns(xmlDoc)
                    : new Map();
                const referencedByColumns =
                  typeof readODataReferencedByColumns === "function"
                    ? readODataReferencedByColumns(xmlDoc)
                    : new Map();

                // Extract Property elements (columns)
                const properties = xmlDoc.getElementsByTagNameNS(
                  "http://docs.oasis-open.org/odata/ns/edm",
                  "Property",
                );
                const columns = [];
                for (let i = 0; i < properties.length; i++) {
                  const prop = properties[i];
                  const colName = prop.getAttribute("Name");
                  const type = prop.getAttribute("Type");
                  if (colName && type) {
                    // The Edm type is only a best-fit mapping the OData layer
                    // makes so the feed stays spec-valid; the platform
                    // (Draken) type is carried verbatim in the
                    // Custom.OriginalType annotation on the Property. Prefer
                    // it — several Draken types (ARRAY, VARIANT, JSONB, IPV4,
                    // VECTOR, INTERVAL, NVARCHAR, BLOB) all collapse to
                    // Edm.String, so guessing from Edm can only ever say
                    // VARCHAR for them, and typeIconName has a distinct glyph
                    // for each. Same ladder app.js runs for the sidebar
                    // Details panel (see its Custom.OriginalType branch) —
                    // the two panels must not disagree about a column's type.
                    // Values spelled as platform types, matching app.js's
                    // copy of this map — see the note there for the full set.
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
                    let normalized =
                      typeMap[type] || type.split(".").pop().toUpperCase();
                    if (/^Collection\(/i.test(String(type)))
                      normalized = "ARRAY";
                    const propAnns = prop.getElementsByTagNameNS(
                      "http://docs.oasis-open.org/odata/ns/edm",
                      "Annotation",
                    );
                    // Statistics ride on the same Property as
                    // Custom.OriginalType, so one pass collects both. Absent
                    // terms stay null -- see statInt on why that matters.
                    const stats = {
                      min: null,
                      max: null,
                      cidr: null,
                      distinct: null,
                      distinctIsEstimate: false,
                      elements: null,
                      elementsAreEstimate: false,
                      nulls: null,
                      // Text columns only, and never Min/Max: a text bound is
                      // an ordinal key over the value's leading bytes, so it
                      // recovers a prefix. The service names them apart for
                      // that reason -- see Custom.Statistics.MinPrefix.
                      minPrefix: null,
                      maxPrefix: null,
                    };
                    // The column's embedding index, if it has one: the index
                    // name (Custom.EmbeddingIndex) and the embedder that made
                    // its vectors (Custom.EmbeddingIndex.Model). The index's
                    // own hidden VECTOR column is never declared by odata.
                    let embeddingIndex = null;
                    let embeddingModel = null;
                    for (let j = 0; j < propAnns.length; j++) {
                      const ann = propAnns[j];
                      const term = ann.getAttribute("Term");
                      if (term === "Custom.OriginalType") {
                        const ot = ann.getAttribute("String");
                        if (ot) normalized = ot.toUpperCase();
                      } else if (term === "Custom.Statistics.Min") {
                        stats.min = ann.getAttribute("String");
                      } else if (term === "Custom.Statistics.Max") {
                        stats.max = ann.getAttribute("String");
                      } else if (term === "Custom.Statistics.CIDR") {
                        stats.cidr = ann.getAttribute("String");
                      } else if (
                        term === "Custom.Statistics.DistinctValueCount"
                      ) {
                        stats.distinct = statInt(ann.getAttribute("Int"));
                        stats.distinctIsEstimate = false;
                      } else if (
                        term === "Custom.Statistics.DistinctValueCountEstimate"
                      ) {
                        // Only if an exact count hasn't already been read: the
                        // service sends one term or the other, and if that ever
                        // changes the exact one is the one to keep.
                        if (stats.distinct === null) {
                          stats.distinct = statInt(ann.getAttribute("Int"));
                          stats.distinctIsEstimate = true;
                        }
                      } else if (
                        term === "Custom.Statistics.ElementDistinctValueCount"
                      ) {
                        // ARRAY columns: distinct ELEMENTS pooled across every
                        // row's list, not distinct lists.
                        stats.elements = statInt(ann.getAttribute("Int"));
                        stats.elementsAreEstimate = false;
                      } else if (
                        term ===
                        "Custom.Statistics.ElementDistinctValueCountEstimate"
                      ) {
                        if (stats.elements === null) {
                          stats.elements = statInt(ann.getAttribute("Int"));
                          stats.elementsAreEstimate = true;
                        }
                      } else if (term === "Custom.Statistics.NullCount") {
                        stats.nulls = statInt(ann.getAttribute("Int"));
                      } else if (term === "Custom.Statistics.MinPrefix") {
                        stats.minPrefix = ann.getAttribute("String");
                      } else if (term === "Custom.Statistics.MaxPrefix") {
                        stats.maxPrefix = ann.getAttribute("String");
                      } else if (term === "Custom.EmbeddingIndex") {
                        embeddingIndex = ann.getAttribute("String") || null;
                      } else if (term === "Custom.EmbeddingIndex.Model") {
                        embeddingModel = ann.getAttribute("String") || null;
                      }
                    }
                    const relationship = foreignKeyColumns.get(
                      String(colName).toLowerCase(),
                    );
                    columns.push({
                      name: colName,
                      // Informational only -- nothing enforces it.
                      relationship: relationship || null,
                      referencedBy:
                        referencedByColumns.get(String(colName).toLowerCase()) || null,
                      // What the panel shows and what picks the glyph: the
                      // platform type when the feed states it, the Edm-derived
                      // guess only as a fallback for older feeds.
                      type: normalized,
                      edm_type: type,
                      type_normalized: normalized,
                      stats_text: columnStatsText(stats, normalized),
                      embeddingIndex: embeddingIndex
                        ? { name: embeddingIndex, model: embeddingModel }
                        : null,
                    });
                  }
                }

                // Extract metadata from annotations
                const entitySet = xmlDoc.getElementsByTagNameNS(
                  "http://docs.oasis-open.org/odata/ns/edm",
                  "EntitySet",
                )[0];
                let sourceType = "Table";
                let lastModified = null;
                let definition = null;
                let author = null;
                let llmDescribed = false;
                let snapshot = {};
                // Materialized-view-only. SourceTables arrives as one
                // comma-joined String rather than an EDM Collection — see
                // Custom.MaterializedView.SourceTables in odata.opteryx's
                // interface.py — so it is split back apart here.
                let mvSourceTables = [];
                let mvLastRefreshed = null;
                let mvLastRefreshStatus = null;
                // Defaults true so a service that doesn't send the annotation
                // keeps the old behaviour; only an explicit "false" claims the
                // Property list is a placeholder rather than a schema.
                let mvMaterialized = true;
                // A task's registration record. `taskSuspended` starts null,
                // NOT false: the service emits Custom.Task.Suspended
                // unconditionally, so null means "this service never said" and
                // false means "running" -- and only the second is worth
                // drawing a badge for.
                let taskCreatedBy = null;
                let taskCreatedAt = null;
                let taskLastFiredAt = null;
                let taskLastFiredStatus = null;
                let taskSuspended = null;
                let taskSuspendedBy = null;

                if (entitySet) {
                  const annotations = entitySet.getElementsByTagNameNS(
                    "http://docs.oasis-open.org/odata/ns/edm",
                    "Annotation",
                  );
                  for (let i = 0; i < annotations.length; i++) {
                    const ann = annotations[i];
                    const term = ann.getAttribute("Term");
                    if (term === "Custom.SourceType") {
                      sourceType = ann.getAttribute("String") || "Table";
                    } else if (term === "Custom.LastModified") {
                      lastModified = ann.getAttribute("String");
                    } else if (term === "Custom.Definition") {
                      definition = ann.getAttribute("String");
                    } else if (term === "Custom.Author") {
                      author = ann.getAttribute("String");
                    } else if (term === "Custom.LLMDescribed") {
                      llmDescribed = ann.getAttribute("Bool") === "true";
                    } else if (term === "Custom.Snapshot.Id") {
                      snapshot.id = ann.getAttribute("String");
                    } else if (term === "Custom.Snapshot.TotalRecords") {
                      const val = ann.getAttribute("Int");
                      snapshot.total_records = val ? parseInt(val, 10) : null;
                    } else if (term === "Custom.Snapshot.TotalDataSize") {
                      const val = ann.getAttribute("Int");
                      snapshot.total_data_size = val ? parseInt(val, 10) : null;
                    } else if (
                      term === "Custom.MaterializedView.SourceTables"
                    ) {
                      mvSourceTables = String(ann.getAttribute("String") || "")
                        .split(",")
                        .map((s) => s.trim())
                        .filter(Boolean);
                    } else if (
                      term === "Custom.MaterializedView.LastRefreshed"
                    ) {
                      const val = ann.getAttribute("Int");
                      mvLastRefreshed = val ? parseInt(val, 10) : null;
                    } else if (
                      term === "Custom.MaterializedView.LastRefreshStatus"
                    ) {
                      mvLastRefreshStatus = ann.getAttribute("String");
                    } else if (
                      term === "Custom.MaterializedView.Materialized"
                    ) {
                      mvMaterialized = ann.getAttribute("Bool") !== "false";
                    // No Custom.Task.RunsAs is read, and the service no
                    // longer sends one: a task has no act-as identity. Anyone
                    // may trigger a task and it runs on the triggerer's own
                    // permissions; the act-as identity belongs to the TRIGGER
                    // that fires work when a dataset is updated.
                    } else if (term === "Custom.Task.CreatedBy") {
                      taskCreatedBy = ann.getAttribute("String");
                    } else if (term === "Custom.Task.CreatedAt") {
                      const val = ann.getAttribute("Int");
                      taskCreatedAt = val ? parseInt(val, 10) : null;
                    } else if (term === "Custom.Task.LastFiredAt") {
                      const val = ann.getAttribute("Int");
                      taskLastFiredAt = val ? parseInt(val, 10) : null;
                    } else if (term === "Custom.Task.LastFiredStatus") {
                      taskLastFiredStatus = ann.getAttribute("String");
                    } else if (term === "Custom.Task.Suspended") {
                      taskSuspended = ann.getAttribute("Bool") === "true";
                    } else if (term === "Custom.Task.SuspendedBy") {
                      taskSuspendedBy = ann.getAttribute("String");
                    }
                  }
                }

                res = {
                  type: sourceType,
                  last_modified_at: lastModified || new Date().toISOString(),
                  definition: definition,
                  author: author,
                  llm_described: llmDescribed,
                  columns: columns,
                  snapshot: Object.keys(snapshot).length ? snapshot : null,
                  mv_source_tables: mvSourceTables,
                  mv_last_refreshed: mvLastRefreshed,
                  mv_last_refresh_status: mvLastRefreshStatus,
                  mv_materialized: mvMaterialized,
                  task_created_by: taskCreatedBy,
                  task_created_at: taskCreatedAt,
                  task_last_fired_at: taskLastFiredAt,
                  task_last_fired_status: taskLastFiredStatus,
                  task_suspended: taskSuspended,
                  task_suspended_by: taskSuspendedBy,
                };
              }
            }
          } catch (odataErr) {
            // OData $metadata failed. Held rather than rethrown because the
            // block above is one of several sources this panel will try; it is
            // only if none of them produced a result that this becomes what the
            // reader is told, below.
            metadataError = odataErr;
            if (isDebug)
              console.debug("OData $metadata failed:", odataErr?.message);
          }
        }

        if (!res) {
          infoLoading.classList.add("hidden");
          if (metadataError) {
            console.warn("Failed to load dataset metadata", name, metadataError);
            const friendly =
              typeof window.describeODataMetadataError === "function"
                ? window.describeODataMetadataError(metadataError)
                : "We couldn't load the details for this dataset just now. This is usually temporary — try again in a moment.";
            infoContent.innerHTML = `<div class="text-sm text-slate-600" title="${escapeHtml(String(metadataError?.message || metadataError))}">${escapeHtml(friendly)}</div>`;
          } else {
            infoContent.textContent = "No metadata available.";
          }
          return;
        }

        infoLoading.classList.add("hidden");

        if (res) {
          // Render metadata: show created / last updated / records / size and columns
          // Map new dataset-style payload keys (`collection`/`dataset`) to older terminology as a fallback
          const workspacePart = res.workspace
            ? `${res.workspace}.`
            : workspace
              ? `${workspace}.`
              : "";
          const schemaPart =
            res.collection || res.schema
              ? `${res.collection || res.schema}.`
              : schema
                ? `${schema}.`
                : "";
          const tablePart = res.dataset || res.table || table || "";

          // Helper
          const formatShortDate = (d) => {
            if (!d) return "-";
            const D = new Date(d);
            const day = D.getDate();
            const month = D.toLocaleString("en-US", {
              month: "short",
            }).toUpperCase();
            const year = D.getFullYear();
            return `${day} ${month} ${year}`;
          };

          // Show the fully qualified dataset/table name if available
          let html = "";
          if (tablePart) {
            html += `<div class="text-sm text-slate-700 font-semibold mb-2">${escapeHtml(`${workspacePart}${schemaPart}${tablePart}`)}</div>`;
          }
          html += `<div class="text-sm text-slate-600 mb-3">`;

          // Created / Last updated / Records / Size
          const created =
            res.created_at ||
            res.created ||
            res.snapshot?.created_at ||
            res.snapshot?.createdAt;
          const updated =
            res.updated_at ||
            res.updated ||
            res.snapshot?.last_modified ||
            res.snapshot?.lastModified ||
            res.snapshot?.last_update;
          html += `<div class="grid grid-cols-2 gap-2 text-xs text-slate-600">`;
          if (created)
            html += `<div><span class="font-semibold text-slate-700">Created</span>: <span class="font-code">${formatShortDate(created)}</span></div>`;
          if (updated)
            html += `<div><span class="font-semibold text-slate-700">Last updated</span>: <span class="font-code">${formatShortDate(updated)}</span></div>`;
          if (res.snapshot) {
            const snap = res.snapshot;
            html += `<div><span class="font-semibold text-slate-700">Records</span>: <span class="font-code">${(snap.total_records || 0).toLocaleString()}</span></div>`;
            html += `<div><span class="font-semibold text-slate-700">Size</span>: <span class="font-code">${formatBytes((snap.total_data_size ?? snap.total_file_size) || 0)}</span></div>`;
          }
          html += `</div>`;

          // A task holds no rows, so everything above this point rendered
          // empty for one: no snapshot, so no Records and no Size. What a task
          // HAS is a registration record — the statement it runs, who created
          // it, and how the last firing went — and that record is the whole of
          // what there is to show. Not an act-as identity: a task has none,
          // that belongs to the trigger that fires it. Gated on the annotations rather
          // than on the type string alone, the same way the materialized-view
          // block below is, so an older service that has not started sending
          // them renders the plain panel instead of a row of dashes.
          if (
            datasetTypeToken(res.type) === "task" &&
            (res.task_created_by ||
              res.task_last_fired_at ||
              res.task_last_fired_status ||
              res.definition)
          ) {
            html += `<div class="grid grid-cols-2 gap-2 text-xs text-slate-600 mt-1">`;
            if (res.task_created_by) {
              html += `<div><span class="font-semibold text-slate-700">Created by</span>: <span class="font-code break-words">${escapeHtml(res.task_created_by)}</span></div>`;
            }
            if (res.task_created_at) {
              html += `<div><span class="font-semibold text-slate-700">Created</span>: <span class="font-code">${formatShortDate(res.task_created_at)}</span></div>`;
            }
            // "Never" rather than an absent row: a task that has not run yet is
            // a fact worth stating, and an empty space says nothing.
            html += `<div><span class="font-semibold text-slate-700">Last fired</span>: <span class="font-code">${
              res.task_last_fired_at
                ? formatShortDate(res.task_last_fired_at)
                : "Never"
            }</span></div>`;
            if (res.task_last_fired_status) {
              // Deliberately NOT styled pass/fail. The materialized-view block
              // below had exactly that bug — it compared against "success"
              // while the engine writes "succeeded", so every good refresh drew
              // the failure colour — and a task's status vocabulary is written
              // by whatever calls mark_task_fired(), which is outside this
              // codebase. Showing the raw word is honest; guessing at it is how
              // that bug happens a second time.
              html += `<div><span class="font-semibold text-slate-700">Status</span>: <span class="font-code">${escapeHtml(res.task_last_fired_status)}</span></div>`;
            }
            html += `</div>`;
            if (res.task_suspended === true) {
              const by = res.task_suspended_by
                ? ` by ${escapeHtml(res.task_suspended_by)}`
                : "";
              html += `<div class="text-xs mt-2"><span class="ds-details-suspended font-semibold">Suspended</span><span class="text-slate-600">${by} — it will not fire until it is resumed.</span></div>`;
            }
            if (res.definition) {
              // Same treatment as the materialized-view definition below:
              // formatted, highlighted and clamped to five lines via
              // js/sql-format.js. A task's statement is stored as one line, so
              // unformatted it is a single very long line to drag sideways.
              const pretty =
                typeof OpteryxSql !== "undefined"
                  ? OpteryxSql.format(res.definition)
                  : String(res.definition);
              const body =
                typeof OpteryxSql !== "undefined"
                  ? OpteryxSql.highlightHtml(pretty)
                  : escapeHtml(pretty);
              const clamped = pretty.split("\n").length > 5;
              html +=
                '<div class="text-xs font-semibold text-slate-700 mt-3 mb-1">Statement</div>';
              html += `<div class="sql-block${clamped ? " is-clamped" : ""}"><pre class="sql-block-pre">${body}</pre></div>`;
              if (clamped) {
                html +=
                  '<button type="button" class="sql-block-toggle" aria-expanded="false">Show all</button>';
              }
            }
          }

          // A materialized view is a table everywhere above — real rows, real
          // size — and differs only in carrying a refresh record: when the
          // trigger last fired, what it reads, and the SQL it reruns. Gated on
          // the annotations rather than on the type string so an older service
          // that has not started sending them renders the plain table panel
          // instead of a row of dashes.
          // Registered but never built: no schema, no snapshot, and the columns
          // the service sent are a placeholder to keep the EDMX valid.
          const awaitingFirstRefresh =
            datasetTypeToken(res.type) === "materialized-view" &&
            res.mv_materialized === false;
          if (
            datasetTypeToken(res.type) === "materialized-view" &&
            (awaitingFirstRefresh ||
              res.mv_last_refreshed ||
              res.mv_last_refresh_status ||
              (res.mv_source_tables || []).length)
          ) {
            // The engine's own success stamp is literally "succeeded"
            // (opteryx-core's insert.pyx: mark_materialized_view_refreshed(
            // ..., status="succeeded")) — comparing against "success" here
            // meant every successful refresh still got the failed-red
            // styling below, even though the raw text rendered correctly.
            const refreshFailed =
              res.mv_last_refresh_status &&
              String(res.mv_last_refresh_status).toLowerCase() !==
                "succeeded";
            html += `<div class="grid grid-cols-2 gap-2 text-xs text-slate-600 mt-1">`;
            if (res.mv_last_refreshed) {
              html += `<div><span class="font-semibold text-slate-700">Refreshed</span>: <span class="font-code">${formatShortDate(res.mv_last_refreshed)}</span></div>`;
            } else if (awaitingFirstRefresh) {
              html += `<div><span class="font-semibold text-slate-700">Refreshed</span>: <span class="font-code">Never</span></div>`;
            }
            if (res.mv_last_refresh_status) {
              html += `<div><span class="font-semibold text-slate-700">Status</span>: <span class="font-code ${refreshFailed ? "ds-details-refresh-failed" : ""}">${escapeHtml(res.mv_last_refresh_status)}</span></div>`;
            }
            html += `</div>`;
            if ((res.mv_source_tables || []).length) {
              html +=
                '<div class="text-xs font-semibold text-slate-700 mt-3 mb-1">Derived from</div>';
              html += '<div class="text-xs text-slate-600">';
              res.mv_source_tables.forEach((src) => {
                html += `<div class="flex items-center gap-2 py-1"><span class="text-slate-400 w-4"><span class="inline-block icon" data-icon="object-table"></span></span><span class="font-code break-words">${escapeHtml(src)}</span></div>`;
              });
              html += "</div>";
            }
            if (res.definition) {
              // Formatted, highlighted and clamped to five lines, the same as
              // manage-dataset.html's Definition panel — same SQL, same
              // treatment, one implementation (js/sql-format.js). It was
              // escaped plain text in a fixed scrolling box, which for a
              // one-line stored definition meant one very long line to drag
              // sideways through.
              const pretty =
                typeof OpteryxSql !== "undefined"
                  ? OpteryxSql.format(res.definition)
                  : String(res.definition);
              const body =
                typeof OpteryxSql !== "undefined"
                  ? OpteryxSql.highlightHtml(pretty)
                  : escapeHtml(pretty);
              const clamped = pretty.split("\n").length > 5;
              html +=
                '<div class="text-xs font-semibold text-slate-700 mt-3 mb-1">Definition</div>';
              html += `<div class="sql-block${clamped ? " is-clamped" : ""}"><pre class="sql-block-pre">${body}</pre></div>`;
              // Only when there is something to expand — a three-line
              // definition with a "Show all" under it is a control that does
              // nothing.
              if (clamped) {
                html +=
                  '<button type="button" class="sql-block-toggle" aria-expanded="false">Show all</button>';
              }
            }
          }

          // Columns: no bullets, no truncation, add scroll. Skipped entirely for
          // an MV awaiting its first refresh — the single Property the service
          // sent is a placeholder, and listing it would invent a column the
          // dataset does not have.
          // A property graph: its structure, drawn from the rows its own name
          // reads as (js/property-graph.js), then its statement. Its "columns"
          // are the fixed structure columns, so the list below is skipped.
          const isPropertyGraph =
            datasetTypeToken(res.type) === "property-graph";
          if (isPropertyGraph) {
            html +=
              '<div class="text-xs font-semibold text-slate-700 mt-3 mb-1">Structure</div>';
            html += '<div class="pg-structure" data-pg-structure></div>';
            if (res.definition) {
              const pretty =
                typeof OpteryxSql !== "undefined"
                  ? OpteryxSql.format(res.definition)
                  : String(res.definition);
              const body =
                typeof OpteryxSql !== "undefined"
                  ? OpteryxSql.highlightHtml(pretty)
                  : escapeHtml(pretty);
              const clamped = pretty.split("\n").length > 5;
              html +=
                '<div class="text-xs font-semibold text-slate-700 mt-3 mb-1">Definition</div>';
              html += `<div class="sql-block${clamped ? " is-clamped" : ""}"><pre class="sql-block-pre">${body}</pre></div>`;
              if (clamped) {
                html +=
                  '<button type="button" class="sql-block-toggle" aria-expanded="false">Show all</button>';
              }
            }
          } else if (awaitingFirstRefresh) {
            html +=
              '<div class="text-xs text-slate-600 mt-3">Waiting for its first refresh — columns and row count appear once it has been built.</div>';
          } else if (Array.isArray(res.columns) && res.columns.length) {
            html +=
              '<div class="text-xs font-semibold text-slate-700 mt-3 mb-1">Columns</div>';
            html +=
              '<div class="max-h-48 overflow-y-auto text-xs text-slate-600">';
            res.columns.forEach((c) => {
              const iconName = typeIconName(c.type);
              // Statistics sit on their own line under the column, dimmer than
              // the name and type: they are context for a column the reader has
              // already found, not part of identifying it. Columns without
              // statistics keep the single-line row they always had.
              const statsLine = c.stats_text
                ? `<div class="text-slate-400 mt-0.5 break-words">${escapeHtml(c.stats_text)}</div>`
                : "";
              // A declared relationship on this column. The tooltip says what
              // was declared, not that the values are valid: nothing checks.
              // Pointed AT by another table -- the opposite fact from the
              // mark above, so a distinct glyph.
              const referencedMark = c.referencedBy
                ? `<span class="icon ml-1" style="display:inline-flex;align-items:center;line-height:0;vertical-align:-0.25em;color:var(--opteryx-orange)" data-icon="${odataRelationIcon(c.referencedBy[0].cardinality, true)}" data-icon-size="14" title="${escapeHtml(
                    c.referencedBy
                      .map(
                        (edge) =>
                          `Referenced by ${edge.source}.${edge.sourceColumn} (${edge.constraint})`,
                      )
                      .join("\n") + " — not enforced",
                  )}"></span>`
                : "";
              const fkMark = c.relationship
                ? `<span class="icon ml-1" style="display:inline-flex;align-items:center;line-height:0;vertical-align:-0.25em;color:var(--opteryx-orange)" data-icon="${odataRelationIcon(c.relationship.cardinality, false)}" data-icon-size="14" title="${escapeHtml(
                    `Declared to correspond to ${c.relationship.target}.${c.relationship.targetColumn} (${c.relationship.constraint}) — not enforced`,
                  )}"></span>`
                : "";
              // The column has an embedding index (CREATE EMBEDDING INDEX).
              const indexTitle = c.embeddingIndex
                ? `Embedding index ${c.embeddingIndex.name}` +
                  (c.embeddingIndex.model ? `\nModel: ${c.embeddingIndex.model}` : "")
                : "";
              const indexMark = c.embeddingIndex
                ? `<span class="icon ml-1" style="display:inline-flex;align-items:center;line-height:0;vertical-align:-0.25em;color:var(--opteryx-orange)" data-icon="type-vector" data-icon-size="14" data-embedding-index="${escapeHtml(c.embeddingIndex.name)}" title="${escapeHtml(indexTitle)}" aria-label="${escapeHtml(indexTitle)}"></span>`
                : "";
              html += `<div class="flex items-start gap-2 py-1"><span class="text-slate-400 w-4 shrink-0" title="${escapeHtml(c.type || "")}" aria-label="${escapeHtml(c.type || "")}"><span class="inline-block icon" data-icon="${iconName}"></span></span><div class="min-w-0"><div><span class="font-code break-words">${escapeHtml(c.name)}</span>${indexMark}${fkMark}${referencedMark}<span class="text-slate-500 ml-2">${c.type ? "(" + escapeHtml(c.type) + ")" : ""}</span></div>${statsLine}</div></div>`;
            });
            html += "</div>";
          } else {
            html += `<pre class="text-xs font-code text-slate-600">${escapeHtml(JSON.stringify(res, null, 2))}</pre>`;
          }

          infoContent.innerHTML = html;

          const pgContainer = infoContent.querySelector("[data-pg-structure]");
          if (pgContainer && window.OpteryxPropertyGraph) {
            const pgToken =
              typeof tokenManager !== "undefined" && tokenManager.getAccessToken
                ? tokenManager.getAccessToken()
                : null;
            window.OpteryxPropertyGraph.load(
              pgContainer,
              `https://odata.opteryx.app/api/v4/${enc(workspace)}/${enc(schema)}/${enc(table)}`,
              (url, init) =>
                fetch(url, {
                  ...init,
                  headers: {
                    ...(pgToken ? { Authorization: `Bearer ${pgToken}` } : {}),
                    ...(init && init.headers),
                  },
                }),
            );
          }

          // Bound after the panel's HTML lands, since the markup above is
          // built as a string. Scoped to infoContent so re-rendering the
          // panel can't leave a stale listener behind.
          const sqlToggle = infoContent.querySelector(".sql-block-toggle");
          if (sqlToggle) {
            sqlToggle.addEventListener("click", () => {
              const block = infoContent.querySelector(".sql-block");
              if (!block) return;
              const isClamped = block.classList.toggle("is-clamped");
              sqlToggle.textContent = isClamped ? "Show all" : "Show less";
              sqlToggle.setAttribute("aria-expanded", String(!isClamped));
            });
          }

          // Update header to include an icon for the type
          const titleEl = document.getElementById("reference-title");
          if (titleEl) {
            const svgName = datasetIconName(res.type);
            const outer = document.createElement("span");
            outer.className = "inline-flex items-center gap-2";
            const iconEl = document.createElement("span");
            iconEl.className = "text-slate-400";
            iconEl.title = res.type || "";
            iconEl.setAttribute("aria-label", res.type || "");
            if (typeof setIcon === "function") setIcon(iconEl, svgName);
            outer.appendChild(iconEl);
            const txt = document.createElement("span");
            txt.textContent = " Information";
            outer.appendChild(txt);
            titleEl.innerHTML = "";
            titleEl.appendChild(outer);
          }
        } else {
          infoContent.textContent = "No metadata available.";
        }
      } catch (err) {
        // Same rule as the DETAILS panel's catch in app.js: the reader gets a
        // sentence they can act on, the console and the title= keep the status.
        console.warn("Failed to load dataset metadata", name, err);
        const friendly =
          typeof window.describeODataMetadataError === "function"
            ? window.describeODataMetadataError(err)
            : "We couldn't load the details for this dataset just now. This is usually temporary — try again in a moment.";
        infoLoading.classList.add("hidden");
        infoContent.innerHTML = `<div class="text-sm text-red-600" title="${escapeHtml(String(err?.message || err))}">${escapeHtml(friendly)}</div>`;
      }
    };

    // The close button closes the whole Learn drawer, exactly as the
    // bottom-bar toggle does. It used to hide only #sql-reference-panel,
    // which left the drawer open with a header and an empty body (and the
    // panel still hidden when Learn was next opened). The shell owns the
    // drawer's visibility, so drive it through the rail button.
    if (els.closeReferenceBtn) {
      els.closeReferenceBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const railHelp = document.getElementById("rail-help");
        if (railHelp && railHelp.classList.contains("active")) railHelp.click();
      });
    }

    // Upload now lives natively in the right-rail "Upload" drawer (see
    // /js/upload-drawer.js), not the old /import-dataset.html iframe. This
    // opens that drawer by activating its rail button, so every legacy caller
    // (empty-results upload button, the opteryx:open-import event) routes to
    // the same native UI.
    function openImportDatasetPanel() {
      const railUpload = document.getElementById("rail-upload");
      if (railUpload && !railUpload.classList.contains("active")) {
        railUpload.click();
      }
    }

    function openSettingsPanel(section) {
      if (!els.sqlReferencePanel || !els.referenceContent) return;
      // sql-reference-panel lives inside the "Learn" drawer pane, whose
      // visibility is owned by studio-app-shell.js's rail-group switching —
      // toggling this panel's own "hidden" class alone does nothing if a
      // different right-rail pane (e.g. Assistant) is the active one, since
      // that pane's ancestor stays hidden. Activating the rail button drives
      // the same show/hide the shell already does for a real click.
      const railHelp = document.getElementById("rail-help");
      if (railHelp && !railHelp.classList.contains("active")) railHelp.click();
      const titleEl = document.getElementById("reference-title");
      if (titleEl) titleEl.textContent = "Settings";
      els.sqlReferencePanel.classList.remove("hidden");

      // dev-mock.js gates on ITS OWN document's ?dev=1, so without carrying
      // it into the iframe's src, settings.html inside this panel sees no
      // fake session, fails its own auth check, and bounces the whole tab
      // (not just the iframe) to /login.html — same-origin frames share
      // sessionStorage in production, so this dev-only param is all that's
      // missing here.
      const params = new URLSearchParams({ panel: "1" });
      if (section) params.set("section", section);
      const outer = new URLSearchParams(window.location.search);
      if (outer.get("dev")) params.set("dev", outer.get("dev"));
      if (outer.get("devPolicyMode"))
        params.set("devPolicyMode", outer.get("devPolicyMode"));
      const src = `/studio/settings.html?${params.toString()}`;
      els.referenceContent.innerHTML = `
        <div class="h-full">
          <iframe
            src="${src}"
            title="Settings"
            class="w-full h-full border-0"
            aria-label="Settings">
          </iframe>
        </div>
      `;
      delete els.referenceContent.dataset.loaded;
    }

    // Expose panel open events so other scripts can request panels without relying on load order.
    // detail.section (e.g. "providers") deep-links straight to that settings tab.
    window.addEventListener("opteryx:open-settings", (e) => {
      try {
        const section = e && e.detail && e.detail.section;
        const old =
          window.__opteryxCurrentRoute ||
          (window.location.hash || "").replace(/^#/, "") ||
          "home";
        if (typeof window.render_route === "function") {
          window.render_route("/studio/settings", old, "settings");
          window.location.hash = "settings";
        } else {
          openSettingsPanel(section);
        }
      } catch (err) {
        /* ignore */
      }
    });
    window.addEventListener("opteryx:open-import", () => {
      try {
        openImportDatasetPanel();
      } catch (e) {
        /* ignore if not available */
      }
    });
    // Signal that panels and event listeners are available
    window.__opteryxPanelsReady = true;

    // Listen for child frames requesting the parent to close the panel
    window.addEventListener("message", (ev) => {
      try {
        if (!ev || !ev.data) return;
        // Only trust same-origin senders (the import-dataset iframe and our own window)
        if (ev.origin !== window.location.origin) return;
        if (ev.data && ev.data.type === "close-panel") {
          const closeBtn = document.getElementById("close-reference-btn");
          if (closeBtn) closeBtn.click();
        }
      } catch (e) {
        /* ignore */
      }
    });

    // Import dataset: show the import page inside the right panel (iframe so scripts/styles run)
    if (els.importDatasetBtn) {
      els.importDatasetBtn.addEventListener("click", (e) => {
        e.preventDefault();
        openImportDatasetPanel();
      });

      // Show/hide the button depending on whether the Datasets pane is visible
      const paneTables = document.getElementById("pane-tables");
      function updateImportBtnVisibility() {
        if (!paneTables) return;
        // Only check the 'hidden' class - more robust across browsers
        const isVisible = !paneTables.classList.contains("hidden");
        els.importDatasetBtn.style.display = isVisible ? "" : "none";
      }
      // Initial check
      updateImportBtnVisibility();
      // Observe class changes on the pane element (visibility toggles use classList)
      try {
        const mo = new MutationObserver(updateImportBtnVisibility);
        mo.observe(paneTables, {
          attributes: true,
          attributeFilter: ["class", "style"],
        });
        window.addEventListener("resize", updateImportBtnVisibility);

        // Also wire the bottom nav buttons to update immediately when clicked
        const btnDatasets = document.getElementById("btn-datasets-pane");
        const btnRecent = document.getElementById("btn-recent-pane");
        if (btnDatasets)
          btnDatasets.addEventListener("click", updateImportBtnVisibility);
        if (btnRecent)
          btnRecent.addEventListener("click", updateImportBtnVisibility);
      } catch (e) {
        // Fallback: no-op
      }
    }

    if (els.emptyResultsUploadBtn) {
      els.emptyResultsUploadBtn.addEventListener("click", (e) => {
        e.preventDefault();
        openImportDatasetPanel();
      });
    }

    // ---- Assistant (Ask AI) drawer ----------------------------------------
    // Conversational agent backed by the agent service's tool-use loop
    // (POST /v1/chat, Server-Sent Events). The service streams progress
    // (tool calls, per-round commentary) which renders live in the drawer;
    // /v1/query remains as a fallback for older service deployments. Auth
    // reuses the shared TokenManager bearer token, same as query execution.
    (function initAssistant() {
      const CHAT_ENDPOINT = "https://agent.opteryx.app/v1/chat";
      const LEGACY_ENDPOINT = "https://agent.opteryx.app/v1/query";
      const CREDENTIALS_ENDPOINT = "https://agent.opteryx.app/v1/llm/credentials";
      const PROVIDERS_ENDPOINT = "https://agent.opteryx.app/v1/llm/providers";
      const HISTORY_KEY = "opteryx_ai_chat_v2";
      // Conversations set aside by "New conversation", newest first.
      // Browser-local like the live conversation itself — nothing about a
      // chat leaves this machine, so recents don't follow the user to
      // another browser.
      const RECENT_KEY = "opteryx_ai_recent_v1";
      const MAX_RECENT_CONVERSATIONS = 10;
      const MAX_HISTORY_MESSAGES = 24; // persisted + rendered on reload
      const MAX_TURNS_SENT = 12; // history turns sent to the model
      const MAX_TABLE_ROWS = 50; // rows rendered in a result table

      const SUGGESTIONS = [
        "What datasets can I query?",
        "Explain the query in my editor",
        "Show me a sample of one of my datasets",
      ];

      // Provider labels + model suggestions come from GET /v1/llm/providers
      // (see fetchProviderCatalog below) — agent.opteryx's registry.py is the
      // single source of truth, so a new provider or model shows up here
      // without a frontend deploy. providerCatalog is keyed by provider name:
      // { [name]: { label, models, requires_base_url } }.
      let providerCatalog = {};
      // Brand marks (simple-icons, single-path monochrome — inherits the
      // menu item's text color via currentColor rather than each provider's
      // brand color, matching the login page's GitHub icon treatment).
      const PROVIDER_ICONS = {
        anthropic:
          '<svg viewBox="0 0 24 24" width="14" height="14" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" d="M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z"/></svg>',
        openai:
          '<svg viewBox="0 0 24 24" width="14" height="14" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>',
        ollama:
          '<svg viewBox="0 0 24 24" width="14" height="14" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" d="M16.361 10.26a.894.894 0 0 0-.558.47l-.072.148.001.207c0 .193.004.217.059.353.076.193.152.312.291.448.24.238.51.3.872.205a.86.86 0 0 0 .517-.436.752.752 0 0 0 .08-.498c-.064-.453-.33-.782-.724-.897a1.06 1.06 0 0 0-.466 0zm-9.203.005c-.305.096-.533.32-.65.639a1.187 1.187 0 0 0-.06.52c.057.309.31.59.598.667.362.095.632.033.872-.205.14-.136.215-.255.291-.448.055-.136.059-.16.059-.353l.001-.207-.072-.148a.894.894 0 0 0-.565-.472 1.02 1.02 0 0 0-.474.007Zm4.184 2c-.131.071-.223.25-.195.383.031.143.157.288.353.407.105.063.112.072.117.136.004.038-.01.146-.029.243-.02.094-.036.194-.036.222.002.074.07.195.143.253.064.052.076.054.255.059.164.005.198.001.264-.03.169-.082.212-.234.15-.525-.052-.243-.042-.28.087-.355.137-.08.281-.219.324-.314a.365.365 0 0 0-.175-.48.394.394 0 0 0-.181-.033c-.126 0-.207.03-.355.124l-.085.053-.053-.032c-.219-.13-.259-.145-.391-.143a.396.396 0 0 0-.193.032zm.39-2.195c-.373.036-.475.05-.654.086-.291.06-.68.195-.951.328-.94.46-1.589 1.226-1.787 2.114-.04.176-.045.234-.045.53 0 .294.005.357.043.524.264 1.16 1.332 2.017 2.714 2.173.3.033 1.596.033 1.896 0 1.11-.125 2.064-.727 2.493-1.571.114-.226.169-.372.22-.602.039-.167.044-.23.044-.523 0-.297-.005-.355-.045-.531-.288-1.29-1.539-2.304-3.072-2.497a6.873 6.873 0 0 0-.855-.031zm.645.937a3.283 3.283 0 0 1 1.44.514c.223.148.537.458.671.662.166.251.26.508.303.82.02.143.01.251-.043.482-.08.345-.332.705-.672.957a3.115 3.115 0 0 1-.689.348c-.382.122-.632.144-1.525.138-.582-.006-.686-.01-.853-.042-.57-.107-1.022-.334-1.35-.68-.264-.28-.385-.535-.45-.946-.03-.192.025-.509.137-.776.136-.326.488-.73.836-.963.403-.269.934-.46 1.422-.512.187-.02.586-.02.773-.002zm-5.503-11a1.653 1.653 0 0 0-.683.298C5.617.74 5.173 1.666 4.985 2.819c-.07.436-.119 1.04-.119 1.503 0 .544.064 1.24.155 1.721.02.107.031.202.023.208a8.12 8.12 0 0 1-.187.152 5.324 5.324 0 0 0-.949 1.02 5.49 5.49 0 0 0-.94 2.339 6.625 6.625 0 0 0-.023 1.357c.091.78.325 1.438.727 2.04l.13.195-.037.064c-.269.452-.498 1.105-.605 1.732-.084.496-.095.629-.095 1.294 0 .67.009.803.088 1.266.095.555.288 1.143.503 1.534.071.128.243.393.264.407.007.003-.014.067-.046.141a7.405 7.405 0 0 0-.548 1.873c-.062.417-.071.552-.071.991 0 .56.031.832.148 1.279L3.42 24h1.478l-.05-.091c-.297-.552-.325-1.575-.068-2.597.117-.472.25-.819.498-1.296l.148-.29v-.177c0-.165-.003-.184-.057-.293a.915.915 0 0 0-.194-.25 1.74 1.74 0 0 1-.385-.543c-.424-.92-.506-2.286-.208-3.451.124-.486.329-.918.544-1.154a.787.787 0 0 0 .223-.531c0-.195-.07-.355-.224-.522a3.136 3.136 0 0 1-.817-1.729c-.14-.96.114-2.005.69-2.834.563-.814 1.353-1.336 2.237-1.475.199-.033.57-.028.776.01.226.04.367.028.512-.041.179-.085.268-.19.374-.431.093-.215.165-.333.36-.576.234-.29.46-.489.822-.729.413-.27.884-.467 1.352-.561.17-.035.25-.04.569-.04.319 0 .398.005.569.04a4.07 4.07 0 0 1 1.914.997c.117.109.398.457.488.602.034.057.095.177.132.267.105.241.195.346.374.43.14.068.286.082.503.045.343-.058.607-.053.943.016 1.144.23 2.14 1.173 2.581 2.437.385 1.108.276 2.267-.296 3.153-.097.15-.193.27-.333.419-.301.322-.301.722-.001 1.053.493.539.801 1.866.708 3.036-.062.772-.26 1.463-.533 1.854a2.096 2.096 0 0 1-.224.258.916.916 0 0 0-.194.25c-.054.109-.057.128-.057.293v.178l.148.29c.248.476.38.823.498 1.295.253 1.008.231 2.01-.059 2.581a.845.845 0 0 0-.044.098c0 .006.329.009.732.009h.73l.02-.074.036-.134c.019-.076.057-.3.088-.516.029-.217.029-1.016 0-1.258-.11-.875-.295-1.57-.597-2.226-.032-.074-.053-.138-.046-.141.008-.005.057-.074.108-.152.376-.569.607-1.284.724-2.228.031-.26.031-1.378 0-1.628-.083-.645-.182-1.082-.348-1.525a6.083 6.083 0 0 0-.329-.7l-.038-.064.131-.194c.402-.604.636-1.262.727-2.04a6.625 6.625 0 0 0-.024-1.358 5.512 5.512 0 0 0-.939-2.339 5.325 5.325 0 0 0-.95-1.02 8.097 8.097 0 0 1-.186-.152.692.692 0 0 1 .023-.208c.208-1.087.201-2.443-.017-3.503-.19-.924-.535-1.658-.98-2.082-.354-.338-.716-.482-1.15-.455-.996.059-1.8 1.205-2.116 3.01a6.805 6.805 0 0 0-.097.726c0 .036-.007.066-.015.066a.96.96 0 0 1-.149-.078A4.857 4.857 0 0 0 12 3.03c-.832 0-1.687.243-2.456.698a.958.958 0 0 1-.148.078c-.008 0-.015-.03-.015-.066a6.71 6.71 0 0 0-.097-.725C8.997 1.392 8.337.319 7.46.048a2.096 2.096 0 0 0-.585-.041Zm.293 1.402c.248.197.523.759.682 1.388.03.113.06.244.069.292.007.047.026.152.041.233.067.365.098.76.102 1.24l.002.475-.12.175-.118.178h-.278c-.324 0-.646.041-.954.124l-.238.06c-.033.007-.038-.003-.057-.144a8.438 8.438 0 0 1 .016-2.323c.124-.788.413-1.501.696-1.711.067-.05.079-.049.157.013zm9.825-.012c.17.126.358.46.498.888.28.854.36 2.028.212 3.145-.019.14-.024.151-.057.144l-.238-.06a3.693 3.693 0 0 0-.954-.124h-.278l-.119-.178-.119-.175.002-.474c.004-.669.066-1.19.214-1.772.157-.623.434-1.185.68-1.382.078-.062.09-.063.159-.012z"/></svg>',
        gemini:
          '<svg viewBox="0 0 24 24" width="14" height="14" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" d="M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81"/></svg>',
        deepseek:
          '<svg viewBox="0 0 24 24" width="14" height="14" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" d="M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45"/></svg>',
        qwen:
          '<svg viewBox="0 0 24 24" width="14" height="14" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" d="M23.919 14.545 20.817 9.17l1.47-2.544a.56.56 0 0 0 0-.566l-1.633-2.83a.57.57 0 0 0-.49-.283h-6.207L12.487.402a.57.57 0 0 0-.49-.284H8.732a.56.56 0 0 0-.49.284L5.139 5.775h-2.94a.56.56 0 0 0-.49.284L.077 8.887a.56.56 0 0 0 0 .567L3.18 14.83l-1.47 2.545a.56.56 0 0 0 0 .566l1.634 2.83a.57.57 0 0 0 .49.283h6.205l1.47 2.545a.57.57 0 0 0 .49.284h3.266a.57.57 0 0 0 .49-.284l3.104-5.375h2.94a.57.57 0 0 0 .49-.283l1.634-2.828a.55.55 0 0 0-.004-.568M8.733.686l1.634 2.828-1.634 2.828H21.8L20.164 9.17H7.425L5.63 6.06Zm1.306 19.801-6.205-.002 1.634-2.83h3.265L2.201 6.344h3.267q3.182 5.517 6.367 11.032zm10.124-5.66L18.53 12l-6.532 11.315-1.634-2.83c2.129-3.673 4.25-7.351 6.373-11.028h3.592l3.102 5.374z"/></svg>',
        xai:
          '<svg viewBox="0 0 24 24" width="14" height="14" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"/></svg>',
      };

      const form = document.getElementById("assistant-form");
      const input = document.getElementById("assistant-input");
      const sendBtn = document.getElementById("assistant-send");
      const thread = document.getElementById("assistant-thread");
      const emptyHint = document.getElementById("assistant-empty");
      const suggestionsEl = document.getElementById("assistant-suggestions");
      const clearBtn = document.getElementById("assistant-clear-btn");
      const historyBtn = document.getElementById("assistant-history-btn");
      const recentsView = document.getElementById("assistant-recents");
      const composerToolbar = document.getElementById("assistant-toolbar");
      const modelHost = document.getElementById("assistant-model-host");
      const modelBtn = document.getElementById("assistant-model-btn");
      const modelIcon = document.getElementById("assistant-model-icon");
      const modelLabel = document.getElementById("assistant-model-label");
      const modelDropdown = document.getElementById("assistant-model-dropdown");
      const effortHost = document.getElementById("assistant-effort-host");
      const effortBtn = document.getElementById("assistant-effort-btn");
      const effortLabel = document.getElementById("assistant-effort-label");
      const effortDropdown = document.getElementById("assistant-effort-dropdown");
      const contextBtn = document.getElementById("assistant-context-btn");
      const statusProviderBtn = document.getElementById("status-provider-btn");
      const statusProviderIcon = document.getElementById("status-provider-icon");
      const statusProviderDivider = document.getElementById(
        "status-provider-divider",
      );
      if (!form || !input || !thread) return;

      // Which stored LLM credential answers the next question. A standing
      // preference for this browser session — NOT reset by "clear
      // conversation" — initialized from the caller's marked-default
      // credential once fetchProviders() resolves (see below). There is no
      // first-party fallback model: with no stored credential the Assistant
      // isn't offered at all (see setAiAvailability).
      let providers = []; // GET /v1/llm/credentials — this user's stored keys
      let selectedProvider = null; // provider name; null only before the first fetch
      let selectedModel = null; // explicit model override within that provider
      // Reasoning/thinking effort — only meaningful for Gemini, the only
      // provider agent.opteryx wires a thinking-budget through for (see
      // GeminiProvider._chat_once), so the control only shows for it.
      let selectedEffort = null; // null = "Auto" (no override sent)
      // Whether the editor's current query rides along with each question.
      // On by default — "explain this query" is the common case — but it is a
      // standing choice about what leaves the browser, so unlike the model and
      // effort pickers it survives a reload.
      const ATTACH_CONTEXT_KEY = "opteryx_ai_attach_context";
      let attachEditorContext = true;
      try {
        attachEditorContext =
          localStorage.getItem(ATTACH_CONTEXT_KEY) !== "off";
      } catch (e) {
        /* private mode / storage disabled — keep the default */
      }
      const EFFORT_LABELS = { low: "Low", medium: "Medium", high: "High" };

      // Conversation history in the model's shape: {role, content} pairs.
      // Persisted so the conversation survives a reload AND sent back to the
      // service so follow-up questions carry context.
      let history = [];
      let busy = false;
      let controller = null;

      const esc = (s) =>
        String(s == null ? "" : s).replace(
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

      // ---- Minimal markdown renderer -----------------------------------
      // Supports what the model actually emits: paragraphs, headings,
      // bullet/numbered lists, GFM tables, fenced code blocks (with an
      // "open in editor" affordance for SQL), inline bold/italic/code and
      // http(s) links. Everything is escaped before markup is applied.

      const inlineMd = (raw) =>
        esc(raw)
          .replace(/`([^`]+)`/g, "<code>$1</code>")
          .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
          .replace(/(^|[^*])\*(?!\s)([^*]+?)\*/g, "$1<em>$2</em>")
          .replace(
            /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g,
            '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
          );

      function renderTextBlocks(container, seg) {
        const lines = seg.split("\n");
        let para = [];
        let list = null; // {ordered, items}
        let table = null; // array of row arrays

        const flushPara = () => {
          if (!para.length) return;
          const p = document.createElement("p");
          p.innerHTML = inlineMd(para.join(" "));
          container.appendChild(p);
          para = [];
        };
        const flushList = () => {
          if (!list) return;
          const el = document.createElement(list.ordered ? "ol" : "ul");
          el.className = "md-list";
          list.items.forEach((item) => {
            const li = document.createElement("li");
            li.innerHTML = inlineMd(item);
            el.appendChild(li);
          });
          container.appendChild(el);
          list = null;
        };
        const flushTable = () => {
          if (!table || !table.length) {
            table = null;
            return;
          }
          const wrap = document.createElement("div");
          wrap.className = "md-table-wrap";
          const tbl = document.createElement("table");
          tbl.className = "md-table";
          table.forEach((cells, i) => {
            const tr = document.createElement("tr");
            cells.forEach((cell) => {
              const td = document.createElement(i === 0 ? "th" : "td");
              td.innerHTML = inlineMd(cell);
              tr.appendChild(td);
            });
            tbl.appendChild(tr);
          });
          wrap.appendChild(tbl);
          container.appendChild(wrap);
          table = null;
        };
        const flushAll = () => {
          flushPara();
          flushList();
          flushTable();
        };

        lines.forEach((line) => {
          const heading = line.match(/^\s{0,3}(#{1,4})\s+(.*)$/);
          const bullet = line.match(/^\s*[-*]\s+(.*)$/);
          const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
          const tableRow = line.match(/^\s*\|(.+)\|\s*$/);

          if (/^\s*$/.test(line)) {
            flushAll();
          } else if (tableRow) {
            flushPara();
            flushList();
            if (/^[\s|:-]+$/.test(line)) return; // |---|---| separator
            if (!table) table = [];
            table.push(tableRow[1].split("|").map((c) => c.trim()));
          } else if (heading) {
            flushAll();
            const h = document.createElement("div");
            h.className = "md-heading";
            h.innerHTML = inlineMd(heading[2]);
            container.appendChild(h);
          } else if (bullet || numbered) {
            flushPara();
            flushTable();
            const ordered = !!numbered;
            if (!list || list.ordered !== ordered) {
              flushList();
              list = { ordered, items: [] };
            }
            list.items.push((bullet || numbered)[1]);
          } else {
            flushList();
            flushTable();
            para.push(line.trim());
          }
        });
        flushAll();
      }

      const looksLikeSql = (code) =>
        /^\s*(select|with|show|explain|analyze)\b/i.test(code);

      // Icons for the SQL block's action row. Same Tabler outlines and stroke
      // weight as ACTION_ICONS above, so the two button rows in a message read
      // as one family.
      // ACTION_ICONS is declared further down this scope, so it can't be read
      // here at definition time — makeSqlAction() falls back to it at click/
      // render time instead, which is well after initialisation.
      const SQL_ACTION_ICONS = {
        editor:
          '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4l10.5 -10.5a2.828 2.828 0 1 0 -4 -4l-10.5 10.5v4" /><path d="M13.5 6.5l4 4" /></svg>',
        run: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 4v16l13 -8z" /></svg>',
      };

      function makeSqlAction(icon, label, title, onClick, extraClass) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className =
          "assistant-sql-action" + (extraClass ? " " + extraClass : "");
        btn.title = title || label;
        const iconEl = document.createElement("span");
        iconEl.className = "assistant-sql-action-icon";
        iconEl.innerHTML = SQL_ACTION_ICONS[icon] || ACTION_ICONS[icon] || "";
        btn.appendChild(iconEl);
        btn.appendChild(document.createTextNode(label));
        btn.addEventListener("click", onClick);
        return btn;
      }

      // Puts the statement in the editor and focuses it. Returns false when
      // Monaco hasn't loaded, so "Run" doesn't fire against a stale document.
      function loadIntoEditor(sql) {
        if (!editor) return false;
        editor.setValue(sql);
        editor.focus();
        return true;
      }

      function renderCodeBlock(container, lang, code) {
        const trimmed = code.replace(/\n+$/, "");
        const isSql =
          /^sql$/i.test(lang || "") || (!lang && looksLikeSql(trimmed));
        const wrap = document.createElement("div");
        wrap.className = "assistant-sql";
        const pre = document.createElement("pre");
        // Same helper, classes and design tokens as the empty-state sample and
        // the Monaco theme, so a statement is the same colours whether you're
        // reading it in the chat or in the editor. Non-SQL fences stay plain.
        if (isSql) pre.innerHTML = highlightSql(trimmed);
        else pre.textContent = trimmed;
        wrap.appendChild(pre);
        if (isSql) {
          const actions = document.createElement("div");
          actions.className = "assistant-sql-actions";
          actions.appendChild(
            makeSqlAction("copy", "Copy", "Copy SQL", function () {
              copyFromButton(this, trimmed);
            }),
          );
          actions.appendChild(
            makeSqlAction(
              "editor",
              "Load in editor",
              "Replace the editor's contents with this SQL",
              () => loadIntoEditor(trimmed),
              "assistant-sql-action--editor",
            ),
          );
          actions.appendChild(
            makeSqlAction(
              "run",
              "Run",
              "Load this SQL into the editor and run it",
              () => {
                if (loadIntoEditor(trimmed)) handleRun();
              },
              "assistant-sql-action--run",
            ),
          );
          wrap.appendChild(actions);
        }
        container.appendChild(wrap);
      }

      function renderMarkdown(container, text) {
        const fence = /```([\w-]*)[ \t]*\n?([\s\S]*?)(?:```|$)/g;
        let last = 0;
        let m;
        while ((m = fence.exec(text)) !== null) {
          if (m.index > last)
            renderTextBlocks(container, text.slice(last, m.index));
          renderCodeBlock(container, m[1], m[2]);
          last = fence.lastIndex;
        }
        if (last < text.length) renderTextBlocks(container, text.slice(last));
      }

      // ---- Result-data table --------------------------------------------
      function renderRowsTable(container, rows, rowCount) {
        if (!Array.isArray(rows) || !rows.length) return;
        const det = document.createElement("details");
        det.className = "assistant-details";
        det.open = rows.length <= 10;
        const sum = document.createElement("summary");
        const total =
          typeof rowCount === "number" && rowCount > rows.length
            ? `${rows.length} of ${rowCount} rows`
            : `${rows.length} row${rows.length === 1 ? "" : "s"}`;
        sum.textContent = `Data (${total})`;
        det.appendChild(sum);

        const cols = Object.keys(rows[0] || {});
        const wrap = document.createElement("div");
        wrap.className = "md-table-wrap";
        const tbl = document.createElement("table");
        tbl.className = "md-table";
        const head = document.createElement("tr");
        cols.forEach((c) => {
          const th = document.createElement("th");
          th.textContent = c;
          head.appendChild(th);
        });
        tbl.appendChild(head);
        rows.slice(0, MAX_TABLE_ROWS).forEach((row) => {
          const tr = document.createElement("tr");
          cols.forEach((c) => {
            const td = document.createElement("td");
            const v = row[c];
            td.textContent =
              v == null ? "" : typeof v === "object" ? JSON.stringify(v) : v;
            tr.appendChild(td);
          });
          tbl.appendChild(tr);
        });
        wrap.appendChild(tbl);
        det.appendChild(wrap);
        container.appendChild(det);
      }

      // ---- Suggested chart ------------------------------------------------
      // The service only ever SUGGESTS one (a `chart` event from its
      // suggest_chart tool: kind, x, y, title, and the tool call whose rows
      // to plot). It picks columns from memory of a result it saw 50 rows of,
      // so the claim is re-checked here against the rows actually in hand and
      // dropped if it doesn't hold: no chart beats a wrong one, and the data
      // table below stands on its own either way. Plotting is the Chart tab's
      // renderer, so rows are drawn as returned and never aggregated.
      const CHART_KIND_TYPE = { line: "line", pie: "pie", bar: "column" };
      // The panel is ~350px wide: past a handful of categories, or with long
      // names, a vertical bar's axis starts skipping labels, and a chart that
      // hides half its categories is worse than a table. Laid on its side
      // every label fits, so the canvas grows with the row count instead.
      const HORIZONTAL_BAR_LABEL_CHARS = 12;
      const HORIZONTAL_BAR_MAX_VERTICAL_ROWS = 5;
      const liveAiCharts = new Set();

      function prepareAiChart(ai) {
        const spec = ai.chart;
        const OC = window.OpteryxChart;
        const source = spec && ai.results[spec.tool_id];
        if (!OC || !source || !CHART_KIND_TYPE[spec.kind]) return null;
        const rows = source.rows;
        if (!Array.isArray(rows) || rows.length < 2) return null;
        const names = Object.keys(rows[0] || {});
        const ys = Array.isArray(spec.y) ? spec.y : [];
        if (
          !names.includes(spec.x) ||
          !ys.length ||
          !ys.every((y) => y !== spec.x && names.includes(y))
        )
          return null;
        const columns = names.map((name) => ({
          name,
          values: rows.map((r) => r[name]),
        }));
        if (!ys.every((y) => OC.isNumericColumn(columns.find((c) => c.name === y))))
          return null;
        let type = CHART_KIND_TYPE[spec.kind];
        if (
          type === "column" &&
          (rows.length > HORIZONTAL_BAR_MAX_VERTICAL_ROWS ||
            rows.some((r) => String(r[spec.x]).length > HORIZONTAL_BAR_LABEL_CHARS))
        )
          type = "bar";
        const prepared = OC.prepare(columns, {
          type,
          x: spec.x,
          ys,
          sort: "none",
        });
        return prepared.message ? null : prepared;
      }

      function drawAiChart(ai) {
        const prepared = prepareAiChart(ai);
        if (!prepared) return;
        const title =
          typeof ai.chart.title === "string" && ai.chart.title.trim()
            ? ai.chart.title.trim()
            : prepared.defaultTitle;

        const figure = document.createElement("figure");
        figure.className = "assistant-chart";
        const box = document.createElement("div");
        box.className = "assistant-chart-canvas";
        if (prepared.cfg.type === "bar")
          box.style.height = `${Math.min(480, Math.max(240, prepared.labels.length * 26 + 80))}px`;
        box.setAttribute("role", "img");
        box.setAttribute("aria-label", `${ai.chart.kind} chart: ${title}`);
        figure.appendChild(box);
        if (prepared.notices.length) {
          const note = document.createElement("figcaption");
          note.className = "assistant-chart-notice";
          note.textContent = prepared.notices.join(" ");
          figure.appendChild(note);
        }
        ai.bubble.appendChild(figure);

        // ECharts is fetched on first use; if that fails the figure is simply
        // withdrawn rather than left as an empty box.
        window.OpteryxChart.ensure().then(
          () => {
            if (!figure.isConnected) return;
            window.OpteryxChart.render(box, prepared, title);
            liveAiCharts.forEach((c) => {
              if (!c.box.isConnected) liveAiCharts.delete(c);
            });
            liveAiCharts.add({ box, prepared, title });
            scrollToEnd();
          },
          () => figure.remove(),
        );
      }

      // Colours are baked into the canvas at render time, so a theme flip
      // repaints the charts already sitting in the thread.
      new MutationObserver(() => {
        liveAiCharts.forEach((c) => {
          if (!c.box.isConnected) liveAiCharts.delete(c);
          else window.OpteryxChart.render(c.box, c.prepared, c.title);
        });
      }).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });

      // ---- Thread rendering ----------------------------------------------
      // The New conversation button stays put on an empty thread: it is the
      // way back from the recents list, so hiding it would strand you there.
      const setEmptyVisible = (visible) => {
        if (emptyHint) emptyHint.style.display = visible ? "" : "none";
      };

      const scrollToEnd = () => {
        thread.scrollTop = thread.scrollHeight;
      };

      // ---- Per-message actions (copy / resume / retry) --------------------
      const ACTION_ICONS = {
        copy: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 8m0 2a2 2 0 0 1 2 -2h8a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-8a2 2 0 0 1 -2 -2z" /><path d="M16 8v-2a2 2 0 0 0 -2 -2h-8a2 2 0 0 0 -2 2v8a2 2 0 0 0 2 2h2" /></svg>',
        resume: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14l-4 -4l4 -4" /><path d="M5 10h11a4 4 0 1 1 0 8h-1" /></svg>',
        retry: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8.1 8.1 0 0 0 -15.5 -2m-.5 -4v4h4" /><path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" /></svg>',
      };

      // `note` is a parenthetical that stays collapsed until the button is
      // hovered or focused, then slides open — used to name the model behind
      // an answer without carrying that text in the resting row.
      function makeMsgAction(icon, label, onClick, note) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "assistant-msg-action";
        btn.title = note ? `${label} (${note})` : label;
        const iconEl = document.createElement("span");
        iconEl.className = "assistant-msg-action-icon";
        iconEl.innerHTML = ACTION_ICONS[icon] || "";
        btn.appendChild(iconEl);
        btn.appendChild(document.createTextNode(label));
        if (note) {
          const noteEl = document.createElement("span");
          noteEl.className = "assistant-msg-action-note";
          noteEl.textContent = `\u00a0(${note})`;
          btn.appendChild(noteEl);
        }
        btn.addEventListener("click", onClick);
        return btn;
      }

      // Swaps the label to "Copied" for a beat — the drawer has no room for a
      // toast and the button is already where the eye is.
      function copyFromButton(btn, text) {
        const label = btn.lastChild;
        const original = label.textContent;
        copyTextToClipboard(text || "").then(
          () => {
            label.textContent = "Copied";
            setTimeout(() => {
              label.textContent = original;
            }, 1500);
          },
          () => {
            label.textContent = "Failed";
            setTimeout(() => {
              label.textContent = original;
            }, 1500);
          },
        );
      }

      // "2 mins ago" — deliberately coarse. Anything older than a day falls
      // back to a date, since "31 hours ago" tells nobody anything.
      function relativeTime(ts) {
        const secs = Math.max(0, (Date.now() - ts) / 1000);
        if (secs < 45) return "just now";
        const mins = Math.round(secs / 60);
        if (mins <= 1) return "1 min ago";
        if (mins < 60) return `${mins} mins ago`;
        const hours = Math.round(mins / 60);
        if (hours === 1) return "1 hour ago";
        if (hours < 24) return `${hours} hours ago`;
        const days = Math.round(hours / 24);
        if (days === 1) return "yesterday";
        return new Date(ts).toLocaleDateString(undefined, {
          day: "numeric",
          month: "short",
        });
      }

      function refreshMsgTimes() {
        thread.querySelectorAll(".assistant-msg-time").forEach((el) => {
          const ts = Number(el.dataset.ts);
          if (ts) el.textContent = relativeTime(ts);
        });
      }

      // One timer for the whole thread — the labels only ever get coarser, so
      // half a minute is fine, and it costs a handful of text writes.
      setInterval(refreshMsgTimes, 30000);

      function msgActionRow(msg, ts) {
        const row = document.createElement("div");
        row.className = "assistant-msg-actions";
        if (ts) {
          const time = document.createElement("span");
          time.className = "assistant-msg-time";
          time.dataset.ts = String(ts);
          time.textContent = relativeTime(ts);
          time.title = new Date(ts).toLocaleString();
          row.appendChild(time);
        }
        msg.appendChild(row);
        return row;
      }

      // Drops this message and everything after it from both the thread and
      // the sent history, so what follows continues as if the conversation
      // had ended just before this turn. Returns false when there is nothing
      // to do (a run is in flight). Shared by the user message's "Edit and
      // resume" and the AI message's "Retry".
      function rewindTo(msgEl) {
        if (busy) return false;
        const doomed = [msgEl];
        for (
          let el = msgEl.nextElementSibling;
          el;
          el = el.nextElementSibling
        ) {
          if (el.classList.contains("assistant-msg")) doomed.push(el);
        }
        // Truncate at the earliest surviving history entry among the messages
        // being removed. Going by entry identity rather than DOM position
        // keeps this correct when a failed exchange left a message on screen
        // that was never written to history.
        let cut = -1;
        doomed.forEach((el) => {
          const idx = el.__histEntry ? history.indexOf(el.__histEntry) : -1;
          if (idx !== -1 && (cut === -1 || idx < cut)) cut = idx;
        });
        if (cut !== -1) history.splice(cut);
        doomed.forEach((el) => el.remove());
        saveHistory();
        if (!thread.querySelector(".assistant-msg")) setEmptyVisible(true);
        return true;
      }

      // "Edit and resume" — rewind, then hand the question back to the input
      // rather than resending it, so the user can reword before asking again.
      function editAndResume(msgEl, question) {
        if (!rewindTo(msgEl)) return;
        input.value = question;
        autoGrow();
        input.focus();
        // Caret at the end — the common edit is appending a qualifier.
        input.setSelectionRange(input.value.length, input.value.length);
      }

      // "Retry" — rewind and resend the same question untouched.
      function resumeFrom(msgEl, question) {
        if (!rewindTo(msgEl)) return;
        ask(question);
      }

      function addUserMessage(question, entry) {
        setEmptyVisible(false);
        const msg = document.createElement("div");
        msg.className = "assistant-msg assistant-msg-user";
        msg.__histEntry = entry || null;
        const row = document.createElement("div");
        row.className = "assistant-msg-user-row";
        const bubble = document.createElement("div");
        bubble.className = "assistant-bubble";
        // A prompt can carry more than the user wants to reread (an error
        // plus its SQL); `display` is the short line shown in its place.
        const shown = (entry && entry.display) || question;
        bubble.textContent = shown;
        row.appendChild(bubble);
        msg.appendChild(row);

        const actions = msgActionRow(msg, entry && entry.ts);
        actions.appendChild(
          makeMsgAction("copy", "Copy", (e) =>
            copyFromButton(e.currentTarget, shown),
          ),
        );
        actions.appendChild(
          makeMsgAction("resume", "Edit & resume", () =>
            editAndResume(msg, question),
          ),
        );

        thread.appendChild(msg);
        scrollToEnd();
        return msg;
      }

      // Creates the assistant message shell plus a live handle used while
      // the response streams in.
      function createAiMessage() {
        setEmptyVisible(false);
        const msg = document.createElement("div");
        msg.className = "assistant-msg assistant-msg-ai";
        const bubble = document.createElement("div");
        bubble.className = "assistant-bubble";
        msg.appendChild(bubble);

        const working = document.createElement("div");
        working.className = "assistant-loading";
        working.textContent = "Thinking";
        bubble.appendChild(working);

        thread.appendChild(msg);
        scrollToEnd();
        return {
          msg,
          bubble,
          working,
          stepsEl: null,
          steps: {}, // tool_call id -> row element
          textParts: [],
          lastRows: null,
          results: {}, // tool_call id -> {rows, rowCount}, for a suggested chart
          chart: null, // the service's `chart` event, if it sent one
          followups: null, // the service's `suggestions` event, if it sent one
          toolLog: [], // {id, name, input, ok, summary} per tool call, in order
          finished: false,
        };
      }

      const TOOL_LABELS = {
        list_datasets: () => "Asking data catalog expert",
        search_datasets: (inp) =>
          "Asking data catalog expert" +
          (inp && inp.query ? ` — ${inp.query}` : ""),
        get_dataset_schema: (inp) =>
          "Asking schema expert" + (inp && inp.dataset ? ` — ${inp.dataset}` : ""),
        query_dataset: (inp) =>
          "Asking data expert to query" +
          (inp && inp.dataset ? ` ${inp.dataset}` : " data"),
        profile_column: (inp) =>
          "Asking data expert to profile" +
          (inp && inp.dataset && inp.column
            ? ` ${inp.dataset}.${inp.column}`
            : " column"),
        lookup_sql_syntax: (inp) =>
          "Asking SQL expert" +
          (inp && Array.isArray(inp.names) && inp.names.length
            ? ` — ${inp.names.join(", ")}`
            : ""),
        search_docs: (inp) =>
          "Asking documentation expert" +
          (inp && inp.query ? ` — ${inp.query}` : ""),
        validate_sql: () => "Asking SQL expert to check the query",
      };

      function addToolStep(ai, ev) {
        if (!ai.stepsEl) {
          ai.stepsEl = document.createElement("div");
          ai.stepsEl.className = "assistant-steps";
          ai.bubble.insertBefore(ai.stepsEl, ai.working);
        }
        const row = document.createElement("div");
        row.className = "assistant-step-row running";
        const icon = document.createElement("span");
        icon.className = "assistant-step-icon";
        const label = document.createElement("span");
        label.className = "assistant-step-label";
        const labelFn = TOOL_LABELS[ev.name];
        // "Asking schema expert — dataset" reads as the tool, then its
        // argument in parentheses: the action in teal, what it acted on muted.
        const [action, ...argParts] = (labelFn ? labelFn(ev.input) : ev.name).split(" — ");
        label.textContent = action;
        const arg = document.createElement("span");
        arg.className = "assistant-step-arg";
        if (argParts.length) arg.textContent = `(${argParts.join(" — ")})`;
        const detail = document.createElement("span");
        detail.className = "assistant-step-detail";
        row.appendChild(icon);
        row.appendChild(label);
        if (argParts.length) row.appendChild(arg);
        row.appendChild(detail);
        ai.stepsEl.appendChild(row);
        if (ev.id) ai.steps[ev.id] = row;
        scrollToEnd();
      }

      function completeToolStep(ai, ev) {
        const row = ev.id && ai.steps[ev.id];
        if (!row) return;
        row.classList.remove("running");
        row.classList.add(ev.ok ? "ok" : "failed");
        const detail = row.querySelector(".assistant-step-detail");
        if (detail && ev.summary) detail.textContent = ev.summary;
        if (ev.ok && Array.isArray(ev.rows) && ev.rows.length) {
          ai.lastRows = { rows: ev.rows, rowCount: ev.row_count };
          if (ev.id) ai.results[ev.id] = ai.lastRows;
        }
      }

      function appendAiText(ai, text) {
        ai.textParts.push(text);
        const block = document.createElement("div");
        block.className = "assistant-answer-md";
        renderMarkdown(block, text);
        ai.bubble.insertBefore(block, ai.working);
        scrollToEnd();
      }

      function appendAiError(ai, message) {
        const err = document.createElement("div");
        err.className = "assistant-error";
        err.textContent = message;
        ai.bubble.insertBefore(err, ai.working);
        scrollToEnd();
      }

      function finalizeAiMessage(ai) {
        if (ai.finished) return;
        ai.finished = true;
        if (ai.working && ai.working.parentNode)
          ai.working.parentNode.removeChild(ai.working);
        // Only the closing text is "the answer" and gets the tinted card;
        // narration between tool calls stays plain.
        const blocks = ai.bubble.querySelectorAll(".assistant-answer-md");
        if (blocks.length) blocks[blocks.length - 1].classList.add("is-answer");
        // Chart first, then the rows it was drawn from.
        if (ai.chart) drawAiChart(ai);
        if (ai.lastRows)
          renderRowsTable(ai.bubble, ai.lastRows.rows, ai.lastRows.rowCount);
        addAiActions(ai);
        renderFollowups(ai);
        scrollToEnd();
      }

      // One chip, shared by the starter suggestions on an empty thread and by
      // the follow-ups an answer offers. Send glyph so the chip reads as "ask
      // this", matching the composer button. Inline markup, not a nested
      // button — the whole chip is the click target.
      function makeSuggestionChip(text, onClick) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "assistant-suggestion";
        const label = document.createElement("span");
        label.className = "assistant-suggestion-text";
        label.textContent = text;
        chip.appendChild(label);
        chip.insertAdjacentHTML(
          "beforeend",
          '<svg class="assistant-suggestion-send" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M4.698 4.034l16.302 7.966l-16.302 7.966a.503 .503 0 0 1 -.546 -.124a.555 .555 0 0 1 -.12 -.568l2.468 -7.274l-2.468 -7.274a.555 .555 0 0 1 .12 -.568a.503 .503 0 0 1 .546 -.124z" />' +
            '<path d="M6.5 12h14.5" />' +
            "</svg>",
        );
        chip.addEventListener("click", onClick);
        return chip;
      }

      // Follow-ups the service offered for this answer (the `suggestions` SSE
      // event, which most turns don't send). They are an offer about the end
      // of the conversation, so only ever one set is on screen: asking
      // anything clears them, and they are not part of the saved history —
      // a reloaded thread comes back without them rather than with a stale
      // set halfway up.
      function clearFollowups() {
        thread
          .querySelectorAll(".assistant-followups")
          .forEach((el) => el.parentNode.removeChild(el));
      }

      // A click fills the composer rather than asking: the model's guess at
      // the next question is often nearly right (a column value, a filter),
      // and each ask spends a call on the user's own key, so they get to edit
      // it first. Enter sends it as-is.
      function renderFollowups(ai) {
        if (!ai.msg || !Array.isArray(ai.followups) || !ai.followups.length)
          return;
        clearFollowups();
        const row = document.createElement("div");
        row.className = "assistant-followups";
        ai.followups.forEach((text) => {
          if (typeof text !== "string" || !text.trim()) return;
          row.appendChild(
            makeSuggestionChip(text, () => {
              if (busy) return;
              input.value = text;
              autoGrow();
              input.focus();
              input.setSelectionRange(text.length, text.length);
            }),
          );
        });
        if (row.childNodes.length) ai.msg.appendChild(row);
      }

      // No timestamp on this side: an answer always lands moments after the
      // question above it, so stamping both just repeats the same time.
      // Copy hands back the raw markdown the model sent, not the rendered
      // text — that's what pastes usefully into an editor or a ticket.
      // Retry replays the question that produced this answer, which is the
      // preceding user message: same as resuming from there.
      function addAiActions(ai) {
        if (!ai.msg || ai.msg.querySelector(".assistant-msg-actions")) return;
        const actions = msgActionRow(ai.msg);
        actions.appendChild(
          makeMsgAction("copy", "Copy", (e) =>
            copyFromButton(e.currentTarget, ai.textParts.join("\n\n").trim()),
          ),
        );
        let prev = ai.msg.previousElementSibling;
        while (prev && !prev.classList.contains("assistant-msg-user"))
          prev = prev.previousElementSibling;
        if (prev) {
          const question = prev.__histEntry
            ? prev.__histEntry.content
            : (prev.querySelector(".assistant-bubble") || {}).textContent || "";
          if (question) {
            actions.appendChild(
              makeMsgAction(
                "retry",
                "Retry",
                () => resumeFrom(prev, question),
                ai.usedBy ? `used ${ai.usedBy}` : "",
              ),
            );
          }
        }
      }

      // ---- History persistence -------------------------------------------
      function loadHistory() {
        try {
          const raw = localStorage.getItem(HISTORY_KEY);
          const arr = raw ? JSON.parse(raw) : [];
          return Array.isArray(arr)
            ? arr.filter(
                (m) =>
                  m &&
                  (m.role === "user" || m.role === "assistant") &&
                  typeof m.content === "string",
              )
            : [];
        } catch (e) {
          return [];
        }
      }

      function saveHistory() {
        try {
          while (history.length > MAX_HISTORY_MESSAGES) history.shift();
          localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
        } catch (e) {
          /* ignore quota / serialization errors */
        }
      }

      // ---- Recent conversations -------------------------------------------
      // "New conversation" sets the current chat aside rather than deleting
      // it, and the history button reopens what was set aside. Opening one
      // archives whatever is on screen first, so switching never loses a
      // conversation. Storage is localStorage, per browser — see RECENT_KEY.
      function loadRecents() {
        try {
          const arr = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]");
          return Array.isArray(arr)
            ? arr.filter(
                (c) => c && Array.isArray(c.messages) && c.messages.length,
              )
            : [];
        } catch (e) {
          return [];
        }
      }

      function saveRecents(list) {
        try {
          localStorage.setItem(
            RECENT_KEY,
            JSON.stringify(list.slice(0, MAX_RECENT_CONVERSATIONS)),
          );
        } catch (e) {
          /* ignore quota / storage disabled */
        }
      }

      // The first question is what the user remembers a conversation by.
      function conversationTitle(messages) {
        const first = messages.find((m) => m.role === "user");
        const text = (
          (first && (first.display || first.content)) ||
          "Conversation"
        )
          .replace(/\s+/g, " ")
          .trim();
        return text.length > 60 ? text.slice(0, 59) + "\u2026" : text;
      }

      function conversationTime(messages) {
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i] && messages[i].ts) return messages[i].ts;
        }
        return Date.now();
      }

      // Moves the on-screen conversation into recents. No-op when there is
      // nothing to keep, so a New conversation on an empty thread doesn't
      // leave a blank entry behind.
      function archiveCurrent() {
        if (!history.length) return;
        const messages = history.slice();
        const list = loadRecents();
        list.unshift({
          id: "c" + conversationTime(messages) + "-" + list.length,
          ts: conversationTime(messages),
          title: conversationTitle(messages),
          messages,
        });
        saveRecents(list);
      }

      // Paints `messages` into the thread, replacing whatever is there. Used
      // by the reload restore and by opening a recent conversation.
      function renderThread(messages) {
        thread.querySelectorAll(".assistant-msg").forEach((el) => el.remove());
        if (!messages.length) {
          setEmptyVisible(true);
          return;
        }
        setEmptyVisible(false);
        messages.forEach((msg) => {
          if (msg.role === "user") {
            addUserMessage(msg.content, msg);
          } else {
            const ai = createAiMessage();
            ai.usedBy = msg.usedBy || "";
            appendAiText(ai, msg.content);
            finalizeAiMessage(ai);
            if (ai.msg) ai.msg.__histEntry = msg;
          }
        });
        scrollToEnd();
      }

      // ---- Recents view ----------------------------------------------------
      // The list takes over the drawer body rather than floating above it:
      // picking an old conversation is navigation, not a menu choice, and a
      // narrow drawer has no room for a menu wide enough to read questions
      // in. The history button toggles between the two views and stays
      // outlined while the list is the view you are on.
      let recentsOpen = false;

      function setRecentsOpen(open) {
        if (!recentsView) return;
        recentsOpen = open;
        if (open) renderRecentsView();
        recentsView.classList.toggle("hidden", !open);
        thread.classList.toggle("hidden", open);
        // The composer goes with the thread: there is nothing to type into
        // while the list is up.
        if (form) form.classList.toggle("hidden", open);
        if (composerToolbar) composerToolbar.classList.toggle("hidden", open);
        if (historyBtn) {
          historyBtn.setAttribute("aria-pressed", String(open));
          historyBtn.classList.toggle("active", open);
          historyBtn.title = open
            ? "Back to the conversation"
            : "Recent conversations";
        }
        if (!open) input.focus();
      }

      function renderRecentsView() {
        if (!recentsView) return;
        recentsView.innerHTML = "";
        const list = loadRecents();
        if (!list.length) {
          const empty = document.createElement("p");
          empty.className = "assistant-hint assistant-recents-empty";
          empty.textContent =
            "No earlier conversations yet. Starting a new conversation keeps " +
            "the one you were having, and it shows up here.";
          recentsView.appendChild(empty);
        }
        list.forEach((conversation) => {
          const row = document.createElement("div");
          row.className = "assistant-recent-row";
          const openBtn = document.createElement("button");
          openBtn.type = "button";
          openBtn.className = "assistant-recent";
          const title = document.createElement("span");
          title.className = "assistant-recent-title";
          title.textContent = conversation.title;
          const meta = document.createElement("span");
          meta.className = "assistant-recent-meta";
          meta.textContent =
            relativeTime(conversation.ts) +
            " \u00b7 " +
            conversation.messages.length +
            (conversation.messages.length === 1 ? " message" : " messages");
          openBtn.appendChild(title);
          openBtn.appendChild(meta);
          openBtn.title = conversation.title;
          openBtn.addEventListener("click", () => openRecent(conversation.id));
          const del = document.createElement("button");
          del.type = "button";
          del.className = "assistant-recent-delete";
          del.title = "Delete this conversation";
          del.setAttribute("aria-label", "Delete this conversation");
          del.innerHTML =
            '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7l16 0" /><path d="M10 11l0 6" /><path d="M14 11l0 6" /><path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12" /><path d="M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3" /></svg>';
          del.addEventListener("click", () => {
            saveRecents(loadRecents().filter((c) => c.id !== conversation.id));
            renderRecentsView();
          });
          row.appendChild(openBtn);
          row.appendChild(del);
          recentsView.appendChild(row);
        });
        // Always the last thing in the list: leaving without picking an old
        // conversation is the other thing you come here to do, and on a
        // long list the header button has scrolled out of reach.
        const fresh = document.createElement("button");
        fresh.type = "button";
        fresh.className = "assistant-recent-new";
        fresh.innerHTML =
          '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5l0 14" /><path d="M5 12l14 0" /></svg>';
        const freshLabel = document.createElement("span");
        freshLabel.textContent = "New conversation";
        fresh.appendChild(freshLabel);
        fresh.addEventListener("click", newConversation);
        recentsView.appendChild(fresh);
      }

      // Reopening pulls the conversation back out of recents and makes it the
      // live one — it isn't left duplicated in the list, and a later New
      // conversation files it away again with whatever was added to it.
      function openRecent(id) {
        if (busy && controller) controller.abort();
        const list = loadRecents();
        const conversation = list.find((c) => c.id === id);
        if (!conversation) return;
        archiveCurrent();
        saveRecents(loadRecents().filter((c) => c.id !== id));
        history = conversation.messages.slice();
        saveHistory();
        renderThread(history);
        setRecentsOpen(false);
      }

      if (historyBtn && recentsView) {
        historyBtn.addEventListener("click", () => setRecentsOpen(!recentsOpen));
      }

      // ---- Busy / input state ----------------------------------------------
      function setBusy(state) {
        busy = state;
        if (sendBtn) {
          sendBtn.classList.toggle("busy", state);
          sendBtn.setAttribute("aria-label", state ? "Stop" : "Send");
          sendBtn.title = state ? "Stop" : "Send";
        }
      }

      function autoGrow() {
        input.style.height = "auto";
        input.style.height = Math.min(input.scrollHeight, 120) + "px";
      }

      // ---- Auth helpers (same defensive set app.js's fetchWithAuth uses) ---
      const getToken = () =>
        typeof tokenManager !== "undefined" && tokenManager.getAccessToken
          ? tokenManager.getAccessToken()
          : null;

      async function refreshToken() {
        if (typeof tokenManager === "undefined") return;
        const fn =
          tokenManager.requestRefresh ||
          tokenManager.refreshAccessToken ||
          tokenManager.refresh ||
          tokenManager.attemptRefresh ||
          tokenManager.initialize;
        if (typeof fn === "function") {
          try {
            await fn.call(tokenManager);
          } catch (e) {
            /* fall through — caller handles the resulting 401 */
          }
        }
      }

      async function ensureFreshToken() {
        try {
          if (
            typeof tokenManager !== "undefined" &&
            typeof tokenManager.isTokenExpiredOrExpiring === "function" &&
            tokenManager.isTokenExpiredOrExpiring()
          ) {
            await refreshToken();
          }
        } catch (e) {}
      }

      function authHeaders() {
        const headers = { "Content-Type": "application/json" };
        const token = getToken();
        if (token) headers["Authorization"] = `Bearer ${token}`;
        return headers;
      }

      // POST, refreshing the bearer token and retrying once on a 401 (the
      // raw access token is often expired by the time the user asks).
      async function postWithAuth(url, body, signal, extraHeaders) {
        await ensureFreshToken();
        const send = () =>
          fetch(url, {
            method: "POST",
            headers: Object.assign(authHeaders(), extraHeaders),
            body: JSON.stringify(body),
            signal,
          });
        let response = await send();
        if (response.status === 401) {
          await refreshToken();
          response = await send();
        }
        return response;
      }

      // GET counterpart of postWithAuth, used only to list the caller's
      // stored LLM provider credentials for the model picker below.
      async function getWithAuth(url, signal) {
        await ensureFreshToken();
        const send = () => fetch(url, { headers: authHeaders(), signal });
        let response = await send();
        if (response.status === 401) {
          await refreshToken();
          response = await send();
        }
        return response;
      }

      // The chat/query endpoints resolve which provider answers via the
      // X-LLM-Provider header (naming one of the caller's *stored* credentials
      // — no key travels here) and a per-request `model` override in the body
      // riding alongside it. See agent.opteryx's llm_resolver.py.
      function providerHeader() {
        return selectedProvider ? { "X-LLM-Provider": selectedProvider } : {};
      }

      // ---- Model picker (control row under the input) -----------------------
      function providerLabel(name) {
        return (providerCatalog[name] && providerCatalog[name].label) || name;
      }

      function modelLabelFor(provider, model) {
        if (!provider) return "No AI provider";
        if (model) return model;
        const cred = providers.find((p) => p.provider === provider);
        return (cred && cred.model) || providerLabel(provider);
      }

      // Long form for the answer's provenance: the provider's display name
      // plus the model, where modelLabelFor gives just one or the other.
      function answeredByLabel(provider, model) {
        if (!provider) return "";
        const cred = providers.find((p) => p.provider === provider);
        const name = model || (cred && cred.model) || "";
        // Catalog labels carry their own parenthetical ("Anthropic (Claude)")
        // which reads badly nested inside this one's — drop it.
        const vendor = providerLabel(provider).replace(/\s*\([^)]*\)\s*$/, "");
        return name ? `${vendor} ${name}` : vendor;
      }

      function currentModelIcon() {
        return PROVIDER_ICONS[selectedProvider] || "";
      }

      function updateModelLabel() {
        if (modelLabel)
          modelLabel.textContent = modelLabelFor(selectedProvider, selectedModel);
        if (modelIcon) modelIcon.innerHTML = currentModelIcon();
        if (statusProviderIcon) statusProviderIcon.innerHTML = currentModelIcon();
        renderModelMenu();
        updateEffortLabel();
      }

      // ---- Effort picker (Gemini's thinking-budget knob only) ---------------
      function isGeminiActive() {
        return selectedProvider === "gemini";
      }

      function updateEffortLabel() {
        if (effortLabel)
          effortLabel.textContent = "Effort: " + (EFFORT_LABELS[selectedEffort] || "Auto");
        if (effortHost) effortHost.classList.toggle("hidden", !isGeminiActive());
        renderEffortMenu();
      }

      function renderEffortMenu() {
        if (!effortDropdown) return;
        effortDropdown.innerHTML = "";
        [
          [null, "Auto"],
          ["low", "Low"],
          ["medium", "Medium"],
          ["high", "High"],
        ].forEach(([value, label]) => {
          const item = document.createElement("button");
          item.type = "button";
          item.className = "menu__item menu__item--toolbar menu__item--check";
          item.setAttribute("role", "menuitem");
          const content = document.createElement("span");
          content.className = "menu__item-content";
          const text = document.createElement("span");
          text.textContent = label;
          content.appendChild(text);
          item.appendChild(content);
          if (selectedEffort === value) {
            const check = document.createElement("span");
            check.className = "menu__item-check";
            check.textContent = "✓";
            item.appendChild(check);
          }
          item.addEventListener("click", (e) => {
            e.stopPropagation();
            selectedEffort = value;
            updateEffortLabel();
            effortDropdown.classList.add("hidden");
          });
          effortDropdown.appendChild(item);
        });
      }

      // Opens Settings on the AI Providers tab — shared by the model picker's
      // "Configure providers…" item and the footer status-bar provider icon.
      // Matches the username-dropdown Settings link (app.js's settingsBtn
      // handler): try the SPA router first, else a full-page navigation —
      // not the iframe-embedded panel (openSettingsPanel/opteryx:open-settings
      // above), which is a separate, little-used path elsewhere in the app.
      function openProviderSettings() {
        try {
          const oldRoute =
            window.__opteryxCurrentRoute ||
            (window.location.hash || "").replace(/^#/, "") ||
            "home";
          if (typeof window.render_route === "function") {
            window.render_route("/studio/settings", oldRoute, "settings");
            window.location.hash = "settings";
            return;
          }
        } catch (e) {
          /* fall through to full-page navigation */
        }
        const params = new URLSearchParams({ section: "providers" });
        const here = new URLSearchParams(window.location.search);
        ["dev", "debug"].forEach((flag) => {
          const v = here.get(flag);
          if (v) params.set(flag, v);
        });
        window.location.href = `/studio/settings.html?${params.toString()}`;
      }

      function renderModelMenu() {
        if (!modelDropdown) return;
        modelDropdown.innerHTML = "";

        const addItem = (label, isSelected, onClick, icon) => {
          const item = document.createElement("button");
          item.type = "button";
          item.className = "menu__item menu__item--toolbar menu__item--check";
          item.setAttribute("role", "menuitem");
          // A single wrapper for icon+label keeps the button to exactly two
          // top-level flex children (this wrapper, the checkmark) so
          // .menu__item--check's justify-content:space-between still just
          // pins the checkmark to the right rather than spreading all three.
          const content = document.createElement("span");
          content.className = "menu__item-content";
          if (icon) {
            const iconEl = document.createElement("span");
            iconEl.className = "menu__item-icon";
            iconEl.innerHTML = icon;
            content.appendChild(iconEl);
          }
          const text = document.createElement("span");
          text.textContent = label;
          content.appendChild(text);
          item.appendChild(content);
          if (isSelected) {
            const check = document.createElement("span");
            check.className = "menu__item-check";
            check.textContent = "✓";
            item.appendChild(check);
          }
          item.addEventListener("click", (e) => {
            e.stopPropagation();
            onClick();
            modelDropdown.classList.add("hidden");
          });
          modelDropdown.appendChild(item);
        };

        providers.forEach((cred) => {
          const sectionLabel = document.createElement("div");
          sectionLabel.className = "menu__section-label";
          sectionLabel.textContent = providerLabel(cred.provider);
          modelDropdown.appendChild(sectionLabel);

          const catalogModels =
            (providerCatalog[cred.provider] && providerCatalog[cred.provider].models) || [];
          const models = new Set(catalogModels);
          models.add(cred.model || "Default model");

          models.forEach((model) => {
            const isCredDefault = model === (cred.model || "Default model");
            const isSelected =
              selectedProvider === cred.provider &&
              (selectedModel ? selectedModel === model : isCredDefault);
            addItem(
              model,
              isSelected,
              () => {
                selectedProvider = cred.provider;
                // No override needed when the pick matches the credential's own
                // configured default — omit `model` from the request body.
                selectedModel = isCredDefault ? null : model;
                updateModelLabel();
              },
              PROVIDER_ICONS[cred.provider],
            );
          });
        });

        const divider = document.createElement("div");
        divider.className = "menu__divider";
        modelDropdown.appendChild(divider);
        addItem("Configure providers…", false, openProviderSettings);
      }

      // Everything AI in the studio hangs off the caller having at least one
      // stored provider key — there is no first-party model behind it. With
      // none, the Assistant rail button and the footer provider indicator are
      // hidden outright rather than left to open a drawer that can only error.
      //
      // The answer is memoised so a returning user with a key doesn't watch
      // the footer reflow on every load while GET /v1/llm/credentials is in
      // flight; the live response always wins once it lands.
      const AI_AVAILABLE_KEY = "opteryx_ai_provider_available";

      function setAiAvailability(available) {
        if (aiProviderAvailable === available) return;
        aiProviderAvailable = available;
        syncErrorHelpButton();
        const railBtn = document.getElementById("rail-assistant");
        if (railBtn && !aiProviderAvailable && railBtn.classList.contains("active")) {
          // Toggle it off through its own handler (delegated on .status-bar)
          // so the right rail collapses and the saved layout follows — has to
          // happen while the button is still visible and clickable.
          railBtn.click();
        }
        if (railBtn) railBtn.classList.toggle("hidden", !aiProviderAvailable);
        if (statusProviderBtn)
          statusProviderBtn.classList.toggle("hidden", !aiProviderAvailable);
        // Its leading divider goes with it — a rule with nothing on its right
        // would read as a separator against the rail's own border.
        if (statusProviderDivider)
          statusProviderDivider.classList.toggle("hidden", !aiProviderAvailable);
        // The footer guide in the results empty state names these controls, so
        // it has to be rebuilt when they appear or disappear. Only while the
        // empty state is what's on screen — never over real results.
        // Matched on data-placeholder, not .results-empty-state: the
        // executing state shares that class and must not be replaced.
        if (showingResultsPlaceholder()) {
          renderResultsEmptyState();
        }
      }

      async function fetchProviders() {
        try {
          const [credsResponse, catalogResponse] = await Promise.all([
            getWithAuth(CREDENTIALS_ENDPOINT),
            getWithAuth(PROVIDERS_ENDPOINT),
          ]);
          if (credsResponse.ok) {
            const data = await credsResponse.json();
            providers = Array.isArray(data && data.credentials) ? data.credentials : [];
            try {
              localStorage.setItem(
                AI_AVAILABLE_KEY,
                providers.length ? "1" : "0",
              );
            } catch (e) {
              /* private mode — the memo is an optimisation, not state */
            }
            // Preselect whichever provider the caller has marked as their
            // default (Settings -> AI Providers -> "Set as default") so the
            // picker opens already pointed at it, falling back to the first
            // stored key. Only on this initial fetch — don't clobber a choice
            // the user has already made mid-session.
            if (!selectedProvider && providers.length) {
              const def = providers.find((p) => p.is_default);
              selectedProvider = (def || providers[0]).provider;
            }
          }
          if (catalogResponse.ok) {
            const data = await catalogResponse.json();
            const list = Array.isArray(data && data.providers) ? data.providers : [];
            providerCatalog = {};
            list.forEach((p) => {
              providerCatalog[p.name] = {
                label: p.label,
                models: p.models || [],
                requiresBaseUrl: !!p.requires_base_url,
              };
            });
          }
        } catch (e) {
          providers = [];
        } finally {
          updateModelLabel();
          setAiAvailability(providers.length > 0);
        }
      }

      // ---- Streaming chat ---------------------------------------------------
      function editorContext() {
        if (!attachEditorContext) return null;
        try {
          const sql = editor ? editor.getValue() : "";
          return sql && sql.trim() ? { sql: sql.slice(0, 32000) } : null;
        } catch (e) {
          return null;
        }
      }

      // Anthropic and Gemini both reject a message list whose roles don't
      // alternate, and history can now hold two user turns in a row (a stopped
      // or failed question, then the next one). Merge those into a single turn
      // so the abandoned question still reaches the model as context.
      function coalesceTurns(messages) {
        return messages.reduce((out, m) => {
          const prev = out[out.length - 1];
          const tools = Array.isArray(m.tools) ? m.tools : [];
          if (prev && prev.role === m.role) {
            prev.content += "\n\n" + m.content;
            if (tools.length) prev.tools = (prev.tools || []).concat(tools);
            return out;
          }
          const turn = { role: m.role, content: m.content };
          if (tools.length) turn.tools = tools.slice();
          out.push(turn);
          return out;
        }, []);
      }

      // One line per tool call behind an answer — what was called with what,
      // and how it came out — kept on the history entry and sent back with
      // it. Without it the model sees its earlier answers as bare text, finds
      // no query behind their figures, and "corrects" itself by retracting
      // numbers it really did fetch. Rows are left out: the call and its
      // outcome are what lets it trust (or re-run) a figure, and rows would
      // eat the context.
      const MAX_TOOL_NOTES = 12;
      const MAX_TOOL_NOTE_CHARS = 400;
      function toolNotes(ai) {
        return ai.toolLog.slice(-MAX_TOOL_NOTES).map((c) => {
          let args = "";
          try {
            args = JSON.stringify(c.input || {});
          } catch (e) {}
          const outcome =
            c.ok === undefined ? "no result" : c.ok ? "ok" : "failed";
          const note =
            `${c.name}(${args}) → ${outcome}` +
            (c.summary ? `: ${c.summary}` : "");
          return note.length > MAX_TOOL_NOTE_CHARS
            ? note.slice(0, MAX_TOOL_NOTE_CHARS - 1) + "…"
            : note;
        });
      }

      async function streamChat(ai, signal) {
        const payload = {
          // `ts` is ours, for the thread's "2 mins ago" labels — the service
          // takes role/content pairs (plus an assistant turn's `tools`
          // notes), so it stops here.
          messages: coalesceTurns(history.slice(-MAX_TURNS_SENT)),
          context: editorContext(),
        };
        if (selectedModel) payload.model = selectedModel;
        // Only meaningful (and only honoured) when Gemini is the active
        // provider — see GeminiProvider._chat_once — so only send it then.
        if (selectedEffort && isGeminiActive()) payload.effort = selectedEffort;
        const response = await postWithAuth(
          CHAT_ENDPOINT,
          payload,
          signal,
          providerHeader(),
        );

        // Older service deployments only expose /v1/query.
        if (response.status === 404 || response.status === 405) {
          return legacyAsk(ai, signal);
        }
        if (!response.ok || !response.body) {
          throw new Error(await describeHttpError(response));
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let sep;
          while ((sep = buffer.indexOf("\n\n")) !== -1) {
            const chunk = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            handleSseChunk(ai, chunk);
          }
        }
        finalizeAiMessage(ai);
      }

      function handleSseChunk(ai, chunk) {
        const line = chunk
          .split("\n")
          .find((l) => l.startsWith("data: "));
        if (!line) return; // heartbeat comment
        let ev;
        try {
          ev = JSON.parse(line.slice(6));
        } catch (e) {
          return;
        }
        switch (ev.type) {
          case "text":
            if (ev.text) appendAiText(ai, ev.text);
            break;
          case "tool_use":
            addToolStep(ai, ev);
            ai.toolLog.push({ id: ev.id, name: ev.name, input: ev.input });
            break;
          case "tool_result": {
            completeToolStep(ai, ev);
            const call = ai.toolLog.find((c) => c.id === ev.id);
            if (call) {
              call.ok = !!ev.ok;
              call.summary = ev.summary || "";
            }
            break;
          }
          case "chart":
            ai.chart = ev;
            break;
          case "suggestions":
            if (Array.isArray(ev.questions)) ai.followups = ev.questions;
            break;
          case "error":
            appendAiError(ai, ev.message || "Something went wrong.");
            break;
          case "start":
            if (ev.model || ev.provider)
              ai.usedBy = answeredByLabel(
                ev.provider || selectedProvider,
                ev.model,
              );
            break;
          case "done":
          default:
            break;
        }
      }

      async function describeHttpError(response) {
        let detail = "";
        try {
          const body = await response.json();
          detail = body && (body.detail || body.message || body.error);
          if (detail && typeof detail !== "string")
            detail = JSON.stringify(detail);
        } catch (e) {}
        return detail
          ? `${response.status}: ${detail}`
          : `${response.status} ${response.statusText}`;
      }

      // Fallback for service deployments that predate /v1/chat.
      async function legacyAsk(ai, signal) {
        const question = history[history.length - 1].content;
        const body = { question, max_rows: 100 };
        if (selectedModel) body.model = selectedModel;
        const response = await postWithAuth(
          LEGACY_ENDPOINT,
          body,
          signal,
          providerHeader(),
        );
        if (!response.ok) throw new Error(await describeHttpError(response));
        const result = await response.json();
        if (result.answer) appendAiText(ai, result.answer);
        if (Array.isArray(result.data) && result.data.length) {
          ai.lastRows = { rows: result.data, rowCount: result.row_count };
        }
        if (result.error) appendAiError(ai, result.error);
        finalizeAiMessage(ai);
      }

      // ---- Ask flow -----------------------------------------------------------
      async function ask(question, display) {
        clearFollowups();
        const userEntry = { role: "user", content: question, ts: Date.now() };
        if (display) userEntry.display = display;
        addUserMessage(question, userEntry);
        history.push(userEntry);
        const ai = createAiMessage();
        // What we're about to ask. The service may name something more
        // specific in its `start` event, which wins.
        ai.usedBy = answeredByLabel(selectedProvider, selectedModel);
        controller =
          typeof AbortController !== "undefined" ? new AbortController() : null;
        setBusy(true);
        try {
          await streamChat(ai, controller ? controller.signal : undefined);
        } catch (error) {
          if (error && error.name === "AbortError") {
            appendAiError(ai, "Stopped.");
          } else {
            appendAiError(
              ai,
              "Couldn't get an answer: " +
                (error && error.message ? error.message : String(error)),
            );
          }
          finalizeAiMessage(ai);
        } finally {
          const answer = ai.textParts.join("\n\n").trim();
          if (answer) {
            const aiEntry = { role: "assistant", content: answer };
            // Kept on the entry so the provenance survives a reload. The
            // service sees role/content and the tool notes — see streamChat.
            if (ai.usedBy) aiEntry.usedBy = ai.usedBy;
            const notes = toolNotes(ai);
            if (notes.length) aiEntry.tools = notes;
            history.push(aiEntry);
            if (ai.msg) ai.msg.__histEntry = aiEntry;
          }
          // A stopped or failed turn keeps its question in history. It used to
          // be popped here, to avoid sending two user turns in a row — but the
          // question stayed on screen, so the next message was answered
          // against whatever conversation preceded it: stop a question about
          // pypi, ask "write me a query for that", and the model answers about
          // the DNS query two turns back, because pypi was never in its
          // context. The thread and the model now always agree; role
          // alternation is handled where the payload is built instead.

          saveHistory();
          controller = null;
          setBusy(false);
          input.focus();
        }
      }

      // ---- Restore prior conversation on load ------------------------------
      (function restore() {
        history = loadHistory();
        if (!history.length) return;
        renderThread(history);
      })();

      // Another account's conversations were removed from this browser
      // (account-storage.js) after the thread above was drawn from them: drop
      // them from the page too, without filing them into recents.
      document.addEventListener("opteryx:account-storage-cleared", () => {
        if (busy && controller) controller.abort();
        history = [];
        thread.querySelectorAll(".assistant-msg").forEach((el) => el.remove());
        setEmptyVisible(true);
        setRecentsOpen(false);
      });

      // ---- Starter suggestions -----------------------------------------------
      if (suggestionsEl) {
        SUGGESTIONS.forEach((text) => {
          suggestionsEl.appendChild(
            makeSuggestionChip(text, () => {
              if (busy) return;
              input.value = "";
              ask(text);
            }),
          );
        });
      }

      // ---- Wire up the form ----------------------------------------------------
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        if (busy) {
          // The send button doubles as a stop button while streaming.
          if (controller) controller.abort();
          return;
        }
        const question = input.value.trim();
        if (!question) return;
        if (question.toLowerCase() === "/clear") {
          input.value = "";
          autoGrow();
          hideSlashSuggestion();
          newConversation();
          return;
        }
        input.value = "";
        autoGrow();
        hideSlashSuggestion();
        ask(question);
      });

      input.addEventListener("input", () => {
        autoGrow();
        const val = input.value;
        if (val && val.startsWith("/") && "/clear".startsWith(val)) {
          showSlashSuggestion();
        } else {
          hideSlashSuggestion();
        }
      });
      input.addEventListener("keydown", (e) => {
        if (e.key === "Tab" && slashSuggestionEl) {
          // Tab only fills in the command text — Enter (or clicking the
          // suggestion) is what actually runs it.
          e.preventDefault();
          input.value = SLASH_COMMANDS[0].name;
          autoGrow();
          hideSlashSuggestion();
        } else if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          // Suggestion visible -> Enter completes it directly, regardless of
          // how much of "/clear" has been typed so far.
          if (slashSuggestionEl) {
            input.value = "";
            autoGrow();
            hideSlashSuggestion();
            newConversation();
            return;
          }
          form.dispatchEvent(new Event("submit", { cancelable: true }));
        } else if (e.key === "Escape" && slashSuggestionEl) {
          hideSlashSuggestion();
        }
      });

      // ⌘⇧K / Ctrl⇧K — same action as the /clear command and the New
      // conversation button, only while the assistant drawer is open.
      document.addEventListener("keydown", (e) => {
        const isClearShortcut =
          (e.metaKey || e.ctrlKey) &&
          e.shiftKey &&
          e.key.toLowerCase() === "k";
        if (!isClearShortcut) return;
        const drawer = document.getElementById("drawer-assistant");
        if (!drawer || drawer.classList.contains("hidden")) return;
        e.preventDefault();
        newConversation();
      });

      // Shared by the New conversation button (in the header and at the foot
      // of the recents list), the /clear slash command, and the ⌘⇧K / Ctrl⇧K
      // shortcut. The conversation is filed into recents rather than thrown
      // away — nothing here is destructive.
      function newConversation() {
        if (busy && controller) controller.abort();
        archiveCurrent();
        history = [];
        try {
          localStorage.removeItem(HISTORY_KEY);
          localStorage.removeItem("opteryx_ai_history"); // pre-chat format
        } catch (e) {}
        thread.querySelectorAll(".assistant-msg").forEach((el) => el.remove());
        setEmptyVisible(true);
        // Started from the recents list, this is also how you get back to a
        // thread — so leave the list behind rather than clearing under it.
        setRecentsOpen(false);
        // Deliberately NOT resetting selectedProvider/selectedModel/selectedEffort
        // here — the model/effort choice is a standing preference, not part of
        // the conversation being cleared.
        hideSlashSuggestion();
        input.focus();
      }

      if (clearBtn) {
        clearBtn.addEventListener("click", newConversation);
      }

      // ---- "Attach editor query" toggle -------------------------------------
      // The title is the only place that says what the state means, so it
      // carries the whole sentence rather than just naming the control.
      function updateContextToggle() {
        if (!contextBtn) return;
        contextBtn.setAttribute("aria-pressed", String(attachEditorContext));
        contextBtn.title = attachEditorContext
          ? "Editor query attached — the assistant can see the SQL in your editor"
          : "Editor query not attached — the assistant only sees this conversation";
      }
      // Ask a question from outside this closure — the editor menu's
      // "Explain" item. `withEditorContext` turns the attach-editor-query
      // toggle ON when it is off, because "explain the query in my editor"
      // answers nothing without the query: the flip is persisted exactly as
      // if the toggle had been clicked, so the change is visible in the
      // control rather than a hidden per-question override.
      // `display` swaps the user bubble's text for something shorter than the
      // prompt actually sent — for prompts that embed an error and a query.
      window.OpteryxAssistantAsk = function (question, opts) {
        if (!question || busy) return false;
        // A fresh thread, so the answer is about the query in the editor now
        // and not coloured by whatever was being discussed before. Non-
        // destructive: newConversation files the old thread into recents,
        // and no-ops on an already-empty one.
        if (opts && opts.newConversation) newConversation();
        if (opts && opts.withEditorContext && !attachEditorContext) {
          attachEditorContext = true;
          try {
            localStorage.setItem(ATTACH_CONTEXT_KEY, "on");
          } catch (e) {
            /* private mode / storage disabled — the flag still applies now */
          }
          updateContextToggle();
        }
        input.value = "";
        ask(question, opts && opts.display);
        return true;
      };

      if (contextBtn) {
        updateContextToggle();
        contextBtn.addEventListener("click", () => {
          attachEditorContext = !attachEditorContext;
          try {
            localStorage.setItem(
              ATTACH_CONTEXT_KEY,
              attachEditorContext ? "on" : "off",
            );
          } catch (e) {
            /* ignore quota / storage disabled */
          }
          updateContextToggle();
        });
      }

      // /clear slash command + "/" suggestion. Single-command for now — a
      // literal prefix check is simpler and clearer than a parser for one case.
      const SLASH_COMMANDS = [
        { name: "/clear", description: "Start a new conversation" },
      ];
      let slashSuggestionEl = null;

      function hideSlashSuggestion() {
        if (slashSuggestionEl) {
          slashSuggestionEl.remove();
          slashSuggestionEl = null;
        }
      }

      function showSlashSuggestion() {
        hideSlashSuggestion();
        const cmd = SLASH_COMMANDS[0];
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "assistant-slash-suggestion";
        chip.innerHTML = `<span class="assistant-slash-name">${cmd.name}</span><span class="assistant-slash-desc">${cmd.description}</span>`;
        chip.addEventListener("mousedown", (e) => {
          // mousedown (not click) so this fires before the textarea's blur.
          e.preventDefault();
          input.value = "";
          autoGrow();
          hideSlashSuggestion();
          newConversation();
        });
        form.parentElement.insertBefore(chip, form);
        slashSuggestionEl = chip;
      }

      if (modelBtn && modelDropdown && modelHost) {
        modelBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          modelDropdown.classList.toggle("hidden");
        });
        document.addEventListener("click", (e) => {
          if (
            !modelDropdown.classList.contains("hidden") &&
            !modelHost.contains(e.target)
          ) {
            modelDropdown.classList.add("hidden");
          }
        });
        updateModelLabel();
        fetchProviders();
      }

      if (effortBtn && effortDropdown && effortHost) {
        effortBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          effortDropdown.classList.toggle("hidden");
        });
        document.addEventListener("click", (e) => {
          if (
            !effortDropdown.classList.contains("hidden") &&
            !effortHost.contains(e.target)
          ) {
            effortDropdown.classList.add("hidden");
          }
        });
      }

      if (statusProviderBtn) {
        statusProviderBtn.addEventListener("click", openProviderSettings);
      }

      // Both AI controls ship hidden in the markup, so a first-time visitor
      // never sees them flicker in and out. Show them straight away for a
      // returning user we last saw with a key — fetchProviders() corrects
      // either way as soon as it lands.
      try {
        if (localStorage.getItem(AI_AVAILABLE_KEY) === "1") {
          setAiAvailability(true);
        }
      } catch (e) {
        /* private mode — fall through to the fetch */
      }

      // Settings writes the same key whenever it renders the provider list,
      // and `storage` fires in every OTHER same-origin window — which covers
      // the case that would otherwise strand the footer: Settings opened as
      // an iframe inside Studio (openSettingsPanel), where adding the first
      // key never reloads this page. Re-fetch rather than trusting the flag,
      // so the model picker picks up the new credential too.
      window.addEventListener("storage", (e) => {
        if (e && e.key === AI_AVAILABLE_KEY) fetchProviders();
      });
    })();

    // Escape closes the Learn drawer, but only when focus is inside it, and
    // through the rail button like the close button does. This used to hide
    // #sql-reference-panel on ANY Escape (dismissing autocomplete, leaving
    // the editor) and retitle the header "SQL Reference", which left the
    // drawer open with a header and a blank body that reopening never fixed.
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      const pane = document.getElementById("drawer-help");
      if (!pane || !pane.contains(document.activeElement)) return;
      const railHelp = document.getElementById("rail-help");
      if (railHelp && railHelp.classList.contains("active")) railHelp.click();
    });

    // Listen for messages from import-dataset window to populate query
    window.addEventListener("message", (event) => {
      // Only trust same-origin senders — any embedding frame could otherwise
      // post {type:"populate-query"} and drive the editor.
      if (event.origin !== window.location.origin) return;
      if (
        event.data &&
        event.data.type === "populate-query" &&
        event.data.query
      ) {
        try {
          // Use the query directly - newlines should already be correct
          const query = event.data.query;
          if (editor) {
            editor.setValue(query);
            editor.focus();
          } else {
            console.error("Editor not available");
          }
        } catch (err) {
          console.error("Failed to populate query:", err);
        }
      }
    });

    loadRecentQueries(currentRecentFilter, {
      showLoading: true,
      replaceCache: true,
    }).then(() => {
      // History is known now (or failed to load): settle the Results
      // placeholder the initial render deferred — see renderResultsEmptyState.
      recentsSettled = true;
      if (showingResultsPlaceholder()) renderResultsEmptyState();
      scheduleRecentPoll(
        countRunningQueries() > 0
          ? RECENT_POLL_ACTIVE_MS
          : RECENT_POLL_IDLE_MS,
      );
    });
  }
})();
