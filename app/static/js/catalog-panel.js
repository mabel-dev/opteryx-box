/* ============================================================================
   catalog-panel.js — where a workspace's tables live
   ----------------------------------------------------------------------------
   Two surfaces, one module, because they are the same form used at two
   moments (see WORKSPACE-CATALOG-DESIGN.md):

     createPanel()          the Catalog section on app/permissions.html —
                            view, edit connection settings (the credential
                            among them), test, refresh the dataset list
     createStorageChooser() the question added to the New workspace form —
                            the ONLY moment the choice between Opteryx
                            storage and your own catalog exists

   Where a workspace's tables live is fixed when the workspace is created.
   There is no convert, no revert and no "change catalog type" anywhere in
   here: the panel states what the workspace is and closes by saying it can't
   be changed. What stays editable afterwards is the connection — address,
   warehouse, credential — because endpoints move and secrets rotate.

   ── The form is not hardcoded ───────────────────────────────────────────────
   Which catalog types exist, what config fields each one wants, and whether
   this deployment can store credentials at all come from

     GET /v1/catalog-kinds

   so this file holds NO copy of that knowledge. The two hardcoded tables that
   do exist (control's KNOWN_CATALOG_KINDS, the worker's KINDS) answer
   different questions — name validation and name→code — and a third copy here
   would be the one that silently goes stale. Every rendered field, label,
   placeholder and auth option below comes from the descriptor; the raw-JSON
   editor is the escape hatch for anything the descriptor doesn't know, and
   since there is no SQL surface for any of this, that escape hatch is the only
   way to reach an un-anticipated pyiceberg key.

   ── Credentials ─────────────────────────────────────────────────────────────
   A stored credential is write-only by design: GET returns no ciphertext, so
   nothing here can render one back, and nothing here may keep one. A typed
   secret exists between keystroke and fetch and nowhere else — not in
   localStorage, not in a data attribute, not in the JSON editor's text, not in
   a test result. readSecret() below is the single reader and it clears its
   input on the way out.

   ── Degrading ahead of the API ──────────────────────────────────────────────
   Parts of the contract this drives are designed but not yet built. Every one
   of them fails closed rather than breaking the page: a missing
   /v1/catalog-kinds means "own catalogs unavailable" (chooser hidden, panel
   read-only), a missing `can_manage` falls back to the caller's workspace role
   the way the rest of permissions.html derives it, and a 501 from the catalog
   routes renders the deployment-unavailable notice the design already calls
   for. See §2 and §10 of the design doc.

   No bundler in this repo: plain script, one global, loaded after
   vendor/pulsar/api_adapter.js.
   ============================================================================ */
