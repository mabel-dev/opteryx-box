/**
 * Open a dataset — or a query — in Power BI, Excel or Google Sheets, through
 * the OData feed.
 *
 * Nothing is exported: each tool reads the live feed at odata.opteryx.app and
 * refreshes from it.
 *
 *   - Power BI: a .pbids file, which opens Power BI Desktop already connected
 *     to the feed.
 *   - Excel: Data → Get Data → From OData Feed, given the feed URL. There is
 *     no simple one-click file for Excel; its Power Query connections live in
 *     a binary "DataMashup" part, so the steps are shown instead.
 *   - Google Sheets: =IMPORTDATA() over the feed's CSV form ($format=csv, a
 *     text/csv rendering of the same page that odata.opteryx serves for
 *     spreadsheets). IMPORTDATA can't send credentials, so this only works
 *     for data anyone can read — `public`, or anything published to `anonymous`.
 *
 * Private data in Power BI and Excel uses HTTP Basic auth: an access token's
 * client ID as the user name, the token itself as the password (see
 * docs: guides/querying-via-odata, Authentication).
 *
 * Two entry points:
 *   - show(fqn): Studio's dataset ⋮ menu ("Open in Excel / Power BI"). The
 *     URLs and the .pbids content are mirrored by scripts/build_dataset_pages.py.
 *   - showQuery(opts): the editor ⋮ menu's "Connect a tool". The editor's SQL
 *     goes to odata.opteryx's POST /$translate, which answers with the feed
 *     URL that returns exactly the same rows — or why there is none, in which
 *     case the dialog offers to save the query as a view, which always has a
 *     feed. See ODATA-SHARE-DESIGN.md.
 */
