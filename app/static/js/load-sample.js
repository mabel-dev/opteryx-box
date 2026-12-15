/**
 * "You have nothing to query" → fork a sample dataset.
 *
 * Two pieces:
 *
 *   - a banner across the top of the Results pane, above its teaching
 *     empty-state, shown only when the caller's own `personal.<username>`
 *     collection is empty — the one place every identity can always write, and
 *     the one whose emptiness means "this account has no data of its own yet";
 *   - a dialog that asks where to put the sample and at what scale factor, then
 *     writes the statement into the editor and runs it.
 *
 * The statement is put in the EDITOR rather than submitted behind the dialog's
 * back. `CREATE COLLECTION ... CLONE` is a statement a person can write
 * themselves, it lands in their query history like anything else, and the
 * dialog is then a way of learning it rather than a hidden path that does
 * something SQL cannot.
 *
 * WHY THE INVENTORY IS STILL HARDCODED HERE
 * ------------------------------------------
 * The samples are ordinary datasets now, in the `samples` workspace, so what
 * exists is listable through OData like anything else - and this list should
 * eventually come from there. It does not yet, because the sizes and row counts
 * below are what make the scale-factor choice meaningful, and neither is in a
 * collection listing: a caller would have to open every dataset in every scale
 * factor to build this dropdown.
 *
 * It drifts SAFELY. The statement is settled by the engine, which refuses a
 * collection that is not there with the name it was given; the worst a stale
 * entry can do is offer a choice that comes back as a clear
 * "samples.tpch_sf5 cannot be found". Sizes are the staged bundles as measured
 * on 2026-09-19; they are a guide for choosing, not a quote.
 */