(function (global) {
  "use strict";

  /* -- text ---------------------------------------------------------------- */

  function escapeText(value) {
    var div = document.createElement("div");
    div.textContent = value == null ? "" : String(value);
    return div.innerHTML;
  }

  // escapeText() leaves quotes alone, which is right for element text and
  // wrong inside an attribute — an apostrophe in a title ends a single-quoted
  // value early and the rest of the sentence parses as attributes. Same pair
  // permissions.html keeps for the same reason.
  function escapeAttr(value) {
    return escapeText(value).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // APIAdapter puts the server's `detail` into Error.message, which for these
  // routes IS the user-facing explanation (the 501s in particular say exactly
  // what a deployment is missing). Prefer it over any local fallback.
  function errorMessage(err, fallback) {
    if (err && err.message && String(err.message).trim()) return err.message;
    return fallback || "Something went wrong.";
  }

  function statusOf(err) {
    return (err && (err.statusCode || err.status)) || 0;
  }

  /* -- dates --------------------------------------------------------------- */

  var MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

  function formatDate(ms) {
    if (!ms) return "";
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) return "";
    return d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear();
  }

  // "6 days ago" — the dataset list's age is the only thing we can honestly
  // say about its freshness, so it is said as a fact and never as a verdict.
  function relativeAge(ms) {
    if (!ms) return "";
    var days = Math.floor((Date.now() - Number(ms)) / 86400000);
    if (days < 0) return "just now";
    if (days === 0) return "today";
    if (days === 1) return "yesterday";
    return days + " days ago";
  }

  var STALE_DAYS = 7;

  function isStale(ms) {
    if (!ms) return false;
    return Date.now() - Number(ms) > STALE_DAYS * 86400000;
  }

  /* -- nested config paths ------------------------------------------------- */
  /* A descriptor field's `path` may be dotted ("auth.credential"), because
     config is an arbitrary nested dict passed to pyiceberg verbatim. */

  function getPath(object, path) {
    var parts = String(path).split(".");
    var node = object;
    for (var i = 0; i < parts.length; i++) {
      if (node == null || typeof node !== "object") return undefined;
      node = node[parts[i]];
    }
    return node;
  }

  function setPath(object, path, value) {
    var parts = String(path).split(".");
    var node = object;
    for (var i = 0; i < parts.length - 1; i++) {
      if (typeof node[parts[i]] !== "object" || node[parts[i]] === null) {
        node[parts[i]] = {};
      }
      node = node[parts[i]];
    }
    var last = parts[parts.length - 1];
    // An empty optional field is an absent key, not an empty string —
    // config goes to pyiceberg verbatim and "" is not the same as unset.
    if (value === "" || value === undefined || value === null) {
      delete node[last];
    } else {
      node[last] = value;
    }
  }

  /* -- connection strings --------------------------------------------------- */
  /* A DSN is an INPUT format, never a stored one.

     Nobody holds a PostgreSQL server in their head as six fields; they hold it
     as the one string their tooling already gave them. So the form ASKS for
     that string and takes it apart here, writing the PARTS into state.config -
     which means what is submitted, what the JSON box shows and what is stored
     are the same six keys they have always been. `dsn` never enters config and
     never goes over the wire from this form.

     Control parses one too (control.opteryx/app/postgres_dsn.py) and that copy
     is the AUTHORITY - it is what a terraform provider or a curl reaches. This
     one exists for a different reason: so the fields fill in under the user's
     cursor and they can see what will be stored before committing to a catalog
     choice that is permanent for the workspace's life. The two can disagree
     without harm; the fields on screen are always what gets sent.

     Which field a kind accepts a string into is not hardcoded: the descriptor
     marks it with `expands`, the list of config keys it fills. No kind entry,
     no string box. */

  function dsnField(kindEntry) {
    var fields = (kindEntry && kindEntry.fields) || [];
    for (var i = 0; i < fields.length; i++) {
      if (Array.isArray(fields[i].expands) && fields[i].expands.length) {
        return fields[i];
      }
    }
    return null;
  }

  var DSN_SCHEMES = ["postgres:", "postgresql:"];
  /* Query parameters the parts can hold. A name outside this is refused rather
     than dropped: a misspelt `sslmode` we silently ignored would connect over a
     weaker TLS setting than the one the user wrote down, and nothing on screen
     would say so. */
  var DSN_QUERY_KEYS = { sslmode: "sslmode", schema: "schema", search_path: "schema" };

  function decodeOr(value, fallback) {
    try {
      return decodeURIComponent(value);
    } catch (e) {
      return fallback;
    }
  }

  /** The enum fields of a kind, as `{ path: [option, ...] }`. A value parsed
      out of a string has to be one the FIELDS pane could also hold - a select
      cannot show `sslmode=verify_full`, and storing what no control can display
      is how a form starts lying about what a workspace is pointed at. */
  function enumOptionsOf(kindEntry) {
    var options = {};
    ((kindEntry && kindEntry.fields) || []).forEach(function (field) {
      if (field.type === "enum" && Array.isArray(field.options)) {
        options[field.path] = field.options;
      }
    });
    return options;
  }

  /** `{ config }` for a string that reads, `{ error }` for one that doesn't.
      The error names what is structurally wrong and never echoes a value -
      these strings go on screen next to the box. `enums` is optional and comes
      from the descriptor; without it the values are taken as given. */
  function parseDsn(text, enums) {
    var raw = String(text == null ? "" : text).trim();
    if (!raw) return { error: "" };

    var url;
    try {
      url = new URL(raw);
    } catch (e) {
      // The URL parser rejects a bad port along with everything else, and it
      // is by far the likeliest way to get here from a real address.
      return {
        error: /:[^/@]*[^0-9/@][^/@]*(\/|$)/.test(raw)
          ? "That port isn't a number."
          : "That doesn't look like a connection string. It starts " +
            "postgres:// or postgresql://",
      };
    }
    if (DSN_SCHEMES.indexOf(url.protocol) === -1) {
      return { error: "A connection string starts postgres:// or postgresql://" };
    }
    if (!url.hostname) return { error: "That string has no host." };

    var database = decodeOr(url.pathname.replace(/^\//, ""), "");
    if (!database) {
      return {
        error: "Add the database after the host — postgres://user@host:5432/mydatabase",
      };
    }
    if (database.indexOf("/") !== -1) {
      return { error: "There's more than one path segment after the host." };
    }

    var config = { host: url.hostname, dbname: database };
    if (url.port) config.port = Number(url.port);
    if (url.username) config.user = decodeOr(url.username, url.username);

    var bad = null;
    url.searchParams.forEach(function (value, key) {
      var mapped = DSN_QUERY_KEYS[String(key).toLowerCase()];
      if (!mapped) {
        if (!bad) bad = key;
        return;
      }
      config[mapped] = value;
    });
    if (bad) {
      return { error: "Opteryx doesn't read " + bad + " from a connection string." };
    }

    var allowed = enums || {};
    var rejected = Object.keys(config).filter(function (key) {
      return allowed[key] && allowed[key].indexOf(String(config[key])) === -1;
    });
    if (rejected.length) {
      // Naming the alternatives, because this is nearly always a typo in a
      // value with three legal spellings.
      return {
        error:
          rejected[0] +
          " has to be one of " +
          allowed[rejected[0]].join(", ") +
          ".",
      };
    }

    // The password comes back SEPARATELY and never as part of `config`. A
    // connection string has one in it - that is the format people are pasting
    // from - but config is stored as plain text, so the secret is handed to the
    // caller to put in the credential input, where it is encrypted like any
    // typed one. Nothing about that split is the user's problem.
    return { config: config, secret: url.password ? decodeOr(url.password, url.password) : "" };
  }

  /* -- copy ---------------------------------------------------------------- */
  /* A closed set of error codes, so this file owns the sentence rather than
     showing whatever the catalog service said — a REST catalog can echo a
     bearer token back inside an error body, so upstream text never reaches
     the screen. */

  function hostOf(uri) {
    try {
      return new URL(String(uri)).host;
    } catch (e) {
      return String(uri || "the address given");
    }
  }

  function testFailureMessage(result, context) {
    var code = (result && result.error_code) || "internal";
    var host = hostOf(context && context.uri);
    var identity = (context && context.ambientIdentity) || "Opteryx";
    switch (code) {
      case "unreachable":
      case "dns_failure":
        return (
          "Couldn't reach the metastore at " +
          host +
          ". Check the address, and that the service accepts connections from Opteryx."
        );
      case "tls_failure":
        return "The metastore's certificate couldn't be verified.";
      case "auth_failed":
        return context && context.authMode === "stored"
          ? "The metastore rejected the credential."
          : "The metastore refused Opteryx's identity. Grant " +
              identity +
              " read access, or store a credential instead.";
      case "not_found":
        if (context && context.kind === "firestore") {
          return (
            "No Firestore database " +
            (context.database || "(default)") +
            " in project " +
            (context.project || "given") +
            "."
          );
        }
        return (
          "Connected, but the warehouse " +
          ((context && context.warehouse) || "given") +
          " wasn't found."
        );
      case "timeout":
        return "The metastore didn't answer in time.";
      case "blocked_host":
        return "That address isn't allowed. Metastores must be reachable over https at a public address.";
      case "unsupported":
        return "Opteryx can't talk to a metastore of that kind at this address.";
      default:
        return "The connection test failed.";
    }
  }

  function testSuccessMessage(result) {
    // An ambient test runs as CONTROL's identity, not the engine's — they are
    // different service accounts, so "the credential works" is not something
    // it can honestly report. The server says so with `conclusive`, and this
    // is where that honesty has to survive contact with the UI: a green tick
    // that proves nothing is worse than no tick.
    if (result && result.conclusive === false && result.collection_count != null) {
      // Firestore, ambient: the list is real (control read it), but control
      // and the engine are different service accounts.
      return {
        tone: "warn",
        text:
          "Connected. " +
          result.collection_count +
          (result.collection_count === 1 ? " collection" : " collections") +
          " found. Queries use a different identity, so the first query is what " +
          "proves they can read it.",
      };
    }
    if (result && result.conclusive === false) {
      return {
        tone: "warn",
        text:
          "The metastore is reachable and the address is right. Whether Opteryx's " +
          "identity is allowed to read it can only be proven by a query — save " +
          "this, then run one.",
      };
    }
    var count = result && result.namespace_count;
    var sample = (result && result.sample) || [];
    // What answered, when it is not what was asked for. A postgres binding
    // pointed at CockroachDB connects perfectly and is worth SAYING, because
    // it is the one moment someone can still be surprised by it cheaply.
    var server =
      result && result.server_flavour && result.server_flavour !== "postgresql"
        ? result.server_label || result.server_flavour
        : "";
    var text = server ? "Connected to " + server + "." : "Connected.";
    if (count != null) {
      text += " " + count + (count === 1 ? " namespace" : " namespaces") + " found";
      text += sample.length ? ": " + sample.slice(0, 5).join(", ") + "." : ".";
    }
    var collections = result && result.collection_count;
    if (collections != null) {
      text += " " + collections + (collections === 1 ? " collection" : " collections") + " found.";
    }
    return { tone: "ok", text: text };
  }

  /* -- client -------------------------------------------------------------- */

  function createClient(options) {
    var opts = options || {};
    var api = null;

    function ensure() {
      if (api) return api;
      if (typeof APIAdapter === "undefined") {
        throw new Error("APIAdapter not available");
      }
      api = new APIAdapter("catalog", {
        baseURL: opts.baseURL,
        debug: false,
        unauthorizedHandler:
          opts.unauthorizedHandler ||
          function () {
            global.location.href = "/login.html";
          },
      });
      return api;
    }

    function ws(name) {
      return "/v1/workspaces/" + encodeURIComponent(name) + "/catalog";
    }

    return {
      async getKinds() {
        return await ensure().get("/v1/catalog-kinds");
      },
      async get(workspace) {
        return await ensure().get(ws(workspace));
      },
      /** Settings only — `kind` can't change, and the server enforces that. */
      async save(workspace, payload, expectedVersion) {
        var body = payload;
        if (expectedVersion) {
          // Body field rather than an If-Match header: APIAdapter owns its
          // own header set and takes no per-request headers. Same token,
          // same 412, one fewer thing to thread through the adapter.
          body = Object.assign({}, payload, {
            expected_version: expectedVersion,
          });
        }
        return await ensure().put(ws(workspace), body);
      },
      /** No body: tests what is SAVED, so it carries no secret. */
      async testSaved(workspace) {
        return await ensure().post(ws(workspace) + "/test", {});
      },
      /** Carries a plaintext secret; used before a workspace exists. */
      async testDraft(payload) {
        return await ensure().post("/v1/catalog-connections/test", payload);
      },
      /** Firestore's draft test, owner-scoped to a workspace already bound to
          it: the probe result plus every collection the database holds. A
          stored-mode payload with no secret uses the saved key. */
      async listCollections(workspace, payload) {
        return await ensure().post(ws(workspace) + "/collections", payload);
      },
      /** `analyze` asks the source to recompute its own statistics first. It
          is a query parameter rather than a body field because the route takes
          it as one. It runs a statement on the customer's server, so the panel
          decides per source whether it is asked for (always for PostgreSQL,
          opt-in elsewhere) - this client just carries the answer. */
      async sync(workspace, analyze) {
        var path = ws(workspace) + "/sync" + (analyze ? "?analyze=true" : "");
        return await ensure().post(path, {});
      },
    };
  }

  /* -- descriptor ---------------------------------------------------------- */
  /* One fetch per page load, shared by the panel and the chooser. A failure is
     cached as a null descriptor rather than retried on every render: if this
     deployment has no /v1/catalog-kinds, it will not grow one mid-session. */

  var descriptorPromise = null;

  function loadDescriptor(client) {
    if (descriptorPromise) return descriptorPromise;
    descriptorPromise = client
      .getKinds()
      .then(function (doc) {
        return doc && Array.isArray(doc.kinds) ? doc : null;
      })
      .catch(function (err) {
        console.warn("catalog: /v1/catalog-kinds unavailable:", err);
        return null;
      });
    return descriptorPromise;
  }

  /* What this deployment can do. When the descriptor doesn't say — because
     /v1/catalog-kinds isn't built yet — "unknown" is NOT the same answer for
     every capability, and treating it as one was wrong in both directions:

       own_catalog, stored_credentials   fail CLOSED. Both gate a permanent,
                                         credential-carrying choice; offering
                                         one this deployment can't honour puts
                                         a secret in flight for nothing.
       test_connection, dataset_list_sync  fail OPEN. Both are diagnostics on a
                                         workspace that already exists. Hiding
                                         them asserts "your deployment can't do
                                         this", which we don't know — and it
                                         hid the dataset-list refresh on every
                                         real deployment. If the endpoint isn't
                                         there, its own 404/501 says so in the
                                         designed words. */
  var CAPABILITY_DEFAULTS = {
    own_catalog: false,
    stored_credentials: false,
    test_connection: true,
    dataset_list_sync: true,
  };

  function capability(descriptor, name) {
    var caps = (descriptor && descriptor.capabilities) || {};
    var entry = caps[name];
    if (!entry) {
      return { available: !!CAPABILITY_DEFAULTS[name], message: "" };
    }
    return {
      available: entry.available !== false,
      message: entry.message || "",
    };
  }

  function kindByName(descriptor, kind) {
    // `house_kinds` are forms for bindings the house made by hand (Firestore).
    // Never offered at creation — the chooser reads `kinds` alone — but a
    // workspace already bound to one still needs its form to edit.
    var kinds = ((descriptor && descriptor.kinds) || []).concat(
      (descriptor && descriptor.house_kinds) || [],
    );
    for (var i = 0; i < kinds.length; i++) {
      if (kinds[i].kind === kind) return kinds[i];
    }
    return null;
  }

  // Everything the UI needs to name a catalog type, whether or not the
  // descriptor knows it. A workspace bound to a kind this deployment has since
  // stopped advertising still has to render as something.
  function kindLabel(descriptor, kind) {
    var entry = kindByName(descriptor, kind);
    if (entry) return entry.label || entry.kind;
    // No descriptor (or a kind it no longer advertises): the shared module's
    // fallback, so the rail, the tree and this panel can't disagree about
    // what an unrecognised kind is called. Deliberately NOT a lookup table of
    // nice names — that is the third hardcoded copy this module exists to
    // avoid.
    var marks = global.OpteryxCatalogMarks;
    if (marks) return marks.labelFor(kind);
    if (!kind || kind === "native") return "Opteryx storage";
    return kind.charAt(0).toUpperCase() + kind.slice(1);
  }

  function kindIcon(descriptor, kind, flavour) {
    var entry = kindByName(descriptor, kind);
    var marks = global.OpteryxCatalogMarks;
    // The `/icons/catalog-<kind>.svg` convention lives in ONE place
    // (catalog-marks.js), because the Studio's dataset tree resolves the same
    // icon for the same kind without ever loading this file. So does the list
    // of which FLAVOURS have a mark of their own - a mask pointed at a missing
    // file draws nothing, so only that module can answer it.
    if (marks) return marks.iconFor(kind, entry && entry.icon, flavour);
    if (entry && entry.icon) return "/icons/" + entry.icon + ".svg";
    if (!kind || kind === "native") return "/icons/catalog-native.svg";
    return "/icons/catalog-" + kind + ".svg";
  }

  /** What actually answered, when that is something other than the connector's
      own name. "" when nobody has connected yet, when the server is ordinary
      PostgreSQL, or when this deployment's control is too old to report it -
      all three of which mean "say what the binding says". */
  function serverLabel(binding) {
    if (!binding || !binding.server_flavour) return "";
    if (binding.server_flavour === "postgresql") return "";
    return binding.server_label || binding.server_flavour;
  }

  /* Tabler `info-square-rounded`, inline for the same reason resultBlock's
     glyphs are: currentColor only follows the page's color on inline SVG, and
     these sit in a muted label and darken with it.

     The tooltip is the `title` attribute and nothing else — js/tooltips.js
     watches for hover and focus on anything carrying one, borrows it, draws
     the styled bubble and puts it back. So there is no wiring here and none
     at the call sites, and an icon still works on a page that does not load
     that script: the browser's own bubble says the same words.

     `tabindex="0"` because a hint only reachable by hover is not reachable at
     all for anyone on a keyboard, and the tooltip engine shows on focus.

     What belongs in one: an explanation of what a field IS or what an action
     WOULD DO — text that reads the same on every visit. NOT a warning about
     the current state ("you may be missing recently created tables"), which
     appears precisely when something needs attention and must not be hidden
     behind a hover. */
  function infoIcon(text) {
    if (!text) return "";
    return (
      '<span class="kv-info" tabindex="0" role="img" title="' +
      escapeAttr(text) +
      '" aria-label="' +
      escapeAttr(text) +
      '"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
      'stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M12 9h.01" />' +
      '<path d="M11 12h1v4h1" />' +
      '<path d="M12 3c7.2 0 9 1.8 9 9s-1.8 9 -9 9s-9 -1.8 -9 -9s1.8 -9 9 -9z" />' +
      "</svg></span>"
    );
  }

  /** A kv-row label with its explanation folded into an info icon beside it. */
  function kvLabel(label, hint) {
    return (
      '<span class="kv-label">' + escapeText(label) + infoIcon(hint) + "</span>"
    );
  }

  function markSpan(iconUrl, extraClass) {
    return (
      '<span class="' +
      (extraClass || "catalog-mark") +
      '" style="--catalog-mark: url(\'' +
      escapeAttr(iconUrl) +
      "')\"></span>"
    );
  }

  /* -- the connection form ------------------------------------------------- */
  /* Rendered from the descriptor, used by BOTH the panel's edit state and the
     create-form chooser. `state` is the single source of truth:

       { kind, config, authMode, injectAs, preserveSqlCase, hasStoredSecret }

     The typed secret is deliberately NOT in it — it lives in the DOM input
     until readSecret() takes it. */

  function makeState(descriptor, kind, binding) {
    var config = JSON.parse(JSON.stringify((binding && binding.config) || {}));
    // Seed the descriptor's defaults for anything the binding doesn't carry.
    // Without this a field the form doesn't render (see connectionForm's
    // single-option rule) would simply never reach the server.
    var entry = kindByName(descriptor, kind);
    ((entry && entry.fields) || []).forEach(function (field) {
      if (field.default === undefined) return;
      if (getPath(config, field.path) === undefined) {
        setPath(config, field.path, field.default);
      }
    });
    return {
      kind: kind,
      config: config,
      authMode: (binding && binding.auth && binding.auth.mode) || firstOfferedMode(entry),
      // With a sole credential there is no "Deliver as" select for
      // `controls.injectAs()` to read, so the one destination is seeded here.
      injectAs:
        (binding && binding.auth && binding.auth.inject_as) ||
        (soleCredential(entry) ? soleCredential(entry).option.path : ""),
      preserveSqlCase: !!(binding && binding.preserve_sql_case),
      hasStoredSecret: !!(
        binding &&
        binding.auth &&
        binding.auth.mode === "stored"
      ),
    };
  }

  /** `options.path === false` renders the control WITHOUT `data-path`, which is
      what makes it invisible to the state-syncing in wireForm. The connection
      string is the one field like that: it is read, taken apart, and never
      stored under its own name. */
  function fieldControl(field, value, idPrefix, options) {
    var id = idPrefix + "-f-" + String(field.path).replace(/[^a-z0-9]/gi, "-");
    var bound = !(options && options.path === false);
    var attrs =
      'id="' +
      id +
      '"' +
      (bound
        ? ' data-path="' + escapeAttr(field.path) + '"'
        : ' data-catalog-dsn="1"') +
      // `autocomplete="off"` is ignored by browsers on a password input - they
      // offer a saved credential anyway, which is how an EMPTY connection
      // string field arrives on screen already filled with something nobody
      // typed. "new-password" is the one value they honour, and the password
      // managers take their own opt-outs.
      (bound ? ' autocomplete="off"' : ' autocomplete="new-password"') +
      ' data-1p-ignore="true" data-lpignore="true" data-bwignore="true"';
    var html = "";

    if (field.type === "collection_choice") {
      // Filled in by the panel from what the database actually lists — see
      // renderCollectionChoice. No `data-path`: its checkboxes write
      // state.config themselves, so the generic text-field syncing in
      // wireForm leaves it alone.
      return (
        '<div class="field"><label>' +
        escapeText(field.label || field.path) +
        '</label><div class="catalog-collection-choice" data-collection-choice="1"></div></div>'
      );
    }

    if (field.type === "enum" && Array.isArray(field.options)) {
      html += "<select " + attrs + ">";
      field.options.forEach(function (option) {
        html +=
          '<option value="' +
          escapeAttr(option) +
          '"' +
          (String(value) === String(option) ? " selected" : "") +
          ">" +
          escapeText(option) +
          "</option>";
      });
      html += "</select>";
    } else if (field.type === "number") {
      html +=
        '<input type="number" ' +
        attrs +
        ' data-number="1" value="' +
        escapeAttr(value == null ? "" : value) +
        '" placeholder="' +
        escapeAttr(field.placeholder || "") +
        '" />';
    } else if (field.type === "string_list") {
      html +=
        '<input type="text" ' +
        attrs +
        ' data-list="1" value="' +
        escapeAttr(Array.isArray(value) ? value.join(", ") : value || "") +
        '" placeholder="' +
        escapeAttr(field.placeholder || "") +
        '" />';
    } else {
      html +=
        "<input " +
        // The string usually carries a password, so it is masked like any other
        // credential input. What was understood from it is shown underneath as
        // the parts, which is the readable confirmation that matters.
        (bound ? 'type="text" ' : 'type="password" ') +
        attrs +
        ' value="' +
        escapeAttr(value == null ? "" : value) +
        '" placeholder="' +
        escapeAttr(field.placeholder || "") +
        '" />';
    }

    return (
      '<div class="field">' +
      '<label for="' +
      id +
      '">' +
      escapeText(field.label || field.path) +
      // "optional" is for a field that can be left EMPTY. It would be a
      // half-truth on the connection string (the address is required; this is
      // one of two ways to give it) and a plain falsehood on a field carrying a
      // default - port, TLS and schema are never blank, they arrive filled in,
      // and marking them optional made the form look like it was asking for
      // something it had already answered.
      (field.required || !bound || field.default !== undefined
        ? ""
        : ' <span class="field-optional">optional</span>') +
      "</label>" +
      html +
      (field.help
        ? '<p class="field-hint">' + escapeText(field.help) + "</p>"
        : "") +
      "</div>"
    );
  }

  /** The auth mode a fresh binding of this kind starts in: the first one the
      descriptor offers for it. Hardcoding "ambient" here selected a mode
      postgres does not have, so its one radio rendered unchecked and the
      request went out as ambient - which control now refuses, but the form
      should never have offered it. */
  /* What a credential field shows when it is empty. A mask rather than an
     instruction: the field is a password input under a label that already
     names it, so "Paste the new password" spent a line telling someone to
     type into the box they are looking at. It is a PLACEHOLDER and never a
     value - readSecret() must never come back holding this. */
  var SECRET_PLACEHOLDER = "******";

  function firstOfferedMode(kindEntry) {
    var modes = (kindEntry && kindEntry.auth_modes) || [];
    return modes.length ? modes[0].mode : "ambient";
  }

  /** The single credential a kind takes, when that is all its auth amounts to
      - or null when there is a genuine choice to render.

      Postgres authenticates with a password: one mode, one destination, no
      alternative. Asking that as "Authentication" with a one-option radio, a
      "Credential" box and a one-option "Deliver as" select is three controls
      around a question with one answer, and it made a password look like a
      different KIND of thing from the host and the user beside it. It isn't -
      it is another field of the connection. Iceberg, which genuinely offers
      ambient-or-stored and several destinations, still gets the full block. */
  function soleCredential(kindEntry) {
    var modes = (kindEntry && kindEntry.auth_modes) || [];
    if (modes.length !== 1 || modes[0].mode !== "stored") return null;
    var options = modes[0].inject_as_options || [];
    if (options.length !== 1 || modes[0].inject_as_custom) return null;
    return { mode: modes[0], option: options[0] };
  }

  /** The credential as one ordinary field. `state.hasStoredSecret` makes it a
      REPLACEMENT: a stored secret is write-only, so there is nothing to render
      back and the field asks for a new one instead. */
  function credentialField(sole, state, descriptor, idPrefix) {
    var stored = capability(descriptor, "stored_credentials");
    var label = sole.option.label || "Credential";
    var id = idPrefix + "-secret";
    if (!stored.available) {
      return (
        '<div class="field"><label>' +
        escapeText(label) +
        "</label>" +
        '<p class="field-hint">' +
        escapeText(
          stored.message ||
            "Stored credentials aren't switched on for this deployment.",
        ) +
        "</p></div>"
      );
    }
    return (
      '<div class="field"><label for="' +
      id +
      '">' +
      escapeText(state.hasStoredSecret ? "New " + label.toLowerCase() : label) +
      "</label>" +
      '<input id="' +
      id +
      '" type="password" data-catalog-secret-input="1" autocomplete="new-password" data-1p-ignore="true" data-lpignore="true" data-bwignore="true" ' +
      'placeholder="' +
      escapeAttr(SECRET_PLACEHOLDER) +
      '" />' +
      "</div>"
    );
  }

  function authBlock(kindEntry, state, descriptor, idPrefix) {
    var modes = (kindEntry && kindEntry.auth_modes) || [];
    var stored = capability(descriptor, "stored_credentials");
    var identity = (descriptor && descriptor.ambient_identity) || "";
    var html = '<div class="field"><label>Authentication</label>';
    html += '<div class="role-radio-group">';

    modes.forEach(function (mode) {
      var isStored = mode.mode === "stored";
      var disabled = isStored && !stored.available;
      var checked = state.authMode === mode.mode && !disabled;
      html +=
        '<label class="role-radio-option' +
        (disabled ? " role-radio-option--disabled" : "") +
        '">' +
        '<input type="radio" name="' +
        idPrefix +
        '-auth" value="' +
        escapeAttr(mode.mode) +
        '"' +
        (checked ? " checked" : "") +
        (disabled ? " disabled" : "") +
        " />" +
        '<span class="role-radio-text"><strong>' +
        escapeText(mode.label || mode.mode) +
        "</strong>" +
        (disabled
          ? " — not available here"
          : mode.mode === "ambient"
            ? " — nothing is stored"
            : " — encrypted with your deployment's key") +
        "</span></label>";

      if (mode.mode === "ambient") {
        html +=
          '<div class="catalog-auth-detail" data-auth-detail="ambient"' +
          (state.authMode === "ambient" ? "" : ' hidden') +
          ">";
        if (identity) {
          html +=
            '<div class="notice">Grant read access to <code>' +
            escapeText(identity) +
            '</code> in your metastore.' +
            '<button type="button" class="btn btn-secondary btn-sm catalog-copy-identity" ' +
            'data-identity="' +
            escapeAttr(identity) +
            '">Copy</button></div>';
        } else {
          html +=
            '<p class="field-hint">Opteryx authenticates as its own service ' +
            "identity. Your metastore has to allow it.</p>";
        }
        html += "</div>";
      }

      if (isStored) {
        html +=
          '<div class="catalog-auth-detail" data-auth-detail="stored"' +
          (state.authMode === "stored" ? "" : " hidden") +
          ">";
        if (disabled) {
          html +=
            '<p class="field-hint">' +
            escapeText(
              stored.message ||
                "Stored credentials aren't switched on for this deployment. Ask your " +
                  "administrator to configure a metastore encryption key, or use Opteryx's " +
                  "own identity instead.",
            ) +
            "</p>";
        } else {
          var options = mode.inject_as_options || [];
          // One destination and no custom path: "Deliver as" would be a
          // one-option select asking nothing. The credential is named after
          // where it goes instead, and the select stays in the DOM, hidden,
          // so controls.injectAs() still reads it.
          var fixedDestination =
            options.length === 1 && !mode.inject_as_custom ? options[0] : null;
          var secretLabel = fixedDestination
            ? fixedDestination.label || "Credential"
            : "Credential";
          html += '<div class="form-stack">';
          html +=
            '<div class="field"><label for="' +
            idPrefix +
            '-secret">' +
            escapeText(
              state.hasStoredSecret
                ? "New " + secretLabel.charAt(0).toLowerCase() + secretLabel.slice(1)
                : secretLabel,
            ) +
            "</label>" +
            '<input id="' +
            idPrefix +
            '-secret" type="password" data-catalog-secret-input="1" autocomplete="new-password" data-1p-ignore="true" data-lpignore="true" data-bwignore="true" ' +
            'placeholder="' +
            SECRET_PLACEHOLDER +
            '" />' +
            (state.hasStoredSecret
              ? '<p class="field-hint">Leave empty to keep the saved one.</p>'
              : "") +
            "</div>";

          var current = state.injectAs || mode.inject_as_default || "";
          html +=
            '<div class="field"' +
            (fixedDestination ? " hidden" : "") +
            '><label for="' +
            idPrefix +
            '-inject">Deliver as</label>' +
            '<select id="' +
            idPrefix +
            '-inject">';
          var matched = false;
          options.forEach(function (option) {
            var selected = option.path === current;
            if (selected) matched = true;
            html +=
              '<option value="' +
              escapeAttr(option.path) +
              '"' +
              (selected ? " selected" : "") +
              ">" +
              escapeText(option.label + " (" + option.path + ")") +
              "</option>";
          });
          if (mode.inject_as_custom) {
            html +=
              '<option value="__custom"' +
              (!matched && current ? " selected" : "") +
              ">Other — custom path…</option>";
          }
          html += "</select>";
          html +=
            '<input id="' +
            idPrefix +
            '-inject-custom" type="text" autocomplete="off" ' +
            'placeholder="e.g. auth.credential" value="' +
            escapeAttr(!matched && current ? current : "") +
            '"' +
            (!matched && current ? "" : " hidden") +
            " />";
          html +=
            '<p class="field-hint">Which setting your metastore expects the ' +
            "credential in.</p></div>";
          html += "</div>";
        }
        html += "</div>";
      }
    });

    html += "</div></div>";
    return html;
  }

  function connectionForm(descriptor, state, options) {
    var opts = options || {};
    var idPrefix = opts.idPrefix || "catalog";
    var kindEntry = kindByName(descriptor, state.kind);
    var fields = (kindEntry && kindEntry.fields) || [];
    var html = '<div class="form-stack" data-catalog-form="1">';

    // Catalog type is a stated fact, never a control: in the edit form
    // because it is fixed for the workspace's life, and in the create form
    // because exactly one kind exists today. A select appears only when the
    // deployment actually offers a choice, and only before creation.
    if (opts.showTypeFact !== false) {
      html +=
        '<div class="field"><label>Metastore type</label>' +
        '<div class="catalog-fixed-type">' +
        markSpan(kindIcon(descriptor, state.kind), "catalog-mark catalog-mark--sm") +
        escapeText(kindLabel(descriptor, state.kind)) +
        (kindEntry && kindEntry.sublabel
          ? " (" + escapeText(kindEntry.sublabel) + ")"
          : "") +
        "</div></div>";
    }

    // The connection string, above the fields it fills in. Both are on screen
    // at once and always: this is the string people already have in their hand,
    // and the fields are the same answer written out - typing in either is a
    // way of saying the same thing, so hiding one behind the other only made
    // the form a place to get lost in.
    var stringField = dsnField(kindEntry);
    var sole = soleCredential(kindEntry);
    var credentialPlaced = false;
    if (stringField) {
      html +=
        '<div class="catalog-entry" data-catalog-entry="1">' +
        fieldControl(stringField, "", idPrefix, { path: false }) +
        '<p class="catalog-entry-error error-bar hidden" data-catalog-dsn-error="1"></p>' +
        "</div>";
    }

    fields.forEach(function (field) {
      // A select with one option is not a control — it is the type's own
      // definition wearing a form field's clothes, and next to the "Catalog
      // type" fact above it read as the same question asked twice. Its value
      // still travels: makeState() seeded the default into config. The raw
      // JSON editor below remains the way to override it.
      if (
        field.type === "enum" &&
        Array.isArray(field.options) &&
        field.options.length <= 1
      ) {
        return;
      }
      // The string field is rendered above, in its own pane, and is not one of
      // these: it has no config key of its own to carry.
      if (field === stringField) return;
      html += fieldControl(field, getPath(state.config, field.path), idPrefix);
      // The credential sits where the descriptor says it belongs - for postgres
      // after `user`, because "user and password" is one thought. With no
      // `after` it falls to the end of the list, below.
      if (sole && sole.option.after === field.path) {
        html += credentialField(sole, state, descriptor, idPrefix);
        credentialPlaced = true;
      }
    });
    if (sole && !credentialPlaced) {
      html += credentialField(sole, state, descriptor, idPrefix);
    }

    html +=
      '<details class="field catalog-advanced">' +
      "<summary>Advanced — edit connection settings as JSON</summary>" +
      '<textarea spellcheck="false" data-catalog-json="1">' +
      escapeText(JSON.stringify(state.config, null, 2)) +
      "</textarea>" +
      '<p class="field-hint">' +
      advancedJsonHint(state.kind, descriptor) +
      "</p>" +
      '<p class="error-bar hidden" data-catalog-json-error="1"></p>' +
      "</details>";

    // No modes means no question to ask - a kind the engine registers itself
    // carries no credential of ours. The heading over an empty radio group was
    // the form asking nothing, twice.
    if (!sole && ((kindEntry && kindEntry.auth_modes) || []).length) {
      html += authBlock(kindEntry, state, descriptor, idPrefix);
    }

    html += "</div>";
    return html;
  }

  // An Iceberg binding is checked against opteryx-iceberg's allow-list - control
  // answers 400 for any other setting - and the engine never applies
  // preserve_sql_case to an Iceberg catalog, so neither "anything" nor the
  // flag is offered there.
  function advancedJsonHint(kind, descriptor) {
    var iceberg = kind === "iceberg";
    return (
      (iceberg
        ? "Only the Iceberg REST settings Opteryx supports are accepted; anything " +
          "else is refused when you save. "
        : "Anything your metastore understands. ") +
      "Kept in step with the fields above. " +
      reservedKeysSentence(descriptor) +
      " Connection settings are stored as plain text — put credentials in the " +
      "credential field, not here." +
      (iceberg
        ? ""
        : ' Add <code>"preserve_sql_case": true</code> to keep the capitalisation ' +
          "your metastore uses; without it table names are lowercased.")
    );
  }

  function reservedKeysSentence(descriptor) {
    var keys = (descriptor && descriptor.reserved_config_keys) || [
      "workspace",
      "connector",
      "prefix",
    ];
    return (
      keys
        .map(function (key) {
          return "<code>" + escapeText(key) + "</code>";
        })
        .join(", ") + " are set by Opteryx and can't be used here."
    );
  }

  /* -- form controller ----------------------------------------------------- */
  /* Wires a rendered connectionForm() to its state object. Returns readers the
     caller uses at submit time; owns nothing else. */

  function wireForm(root, descriptor, state, onChange) {
    var jsonEl = root.querySelector("[data-catalog-json]");
    var jsonErrorEl = root.querySelector("[data-catalog-json-error]");
    var jsonValid = true;

    function notify() {
      if (onChange) onChange();
    }

    function syncJsonFromState() {
      // Never fight the user's cursor: if they are typing in the JSON box,
      // the JSON box is the source of truth until they leave it.
      if (!jsonEl || document.activeElement === jsonEl) return;
      var shown = JSON.parse(JSON.stringify(state.config));
      // Only once it is on: an option nobody has asked for is noise in a box
      // that is otherwise exactly what gets stored.
      if (state.preserveSqlCase) shown.preserve_sql_case = true;
      jsonEl.value = JSON.stringify(shown, null, 2);
    }

    function syncFieldsFromState() {
      Array.prototype.forEach.call(
        root.querySelectorAll("[data-path]"),
        function (input) {
          if (document.activeElement === input) return;
          var value = getPath(state.config, input.dataset.path);
          if (input.dataset.list) {
            input.value = Array.isArray(value) ? value.join(", ") : value || "";
          } else {
            input.value = value == null ? "" : value;
          }
        },
      );
    }

    Array.prototype.forEach.call(
      root.querySelectorAll("[data-path]"),
      function (input) {
        input.addEventListener("input", function () {
          var value = input.value.trim();
          if (input.dataset.list) {
            var parts = value
              .split(",")
              .map(function (part) {
                return part.trim();
              })
              .filter(Boolean);
            setPath(state.config, input.dataset.path, parts.length ? parts : "");
          } else if (input.dataset.number) {
            setPath(state.config, input.dataset.path, value === "" ? "" : Number(value));
          } else {
            setPath(state.config, input.dataset.path, value);
          }
          syncJsonFromState();
          notify();
        });
        input.addEventListener("change", function () {
          syncJsonFromState();
          notify();
        });
      },
    );

    /* -- the connection-string pane -------------------------------------- */
    /* Typing here writes the PARTS into state.config and leaves everything
       downstream - the JSON box, the payload, the server - seeing a form that
       was filled in field by field. */

    var dsnEnums = enumOptionsOf(kindByName(descriptor, state.kind));
    // A string that doesn't read has filled NOTHING in, and where a workspace's
    // tables live is fixed at creation - so this blocks the submit rather than
    // letting a postgres binding be written with no host and no way to repair
    // it. Only while the string pane is the one being used: a stale string
    // behind a filled-in fields pane is not an error.
    var dsnError = "";
    var dsnEl = root.querySelector("[data-catalog-dsn]");
    var dsnErrorEl = root.querySelector("[data-catalog-dsn-error]");
    /* The only feedback the box needs: what was UNDERSTOOD is shown by the
       fields below it filling in, which is the same thing said in the place the
       user will edit it. */
    function renderDsnFeedback(parsed) {
      if (dsnErrorEl) {
        if (parsed && parsed.error) {
          dsnErrorEl.textContent = parsed.error;
          dsnErrorEl.classList.remove("hidden");
        } else {
          dsnErrorEl.classList.add("hidden");
        }
      }
    }

    if (dsnEl) {
      dsnEl.addEventListener("input", function () {
        var parsed = parseDsn(dsnEl.value, dsnEnums);
        dsnError = parsed.error || "";
        if (parsed.secret) {
          // Straight into the credential input, which is where a typed one
          // would have gone: from there readSecret() takes it at submit and it
          // is encrypted before it is stored. It does NOT go into config, and
          // it is not one of the parts shown back below the box.
          var secretEl = root.querySelector("[data-catalog-secret-input]");
          if (secretEl) secretEl.value = parsed.secret;
        }
        if (parsed.config) {
          // setPath, key by key: a config key the string cannot carry (an
          // Iceberg-ish extra someone put in the JSON box) survives a paste.
          Object.keys(parsed.config).forEach(function (key) {
            setPath(state.config, key, parsed.config[key]);
          });
          syncFieldsFromState();
          syncJsonFromState();
        }
        renderDsnFeedback(parsed);
        notify();
      });
      var initial = parseDsn(dsnEl.value, dsnEnums);
      dsnError = initial.error || "";
      renderDsnFeedback(initial);
    }

    if (jsonEl) {
      jsonEl.addEventListener("input", function () {
        var parsed;
        try {
          parsed = JSON.parse(jsonEl.value || "{}");
        } catch (e) {
          jsonValid = false;
          jsonErrorEl.textContent = "That isn't valid JSON yet.";
          jsonErrorEl.classList.remove("hidden");
          notify();
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          jsonValid = false;
          jsonErrorEl.textContent = "Connection settings have to be a JSON object.";
          jsonErrorEl.classList.remove("hidden");
          notify();
          return;
        }
        var reserved = (descriptor && descriptor.reserved_config_keys) || [
          "workspace",
          "connector",
          "prefix",
        ];
        var offending = reserved.filter(function (key) {
          return Object.prototype.hasOwnProperty.call(parsed, key);
        });
        if (offending.length) {
          // Caught here, in the same words the server would use, rather than
          // as a 400 after a round trip.
          jsonValid = false;
          jsonErrorEl.innerHTML =
            "<code>" +
            escapeText(offending[0]) +
            "</code> is set by Opteryx and can't be part of your connection settings.";
          jsonErrorEl.classList.remove("hidden");
          notify();
          return;
        }
        jsonValid = true;
        jsonErrorEl.classList.add("hidden");
        // Lifted out rather than stored: it is a field of the binding beside
        // `config`, and leaving it in would send the catalog library a config
        // key it never asked for.
        if (Object.prototype.hasOwnProperty.call(parsed, "preserve_sql_case")) {
          state.preserveSqlCase = !!parsed.preserve_sql_case;
          delete parsed.preserve_sql_case;
        } else {
          state.preserveSqlCase = false;
        }
        state.config = parsed;
        syncFieldsFromState();
        warnOnSecretish();
        notify();
      });
    }

    function warnOnSecretish() {
      // config is stored as PLAIN TEXT — it is the one place a user can defeat
      // the whole credential design by hand, so a paste that looks like one
      // gets named. A warning, not a block: some of these keys are legitimately
      // non-secret and we can't tell from here.
      if (!jsonErrorEl) return;
      var sensitive = (descriptor && descriptor.sensitive_config_keys) || [];
      var found = sensitive.filter(function (key) {
        return getPath(state.config, key) != null;
      });
      var warnEl = root.querySelector("[data-catalog-secret-warning]");
      if (!warnEl) return;
      if (found.length) {
        warnEl.innerHTML =
          "<code>" +
          escapeText(found[0]) +
          "</code> looks like a credential. Connection settings are stored as " +
          "plain text — move it to the credential field so it's encrypted.";
        warnEl.classList.remove("hidden");
      } else {
        warnEl.classList.add("hidden");
      }
    }

    Array.prototype.forEach.call(
      root.querySelectorAll('input[type="radio"][name$="-auth"]'),
      function (radio) {
        radio.addEventListener("change", function () {
          state.authMode = radio.value;
          Array.prototype.forEach.call(
            root.querySelectorAll("[data-auth-detail]"),
            function (block) {
              block.hidden = block.dataset.authDetail !== radio.value;
            },
          );
          notify();
        });
      },
    );

    var injectEl = root.querySelector('[id$="-inject"]');
    var injectCustomEl = root.querySelector('[id$="-inject-custom"]');
    if (injectEl && injectCustomEl) {
      injectEl.addEventListener("change", function () {
        var custom = injectEl.value === "__custom";
        injectCustomEl.hidden = !custom;
        if (custom) injectCustomEl.focus();
        notify();
      });
    }

    Array.prototype.forEach.call(
      root.querySelectorAll(".catalog-copy-identity"),
      function (button) {
        button.addEventListener("click", function () {
          var value = button.dataset.identity || "";
          try {
            navigator.clipboard.writeText(value);
            var was = button.textContent;
            button.textContent = "Copied";
            setTimeout(function () {
              button.textContent = was;
            }, 1400);
          } catch (e) {
            /* clipboard unavailable — the identity is on screen to select */
          }
        });
      },
    );

    return {
      /** The sentence to show, or "" when the form can be submitted. The
          caller shows this rather than a sentence of its own: "fix the JSON"
          is the wrong thing to say about a connection string. */
      invalidReason: function () {
        if (!jsonValid) return "Fix the connection settings JSON before saving.";
        if (dsnError) return dsnError;
        return "";
      },
      isValid: function () {
        return jsonValid && !dsnError;
      },
      injectAs: function () {
        if (!injectEl) return state.injectAs || "";
        if (injectEl.value === "__custom") {
          return (injectCustomEl && injectCustomEl.value.trim()) || "";
        }
        return injectEl.value;
      },
      /* The ONLY reader of a typed credential, and it empties the input on the
         way out: from here the value exists in one local variable until the
         fetch that encrypts it. Nothing stores it, nothing logs it, and it is
         never put back into the DOM. */
      readSecret: function () {
        var input = root.querySelector("[data-catalog-secret-input]");
        if (!input) return "";
        var value = input.value;
        input.value = "";
        return value;
      },
      clearSecret: function () {
        var input = root.querySelector("[data-catalog-secret-input]");
        if (input) input.value = "";
      },
      /** For a control that writes state.config itself (the collection
          choice) and so never passes through the field handlers above. */
      syncJson: function () {
        syncJsonFromState();
      },
    };
  }

  /* -- payloads ------------------------------------------------------------ */

  function buildPayload(state, controls, secret) {
    var auth = { mode: state.authMode };
    if (state.authMode === "stored") {
      if (secret) auth.secret = secret;
      auth.inject_as = controls.injectAs();
    }
    return {
      kind: state.kind,
      config: state.config,
      auth: auth,
      preserve_sql_case: !!state.preserveSqlCase,
    };
  }

  function resultBlock(tone, text) {
    var glyph =
      tone === "ok"
        ? '<path d="M5 12l5 5l9 -9" />'
        : '<circle cx="12" cy="12" r="9" /><path d="M12 8v4M12 16h.01" />';
    return (
      '<div class="notice catalog-result catalog-result--' +
      tone +
      '"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" ' +
      'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
      'stroke-linejoin="round" role="img" aria-hidden="true">' +
      glyph +
      "</svg><span>" +
      text +
      "</span></div>"
    );
  }

  /* ========================================================================
     The panel — app/permissions.html's Catalog section
     ======================================================================== */

  function createPanel(options) {
    var opts = options || {};
    var root = opts.root;
    var client = createClient({ baseURL: opts.baseURL });

    var workspace = "";
    var binding = null;
    var descriptor = null;
    var mode = "view"; // "view" | "edit"
    var state = null;
    var controls = null;
    var busy = false;
    var message = null; // { tone, text } — survives one render
    var loadError = "";

    function canManage() {
      if (!binding) return false;
      // A catalog the ENGINE registers in code (mabel_data's static
      // registration) is visible but not writable by anyone at any role —
      // a different "no" from "you aren't an owner", and the notice below
      // says which.
      if (binding.configurable === false) return false;
      // Server-computed and authoritative when present (design §2.7): the
      // endpoints gate on the governance member role, while this page's other
      // role source is the JWT policies claim, and the two can disagree.
      // Until the field ships, fall back to the caller's own reading — being
      // wrong here costs a 403 the UI explains, not a broken page.
      if (typeof binding.can_manage === "boolean") return binding.can_manage;
      return opts.isOwner ? !!opts.isOwner(workspace) : false;
    }

    // `activeButton` is the one the user actually clicked: it wears the
    // traced-outline busy ring (style.css) so the feedback sits on the control
    // they pressed, while every other button in the panel just greys out.
    function setBusy(value, activeButton) {
      busy = value;
      Array.prototype.forEach.call(root.querySelectorAll("button"), function (b) {
        b.disabled = value;
        if (value && b === activeButton) b.setAttribute("aria-busy", "true");
        else b.removeAttribute("aria-busy");
      });
    }

    async function show(name) {
      workspace = name || "";
      binding = null;
      loadError = "";
      mode = "view";
      message = null;
      if (!workspace) {
        root.classList.add("hidden");
        root.innerHTML = "";
        return;
      }
      root.classList.remove("hidden");
      root.innerHTML =
        '<div class="section-header-row section-header-row--inline">' +
        "<h3>Metastore</h3></div>" +
        '<p class="text-sm loading-text">Loading…</p>';

      var results = await Promise.all([
        loadDescriptor(client),
        client.get(workspace).catch(function (err) {
          loadError = err;
          return null;
        }),
      ]);
      descriptor = results[0];
      binding = results[1];
      binding = applyEngineRegistration(workspace, binding);
      render();
    }

    /* Some workspaces are served by a registration in the engine's own code
       rather than by anything this API wrote — mabel_data is the one. The
       catalog routes can only answer "no block here", which this page would
       otherwise render as "Opteryx storage", and that is simply not what the
       workspace is. catalog-marks.js holds the (small, temporary, loudly
       commented) list; see WORKSPACE-CATALOG-DESIGN.md §2.8 for the API change
       that retires it. */
    function applyEngineRegistration(name, doc) {
      var marks = global.OpteryxCatalogMarks;
      var known = marks && marks.engineRegistered ? marks.engineRegistered(name) : null;
      if (!known) return doc;
      // Never override a real binding: if this workspace has one, the registry
      // is the authority and the local table is out of date.
      if (doc && doc.bound) return doc;
      return Object.assign({}, doc || {}, {
        workspace: name,
        bound: true,
        kind: known.kind,
        configurable: false,
        config: (doc && doc.config) || {},
        auth: (doc && doc.auth) || { mode: "ambient" },
        preserve_sql_case: !!known.preserve_sql_case,
        can_manage: false,
        manage_blocked_reason: "not_configurable",
      });
    }

    function header(actions) {
      return (
        '<div class="section-header-row section-header-row--inline">' +
        "<h3>Metastore</h3>" +
        (actions
          ? '<div class="header-controls"><div class="header-actions-row">' +
            actions +
            "</div></div>"
          : "") +
        "</div>" +
        '<p class="section-desc access-subhead">Where this workspace\'s tables live.</p>'
      );
    }

    function renderUnavailable() {
      var status = statusOf(loadError);
      var text;
      // 403/404 is how every workspace-scoped route here answers someone who
      // doesn't own the workspace. Not being allowed to administer a
      // workspace is an ordinary state, not a failure: the section simply
      // isn't yours, so it isn't shown. Saying so out loud put an error on
      // the page for a reader who did nothing wrong and has nothing to fix.
      if (status === 403 || status === 404) {
        root.classList.add("hidden");
        root.innerHTML = "";
        return;
      }
      if (status === 501) {
        text =
          "Metastores other than Opteryx storage aren't available on this deployment yet.";
      } else if (status) {
        text = errorMessage(loadError, "Can't reach the metastore service right now.");
      } else {
        // No status at all means the request never completed — a network or
        // CORS failure, whose Error.message is "Failed to fetch". That is a
        // browser string, not an explanation, and it must not reach the page.
        text = "Can't reach the metastore service right now.";
      }
      root.innerHTML =
        header("") + '<div class="notice">' + escapeText(text) + "</div>";
    }

    function stateHeader() {
      var kind = binding.bound ? binding.kind : "native";
      var entry = kindByName(descriptor, kind);
      // What answered leads, when it is not what the kind would have said: a
      // CockroachDB server under a PostgreSQL elephant is the workspace being
      // named after its wire protocol. The connector stays on the line after
      // it, because that is still the thing the engine loads.
      var server = serverLabel(binding);
      var sub = server
        ? kindLabel(descriptor, kind) + " connector"
        : entry && entry.sublabel;
      return (
        '<div class="catalog-state">' +
        markSpan(kindIcon(descriptor, kind, binding.server_flavour)) +
        '<span class="catalog-state-name">' +
        escapeText(server || kindLabel(descriptor, kind)) +
        "</span>" +
        (sub ? '<span class="catalog-state-sub">· ' + escapeText(sub) + "</span>" : "") +
        "</div>"
      );
    }

    function authRow() {
      var auth = binding.auth || {};
      if (auth.mode === "stored") {
        // A credential is set. Which config key it is delivered in, and the
        // standing reminder that a stored secret cannot be shown, were both
        // true and neither was what anyone came to this row to learn - the
        // mask says the whole of it. Both remain on the edit form, where they
        // are decisions rather than trivia.
        // The credential is set. Replacing it is done from Edit settings,
        // where the rest of the connection is changed.
        return (
          '<div class="kv-row"><span class="kv-label">Authentication</span>' +
          '<span class="kv-value"><span>*******</span></span></div>'
        );
      }
      var identity = (descriptor && descriptor.ambient_identity) || "";
      return (
        '<div class="kv-row">' +
        kvLabel(
          "Authentication",
          identity
            ? identity + " reads your metastore. No credential is stored."
            : "No credential is stored.",
        ) +
        '<span class="kv-value"><span>Opteryx\'s own identity</span></span></div>'
      );
    }

    /** Sources whose statistics refresh is not a choice. See datasetListRow. */
    function alwaysAnalyzes() {
      return binding.kind === "postgres";
    }

    function datasetListRow() {
      if (!capability(descriptor, "dataset_list_sync").available) return "";
      // The refresh reconciles stub dataset docs, which only exist for a
      // catalog this service wrote. An engine-registered one has none, so the
      // row would offer a button that reconciles nothing.
      if (binding.configurable === false) return "";
      var count = binding.listing_count;
      var when = binding.listing_synced_at_ms;
      var summary = when
        ? (count == null ? "Listed" : count + (count === 1 ? " dataset" : " datasets")) +
          " · refreshed " +
          relativeAge(when)
        : "Never refreshed";
      // PostgreSQL always analyses. Its ANALYZE is a sampled scan the server
      // runs itself, cheap enough not to be worth a decision — and a listing
      // whose row counts and ranges are stale plans queries badly, which is
      // the one thing refreshing the list is for. A checkbox here only let
      // the workspace sit un-analysed while every refresh reported success.
      // The checkbox is a CONTROL and stays visible; only its explanation
      // folds into the icon beside it. A control nobody can see is not a
      // control, whatever the hint says.
      var statisticsNote = alwaysAnalyzes()
        ? ""
        : '<label class="kv-note catalog-analyze"><input type="checkbox" ' +
          'data-catalog-analyze="1"' +
          (analyzeRequested ? " checked" : "") +
          "> Also refresh table statistics" +
          infoIcon(
            "Asks the source to recompute its own statistics, which gives " +
              "better row counts, value ranges and distinct counts - and so " +
              "better query plans. It runs on your server and can take much " +
              "longer, so it is off by default.",
          ) +
          "</label>";
      // PostgreSQL always analyses, so there is no checkbox to explain - the
      // fact belongs to the row itself, and the row's own hint says it.
      var listHint = alwaysAnalyzes()
        ? "Refreshing also asks PostgreSQL to recompute its own table " +
          "statistics, which gives better row counts, value ranges and " +
          "distinct counts - and so better query plans."
        : "Re-lists every namespace in your metastore, so tables created " +
          "since the last refresh appear. Your provider may charge for it.";
      return (
        '<div class="kv-row">' +
        kvLabel("Dataset list", listHint) +
        '<span class="kv-value kv-value--stack"><span>' +
        escapeText(summary) +
        ' <button type="button" class="btn btn-secondary btn-sm" ' +
        'data-catalog-action="sync">Refresh</button></span>' +
        statisticsNote +
        (isStale(when) || !when
          ? '<p class="kv-note">You may be missing recently created tables.</p>'
          : "") +
        "</span></div>"
      );
    }

    function factList() {
      var kindEntry = kindByName(descriptor, binding.kind);
      var fields = (kindEntry && kindEntry.fields) || [];
      var html = '<div class="kv-list">';

      // Descriptor order, so the facts read in the same sequence the form
      // asks for them. A config key the descriptor doesn't know still shows —
      // it is in the binding, so it is part of the answer to "what is this
      // workspace pointed at" — just after the ones we have labels for.
      var shown = {};
      fields.forEach(function (field) {
        var value = getPath(binding.config || {}, field.path);
        if (field.type === "collection_choice" && value == null) {
          // Absent is a choice too: everything the database holds, now or later.
          html +=
            '<div class="kv-row"><span class="kv-label">' +
            escapeText(field.label || field.path) +
            '</span><span class="kv-value">All collections</span></div>';
          return;
        }
        if (value == null || value === "") return;
        shown[field.path] = true;
        // A setting left at its default is not a fact worth a row — and the
        // one that always is ("catalog_type": "rest") is already said by the
        // state header above, where it reads as English rather than as a
        // config value. The edit form still shows it: there it's a control.
        if (field.default !== undefined && String(value) === String(field.default)) {
          return;
        }
        html +=
          '<div class="kv-row"><span class="kv-label">' +
          escapeText(field.label || field.path) +
          '</span><span class="kv-value"><span class="pattern-chip">' +
          escapeText(Array.isArray(value) ? value.join(", ") : value) +
          "</span></span></div>";
      });
      Object.keys(binding.config || {}).forEach(function (key) {
        if (shown[key]) return;
        var value = binding.config[key];
        if (value == null) return;
        // A list is still a fact worth showing (google_auth_scopes is one);
        // a nested object is not — it has no single line to be, and the
        // JSON editor is where those are read.
        if (Array.isArray(value)) value = value.join(", ");
        else if (typeof value === "object") return;
        html +=
          '<div class="kv-row"><span class="kv-label">' +
          escapeText(key) +
          '</span><span class="kv-value"><span class="pattern-chip">' +
          escapeText(value) +
          "</span></span></div>";
      });

      // What answered at the other end, when it is not the connector's own
      // name. Placed after the connection settings and before authentication:
      // it is a fact about the server those settings reach.
      var server = serverLabel(binding);
      if (server) {
        html +=
          '<div class="kv-row"><span class="kv-label">Server</span>' +
          '<span class="kv-value kv-value--stack">' +
          '<span class="pattern-chip">' +
          escapeText(server) +
          "</span>" +
          (binding.server_version
            ? '<p class="kv-note">' + escapeText(binding.server_version) + "</p>"
            : "") +
          "</span></div>";
      }

      html += authRow();
      // Not for PostgreSQL. The server folds unquoted identifiers to lower
      // case itself, so "Lowercased" restates the database's own behaviour as
      // though it were a choice Opteryx made - a row that is always there and
      // never says anything. The setting still exists, and the edit form still
      // offers it for the mixed-case schemas that need it.
      if (binding.kind !== "postgres") {
        html +=
          '<div class="kv-row"><span class="kv-label">Table names</span>' +
          '<span class="kv-value">' +
          (binding.preserve_sql_case
            ? "Kept as the metastore writes them"
            : "Lowercased") +
          "</span></div>";
      }
      if (binding.updated_at_ms) {
        html +=
          '<div class="kv-row"><span class="kv-label">Last changed</span>' +
          '<span class="kv-value">' +
          escapeText(formatDate(binding.updated_at_ms)) +
          (binding.updated_by ? " by " + escapeText(binding.updated_by) : "") +
          "</span></div>";
      }
      html += datasetListRow();
      html += "</div>";

      if (
        capability(descriptor, "dataset_list_sync").available &&
        binding.configurable !== false
      ) {
        // Folded into the Dataset list row's own hint - the pill said the
        // same thing a second time, in a second place, for a row that now
        // carries its explanation beside its label.
      }
      return html;
    }

    function readOnlyNotice() {
      if (canManage()) return "";
      var owners = binding.owners || [];
      var who = owners.length
        ? " Owners: " +
          owners
            .map(function (owner) {
              return "<strong>" + escapeText(owner) + "</strong>";
            })
            .join(", ") +
          "."
        : "";
      if (
        binding.configurable === false ||
        binding.manage_blocked_reason === "not_configurable"
      ) {
        return (
          '<div class="notice">Opteryx connects this workspace to its metastore ' +
          "itself. There are no connection settings to change.</div>"
        );
      }
      if (binding.manage_blocked_reason === "no_owner") {
        return (
          '<div class="notice">This workspace has no owner, so its connection ' +
          "settings can't be changed. Give someone owner access in the list " +
          "above first.</div>"
        );
      }
      return (
        '<div class="notice">Only an owner can change this workspace\'s ' +
        "connection settings." +
        who +
        "</div>"
      );
    }

    function viewActions() {
      var actions = "";
      if (
        binding.bound &&
        binding.configurable !== false &&
        capability(descriptor, "test_connection").available
      ) {
        actions +=
          '<button type="button" class="btn btn-navy-outline" ' +
          'data-catalog-action="test-saved">Test connection</button>';
      }
      if (binding.bound && canManage()) {
        actions +=
          '<button type="button" class="btn btn-primary" ' +
          'data-catalog-action="edit">Edit settings</button>';
      }
      return actions;
    }

    function renderView() {
      var html = header(viewActions());
      html += readOnlyNotice();
      html += stateHeader();
      if (binding.bound) {
        html += factList();
      } else {
        html +=
          '<p class="section-desc catalog-native-desc">Tables in <code>' +
          escapeText(workspace) +
          "</code> are stored and catalogued by Opteryx.</p>";
        // Settings that belong to OPTERYX STORAGE, supplied by the host page
        // and rendered inside this card rather than beside it. Automatic
        // maintenance is the first: it configures what Opteryx does with the
        // files it holds, so it is part of the answer to "where do this
        // workspace's tables live", not a separate subject.
        //
        // Only in this branch. A bound catalog's storage is not Opteryx's to
        // configure, and a host that offers a setting anyway would be putting
        // a control on a card that cannot honour it.
        if (opts.storageExtras) {
          html += opts.storageExtras(workspace) || "";
        }
      }
      if (message) html += resultBlock(message.tone, message.text);
      root.innerHTML = html;
      wireActions();
      // After innerHTML, so the host can wire anything storageExtras drew.
      // Called for every view render, bound or not: a host that only cares
      // about the native case can ask the panel nothing and check its own
      // state - it knows which it drew.
      if (opts.onViewRendered) opts.onViewRendered(root, workspace);
    }

    function renderEdit() {
      state = makeState(descriptor, binding.kind, binding);
      var html = header("");
      html += stateHeader();
      html += '<div class="token-form-box">';
      html += connectionForm(descriptor, state, { idPrefix: "catalog" });
      html += '<p class="error-bar hidden" data-catalog-secret-warning="1"></p>';
      // Left to right in the order they are used: Save waits for a green test,
      // so the button that earns it comes first. Save keeps the primary
      // styling - it is still what this form is for.
      html += '<div class="action-row">';
      if (capability(descriptor, "test_connection").available) {
        html +=
          '<button type="button" class="btn btn-navy-outline" ' +
          'data-catalog-action="test-draft">Test connection</button>';
      }
      html +=
        '<button type="button" class="btn btn-primary" data-catalog-action="save">' +
        "Save" +
        "</button>";
      html +=
        '<button type="button" class="btn btn-secondary" ' +
        'data-catalog-action="cancel">Cancel</button>';
      html += "</div>";
      html += '<p class="error-bar hidden" data-catalog-error="1"></p>';
      html += '<div data-catalog-result="1"></div>';
      html += "</div>";
      root.innerHTML = html;
      controls = wireForm(root, descriptor, state, function () {
        // A test describes settings that have since changed. Both the result
        // shown and the permission it granted to save go with them.
        var slot = root.querySelector("[data-catalog-result]");
        if (slot) slot.innerHTML = "";
        testPassed = false;
        syncSaveGate();
        // The JSON box can rewrite the selection, and a new project makes the
        // listed collections someone else's.
        renderCollectionChoice();
      });
      wireActions();
      testPassed = false;
      syncSaveGate();
      if (usesCollectionChoice()) {
        wireCollectionChoice();
        renderCollectionChoice();
        // One listCollectionIds call, which reads no documents: cheap enough to
        // make on open, so the picker arrives holding the real list rather
        // than asking for a button press first.
        runTest("draft", { quiet: true });
      }
    }

    /* -- Firestore: choosing collections from what the database lists ---- */

    var fetchedCollections = null; // the last list the database returned
    var fetchedFor = ""; // which project/database that list belongs to
    var collectionsNote = ""; // why there is no list, when there isn't

    function usesCollectionChoice() {
      var entry = kindByName(descriptor, state && state.kind);
      return ((entry && entry.fields) || []).some(function (field) {
        return field.type === "collection_choice";
      });
    }

    function collectionSource() {
      var config = (state && state.config) || {};
      return String(config.project || "") + "/" + String(config.database || "(default)");
    }

    function listIsCurrent() {
      return !!fetchedCollections && fetchedFor === collectionSource();
    }

    function renderCollectionChoice() {
      var box = root.querySelector("[data-collection-choice]");
      if (!box || !state) return;
      var chosen = state.config.collections;
      var all = !Array.isArray(chosen);
      var selected = all ? [] : chosen;
      var current = listIsCurrent();
      var names = (current ? fetchedCollections : []).slice();
      // A chosen collection the database no longer lists stays on screen,
      // ticked: dropping it silently would change the workspace on save.
      selected.forEach(function (name) {
        if (names.indexOf(name) === -1) names.push(name);
      });
      names.sort();

      var html =
        '<label class="catalog-collection-option"><input type="checkbox" ' +
        'data-collections-all="1"' +
        (all ? " checked" : "") +
        "> All collections, including ones added later</label>";
      if (!all && names.length) {
        html += '<div class="catalog-collection-list">';
        names.forEach(function (name) {
          var missing = current && fetchedCollections.indexOf(name) === -1;
          html +=
            '<label class="catalog-collection-option"><input type="checkbox" ' +
            'data-collection="' +
            escapeAttr(name) +
            '"' +
            (selected.indexOf(name) !== -1 ? " checked" : "") +
            "> <code>" +
            escapeText(name) +
            "</code>" +
            (missing ? ' <span class="field-optional">not in the database</span>' : "") +
            "</label>";
        });
        html += "</div>";
      }
      var note = collectionsNote;
      if (!note && !current) {
        note = fetchedCollections
          ? "The project or database changed. Test the connection to list its collections."
          : "Listing this database's collections…";
      }
      if (!note && current && !fetchedCollections.length) {
        note = "This database has no collections yet.";
      }
      if (note) html += '<p class="field-hint">' + escapeText(note) + "</p>";
      box.innerHTML = html;
    }

    function wireCollectionChoice() {
      var box = root.querySelector("[data-collection-choice]");
      if (!box) return;
      box.addEventListener("change", function (ev) {
        var target = ev.target;
        if (target.matches("[data-collections-all]")) {
          if (target.checked) {
            delete state.config.collections;
          } else {
            // Narrowing starts from everything that is there, so unticking
            // "All" changes nothing until a collection is unticked too.
            state.config.collections = listIsCurrent() ? fetchedCollections.slice() : [];
          }
        } else if (target.matches("[data-collection]")) {
          var list = Array.isArray(state.config.collections)
            ? state.config.collections.slice()
            : [];
          var name = target.dataset.collection;
          var at = list.indexOf(name);
          if (target.checked && at === -1) list.push(name);
          if (!target.checked && at !== -1) list.splice(at, 1);
          state.config.collections = list.sort();
        } else {
          return;
        }
        // Deliberately not the form's onChange: which collections are exposed
        // doesn't change whether the connection works, so the test still
        // stands and Save stays enabled.
        controls.syncJson();
        renderCollectionChoice();
      });
    }

    function render() {
      if (!binding) {
        renderUnavailable();
        return;
      }
      if (mode === "view") renderView();
      else renderEdit();
    }

    function showError(text) {
      var el = root.querySelector("[data-catalog-error]");
      if (!el) {
        message = { tone: "warn", text: escapeText(text) };
        render();
        return;
      }
      el.textContent = text;
      el.classList.remove("hidden");
    }

    function showResult(tone, text) {
      var slot = root.querySelector("[data-catalog-result]");
      if (!slot) {
        message = { tone: tone, text: text };
        render();
        return;
      }
      slot.innerHTML = resultBlock(tone, text);
    }

    function testContext() {
      var config = (state && state.config) || binding.config || {};
      return {
        kind: (state && state.kind) || binding.kind,
        project: config.project,
        database: config.database,
        uri: config.uri,
        warehouse: config.warehouse,
        authMode: (state && state.authMode) || (binding.auth || {}).mode,
        ambientIdentity: descriptor && descriptor.ambient_identity,
      };
    }

    /* A connection nobody has tested is a connection that may not work, and
       for a NEW binding the mistake is expensive - so Save waits for a green
       test. The flag is cleared by every edit (see the onChange below): a test
       describes the settings it ran against and nothing later than them. */
    var testPassed = false;

    function syncSaveGate() {
      var saveButton = root.querySelector('[data-catalog-action="save"]');
      if (!saveButton) return;
      // Only where a test is actually offered. With no test to run, gating Save
      // on one would be a button that never enables.
      if (!capability(descriptor, "test_connection").available) {
        saveButton.disabled = false;
        saveButton.removeAttribute("title");
        return;
      }
      saveButton.disabled = !testPassed;
      if (testPassed) saveButton.removeAttribute("title");
      else saveButton.title = "Test the connection first";
    }

    async function runTest(kind, options) {
      if (kind !== "saved" && usesCollectionChoice()) {
        await runCollectionTest(options || {});
        return;
      }
      setBusy(true);
      try {
        var result;
        if (kind === "saved") {
          result = await client.testSaved(workspace);
        } else {
          // The draft test is the one that carries a plaintext secret, so it
          // is read and immediately put back — the user has not saved yet and
          // must not have to retype it after a test.
          var secret = controls.readSecret();
          var payload = buildPayload(state, controls, secret);
          result = await client.testDraft(payload);
          restoreSecret(secret);
        }
        if (result && result.ok) {
          var ok = testSuccessMessage(result);
          testPassed = true;
          syncSaveGate();
          showResult(ok.tone, escapeText(ok.text));
        } else {
          showResult("warn", escapeText(testFailureMessage(result, testContext())));
        }
      } catch (err) {
        var status = statusOf(err);
        // 404 as well as 501: with no descriptor to ask, the affordance is
        // offered rather than hidden (see CAPABILITY_DEFAULTS), so "this
        // deployment hasn't got it yet" is a normal answer and has to read
        // like one instead of like a broken button.
        showResult(
          "warn",
          escapeText(
            status === 404 || status === 501
              ? "Testing a connection isn't available on this deployment yet."
              : errorMessage(err, "The connection test couldn't run."),
          ),
        );
      } finally {
        setBusy(false);
      }
    }

    /* Firestore's test IS the collection listing: one call proves the
       connection and fills the picker. `quiet` is the call made on opening the
       form — it fills the list and arms Save, but leaves the result slot alone,
       because nobody pressed anything to ask for a sentence. */
    async function runCollectionTest(options) {
      var quiet = !!options.quiet;
      var secret = controls.readSecret();
      if (state.authMode === "stored" && !secret && !state.hasStoredSecret) {
        collectionsNote = "Enter the service-account key to list collections.";
        renderCollectionChoice();
        if (!quiet) showResult("warn", escapeText(collectionsNote));
        return;
      }
      var source = collectionSource();
      setBusy(true);
      try {
        var result = await client.listCollections(
          workspace,
          buildPayload(state, controls, secret),
        );
        restoreSecret(secret);
        if (result && result.ok) {
          fetchedCollections = (result.collections || []).slice();
          fetchedFor = source;
          collectionsNote = "";
          testPassed = true;
          syncSaveGate();
          if (!quiet) {
            var ok = testSuccessMessage(result);
            showResult(ok.tone, escapeText(ok.text));
          }
        } else if (
          result &&
          result.error_code === "auth_failed" &&
          state.authMode === "ambient"
        ) {
          // The listing ran as the control plane's identity; queries run as the
          // engine's, which is a different service account. A refusal here
          // proves nothing about whether queries will work, so it can't be
          // what stops a save.
          testPassed = true;
          syncSaveGate();
          collectionsNote =
            "Opteryx couldn't list this database's collections, so they can't be " +
            "picked here. Queries use a different identity and may still work.";
          if (!quiet) showResult("warn", escapeText(collectionsNote));
        } else {
          collectionsNote = testFailureMessage(result, testContext());
          if (!quiet) showResult("warn", escapeText(collectionsNote));
        }
      } catch (err) {
        restoreSecret(secret);
        var status = statusOf(err);
        collectionsNote =
          status === 404 || status === 501
            ? "Listing collections isn't available on this deployment yet."
            : errorMessage(err, "The collections couldn't be listed.");
        if (!quiet) showResult("warn", escapeText(collectionsNote));
      } finally {
        setBusy(false);
        renderCollectionChoice();
      }
    }

    // Putting a just-typed secret back into its input after a test is the one
    // place a credential re-enters the DOM. It is the value the user typed
    // seconds ago into that same field, it never left the page, and the
    // alternative is making them retype it to save what they just tested.
    function restoreSecret(secret) {
      if (!secret) return;
      var input = root.querySelector("[data-catalog-secret-input]");
      if (input) input.value = secret;
    }

    async function save() {
      var blocked = controls && controls.invalidReason();
      if (blocked) {
        showError(blocked);
        return;
      }
      var secret = controls.readSecret();
      if (state.authMode === "stored" && !secret && !state.hasStoredSecret) {
        var sole = soleCredential(kindByName(descriptor, binding.kind));
        showError(
          sole
            ? "Enter the " + String(sole.option.label || "credential").toLowerCase() + "."
            : "Enter the credential, or use Opteryx's own identity instead.",
        );
        return;
      }
      if (state.authMode === "stored" && !controls.injectAs()) {
        showError("Choose which setting the credential is delivered in.");
        return;
      }
      if (
        usesCollectionChoice() &&
        Array.isArray(state.config.collections) &&
        !state.config.collections.length
      ) {
        showError("Choose at least one collection, or allow all of them.");
        return;
      }
      setBusy(true);
      try {
        var payload = buildPayload(state, controls, secret);
        await client.save(workspace, payload, binding.version);
        secret = "";
        mode = "view";
        binding = await client.get(workspace);
        message = {
          tone: "ok",
          text:
            "<strong>Settings saved.</strong> The next query on this " +
            "workspace uses them. Nothing needs restarting.",
        };
        render();
        if (opts.onSaved) opts.onSaved(workspace, binding);
      } catch (err) {
        secret = "";
        var status = statusOf(err);
        // The credential field was emptied when it was read — it is never held
        // anywhere it could be put back from — so a retry needs it typed
        // again. Say so rather than leaving a blank box that looks unchanged.
        var retype =
          state.authMode === "stored"
            ? " Enter the credential again if you retry."
            : "";
        if (status === 412 || status === 409) {
          showError(
            (status === 412
              ? "Someone else changed this workspace's metastore while this form was open. Reload to see the current settings."
              : errorMessage(err, "That change isn't allowed.")) + retype,
          );
          return;
        }
        showError(
          errorMessage(err, "Couldn't save the connection settings.") + retype,
        );
      } finally {
        // Every exit re-enables the panel, including the success path — which
        // re-renders into fresh, enabled-looking buttons whose clicks the
        // `busy` guard would otherwise swallow for the rest of the session.
        setBusy(false);
      }
    }

    // Remembered across a re-render so ticking the box and pressing Refresh
    // does not lose the tick in between.
    var analyzeRequested = false;

    async function sync(button) {
      setBusy(true, button);
      var analyze = alwaysAnalyzes() || analyzeRequested;
      try {
        var result = await client.sync(workspace, analyze);
        binding = await client.get(workspace);
        var text =
          "Added " +
          (result.added || 0) +
          ", removed " +
          (result.removed || 0) +
          " — " +
          (result.total || 0) +
          " datasets listed.";
        if (result.analyzed) {
          text += " Refreshed statistics for " + result.analyzed + ".";
        }
        // The nudge only when it is actionable: tables with no statistics, and
        // this run did not already ask for them. Without it a workspace sits
        // un-analyzed indefinitely while every refresh reports success.
        if (result.unanalyzed && !analyze) {
          text +=
            " " +
            result.unanalyzed +
            (result.unanalyzed === 1 ? " table has" : " tables have") +
            " no statistics — tick the box above and refresh again to collect them.";
        }
        message = { tone: "ok", text: text };
        mode = "view";
        render();
      } catch (err) {
        var status = statusOf(err);
        message = {
          tone: "warn",
          text: escapeText(
            status === 404 || status === 501
              ? "Refreshing the dataset list isn't available on this deployment yet."
              : status >= 500
                ? "Couldn't refresh — the metastore didn't answer. Your dataset list is unchanged."
                : errorMessage(err, "Couldn't refresh the dataset list."),
          ),
        };
        render();
      } finally {
        setBusy(false);
      }
    }

    function wireActions() {
      Array.prototype.forEach.call(
        root.querySelectorAll("[data-catalog-action]"),
        function (button) {
          button.addEventListener("click", function (ev) {
            ev.preventDefault();
            if (busy) return;
            var action = button.dataset.catalogAction;
            if (action === "edit") {
              mode = "edit";
              message = null;
              render();
            } else if (action === "cancel") {
              if (controls) controls.clearSecret();
              mode = "view";
              message = null;
              render();
            } else if (action === "save") {
              save();
            } else if (action === "test-saved") {
              runTest("saved");
            } else if (action === "test-draft") {
              runTest("draft");
            } else if (action === "sync") {
              sync(button);
            }
          });
        },
      );
      var analyzeBox = root.querySelector("[data-catalog-analyze]");
      if (analyzeBox) {
        analyzeBox.addEventListener("change", function () {
          analyzeRequested = analyzeBox.checked;
        });
      }
      var deleteLink = root.querySelector("[data-catalog-delete]");
      if (deleteLink && opts.onDeleteRequested) {
        deleteLink.addEventListener("click", function (ev) {
          ev.preventDefault();
          opts.onDeleteRequested(workspace);
        });
      }
      var newLink = root.querySelector("[data-catalog-new]");
      if (newLink && opts.onNewWorkspaceRequested) {
        newLink.addEventListener("click", function (ev) {
          ev.preventDefault();
          opts.onNewWorkspaceRequested();
        });
      }
    }

    return {
      show: show,
      clear: function () {
        workspace = "";
        binding = null;
        root.classList.add("hidden");
        root.innerHTML = "";
      },
    };
  }

  /* ========================================================================
     The chooser — the one moment the choice exists
     ======================================================================== */

  function createStorageChooser(options) {
    var opts = options || {};
    var root = opts.root;
    var client = createClient({ baseURL: opts.baseURL });
    var descriptor = null;
    var state = null;
    var controls = null;
    var chosen = "native";
    /* Whether the catalog now described has passed a connection test. Opteryx
       storage needs none; for anything else the workspace's catalog is fixed at
       creation, so creating one that cannot be reached is a mistake undone only
       by deleting the workspace. */
    var testPassed = false;
    /* A kind asked for before the list could show it: Studio's "Link
       PostgreSQL" / "Link Iceberg" shortcuts arrive as
       ?view=new-workspace&kind=…, and the form's reset() runs before
       /v1/catalog-kinds answers. Applied once the options exist; a kind this
       deployment doesn't offer quietly leaves Opteryx storage chosen. */
    var wantedKind = "";

    async function mount() {
      descriptor = await loadDescriptor(client);
      var offered = capability(descriptor, "own_catalog").available
        ? (descriptor && descriptor.kinds) || []
        : [];
      if (!offered.length) {
        // An unavailable permanent choice is not a choice: the option is
        // ABSENT, not disabled. A workspace created now would be Opteryx
        // storage forever, and a greyed-out radio suggests otherwise.
        root.innerHTML = "";
        root.classList.add("hidden");
        return;
      }
      root.classList.remove("hidden");
      render(offered);
      if (wantedKind && root.__selectStorage) root.__selectStorage(wantedKind);
    }

    /* The storage choice as a listbox rather than a radio list.

       A native <select> cannot carry either half of what this question needs:
       the mark that identifies a catalog at a glance, and the sentence that
       says what choosing it means. A radio list carried both but spent the
       height of the whole form on options nobody is choosing - and this is one
       question among several on a create form, not the form itself.

       So: a button showing the current choice, and a list that shows every
       option with its mark and its sentence. `role="listbox"` and not a menu,
       because the thing it does is pick a value. */

    function storageOptions(offered) {
      var options = [
        {
          value: "native",
          label: "Opteryx storage",
          description: "Opteryx stores and catalogues the tables. Nothing to configure.",
          icon: "/icons/catalog-native.svg",
        },
      ];
      // A kind you cannot configure (mabel: registered by the engine in code,
      // nothing to fill in) goes last. Not by name - by the descriptor's own
      // `configurable` flag, so a future one lands there too without this
      // learning its name. Ordering among the rest is the descriptor's.
      var rest = (offered || []).slice().sort(function (a, b) {
        return (a.configurable === false) - (b.configurable === false);
      });
      rest.forEach(function (kind) {
        options.push({
          value: kind.kind,
          label: kind.label || kind.kind,
          description:
            kind.description ||
            "Your own metastore. Opteryx queries it; your metastore stays in charge of the tables.",
          icon: kindIcon(descriptor, kind.kind),
        });
      });
      return options;
    }

    function optionRow(option, selected, idPrefix) {
      return (
        '<li role="option" class="catalog-select-option" id="' +
        idPrefix +
        "-opt-" +
        escapeAttr(option.value) +
        '" data-storage-value="' +
        escapeAttr(option.value) +
        '" aria-selected="' +
        (selected ? "true" : "false") +
        '">' +
        markSpan(option.icon, "catalog-mark catalog-mark--sm") +
        '<span class="catalog-select-text"><strong>' +
        escapeText(option.label) +
        "</strong>" +
        '<span class="storage-option-desc">' +
        escapeText(option.description) +
        "</span></span></li>"
      );
    }

    var CHEVRON =
      '<svg class="catalog-select-chevron" width="16" height="16" ' +
      'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M6 9l6 6 6-6" /></svg>';

    function render(offered) {
      var options = storageOptions(offered);
      var current =
        options.filter(function (option) {
          return option.value === chosen;
        })[0] || options[0];
      var idPrefix = "new-catalog-storage";

      var html =
        '<div class="field"><label id="' +
        idPrefix +
        '-label">Where should this workspace\'s tables live?</label>' +
        '<div class="catalog-select" data-storage-select="1">' +
        '<button type="button" class="catalog-select-trigger" ' +
        'data-storage-trigger="1" aria-haspopup="listbox" aria-expanded="false" ' +
        'aria-labelledby="' +
        idPrefix +
        "-label " +
        idPrefix +
        '-value">' +
        markSpan(current.icon, "catalog-mark catalog-mark--sm") +
        '<span class="catalog-select-value" id="' +
        idPrefix +
        '-value">' +
        escapeText(current.label) +
        "</span>" +
        CHEVRON +
        "</button>" +
        '<ul class="catalog-select-menu hidden" role="listbox" tabindex="-1" ' +
        'data-storage-menu="1" aria-labelledby="' +
        idPrefix +
        '-label">';
      options.forEach(function (option) {
        html += optionRow(option, option.value === chosen, idPrefix);
      });
      html += "</ul></div>";
      // The chosen option's sentence stays on screen after the list closes -
      // it is what the choice MEANS, and it was readable in the old list at
      // exactly the moment it stopped mattering.
      html +=
        '<p class="field-hint" data-storage-desc="1">' +
        escapeText(current.description) +
        "</p></div>";

      html +=
        '<div class="token-form-box catalog-connection-box hidden" ' +
        'data-storage-fields="1"></div></div>';
      root.innerHTML = html;

      wireStorageSelect(storageOptions(offered));
    }

    /* Keyboard and pointer for the listbox. Everything it changes goes through
       `select()`, so picking with a mouse, with Enter and with Escape-then-
       arrow all land in the same place. */
    function wireStorageSelect(options) {
      var wrap = root.querySelector("[data-storage-select]");
      var trigger = root.querySelector("[data-storage-trigger]");
      var menu = root.querySelector("[data-storage-menu]");
      var descEl = root.querySelector("[data-storage-desc]");
      if (!wrap || !trigger || !menu) return;

      var active = Math.max(
        0,
        options.findIndex(function (option) {
          return option.value === chosen;
        }),
      );

      function items() {
        return Array.prototype.slice.call(
          menu.querySelectorAll("[data-storage-value]"),
        );
      }

      function highlight(index) {
        var rows = items();
        if (!rows.length) return;
        active = Math.max(0, Math.min(index, rows.length - 1));
        rows.forEach(function (row, i) {
          row.classList.toggle("is-active", i === active);
        });
        menu.setAttribute("aria-activedescendant", rows[active].id);
        rows[active].scrollIntoView({ block: "nearest" });
      }

      function setOpen(open) {
        menu.classList.toggle("hidden", !open);
        trigger.setAttribute("aria-expanded", String(open));
        if (open) {
          highlight(active);
          menu.focus();
        }
      }

      function isOpen() {
        return !menu.classList.contains("hidden");
      }

      function select(value) {
        var option =
          options.filter(function (entry) {
            return entry.value === value;
          })[0] || options[0];
        var changed = chosen !== option.value;
        chosen = option.value;

        var markEl = trigger.querySelector(".catalog-mark");
        if (markEl) markEl.outerHTML = markSpan(option.icon, "catalog-mark catalog-mark--sm");
        var valueEl = trigger.querySelector(".catalog-select-value");
        if (valueEl) valueEl.textContent = option.label;
        if (descEl) descEl.textContent = option.description;
        items().forEach(function (row) {
          row.setAttribute(
            "aria-selected",
            String(row.dataset.storageValue === option.value),
          );
        });

        setOpen(false);
        trigger.focus();
        if (!changed) return;
        renderFields();
        // Switching kind throws away any test that ran against the old one.
        if (opts.onChange) opts.onChange();
      }

      trigger.addEventListener("click", function (ev) {
        ev.preventDefault();
        setOpen(!isOpen());
      });
      trigger.addEventListener("keydown", function (ev) {
        if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
          ev.preventDefault();
          setOpen(true);
        }
      });

      menu.addEventListener("click", function (ev) {
        var row = ev.target.closest("[data-storage-value]");
        if (row) select(row.dataset.storageValue);
      });
      menu.addEventListener("mousemove", function (ev) {
        var row = ev.target.closest("[data-storage-value]");
        if (row) highlight(items().indexOf(row));
      });
      menu.addEventListener("keydown", function (ev) {
        if (ev.key === "ArrowDown") {
          ev.preventDefault();
          highlight(active + 1);
        } else if (ev.key === "ArrowUp") {
          ev.preventDefault();
          highlight(active - 1);
        } else if (ev.key === "Home") {
          ev.preventDefault();
          highlight(0);
        } else if (ev.key === "End") {
          ev.preventDefault();
          highlight(items().length - 1);
        } else if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          var row = items()[active];
          if (row) select(row.dataset.storageValue);
        } else if (ev.key === "Escape" || ev.key === "Tab") {
          setOpen(false);
          trigger.focus();
        }
      });

      // A list left open behind a click elsewhere is a list covering whatever
      // was clicked. Bound to the document, removed with the panel's markup on
      // the next render because the closure checks the node is still attached.
      document.addEventListener("click", function (ev) {
        if (!wrap.isConnected) return;
        if (!wrap.contains(ev.target) && isOpen()) setOpen(false);
      });

      root.__selectStorage = select;
    }

    /* What a customer has to do OUTSIDE this form, said before they fill it in.
       Three quarters of connecting a catalog happens in their cloud console,
       not here, and a form that only asks for an address implies otherwise -
       the failure then arrives at their first query, after the workspace is
       created and the storage choice is already permanent.

       Deliberately not a grant list: the roles differ per catalog (BigLake
       wants three, Polaris wants a principal role) and a list here would rot
       against every one of them. The identity is the part this screen alone
       can supply, so that is the part it states. */
    function setupGuidance(descriptor, kind) {
      var kindEntry = kindByName(descriptor, kind);
      var modes = (kindEntry && kindEntry.auth_modes) || [];
      var ambient = modes.some(function (mode) {
        return mode.mode === "ambient";
      });
      var docs =
        (kindEntry && kindEntry.docs_url) ||
        "https://docs.opteryx.app/docs/guides/connecting-an-iceberg-catalog";

      var html = '<div class="catalog-setup-guidance">';

      if (kindEntry && kindEntry.configurable === false) {
        // A kind the form cannot fill in: the engine registers it in code and
        // there are no fields for it (mabel). Neither grant story below applies
        // - there is nothing here to connect WITH - so the block says the one
        // thing worth knowing and points at the only way in.
        var label = kindEntry.label || kind;
        html +=
          "<p><strong>" +
          escapeText(label) +
          " is the legacy store for Opteryx.</strong> New " +
          escapeText(label) +
          " stores aren't supported.</p>" +
          "<p>To connect to an existing store, edit the JSON connection " +
          "settings below.</p>";
      } else if (ambient) {
        // The grant story: Opteryx arrives as ITSELF and has to be allowlisted,
        // against a metastore that holds metadata and a bucket that holds the
        // files - two grants, and a Google token that carries them with a lag.
        var identity = (descriptor && descriptor.ambient_identity) || "";
        html +=
          "<p><strong>Your metastore has to allow Opteryx before this will work.</strong> " +
          "Grant read access to it and to the storage holding its data files";
        html += identity
          ? ", for <code>" + escapeText(identity) + "</code>.</p>"
          : ".</p>";
        html +=
          '<p><a href="' +
          escapeAttr(docs) +
          '" target="_blank" rel="noopener">What to grant, per metastore</a> — ' +
          "the exact roles, and what each error means if one is missing.</p>" +
          "<p>Access can take up to an hour to reach us: we authenticate with a " +
          "token that carries your grants as they stood when it was issued. If your " +
          "first queries fail with a permission error that <em>changes</em> between " +
          "attempts, the grants are still arriving.</p>";
      } else {
        // None of the above is true of a server we sign in to. There is no
        // second system holding the files, no identity of ours to allowlist -
        // we arrive as the user in the form - and a GRANT applies to the next
        // connection rather than propagating for an hour. What IS true, and
        // what the old text never said, is that we dial out from our own
        // network: a server only reachable from inside yours is refused before
        // anything connects (control's assert_safe_host).
        html +=
          "<p><strong>Opteryx signs in as the user below.</strong> It needs " +
          "<code>CONNECT</code> on the database and <code>SELECT</code> on the " +
          "tables you want to query — the dataset list shows only what that " +
          "user can read.</p>" +
          "<p>The server also has to be reachable from the internet: Opteryx " +
          "connects from its own network, not from yours.</p>" +
          '<p><a href="' +
          escapeAttr(docs) +
          '" target="_blank" rel="noopener">Connecting a server</a> — what to ' +
          "grant, and what each error means.</p>";
      }

      html += "</div>";
      return html;
    }

    function renderFields() {
      var box = root.querySelector("[data-storage-fields]");
      // mount() is async: reset() can be called by the form's own setup before
      // /v1/catalog-kinds has answered, and on a deployment that offers no
      // choice it never renders at all. Either way there is nothing to reset,
      // and throwing here would take the rest of the create form down with it.
      if (!box) {
        state = null;
        controls = null;
        return;
      }
      if (chosen === "native") {
        box.classList.add("hidden");
        box.innerHTML = "";
        state = null;
        controls = null;
        testPassed = false;
        if (opts.onChange) opts.onChange();
        return;
      }
      state = makeState(descriptor, chosen, null);
      testPassed = false;
      box.classList.remove("hidden");
      box.innerHTML =
        setupGuidance(descriptor, chosen) +
        connectionForm(descriptor, state, {
          idPrefix: "new-catalog",
          showTypeFact: false,
        }) +
        '<p class="error-bar hidden" data-catalog-secret-warning="1"></p>' +
        (capability(descriptor, "test_connection").available
          ? '<div class="action-row"><button type="button" class="btn btn-navy-outline" ' +
            'data-storage-test="1">Test connection</button></div>'
          : "") +
        '<div data-catalog-result="1"></div>';
      controls = wireForm(box, descriptor, state, function () {
        var slot = box.querySelector("[data-catalog-result]");
        if (slot) slot.innerHTML = "";
        // Every edit invalidates the test that ran against the settings before
        // it, and with it the permission to create.
        testPassed = false;
        if (opts.onChange) opts.onChange();
      });
      var testButton = box.querySelector("[data-storage-test]");
      if (testButton) {
        testButton.addEventListener("click", async function (ev) {
          ev.preventDefault();
          testButton.disabled = true;
          var slot = box.querySelector("[data-catalog-result]");
          try {
            var secret = controls.readSecret();
            var result = await client.testDraft(
              buildPayload(state, controls, secret),
            );
            var input = box.querySelector("[data-catalog-secret-input]");
            if (input && secret) input.value = secret;
            secret = "";
            if (result && result.ok) {
              var ok = testSuccessMessage(result);
              testPassed = true;
              if (opts.onChange) opts.onChange();
              slot.innerHTML = resultBlock(ok.tone, escapeText(ok.text));
            } else {
              slot.innerHTML = resultBlock(
                "warn",
                escapeText(
                  testFailureMessage(result, {
                    uri: state.config.uri,
                    warehouse: state.config.warehouse,
                    authMode: state.authMode,
                    ambientIdentity: descriptor && descriptor.ambient_identity,
                  }),
                ),
              );
            }
          } catch (err) {
            slot.innerHTML = resultBlock(
              "warn",
              escapeText(errorMessage(err, "The connection test couldn't run.")),
            );
          } finally {
            testButton.disabled = false;
          }
        });
      }
    }

    return {
      mount: mount,
      /** null for Opteryx storage, otherwise the block PUT/create expects. */
      value: function () {
        if (chosen === "native" || !state) return null;
        return buildPayload(state, controls, controls.readSecret());
      },
      isValid: function () {
        if (chosen === "native") return true;
        return !!controls && controls.isValid() && testPassed;
      },
      /** Why `isValid()` is false, for a page that wants to say so - "" when it
          isn't, so a caller can use it as the whole answer. */
      invalidReason: function () {
        if (chosen === "native" || !controls) return "";
        return (
          controls.invalidReason() ||
          (testPassed ? "" : "Test the connection before creating the workspace.")
        );
      },
      reset: function () {
        chosen = "native";
        wantedKind = "";
        state = null;
        controls = null;
        testPassed = false;
        if (root.__selectStorage) root.__selectStorage("native");
        renderFields();
      },
      /** Pick a catalog kind by id ("postgres", "iceberg"), now if the list
          is drawn or as soon as it is. Call after reset(). */
      preselect: function (kind) {
        wantedKind = String(kind || "").toLowerCase();
        if (wantedKind && root.__selectStorage) root.__selectStorage(wantedKind);
      },
    };
  }

  global.OpteryxCatalog = {
    escapeText: escapeText,
    errorMessage: errorMessage,
    // Exported so a host page's own fields in this card use the same hint
    // affordance rather than inventing a second one.
    infoIcon: infoIcon,
    kvLabel: kvLabel,
    formatDate: formatDate,
    relativeAge: relativeAge,
    kindLabel: kindLabel,
    kindIcon: kindIcon,
    createClient: createClient,
    createPanel: createPanel,
    createStorageChooser: createStorageChooser,
    // Exported for tests; the form is the only caller.
    parseDsn: parseDsn,
  };
})(window);