(function () {
  "use strict";

  var ODATA_BASE = "https://odata.opteryx.app/api/v4";
  var ANONYMOUS_WORKSPACES = ["public"];
  var DOCS_URL = "https://docs.opteryx.app/docs/guides/querying-via-odata";
  // The row route's largest page (ODATA_MAX_TOP). Sheets reads one page only.
  var MAX_TOP = 25000;
  // Refusals where saving as a view would fail the same way: the SQL itself
  // doesn't run, or isn't a query.
  var NO_VIEW_FALLBACK = ["invalid", "permission", "not_a_query", "statements"];

  function parts(fqn) {
    var p = String(fqn || "").split(".");
    return p.length === 3 && p.every(Boolean) ? p : null;
  }

  function feedUrl(fqn) {
    var p = parts(fqn);
    return p ? ODATA_BASE + "/" + p.map(encodeURIComponent).join("/") : "";
  }

  // `url` with one more query option, whether or not it already has some.
  function withOption(url, option) {
    return url + (url.indexOf("?") === -1 ? "?" : "&") + option;
  }

  function csvUrl(fqn) {
    var feed = feedUrl(fqn);
    return feed ? withOption(feed, "$format=csv") : "";
  }

  function isAnonymousWorkspace(workspace) {
    return ANONYMOUS_WORKSPACES.indexOf(String(workspace || "").toLowerCase()) !== -1;
  }

  function isAnonymous(fqn) {
    var p = parts(fqn);
    return !!p && isAnonymousWorkspace(p[0]);
  }

  // Power BI data source file (.pbids): a JSON connection description that
  // Power BI Desktop opens straight into the OData connector.
  function pbidsFor(url) {
    return JSON.stringify(
      {
        version: "0.1",
        connections: [
          {
            details: { protocol: "odata", address: { url: url } },
            options: {},
            mode: null,
          },
        ],
      },
      null,
      2,
    );
  }

  function pbids(fqn) {
    return pbidsFor(feedUrl(fqn));
  }

  function downloadPbidsFor(url, filename) {
    var blob = new Blob([pbidsFor(url)], { type: "application/octet-stream" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(a.href);
      a.remove();
    }, 0);
  }

  function downloadPbids(fqn) {
    downloadPbidsFor(feedUrl(fqn), String(fqn).replace(/\./g, "_") + ".pbids");
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function copy(text) {
    if (typeof window.copyTextToClipboard === "function") return window.copyTextToClipboard(text);
    if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(text);
    return Promise.reject(new Error("Clipboard unavailable"));
  }

  // A read-only value with a Copy button beside it.
  function copyRow(value) {
    var row = el("div", "sc-copy-row");
    var input = el("input", "load-sample-scale mono sc-copy-value");
    input.type = "text";
    input.readOnly = true;
    input.value = value;
    input.addEventListener("focus", function () {
      input.select();
    });
    var btn = el("button", "icon-btn sc-copy-btn");
    btn.type = "button";
    btn.title = "Copy the URL";
    btn.setAttribute("aria-label", "Copy the URL");
    var glyph = el("span", "icon");
    glyph.setAttribute("aria-hidden", "true");
    btn.appendChild(glyph);
    setGlyph(glyph, "action-copy", 16);
    btn.addEventListener("click", function () {
      copy(value).then(
        function () {
          setGlyph(glyph, "check-lg", 16);
          btn.title = "Copied";
          setTimeout(function () {
            setGlyph(glyph, "action-copy", 16);
            btn.title = "Copy the URL";
          }, 1500);
        },
        function () {
          input.focus();
        },
      );
    });
    row.appendChild(input);
    row.appendChild(btn);
    return row;
  }

  // Icons come from app.js's window.setIcon, which may not be there yet.
  function setGlyph(node, name, size) {
    if (typeof window.setIcon === "function") window.setIcon(node, name, size);
  }

  function section(body, title, intro, icon) {
    var h = el("h5", "sc-heading");
    if (icon) {
      var tile = el("span", "sc-heading-icon");
      tile.setAttribute("aria-hidden", "true");
      setGlyph(tile, icon, 18);
      h.appendChild(tile);
    }
    h.appendChild(el("span", null, title));
    body.appendChild(h);
    if (intro) body.appendChild(el("p", "save-dataset-note sc-intro", intro));
  }

  function note(body, text) {
    body.appendChild(el("p", "save-dataset-note sc-intro", text));
  }

  /* The dialog shell (Load sample / Connect a bucket). Returns its body, to
     fill, and close(). */
  function openDialog(titleText) {
    var existing = document.querySelector(".sc-overlay");
    if (existing) existing.remove();

    var overlay = el("div", "overlay load-sample-overlay sc-overlay");
    var card = el("div", "ai-card load-sample-card sc-card");
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-modal", "true");
    card.setAttribute("aria-labelledby", "sc-title");
    var onKeydown = function (e) {
      if (e.key === "Escape") close();
    };
    function close() {
      overlay.remove();
      document.removeEventListener("keydown", onKeydown);
    }
    overlay.addEventListener("click", close);
    card.addEventListener("click", function (e) {
      e.stopPropagation();
    });
    document.addEventListener("keydown", onKeydown);

    var head = el("div", "ai-card-head");
    var title = el("h4", null, titleText);
    title.id = "sc-title";
    head.appendChild(title);

    var body = el("div", "ai-card-body sc-body");

    var foot = el("div", "ai-card-foot");
    var actions = el("div", "value-card-actions");
    var docs = el("a", "cb-docs", "How the feed works");
    docs.href = DOCS_URL;
    docs.target = "_blank";
    docs.rel = "noopener noreferrer";
    var done = el("button", "btn btn-navy-outline", "Close");
    done.type = "button";
    done.addEventListener("click", close);
    actions.appendChild(docs);
    actions.appendChild(done);
    foot.appendChild(actions);

    card.appendChild(head);
    card.appendChild(body);
    card.appendChild(foot);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    done.focus();
    return { body: body, close: close, overlay: overlay };
  }

  /* Power BI, Excel and Sheets for one feed URL. `sheetsCsv` is the CSV URL
     Sheets imports, or null when Sheets can't read this feed. */
  function renderTargets(body, opts) {
    section(
      body,
      "Power BI Desktop",
      "Download a connection file and open it: Power BI starts already connected to this " +
        opts.noun +
        ".",
      "tab-charts",
    );
    var pbiBtn = el("button", "btn btn-navy-outline", "Download .pbids");
    pbiBtn.type = "button";
    pbiBtn.addEventListener("click", function () {
      downloadPbidsFor(opts.feed, opts.pbidsName);
    });
    body.appendChild(pbiBtn);

    section(body, "Excel", "Data → Get Data → From Other Sources → From OData Feed, then paste:", "file-spreadsheet");
    body.appendChild(copyRow(opts.feed));

    if (!opts.anonymous) {
      var auth = el("p", "save-dataset-note sc-intro");
      auth.appendChild(
        document.createTextNode(
          "When Power BI or Excel asks how to sign in, choose Basic: an access token's client ID as the user name and the token as the password. ",
        ),
      );
      var tokens = el("a", null, "Create an access token");
      tokens.href = "/studio/settings.html?section=tokens";
      auth.appendChild(tokens);
      body.appendChild(auth);
    } else {
      note(body, "No sign-in needed: choose Anonymous if asked.");
    }

    section(body, "Google Sheets", null, "object-table");
    if (opts.anonymous) {
      note(body, opts.sheetsNote || "Paste into a cell. Sheets re-imports it about once an hour.");
      body.appendChild(copyRow('=IMPORTDATA("' + opts.sheetsCsv + '")'));
    } else {
      note(
        body,
        "Not for this " +
          opts.noun +
          ": Sheets can't sign in, so it can only import data anyone can read. Use Excel or Power BI, or copy results from the grid.",
      );
    }
  }

  /* Studio dialog for a dataset. */
  function show(fqn) {
    if (!parts(fqn)) return;
    var dialog = openDialog("Read " + fqn + " live in Power BI or Excel");
    dialog.body.appendChild(
      el(
        "p",
        null,
        "Each of these reads the live OData feed, so a refresh in the tool picks up new data. Nothing is exported.",
      ),
    );
    renderTargets(dialog.body, {
      noun: "dataset",
      feed: feedUrl(fqn),
      pbidsName: String(fqn).replace(/\./g, "_") + ".pbids",
      anonymous: isAnonymous(fqn),
      sheetsCsv: csvUrl(fqn),
    });
  }

  // The engine's messages carry Markdown emphasis for the editor's error panel.
  function plain(text) {
    return String(text || "").replace(/\*\*?([^*]+)\*\*?/g, "$1");
  }

  // `/api/v4/ws/coll/ds?…` against the OData service's own origin.
  function absoluteFeed(path, base) {
    try {
      return new URL(path, base || ODATA_BASE).href;
    } catch (e) {
      return ODATA_BASE.replace(/\/api\/v4\/?$/, "") + path;
    }
  }

  function renderTranslated(body, answer, base) {
    var feed = absoluteFeed(answer.path, base);
    var params = answer.params || {};
    var entity = String(answer.entity || "");
    var workspace = entity.split("/")[0];
    var anonymous = isAnonymousWorkspace(workspace);

    body.appendChild(
      el(
        "p",
        null,
        "This query reads one dataset, so it can be read as a feed: the URL below returns exactly the rows the query returns, read live on each refresh. Nothing is exported.",
      ),
    );

    var keys = Object.keys(params);
    if (keys.length) {
      var list = el("dl", "sc-options mono");
      keys.forEach(function (key) {
        list.appendChild(el("dt", null, key));
        list.appendChild(el("dd", null, params[key]));
      });
      body.appendChild(list);
    }

    if ("$top" in params && !("$orderby" in params)) {
      note(
        body,
        "There's no ORDER BY, so which rows a LIMIT keeps can change between refreshes, in a feed as in SQL.",
      );
    }
    if (workspace.toLowerCase() === "platform") {
      note(body, "Rows here are filtered to the reader's own account, so each person who opens this feed sees their own.");
    }

    // Sheets reads one page of the feed; ask for the largest one when the
    // query doesn't set its own.
    var sheetsCsv = withOption(feed, "$format=csv");
    var sheetsNote = null;
    if (!("$top" in params)) {
      sheetsCsv = withOption(sheetsCsv, "$top=" + MAX_TOP);
      sheetsNote =
        "Paste into a cell. Sheets reads one page of the feed, so it gets the first " +
        MAX_TOP.toLocaleString() +
        " rows, and re-imports about once an hour.";
    }

    renderTargets(body, {
      noun: "query",
      feed: feed,
      pbidsName: entity.replace(/\//g, "_") + "_query.pbids",
      anonymous: anonymous,
      sheetsCsv: sheetsCsv,
      sheetsNote: sheetsNote,
    });
  }

  function renderRefused(body, answer, dialog, onSaveAsView) {
    body.appendChild(el("p", null, plain(answer.reason) || "This query can't be written as an OData feed."));
    if (NO_VIEW_FALLBACK.indexOf(answer.code) !== -1 || typeof onSaveAsView !== "function") return;

    section(
      body,
      "Save it as a view",
      "Every view has a feed. The view runs this query each time a tool refreshes, and it stays in the catalog until you drop it.",
      "object-table",
    );
    var btn = el("button", "btn btn-navy-outline", "Save as view…");
    btn.type = "button";
    btn.addEventListener("click", function () {
      dialog.close();
      onSaveAsView();
    });
    body.appendChild(btn);
    note(body, "Name the view in the editor and run it; then choose Open in Excel / Power BI from the view's ⋮ menu.");
  }

  /* Studio dialog for the editor's query.
       opts.translate()   -> Promise of the $translate answer
       opts.base          -> the OData base URL, to make the feed absolute
       opts.onSaveAsView  -> turns the editor into CREATE VIEW … AS <query> */
  function showQuery(opts) {
    var dialog = openDialog("Read this query live in Power BI or Excel");
    var body = dialog.body;
    var checking = el("p", "save-dataset-note", "Checking whether this query can be an OData feed…");
    body.appendChild(checking);

    Promise.resolve()
      .then(opts.translate)
      .then(
        function (answer) {
          if (!dialog.overlay.isConnected) return;
          checking.remove();
          if (answer && answer.ok) renderTranslated(body, answer, opts.base);
          else renderRefused(body, answer || {}, dialog, opts.onSaveAsView);
        },
        function () {
          if (!dialog.overlay.isConnected) return;
          checking.textContent = "Couldn't check this query just now. Try again in a moment.";
        },
      );
  }

  window.OpteryxSpreadsheets = {
    feedUrl: feedUrl,
    csvUrl: csvUrl,
    pbids: pbids,
    downloadPbids: downloadPbids,
    isAnonymous: isAnonymous,
    show: show,
    showQuery: showQuery,
  };
})();
