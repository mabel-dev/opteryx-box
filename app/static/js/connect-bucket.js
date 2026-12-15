/**
 * "Connect a bucket" → files in S3 or GCS, queried where they sit.
 *
 * The landing page's "Connect your bucket" CTAs land here (/studio/?connect=
 * bucket, through sign-in via return-to.js), and the first-run results pane
 * links to it. A right-hand drawer pane (#drawer-bucket, beside Upload and
 * the Assistant, opened from its own rail button), with three answers to
 * "who can read these files?":
 *
 *   - anyone (a public object): nothing to set up, READ_* reads it as is;
 *   - a credential already stored: name it, `credentials => 'ws.name'`;
 *   - store one now: CREATE SECRET, then the same read.
 *
 * …and two things to do with the files: look at the first rows, or save
 * them as a new table (CREATE TABLE … AS SELECT * FROM READ_*). Saving
 * COPIES the rows into the workspace as they are now — it counts toward
 * storage, and later changes in the bucket aren't picked up. Registering the
 * files in place (no copy) is deliberately not offered yet (Nov 2026): the
 * catalog refuses paths outside a dataset's location, scans read with the
 * platform's own credentials, and nothing notices a file changing under a
 * snapshot. See EXTERNAL-FILES-DESIGN.md.
 *
 * Like load-sample.js, the READ statement goes into the EDITOR and runs from
 * there — it is a statement anyone can type, and seeing it is how they learn
 * they can. The credential never does: CREATE SECRET is submitted here with
 * its values as bound :parameters (the same path permissions.html's Secrets
 * form takes), so neither the editor nor query history ever holds a key.
 *
 * Storing a secret needs a workspace you OWN that has a BILLING ACCOUNT — the
 * secret is encrypted under the billing account's key. The dialog says so up
 * front, offers only workspaces the token says you own, and passes the
 * service's own refusal through when billing is missing.
 */