(function () {
  "use strict";

  /* The sample collections in the `samples` workspace. `collection` is what the
     statement names; the rest is what makes the choice between them meaningful. */
  var SAMPLES = [
    {
      name: "TPCH",
      title: "TPC-H",
      blurb:
        "The TPC-H decision support schema — eight related tables of a sales system.",
      tableCount: 8,
      scales: [
        { scale: "0.01", collection: "samples.tpch_sf001", size: "3 MB", rows: "60k" },
        { scale: "0.1", collection: "samples.tpch_sf01", size: "25 MB", rows: "600k" },
        { scale: "1", collection: "samples.tpch_sf1", size: "270 MB", rows: "6M" },
        { scale: "5", collection: "samples.tpch_sf5", size: "1.4 GB", rows: "30M" },
        { scale: "10", collection: "samples.tpch_sf10", size: "2.9 GB", rows: "60M" },
      ],
      /* A fork copies nothing, so the old reason for defaulting small — that
         scale 1 was ten minutes of copying — is gone; every size is instant
         now. 0.1 stays the default because it is the one you can also WRITE to
         freely: a fork only starts costing storage when you change it, and
         600k rows is a size you can rewrite without thinking about the bill. */
      defaultScale: "0.1",
    },
  ];

  /* Same shape as the Save-results dialog's. A collection is named like a
     dataset, and the statement creates it, so this is the only guard against a
     name the catalog will refuse. */
  var COLLECTION_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/;

  var DISMISS_KEY = "opteryx.loadSamplePrompt.dismissed";

  function lower(value) {
    return String(value == null ? "" : value)
      .trim()
      .toLowerCase();
  }

  /** The caller's personal collection as `[workspace, collection]`, or null. */
  function personalTarget() {
    var username = lower(window.opteryx_username);
    return username ? ["personal", username] : null;
  }

  /**
   * Whether a collection holds nothing we can see.
   *
   * Read from the tree's own listing (`window.opteryx_datasets`, the OData
   * result app.js publishes) rather than from a fresh call: it is the same
   * answer, it is already here, and it is refreshed whenever the tree is. It
   * can only be a hint — the listing shows what the caller may READ, and the
   * catalog settles for itself whether the target is free — so this decides
   * what to OFFER, never what is allowed.
   */
  function looksEmpty(workspace, collection) {
    var datasets = window.opteryx_datasets;
    if (!Array.isArray(datasets)) return false;
    for (var i = 0; i < datasets.length; i++) {
      var entry = datasets[i];
      if (!entry) continue;
      if (lower(entry.workspace) !== workspace) continue;
      if (lower(entry.schema) !== collection) continue;
      return false;
    }
    return true;
  }

  /**
   * Workspaces the caller could create a NEW collection in.
   *
   * Not the same question the uploader asks. The uploader wants existing
   * `workspace.collection` pairs, because it adds a dataset to a collection
   * that is already there; this creates one, which needs a grant that covers a
   * collection nobody has named yet — so only patterns whose collection part is
   * a wildcard qualify. `acme.sales.*` makes you a writer in `sales` and says
   * nothing about `acme.tpch`.
   *
   * `personal` is always included: opteryx_access grants every identity owner
   * on `personal.<identity>.*` implicitly, listed or not.
   */
  function writableWorkspaces() {
    var found = {};
    var personal = personalTarget();
    if (personal) found[personal[0]] = true;

    var policies = window.opteryx_policies || [];
    for (var i = 0; i < policies.length; i++) {
      var policy = policies[i];
      if (!policy) continue;
      var role = lower(policy.role);
      if (role !== "owner" && role !== "writer") continue;
      var parts = String(policy.pattern || "").split(".");
      var workspace = lower(parts[0]);
      if (!workspace || workspace === "*") continue;
      // `acme` or `acme.*` — a grant over the workspace itself. Anything
      // narrower names a collection that already exists.
      if (parts.length > 1 && parts[1].trim() !== "*") continue;
      found[workspace] = true;
    }

    return Object.keys(found).sort();
  }

  /* Per account, not per browser: dismissing the offer on one account must not
     hide it from the next account that signs in on the same machine, which is
     exactly the person it is for. */
  function dismissKey() {
    return DISMISS_KEY + "." + lower(window.opteryx_username);
  }

  function dismissed() {
    try {
      return window.localStorage.getItem(dismissKey()) === "1";
    } catch (e) {
      return false;
    }
  }

  function dismiss() {
    try {
      window.localStorage.setItem(dismissKey(), "1");
    } catch (e) {
      /* a prompt that reappears next session is better than a thrown error */
    }
  }

  /* ---- the dialog ------------------------------------------------------- */

  /** The chosen scale's entry, which carries the collection its statement names. */
  function scaleFor(value) {
    var sample = SAMPLES[0];
    for (var i = 0; sample && i < sample.scales.length; i++) {
      if (sample.scales[i].scale === value) return sample.scales[i];
    }
    return null;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function show() {
    var existing = document.querySelector(".load-sample-overlay");
    if (existing) existing.remove();

    var sample = SAMPLES[0];
    if (!sample) return;

    var personal = personalTarget();
    var workspaces = writableWorkspaces();

    var overlay = el("div", "overlay load-sample-overlay");
    var onKeydown = function (e) {
      if (e.key === "Escape") close();
    };
    function close() {
      overlay.remove();
      document.removeEventListener("keydown", onKeydown);
    }
    overlay.addEventListener("click", close);
    document.addEventListener("keydown", onKeydown);

    var card = el("div", "ai-card load-sample-card");
    card.addEventListener("click", function (e) {
      e.stopPropagation();
    });

    var head = el("div", "ai-card-head");
    head.appendChild(el("h4", null, "Load a sample dataset"));

    var body = el("div", "ai-card-body");
    body.appendChild(
      el(
        "p",
        null,
        sample.blurb +
          " They are forked into a new collection of your own — no data is" +
          " copied — so they are ordinary datasets from then on: query them," +
          " edit them, time-travel them, and drop them.",
      ),
    );

    /* Target: a workspace you can create a collection in, and a name for that
       collection. Not a list of existing collections, because a clone creates
       the collection it lands in — every collection the catalog could list
       already has something in it. */
    var targetLabel = el("label", null, "Load into");
    targetLabel.setAttribute("for", "load-sample-collection");
    body.appendChild(targetLabel);

    var row = el("div", "save-dataset-row load-sample-row");
    var wsSelect = document.createElement("select");
    wsSelect.className = "load-sample-workspace mono";
    wsSelect.id = "load-sample-workspace";
    for (var i = 0; i < workspaces.length; i++) {
      var option = document.createElement("option");
      option.value = workspaces[i];
      option.textContent = workspaces[i];
      wsSelect.appendChild(option);
    }
    var dot = el("span", "save-dataset-prefix mono", ".");
    var input = document.createElement("input");
    input.type = "text";
    input.id = "load-sample-collection";
    input.className = "save-dataset-input mono";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = "tpch";
    row.appendChild(wsSelect);
    row.appendChild(dot);
    row.appendChild(input);
    body.appendChild(row);

    /* `personal` has exactly one collection you can write to, and it is named
       after you: opteryx_access grants `personal.<identity>.*` and nothing
       wider, so `personal.anything-else` is a 403 dressed up as a free text
       field. The name is shown, never typed — the same choice the Save-results
       dialog makes about its own fixed prefix.

       Kept as the same <input>, locked, rather than swapped for a <span>: the
       row keeps its shape, the value is still selectable and copyable, and
       there is one element for submit() to read whichever workspace is
       chosen. */
    var targetNote = el("p", "save-dataset-note load-sample-target-note");
    body.appendChild(targetNote);

    var lastTyped = "";
    var lockToPersonal = function () {
      return (
        !!personal && lower(wsSelect.value) === personal[0] && !!personal[1]
      );
    };
    var syncTargetLock = function () {
      if (lockToPersonal()) {
        if (!input.readOnly) lastTyped = input.value;
        input.value = personal[1];
        input.readOnly = true;
        input.classList.add("is-locked");
        targetNote.textContent =
          "Your personal workspace holds one collection you can write to, and" +
          " it is named after you.";
      } else {
        if (input.readOnly) {
          input.value = lastTyped;
          input.readOnly = false;
          input.classList.remove("is-locked");
        }
        targetNote.textContent =
          "A new or empty collection. Letters, digits, underscore and hyphen;" +
          " starts with a letter or underscore.";
      }
    };

    /* Their personal collection is the default because it is the one target
       that is always writable and, for anyone seeing the banner that opened
       this dialog, is known to be empty. */
    if (personal && workspaces.indexOf(personal[0]) !== -1) {
      wsSelect.value = personal[0];
    }
    syncTargetLock();

    var scaleLabel = el("label", "load-sample-scale-label", "Scale factor");
    scaleLabel.setAttribute("for", "load-sample-scale");
    body.appendChild(scaleLabel);

    var scaleSelect = document.createElement("select");
    scaleSelect.className = "load-sample-scale";
    scaleSelect.id = "load-sample-scale";
    for (var s = 0; s < sample.scales.length; s++) {
      var entry = sample.scales[s];
      var scaleOption = document.createElement("option");
      scaleOption.value = entry.scale;
      // Short enough to survive a narrow native select, which truncates
      // rather than wraps — the units are spelled out in the note below.
      scaleOption.textContent =
        entry.scale + " — " + entry.size + ", " + entry.rows + " rows";
      scaleSelect.appendChild(scaleOption);
    }
    scaleSelect.value = sample.defaultScale;
    body.appendChild(scaleSelect);

    var note = el(
      "p",
      "save-dataset-note",
      "Every scale factor holds the same " +
        sample.tableCount +
        " tables, at different sizes — the row count is the largest of them," +
        " lineitem. Nothing is copied, so any size arrives just as quickly and" +
        " none of it counts against your storage until you change it.",
    );
    body.appendChild(note);

    var preview = el("p", "load-sample-preview mono");
    body.appendChild(preview);

    var errorEl = el("p", "save-dataset-error hidden");
    body.appendChild(errorEl);

    var setError = function (message) {
      errorEl.textContent = message;
      errorEl.classList.remove("hidden");
    };
    var clearError = function () {
      errorEl.textContent = "";
      errorEl.classList.add("hidden");
    };

    var statementFor = function () {
      var chosen = scaleFor(scaleSelect.value);
      return (
        "CREATE COLLECTION " +
        lower(wsSelect.value) +
        "." +
        lower(input.value) +
        " CLONE " +
        (chosen ? chosen.collection : "") +
        ";"
      );
    };

    var syncPreview = function () {
      var collection = lower(input.value);
      preview.textContent = COLLECTION_RE.test(collection) ? statementFor() : "";
    };

    var foot = el("div", "ai-card-foot");
    var actions = el("div", "value-card-actions");
    var cancelBtn = el("button", "btn btn-ghost", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", close);
    var loadBtn = el("button", "btn btn-orange", "Load");
    loadBtn.type = "button";
    actions.appendChild(cancelBtn);
    actions.appendChild(loadBtn);
    foot.appendChild(actions);

    var submit = function () {
      var workspace = lower(wsSelect.value);
      var collection = lower(input.value);
      if (!workspace) {
        setError("Choose a workspace to load into.");
        return;
      }
      if (!COLLECTION_RE.test(collection)) {
        setError(
          "Use letters, digits, underscore or hyphen, starting with a letter or underscore.",
        );
        input.focus();
        return;
      }
      // The catalog decides this for real — this only saves a round trip on
      // the case the tree can already see.
      if (!looksEmpty(workspace, collection)) {
        setError(
          workspace +
            "." +
            collection +
            " already holds datasets. A sample loads into an empty collection — pick another name.",
        );
        input.focus();
        return;
      }
      clearError();

      if (typeof window.setSqlEditorValue !== "function") {
        setError("The editor is still loading. Try again in a moment.");
        return;
      }
      window.setSqlEditorValue(statementFor());
      close();
      if (typeof window.runSqlEditorQuery === "function") {
        window.runSqlEditorQuery();
      }
    };

    loadBtn.addEventListener("click", submit);
    input.addEventListener("input", function () {
      clearError();
      syncPreview();
    });
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") submit();
    });
    wsSelect.addEventListener("change", function () {
      clearError();
      syncTargetLock();
      syncPreview();
    });
    scaleSelect.addEventListener("change", syncPreview);
    syncPreview();

    card.appendChild(head);
    card.appendChild(body);
    card.appendChild(foot);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    /* When the target is locked there is nothing to type, so the first stop is
       the one decision left — putting the caret in a field that will not take
       it is the small lie that makes a locked control feel broken. */
    if (lockToPersonal()) {
      scaleSelect.focus();
    } else {
      input.focus();
      input.select();
    }
  }

  /* ---- the banner ------------------------------------------------------ */

  /**
   * The banner, built fresh each time it is mounted.
   *
   * It spans the top of the Results pane, above the teaching empty-state's
   * centred column rather than inside it — the empty-state is a 520px column
   * of centred prose, and a call to action folded into it reads as one more
   * paragraph. This is the first thing on the screen a new account sees, so it
   * gets the full width and a surface of its own.
   *
   * The artwork is CSS, not an asset: two soft radial washes over the brand
   * navy. Nothing to fetch, nothing to keep in step with the theme, and it
   * scales to whatever width the pane happens to be.
   */
  /* The banner's decoration: pipework running off the right edge, each run
     drawn twice — a wide soft pass for the glow, a narrow bright one over it.
     Inline rather than an <img> so the strokes take the brand colours as
     literals and there is nothing to fetch for a panel that is, in the end,
     an ornament. `slice` keeps the strokes' weight constant and crops the
     left of the viewBox as the pane narrows, so it never squashes. */
  var BANNER_RUNS =
    '<path d="M-20 34 H72 a22 22 0 0 1 22 22 V104 a22 22 0 0 0 22 22 H280"/>' +
    '<path d="M-20 126 H24 a22 22 0 0 0 22-22 V56 a22 22 0 0 1 22-22 H176' +
    ' a22 22 0 0 1 22 22 V150"/>' +
    '<path d="M150 -20 V42 a22 22 0 0 0 22 22 H280"/>';

  var BANNER_ART =
    '<svg viewBox="0 0 260 150" preserveAspectRatio="xMaxYMid slice"' +
    ' aria-hidden="true" focusable="false">' +
    '<g fill="none" stroke-linecap="round">' +
    BANNER_RUNS +
    '</g><g fill="none" stroke-linecap="round">' +
    BANNER_RUNS +
    "</g></svg>";

  function buildBanner() {
    var banner = el("div", "load-sample-banner");
    var art = el("div", "load-sample-banner-art");
    art.setAttribute("aria-hidden", "true");
    art.innerHTML = BANNER_ART;
    banner.appendChild(art);

    var copy = el("div", "load-sample-banner-copy");
    copy.appendChild(
      el("div", "load-sample-banner-title", "Explore with sample data"),
    );
    copy.appendChild(
      el(
        "p",
        "load-sample-banner-text",
        "You have nothing of your own to query yet. Load the TPC-H sample and" +
          " you have eight related tables — orders, parts, suppliers — to" +
          " query in a minute, without finding or uploading anything first.",
      ),
    );

    var cta = el("button", "load-sample-banner-cta");
    cta.type = "button";
    cta.appendChild(document.createTextNode("Load sample data"));
    cta.appendChild(el("span", "load-sample-banner-cta-arrow", "\u2192"));
    cta.addEventListener("click", show);
    copy.appendChild(cta);
    banner.appendChild(copy);

    /* A dismiss cross rather than a "Not now" button: the banner is an offer,
       and an offer's decline does not deserve equal weight with its accept. */
    var close = el("button", "load-sample-banner-close");
    close.type = "button";
    close.setAttribute("aria-label", "Dismiss");
    close.title = "Dismiss";
    close.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none"' +
      ' stroke="currentColor" stroke-width="2.5" stroke-linecap="round"' +
      ' aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/>' +
      '<line x1="6" y1="6" x2="18" y2="18"/></svg>';
    close.addEventListener("click", function () {
      dismiss();
      sync();
    });
    banner.appendChild(close);

    return banner;
  }

  /** Whether this account should be offered a sample at all. */
  function wanted() {
    var personal = personalTarget();
    return (
      !dismissed() &&
      !!personal &&
      // The listing has to have ARRIVED. Before it does this is undefined, and
      // treating that as "empty" would flash the banner at everyone on every
      // load, including accounts with plenty of data.
      Array.isArray(window.opteryx_datasets) &&
      looksEmpty(personal[0], personal[1])
    );
  }

  /**
   * Put the banner at the top of the Results pane, or take it away.
   *
   * Idempotent, and called from both ends of a race it cannot otherwise win:
   * sql_ide.js calls it after drawing the results empty-state (which may
   * happen before the dataset listing has landed), and app.js calls it after
   * every dataset-tree render (which may happen before that state exists).
   * Whichever arrives second is the one that mounts.
   *
   * The banner is tied to the EMPTY-STATE, not to the pane: it is offered
   * before a first query, and once results are in the pane the offer has been
   * overtaken. Rendering results clears the pane, which takes the banner with
   * it, and nothing puts it back until the empty-state returns.
   */
  function sync() {
    var pane = document.getElementById("results-table");
    var emptyState = pane
      ? pane.querySelector(".results-empty-state")
      : null;
    var existing = document.querySelector(".load-sample-banner");

    // The first-run state carries the offer as one of its "Bring your data"
    // rows, so it gets no banner on top — one offer, not two. The row starts
    // shown (a first visit is almost always an empty account) and is hidden
    // once the listing has arrived and says this account has data, or the
    // banner was dismissed before.
    // The Home tab's own line of the same offer, for an account with no data.
    // Hidden until the listing has arrived, so it never flashes at everyone.
    if (emptyState) {
      var offers = emptyState.querySelectorAll("[data-ft-offer]");
      for (var o = 0; o < offers.length; o++) {
        offers[o].hidden = !(Array.isArray(window.opteryx_datasets) && wanted());
      }
    }
    var sampleRow = emptyState
      ? emptyState.querySelector("[data-ft-sample]")
      : null;
    if (sampleRow) {
      if (existing) existing.remove();
      sampleRow.hidden = Array.isArray(window.opteryx_datasets) && !wanted();
      return;
    }

    if (!pane || !emptyState || !wanted()) {
      if (existing) existing.remove();
      return;
    }
    if (existing && pane.contains(existing)) return;
    if (existing) existing.remove();

    pane.insertBefore(buildBanner(), pane.firstChild);
  }

  window.OpteryxLoadSample = {
    show: show,
    sync: sync,
    samples: SAMPLES,
    // Shared with connect-bucket.js's "Save as a new table" target picker,
    // so both pickers offer the same places and lock personal the same way.
    writableWorkspaces: writableWorkspaces,
    personalTarget: personalTarget,
  };
})();