(function () {
  "use strict";

  var NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;
  var PATH_RE = /^(s3|gs):\/\/([a-z0-9][a-z0-9._-]{1,221})(\/.*)?$/i;
  var SECRET_REF_RE = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;
  var FORMATS = [
    { fn: "READ_PARQUET", label: "Parquet", ext: [".parquet", ".pq"], glob: "*.parquet" },
    { fn: "READ_CSV", label: "CSV", ext: [".csv"], glob: "*.csv" },
    { fn: "READ_JSONL", label: "JSON Lines", ext: [".jsonl", ".ndjson"], glob: "*.jsonl" },
  ];

  // Replace a <select>'s options only when the list changed: rebuilding them
  // while the picker is opening (these refresh on focus) can close it.
  function setOptions(select, values) {
    var current = Array.prototype.map.call(select.options, function (o) {
      return o.value;
    });
    if (current.join("\n") === values.join("\n")) return;
    var keep = select.value;
    select.innerHTML = "";
    values.forEach(function (v) {
      var o = document.createElement("option");
      o.value = v;
      o.textContent = v;
      select.appendChild(o);
    });
    if (values.indexOf(keep) !== -1) select.value = keep;
  }

  function lower(v) {
    return String(v == null ? "" : v).trim().toLowerCase();
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function sqlString(value) {
    return "'" + String(value).replace(/'/g, "''") + "'";
  }

  /* Workspaces the token says you own outright (`ws` or `ws.*` as owner) —
     CREATE SECRET needs ALTER on the workspace. `personal` is shared by every
     identity, so nobody owns it at the workspace level. Fail-closed, like
     app.js's isOwnerOfWorkspace: no claim, no workspace. */
  function ownedWorkspaces() {
    var found = {};
    var policies = window.opteryx_policies || [];
    for (var i = 0; i < policies.length; i++) {
      var p = policies[i];
      if (!p || lower(p.role) !== "owner") continue;
      var parts = String(p.pattern || "").split(".");
      var ws = lower(parts[0]);
      if (!ws || ws === "*" || ws === "personal") continue;
      if (parts.length > 1 && parts[1].trim() !== "*") continue;
      found[ws] = true;
    }
    return Object.keys(found).sort();
  }

  function formatFor(path) {
    var p = lower(path).replace(/[?#].*$/, "");
    for (var i = 0; i < FORMATS.length; i++) {
      for (var j = 0; j < FORMATS[i].ext.length; j++) {
        if (p.endsWith(FORMATS[i].ext[j])) return FORMATS[i];
      }
    }
    return null;
  }

  /* The path the READ statement names: a folder (trailing slash) becomes a
     glob of the chosen format. */
  function readPath(path, format) {
    var p = String(path).trim();
    if (p.endsWith("/")) return p + format.glob;
    return p;
  }

  /* SCOPE default: the bucket plus the folder the files are in — the
     narrowest prefix that still covers this read. */
  function defaultScope(path) {
    var m = String(path).trim().match(PATH_RE);
    if (!m) return "";
    var rest = (m[3] || "/").split("*")[0];
    var folder = rest.slice(0, rest.lastIndexOf("/") + 1) || "/";
    return m[1].toLowerCase() + "://" + m[2] + folder;
  }

  var IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;

  /* A table name from the path: the file's name without its extension, or
     the folder's name for a folder. */
  function suggestedTable(path) {
    var clean = String(path).trim().replace(/\/+$/, "").split("*")[0].replace(/\/+$/, "");
    var last = clean.slice(clean.lastIndexOf("/") + 1).replace(/\.[a-z0-9]+$/i, "");
    var name = lower(last).replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
    if (!name) return "";
    return (/^[0-9]/.test(name) ? "t_" : "") + name.slice(0, 40).replace(/_+$/, "");
  }

  function readStatement(fn, path, secretRef) {
    var args = sqlString(path);
    if (secretRef) args += ",\n" + " ".repeat(fn.length + 8) + "credentials => " + sqlString(secretRef);
    return "SELECT *\n  FROM " + fn + "(" + args + ")\n LIMIT 10;";
  }

  function createTableStatement(fqn, fn, path, secretRef) {
    var args = sqlString(path);
    if (secretRef) args += ",\n" + " ".repeat(fn.length + 8) + "credentials => " + sqlString(secretRef);
    return "CREATE TABLE " + fqn + " AS\nSELECT *\n  FROM " + fn + "(" + args + ");";
  }

  /* ---- jobs: CREATE SECRET with bound values ---------------------------- */

  var jobsApi = null;
  function jobs() {
    if (jobsApi) return jobsApi;
    var base =
      (window.OPTERYX_CONFIG && window.OPTERYX_CONFIG.JOBS_BASE_URL) ||
      "https://jobs.opteryx.app";
    jobsApi = new APIAdapter("jobs", { baseURL: base, debug: false });
    return jobsApi;
  }

  // Poll ladder as permissions.html's JobsApi.runAndWait: DDL processes no
  // data and normally lands on the first or second poll.
  async function runAndWait(sqlText, parameters) {
    var submit = await jobs().post("/api/v1/jobs", {
      sql_text: sqlText,
      parameters: parameters,
      client_info: { application_name: "opteryx-web" },
    });
    if (!submit || !submit.execution_id) throw new Error("Could not start the statement.");
    var statusPath = "/api/v1/jobs/" + submit.execution_id + "/status";
    var pollMs = 100;
    var deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      var status = await jobs().get(statusPath);
      var state = String((status && status.status) || "").toUpperCase();
      if (state === "COMPLETED") return status;
      if (state === "FAILED" || state === "CANCELLED") {
        throw new Error((status && status.error_message) || "The statement " + state.toLowerCase() + ".");
      }
      await new Promise(function (r) {
        setTimeout(r, pollMs);
      });
      pollMs = Math.min(Math.round(pollMs * 1.5), 1000);
    }
    throw new Error("Storing the secret is taking longer than expected. Check Recent queries for the outcome, then try reading again.");
  }

  /* ---- the drawer pane ------------------------------------------------------ */

  var built = false;
  var refreshWorkspaces = null;

  // Studio fills window.opteryx_username / opteryx_policies after /me
  // answers (app.js). Until then every workspace list is empty for want of
  // information, not of access.
  function identityKnown() {
    return !!window.opteryx_username;
  }

  function railButton() {
    return document.getElementById("rail-bucket");
  }

  /* Opens the pane the way a click on its rail button does (studio-app-shell
     owns that: layout persistence, one overlay at a time on mobile). */
  function show() {
    var btn = railButton();
    if (btn && !btn.classList.contains("active")) btn.click();
    build();
    if (refreshWorkspaces) refreshWorkspaces();
    var path = document.getElementById("cb-path");
    if (path) path.focus();
  }

  /* Built on first open rather than at load: the workspaces you own come from
     window.opteryx_policies, which app.js fills after /me answers. Each later
     open re-reads them (refreshWorkspaces). */
  function build() {
    var mount = document.getElementById("connect-bucket-panel");
    if (!mount || built) return;
    built = true;

    var owned = ownedWorkspaces();
    var body = el("div", "cb-body");
    body.appendChild(
      el(
        "p",
        null,
        "Query Parquet, CSV or JSON Lines files in S3 or Google Cloud Storage where they are. Nothing is copied.",
      ),
    );

    // Path + format
    var pathLabel = el("label", "cb-label", "Where are the files?");
    pathLabel.setAttribute("for", "cb-path");
    body.appendChild(pathLabel);
    var pathInput = document.createElement("input");
    pathInput.type = "text";
    pathInput.id = "cb-path";
    pathInput.className = "load-sample-scale mono";
    pathInput.placeholder = "s3://bucket/folder/file.parquet or gs://bucket/folder/";
    pathInput.autocomplete = "off";
    pathInput.spellcheck = false;
    body.appendChild(pathInput);
    body.appendChild(el("p", "save-dataset-note", "A single file, or a folder ending in / to read every file of one format in it."));

    var formatLabel = el("label", "cb-label", "Format");
    formatLabel.setAttribute("for", "cb-format");
    body.appendChild(formatLabel);
    var formatSelect = document.createElement("select");
    formatSelect.id = "cb-format";
    formatSelect.className = "load-sample-scale";
    FORMATS.forEach(function (f) {
      var o = document.createElement("option");
      o.value = f.fn;
      o.textContent = f.label;
      formatSelect.appendChild(o);
    });
    body.appendChild(formatSelect);

    // Who can read it?
    var modeLabel = el("p", "cb-label", "Who can read them?");
    body.appendChild(modeLabel);
    var modes = el("div", "cb-modes");
    modes.setAttribute("role", "radiogroup");
    modes.setAttribute("aria-label", "Who can read the files");
    function modeOption(value, strong, rest, disabled) {
      var label = el("label", "cb-mode" + (disabled ? " is-disabled" : ""));
      var radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "cb-mode";
      radio.value = value;
      radio.disabled = !!disabled;
      label.appendChild(radio);
      var text = el("span");
      text.appendChild(el("strong", null, strong));
      text.appendChild(document.createTextNode(" " + rest));
      label.appendChild(text);
      modes.appendChild(label);
      return radio;
    }
    var publicRadio = modeOption("public", "Anyone", "— the files are public. Nothing to set up.");
    var storedRadio = modeOption("stored", "A credential I've stored", "— name it below.");
    var newRadio = modeOption("new", "Store a credential now", "", !owned.length);
    var newRadioText = newRadio.parentNode.querySelector("span");
    publicRadio.checked = true;
    body.appendChild(modes);

    // stored: ws.secret
    var storedBox = el("div", "cb-box hidden");
    var storedLabel = el("label", "cb-label", "Secret");
    storedLabel.setAttribute("for", "cb-secret-ref");
    storedBox.appendChild(storedLabel);
    var secretRef = document.createElement("input");
    secretRef.type = "text";
    secretRef.id = "cb-secret-ref";
    secretRef.className = "load-sample-scale mono";
    secretRef.placeholder = "workspace.secret_name";
    secretRef.autocomplete = "off";
    secretRef.spellcheck = false;
    storedBox.appendChild(secretRef);
    body.appendChild(storedBox);

    // new: workspace, name, key fields, scope
    var newBox = el("div", "cb-box hidden");
    newBox.appendChild(
      el(
        "p",
        "save-dataset-note",
        "Secrets live in a workspace you own that has a billing account — the key is encrypted under it. Make the credential read-only, on this bucket only.",
      ),
    );
    var wsLabel = el("label", "cb-label", "Workspace");
    wsLabel.setAttribute("for", "cb-ws");
    newBox.appendChild(wsLabel);
    var wsSelect = document.createElement("select");
    wsSelect.id = "cb-ws";
    wsSelect.className = "load-sample-scale mono";
    newBox.appendChild(wsSelect);

    refreshWorkspaces = function () {
      var now = ownedWorkspaces();
      setOptions(wsSelect, now);
      newRadio.disabled = !now.length;
      newRadio.parentNode.classList.toggle("is-disabled", !now.length);
      newRadioText.lastChild.textContent = now.length
        ? " — a read-only key, kept encrypted in your workspace."
        : " — needs a workspace you own.";
      if (!now.length && newRadio.checked) publicRadio.checked = true;
      if (typeof sync === "function") sync();
    };

    var nameLabel = el("label", "cb-label", "Secret name");
    nameLabel.setAttribute("for", "cb-name");
    newBox.appendChild(nameLabel);
    var nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.id = "cb-name";
    nameInput.className = "load-sample-scale mono";
    nameInput.placeholder = "lake_reader";
    nameInput.autocomplete = "off";
    nameInput.spellcheck = false;
    newBox.appendChild(nameInput);

    function secretField(id, labelText, kind, placeholder) {
      var wrap = el("div", "cb-field");
      var label = el("label", "cb-label", labelText);
      label.setAttribute("for", id);
      wrap.appendChild(label);
      var input = document.createElement(kind === "textarea" ? "textarea" : "input");
      if (kind !== "textarea") input.type = kind || "text";
      else input.rows = 4;
      input.id = id;
      input.className = "load-sample-scale mono";
      input.placeholder = placeholder || "";
      input.autocomplete = "off";
      input.spellcheck = false;
      // Keep password managers out of a field that holds someone else's key.
      input.setAttribute("data-1p-ignore", "");
      input.setAttribute("data-lpignore", "true");
      input.setAttribute("data-bwignore", "");
      wrap.appendChild(input);
      newBox.appendChild(wrap);
      return { wrap: wrap, input: input };
    }
    var gcsKey = secretField("cb-gcs-key", "Service account key (JSON)", "textarea", '{"type": "service_account", ...}');
    var awsId = secretField("cb-aws-id", "Access key ID", "text");
    var awsSecret = secretField("cb-aws-secret", "Secret access key", "password");
    var awsToken = secretField("cb-aws-token", "Session token (temporary keys only)", "password");
    var awsRegion = secretField("cb-aws-region", "Region (optional)", "text", "eu-west-2");

    var scopeLabel = el("label", "cb-label", "Scope");
    scopeLabel.setAttribute("for", "cb-scope");
    newBox.appendChild(scopeLabel);
    var scopeInput = document.createElement("input");
    scopeInput.type = "text";
    scopeInput.id = "cb-scope";
    scopeInput.className = "load-sample-scale mono";
    scopeInput.autocomplete = "off";
    scopeInput.spellcheck = false;
    newBox.appendChild(scopeInput);
    newBox.appendChild(el("p", "save-dataset-note", "The only prefix this secret can ever read. Every file a query touches must be under it."));
    body.appendChild(newBox);

    // What to do with them: look, or keep a copy as a new table.
    body.appendChild(el("p", "cb-label", "Then"));
    var actionGroup = el("div", "cb-modes");
    actionGroup.setAttribute("role", "radiogroup");
    actionGroup.setAttribute("aria-label", "What to do with the files");
    function actionOption(value, strong, rest) {
      var label = el("label", "cb-mode");
      var radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "cb-action";
      radio.value = value;
      label.appendChild(radio);
      var text = el("span");
      text.appendChild(el("strong", null, strong));
      text.appendChild(document.createTextNode(" " + rest));
      label.appendChild(text);
      actionGroup.appendChild(label);
      return radio;
    }
    var lookRadio = actionOption("look", "Look at the first rows", "— nothing is copied.");
    var saveRadio = actionOption("save", "Save as a new table", "— copies the rows into a workspace.");
    lookRadio.checked = true;
    body.appendChild(actionGroup);

    var saveBox = el("div", "cb-box hidden");
    saveBox.appendChild(
      el(
        "p",
        "save-dataset-note",
        "A copy as the files are now: it counts toward your storage, and later changes in the bucket aren't picked up. Run it again with a new name to take a fresh copy.",
      ),
    );
    /* Where the copy goes: workspace, collection and table as three labelled
       fields. A collection is the middle part of `workspace.collection.table`
       — a group of tables within a workspace. Collections are implicit: a new
       name starts one, so the field suggests the existing ones and accepts
       anything valid. */
    function field(id, labelText, control) {
      var label = el("label", "cb-label", labelText);
      label.setAttribute("for", id);
      saveBox.appendChild(label);
      control.id = id;
      saveBox.appendChild(control);
      return control;
    }
    var targetWs = field("cb-target-ws", "Workspace", document.createElement("select"));
    targetWs.className = "load-sample-scale mono";
    var noWorkspaces = el("p", "save-dataset-error hidden", "You don't have a workspace you can create tables in yet.");
    saveBox.appendChild(noWorkspaces);

    var targetColl = field("cb-target-coll", "Collection", document.createElement("input"));
    targetColl.type = "text";
    targetColl.className = "load-sample-scale mono";
    targetColl.placeholder = "e.g. raw";
    targetColl.autocomplete = "off";
    targetColl.spellcheck = false;
    var collList = document.createElement("datalist");
    collList.id = "cb-target-coll-list";
    targetColl.setAttribute("list", collList.id);
    saveBox.appendChild(collList);
    var targetNote = el("p", "save-dataset-note");
    saveBox.appendChild(targetNote);

    var targetTable = field("cb-target-table", "Table name", document.createElement("input"));
    targetTable.type = "text";
    targetTable.className = "load-sample-scale mono";
    targetTable.placeholder = "e.g. orders";
    targetTable.autocomplete = "off";
    targetTable.spellcheck = false;
    saveBox.appendChild(
      el("p", "save-dataset-note", "Lowercase letters, numbers and underscores. The table must not exist yet."),
    );
    body.appendChild(saveBox);

    var LS = window.OpteryxLoadSample || {};
    function personal() {
      return typeof LS.personalTarget === "function" ? LS.personalTarget() : null;
    }
    var typedColl = "";
    function refreshTargets() {
      var list = typeof LS.writableWorkspaces === "function" ? LS.writableWorkspaces() : [];
      var hadValue = !!targetWs.value;
      setOptions(targetWs, list);
      var mine = personal();
      if (!hadValue && mine && list.indexOf(mine[0]) !== -1) targetWs.value = mine[0];
      noWorkspaces.classList.toggle("hidden", list.length > 0 || !identityKnown());
      syncTargetLock();
    }
    // The collections already in the chosen workspace, from the catalog
    // tree's own listing (window.opteryx_datasets, as Load sample reads it).
    function refreshCollections() {
      var ws = lower(targetWs.value);
      var seen = {};
      (Array.isArray(window.opteryx_datasets) ? window.opteryx_datasets : []).forEach(function (d) {
        // information_schema is virtual: listed, but nothing can be written there.
        if (d && lower(d.workspace) === ws && d.schema && lower(d.schema) !== "information_schema")
          seen[lower(d.schema)] = true;
      });
      collList.innerHTML = "";
      Object.keys(seen).sort().forEach(function (c) {
        var o = document.createElement("option");
        o.value = c;
        collList.appendChild(o);
      });
    }
    /* personal has one collection you can write to, named after you — the
       same lock Load sample applies (see its comment). */
    function syncTargetLock() {
      var mine = personal();
      var locked = !!mine && lower(targetWs.value) === mine[0] && !!mine[1];
      if (locked) {
        if (!targetColl.readOnly) typedColl = targetColl.value;
        targetColl.value = mine[1];
        targetColl.readOnly = true;
        targetColl.classList.add("is-locked");
        targetNote.textContent = "In your personal workspace the collection is always the one named after you.";
      } else {
        if (targetColl.readOnly) {
          targetColl.value = typedColl;
          targetColl.readOnly = false;
          targetColl.classList.remove("is-locked");
        }
        targetNote.textContent =
          "A group of tables inside the workspace. Pick an existing one or type a new name to start one.";
      }
      refreshCollections();
    }
    function action() {
      return saveRadio.checked ? "save" : "look";
    }
    function targetFqn() {
      return (
        (lower(targetWs.value) || "<workspace>") +
        "." +
        (lower(targetColl.value) || "<collection>") +
        "." +
        (lower(targetTable.value) || "<table>")
      );
    }

    var preview = el("pre", "load-sample-preview mono");
    body.appendChild(preview);
    var errorEl = el("p", "save-dataset-error hidden");
    body.appendChild(errorEl);

    var doneEl = el("p", "save-dataset-note cb-done hidden");
    body.appendChild(doneEl);

    var actions = el("div", "cb-actions");
    var docs = el("a", "cb-docs", "How this works");
    docs.href = "https://docs.opteryx.app/docs/getting-started/connect-your-bucket";
    docs.target = "_blank";
    docs.rel = "noopener noreferrer";
    var goBtn = el("button", "btn btn-orange", "Read the files");
    function goLabel() {
      return action() === "save" ? "Create the table" : "Read the files";
    }
    goBtn.type = "button";
    actions.appendChild(docs);
    actions.appendChild(goBtn);
    body.appendChild(actions);

    function mode() {
      return storedRadio.checked ? "stored" : newRadio.checked ? "new" : "public";
    }
    function scheme() {
      var m = pathInput.value.trim().match(PATH_RE);
      return m ? m[1].toLowerCase() : "";
    }
    function chosenFormat() {
      for (var i = 0; i < FORMATS.length; i++) if (FORMATS[i].fn === formatSelect.value) return FORMATS[i];
      return FORMATS[0];
    }
    function secretRefFor() {
      if (mode() === "stored") return lower(secretRef.value);
      if (mode() === "new") return lower(wsSelect.value) + "." + (lower(nameInput.value) || "lake_reader");
      return "";
    }
    function setError(message, link) {
      errorEl.textContent = message;
      if (link) {
        errorEl.appendChild(document.createTextNode(" "));
        var a = el("a", null, link.text);
        a.href = link.href;
        errorEl.appendChild(a);
      }
      errorEl.classList.remove("hidden");
    }
    function clearError() {
      errorEl.textContent = "";
      errorEl.classList.add("hidden");
      doneEl.classList.add("hidden");
    }

    var scopeTouched = false;
    var nameTouched = false;
    function sync() {
      var m = mode();
      storedBox.classList.toggle("hidden", m !== "stored");
      newBox.classList.toggle("hidden", m !== "new");
      var s = scheme();
      gcsKey.wrap.classList.toggle("hidden", s === "s3");
      [awsId, awsSecret, awsToken, awsRegion].forEach(function (f) {
        f.wrap.classList.toggle("hidden", s !== "s3");
      });
      if (!scopeTouched) scopeInput.value = defaultScope(pathInput.value);
      if (!nameTouched) {
        var bucket = (pathInput.value.trim().match(PATH_RE) || [])[2] || "";
        var suggested = lower(bucket).replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
        nameInput.value = suggested ? (/^[0-9]/.test(suggested) ? "b_" : "") + suggested.slice(0, 50) + "_reader" : "";
      }
      saveBox.classList.toggle("hidden", action() !== "save");
      if (!tableTouched) targetTable.value = suggestedTable(pathInput.value);
      goBtn.textContent = goLabel();
      var path = pathInput.value.trim();
      var fn = chosenFormat().fn;
      var target = readPath(path, chosenFormat());
      preview.textContent = !PATH_RE.test(path)
        ? ""
        : action() === "save"
          ? createTableStatement(targetFqn(), fn, target, secretRefFor())
          : readStatement(fn, target, secretRefFor());
    }
    var tableTouched = false;

    pathInput.addEventListener("input", function () {
      clearError();
      var f = formatFor(pathInput.value);
      if (f) formatSelect.value = f.fn;
      sync();
    });
    targetWs.addEventListener("change", function () {
      clearError();
      syncTargetLock();
      sync();
    });
    targetColl.addEventListener("input", sync);
    targetTable.addEventListener("input", function () {
      tableTouched = true;
      sync();
    });
    [formatSelect, wsSelect, publicRadio, storedRadio, newRadio, lookRadio, saveRadio].forEach(function (c) {
      c.addEventListener("change", function () {
        clearError();
        sync();
      });
    });
    secretRef.addEventListener("input", sync);
    nameInput.addEventListener("input", function () {
      nameTouched = true;
      sync();
    });
    scopeInput.addEventListener("input", function () {
      scopeTouched = true;
    });

    /* Builds CREATE SECRET with every value bound — the same statement shape
       and checks as permissions.html's buildCreateSecret(). */
    function createSecretStatement() {
      var ws = lower(wsSelect.value);
      var name = lower(nameInput.value);
      var scope = scopeInput.value.trim();
      var s = scheme();
      if (!ws) throw new Error("Choose a workspace you own.");
      if (!NAME_RE.test(name)) throw new Error("Secret name: lowercase letters, numbers and underscores, not starting with a number.");
      if (lower(scope).indexOf(s + "://") !== 0) throw new Error("Scope must start with " + s + ":// — the bucket and prefix the secret can read.");
      var type = s === "s3" ? "aws_access_key" : "gcs_service_account";
      var options = [["TYPE", "'" + type + "'"]];
      var params = {};
      function bind(key, value) {
        var placeholder = key.toLowerCase();
        options.push([key, ":" + placeholder]);
        params[placeholder] = value;
      }
      if (type === "aws_access_key") {
        var id = awsId.input.value.trim();
        var secret = awsSecret.input.value.trim();
        var token = awsToken.input.value.trim();
        var region = awsRegion.input.value.trim();
        if (!id) throw new Error("Enter the access key ID.");
        if (!secret) throw new Error("Enter the secret access key.");
        if (/^ASIA/.test(id) && !token) throw new Error("Temporary keys (ASIA…) need their session token.");
        bind("ACCESS_KEY_ID", id);
        bind("SECRET_ACCESS_KEY", secret);
        if (token) bind("SESSION_TOKEN", token);
        if (region) bind("REGION", region);
      } else {
        var key = gcsKey.input.value.trim();
        var parsed = null;
        try {
          parsed = JSON.parse(key);
        } catch (e) {
          parsed = null;
        }
        if (!parsed || parsed.type !== "service_account") {
          throw new Error('Service account key: paste the JSON key file — it has "type": "service_account".');
        }
        bind("KEY", key);
      }
      bind("SCOPE", scope);
      return {
        sql:
          "CREATE SECRET " + name + " IN " + ws + " (" +
          options.map(function (o) { return o[0] + " " + o[1]; }).join(", ") + ")",
        parameters: params,
        ref: ws + "." + name,
      };
    }

    function clearKeys() {
      [gcsKey, awsId, awsSecret, awsToken].forEach(function (f) {
        f.input.value = "";
      });
    }

    async function submit() {
      clearError();
      var path = pathInput.value.trim();
      var m = path.match(PATH_RE);
      if (!m) {
        setError("Enter an s3:// or gs:// path, like s3://bucket/folder/file.parquet.");
        pathInput.focus();
        return;
      }
      var format = chosenFormat();
      var target = readPath(path, format);
      var isGlob = target.indexOf("*") !== -1;
      var ref = "";

      if (mode() === "public" && isGlob) {
        setError("A public path reads one file per query — listing a folder needs a credential. Name a single file, or choose a stored credential.");
        return;
      }
      if (mode() === "stored") {
        ref = lower(secretRef.value);
        if (!SECRET_REF_RE.test(ref)) {
          setError("Name the secret as workspace.secret_name.");
          secretRef.focus();
          return;
        }
      }
      var saving = action() === "save";
      if (saving) {
        if (!lower(targetWs.value)) {
          setError("You have no workspace you can create a table in.");
          return;
        }
        if (!IDENT_RE.test(lower(targetColl.value))) {
          setError("Collection: lowercase letters, numbers and underscores, not starting with a number.");
          targetColl.focus();
          return;
        }
        if (!IDENT_RE.test(lower(targetTable.value))) {
          setError("Table: lowercase letters, numbers and underscores, not starting with a number.");
          targetTable.focus();
          return;
        }
      }
      if (typeof window.setSqlEditorValue !== "function") {
        setError("The editor is still loading. Try again in a moment.");
        return;
      }
      if (mode() === "new") {
        var statement;
        try {
          statement = createSecretStatement();
        } catch (err) {
          setError(err.message);
          return;
        }
        goBtn.disabled = true;
        goBtn.textContent = "Storing the secret…";
        try {
          await runAndWait(statement.sql, statement.parameters);
          ref = statement.ref;
          clearKeys();
          // Stored now: from here on it is "a credential I've stored", so a
          // second click reads again rather than trying to store it twice.
          storedRadio.checked = true;
          secretRef.value = ref;
          secretRef.dataset.justStored = ref;
          sync();
        } catch (err) {
          var msg = (err && err.message) || "The secret could not be stored.";
          if (/billing account/i.test(msg)) {
            setError(msg, { text: "Set up billing", href: "/studio/billing.html" });
          } else {
            setError(msg);
          }
          return;
        } finally {
          statement = null;
          goBtn.disabled = false;
          goBtn.textContent = goLabel();
        }
      }

      var storedNow = mode() === "stored" && ref && secretRef.dataset.justStored === ref;
      window.setSqlEditorValue(
        saving
          ? createTableStatement(targetFqn(), format.fn, target, ref)
          : readStatement(format.fn, target, ref),
      );
      if (typeof window.runSqlEditorQuery === "function") window.runSqlEditorQuery();
      // The pane stays open: a wrong path or format is the common first
      // result, and fixing it here beats starting over.
      doneEl.textContent =
        (storedNow ? "Secret " + ref + " stored. " : "") +
        (saving
          ? "CREATE TABLE is in the editor and running — " + targetFqn() + " appears in the catalog when it finishes."
          : "The statement is in the editor and running — rows land in Results.");
      delete secretRef.dataset.justStored;
      doneEl.classList.remove("hidden");
    }

    goBtn.addEventListener("click", submit);
    pathInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") submit();
    });

    mount.appendChild(body);
    refreshTargets();
    refreshWorkspaces();
    sync();
    var refreshAll = refreshWorkspaces;
    refreshWorkspaces = function () {
      refreshAll();
      refreshTargets();
    };
    // Built before /me answered — a saved layout reopens this pane at
    // startup — so the lists above were empty for want of information. Fill
    // them as soon as it arrives, and again whenever a picker is opened
    // (grants can change, and the dataset listing lands later still).
    if (!identityKnown()) {
      var waited = 0;
      var poll = setInterval(function () {
        waited += 400;
        if (identityKnown() || waited > 30000) {
          clearInterval(poll);
          refreshWorkspaces();
          sync();
        }
      }, 400);
    }
    [wsSelect, targetWs, targetColl].forEach(function (c) {
      c.addEventListener("focus", function () {
        refreshWorkspaces();
      });
    });
  }

  window.OpteryxConnectBucket = { show: show };

  var rail = railButton();
  if (rail)
    rail.addEventListener("click", function () {
      build();
      if (refreshWorkspaces) refreshWorkspaces();
    });
  // A layout restored with this pane open shows it without a click.
  var pane = document.getElementById("drawer-bucket");
  if (pane && !pane.classList.contains("hidden")) build();

  /* /studio/?connect=bucket — open once the editor can take the statement,
     and drop the parameter so a reload doesn't reopen it. */
  try {
    var params = new URLSearchParams(window.location.search);
    if (params.get("connect") === "bucket") {
      params.delete("connect");
      var qs = params.toString();
      window.history.replaceState(null, "", window.location.pathname + (qs ? "?" + qs : "") + window.location.hash);
      var started = Date.now();
      (function waitForEditor() {
        if (typeof window.setSqlEditorValue === "function") return show();
        if (Date.now() - started > 20000) return show();
        setTimeout(waitForEditor, 150);
      })();
    }
  } catch (e) {
    /* no history API: the link still opens Studio, just without the dialog */
  }
})();
