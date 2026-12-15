/* Manage workflows — the trigger graph of a workspace, drawn.
 *
 * A "workflow" is not an object in Opteryx. Nothing in the catalog is called
 * one. What exists is a set of TRIGGERS, each hanging off the dataset whose
 * commits fire it, and each pointing at one thing to run: a materialized
 * view's refresh, or a task. Chain two of those together — a write to `raw`
 * refreshes `daily`, a write to `daily` refreshes `weekly` — and you have the
 * thing people mean by a pipeline. This page is that chain, assembled and
 * shown, because until now the only way to see it was to open every dataset's
 * page in turn and read one hop at a time.
 *
 * TWO FEEDS, and only two:
 *
 *   GET /                                     — every object the caller can
 *     read, across every workspace, with its kind (`source`: Table, View,
 *     MaterializedView, Task, ...). One request, cheap, and it is what tells
 *     us that a node is a task rather than a table.
 *
 *   GET /{workspace}/information_schema/triggers  — the EDGES. One row per
 *     trigger: which dataset fires it (`event_object_table`), what it runs
 *     (`target`), whose authority it runs with (`runs_as`), and how the last
 *     firing went.
 *
 * The second is per-workspace and cannot be otherwise: the engine's reader
 * walks list_collections -> list_datasets -> list_triggers, one catalog round
 * trip per dataset, and a workspace is as far as that walk goes. That is why
 * this page has a workspace list down its left side instead of one flat table
 * of everything — "all workspaces at once" would be N of the most expensive
 * read in the information schema, fired on page load.
 *
 * ONE MORE, PER FOREIGN NODE AND LAZY, for the half of a chain the two above
 * cannot hold (PROVENANCE_DESIGN.md in opteryx-catalog):
 *
 *   GET /{workspace}/information_schema/triggers?$filter=event_object_table
 *     eq '…' — for a node drawn here that lives elsewhere, what its OWN
 *     workspace fires off it. Scoped to ONE named foreign workspace the
 *     diagram already knows about (because a node native to it is drawn
 *     here), asking only "what does your own trigger listing say about this
 *     one dataset" — the same read manage-dataset.html has always made for
 *     a foreign downstream view.
 *
 * There is deliberately no cross-workspace read of what is WIRED to write a
 * dataset (an "incoming" plan, read backwards) or of what has ACTUALLY READ
 * one, from any workspace (the receipts): answering either for a node scoped
 * to this card's own workspace grant means asking about triggers, tasks or
 * commits that live in some OTHER workspace — a caller with read on this
 * dataset alone would learn that a foreign workspace exists and how much of
 * it targets or reads this dataset, which is not a fact the workspace ACL
 * model is supposed to hand out. Two endpoints answering exactly that,
 * `$inbound-edges` and `$consumers`, shipped and were wired to stubs here
 * (2026-09-04 through 2026-09-08) before both the wiring and the routes
 * themselves were pulled back out (2026-09-08) for that reason — see
 * WORKFLOWS-DESIGN.md for the full history, and interface.py's own module
 * docstring for the standing rule this ran into.
 *
 * This is asked when a card is first opened, for the nodes it draws, and it
 * decorates the drawing rather than makes it: nothing waits on it and a
 * failure leaves a stub off, never the card. It replaced a fan-out over
 * every readable workspace's whole trigger listing (WORKFLOWS-DESIGN.md
 * §2.6), which paid the walk above once per workspace to answer a question
 * about one dataset.
 *
 * WHAT THIS PAGE DELIBERATELY DOES NOT CLAIM is written down in the
 * "What this page can't tell you" section at the foot of it, and at greater
 * length in WORKFLOWS-DESIGN.md. The short version: the feeds carry no
 * suspension state, no run history, and no edge out of a task — so a paused
 * workflow looks live, "last fired" is the whole of the history, and a chain
 * ends at the task rather than following it to whatever it writes. Every one
 * of those is a service-side gap, not a rendering decision, and the page says
 * so where a reader would otherwise assume the absence meant "nothing there".
 */
(function () {
    "use strict";

    var params = new URLSearchParams(window.location.search);
    var isDebug = params.get("debug") === "1";

    /* The one kind that is not a task: a materialized view's refresh. Spelled
       here exactly as opteryx_catalog spells it (MV_REFRESH_TRIGGER_KIND), and
       matched rather than assumed, because `action_kind` is an open vocabulary
       — the catalog's own comment says a kind added later arrives without this
       page being told. An unrecognised kind renders as itself rather than
       being folded into one of the two we know. */
    var MV_REFRESH_KIND = "materialized_view_refresh";
    var TASK_KIND = "task";

    /* Statuses that mean the FIRE failed — not the work it fires. See
       trigger_firing.py: a fire records `enqueued` or `deduplicated` when it
       worked, `throttled` when it deliberately did not fire (see
       THROTTLED_STATUS), and `suspended` / `egress-blocked` / `owner-missing`
       when it did not. There is no success string to whitelist, so the three
       failures are named and everything else is shown as-is. Note `suspended` only appears
       here AFTER a write to the source attempted a fire; a suspended trigger
       on a dataset nobody has written to since is indistinguishable from a
       healthy one. */
    /* A PAUSE, not a fault. `suspended` is what the fire path stamps when an
       operator has run ALTER TRIGGER ... SUSPEND: the trigger is healthy, it
       was asked to stand down, and it fires again the moment it is resumed.
       Colouring it as a failure sends somebody debugging a state that another
       person chose on purpose. */
    var SUSPENDED_STATUS = "suspended";
    /* Also a choice, not a fault. `throttled` is what the fire path stamps
       when a commit lands inside the trigger's minimum interval (ALTER
       TRIGGER ... SET MINIMUM INTERVAL TO): the first commit of the burst
       already fired it, and this one was deliberately not fired again. The
       edge is healthy — it is drawn as "ok" — but nothing was enqueued, so
       the row must not say "Fired": `last_fired_at` is when the commit
       REACHED the trigger, and the word is what tells the reader that. */
    var THROTTLED_STATUS = "throttled";
    /* Not a trigger kind at all: the synthetic edge from a task to what its
       statement writes. Kept distinct from `action_kind` values so it can
       never be mistaken for something the catalog reported. */
    var WRITES_KIND = "writes";
    /* Genuine breakage, both needing someone to act. `egress-blocked` is a
       source workspace taking the egress lock after the view was registered;
       `owner-missing` is the identity behind the work having gone. */
    var FIRE_FAILED_STATUSES = ["egress-blocked", "owner-missing"];

    var state = {
        objects: new Map(), // fq lowercase name -> { name, kind, role }
        workspaces: [], // sorted names
        workspace: null,
        triggers: [], // rows for the selected workspace
        tasks: [], // information_schema.tasks rows for the selected workspace
        // information_schema.listeners rows: the CALLER's own subscriptions,
        // tasks and materialized views alike. Read from its own table rather
        // than from `tasks.listening` because that table is owner-only, while
        // LISTEN is gated on reading what the object writes - so a subscriber
        // who does not own the task cannot read `tasks` at all, and a view has
        // no row there in the first place.
        listeners: [],
        canSeeListeners: false,
        truncated: false,
        taskDetail: new Map(), // fq lowercase name -> row | Error
        /* fq lowercase TARGET name -> "pending" | Error | { retentionDays,
           runs }. The runs a step's target has had, read from jobs.opteryx
           when a row is opened — one request per target, kept for the page's
           life. Keyed by target rather than by trigger because the service
           lists by target and a per-trigger view is a client-side filter of
           the same rows (see run-history.js). */
        runHistory: new Map(),
        // The outcome of the last Run now, { key: stepKey, tone, message },
        // kept here because the fire redraws the page and with it the panel.
        fireNote: null,
        /* fq lowercase name -> identity string | null (asked, nothing to
           show) | "pending". The owner of a materialized view, which is the
           identity its refreshes run as and which the trigger feed does not
           carry — see resolveOwners. */
        mvOwners: new Map(),
        /* Which cards are open, by component key. A workspace with several
           chains opens as a list of headers — see renderComponent — and a
           card's body is built only when it is first opened, so the diagrams
           and the owner lookups behind cards nobody has opened never happen
           at all. */
        expanded: new Set(),
        // One selected node, not a set of expanded ones: this is a detail
        // panel about a thing, and two panels open at once means neither is
        // obviously the answer to the click you just made.
        selected: null,
        /* The one open row of a step table — a TRIGGER, keyed by stepKey().
           Clicking a row opens the trigger's own panel under it: what it is,
           who wrote it, whose authority it runs with, and the controls that
           act on it. One at a time, for the same reason `selected` is. */
        openStep: null,
        graph: null,
        /* fq lowercase name -> { firedFrom }, "pending" | Error | rows. The
           one per-FOREIGN-node read behind the outgoing stub — what a
           foreign node FIRES in its own workspace (its triggers, filtered).
           Asked when a card is first built, kept for the page's life, and
           never on the critical path — see loadProvenance. Keyed by the
           node, not the workspace, because the answer is about the node:
           switching workspaces reuses it. */
        provenance: new Map(),
        /* A node to open once the cards for a newly selected workspace exist.
           Following a stub across a workspace boundary is a workspace switch
           and a selection, and the selection has to wait for the load. */
        pendingSelect: null,
        scrollToSelected: false,
        /* Where this caller holds AUTOMATE — the action every row on this
           page is gated on. `null` means "not known yet / couldn't be
           determined", which this page reads as "don't filter" (see
           canAutomate). A Set of lowercase workspace names otherwise.
           POLICY-derived only: a policy cannot reach a reserved workspace at
           all, so `public` and `samples` are never in here. */
        automateScopes: null,
        /* ENTITLEMENT-derived AUTOMATE scopes (`automation_admin::<scope>`),
           lowercase workspace names. Kept apart from the policy set because
           the two claims are not equally trustworthy and are not read the
           same way — see canAutomate. */
        automateEntitlements: new Set(),
        /* Did /me answer at all? Distinguishes "this token holds no
           automation entitlement" from "we never got to ask", which is the
           difference between hiding `public` and failing open on it. */
        meAnswered: false,
    };

    // ── plumbing ────────────────────────────────────────────────────────

    /* config.js is injected at deploy time and does not exist in the tree, so
       every page carries the same fallback — without it this page is a blank
       panel behind a swallowed ReferenceError when served locally. Two base
       URLs: the graph's feeds are OData, and a step's run history is read
       from jobs.opteryx, which is where the runs live. */
    var DEFAULT_OPTERYX_CONFIG = {
        ODATA_BASE_URL: "https://odata.opteryx.app/api/v4",
        JOBS_BASE_URL: "https://jobs.opteryx.app",
        // Run now: fires a commit trigger by hand (POST /api/v1/triggers/…/fire).
        DISPATCH_BASE_URL: "https://dispatch.opteryx.app",
        // /me, for the caller's own grants — see loadAutomateScopes.
        AUTH_BASE_URL: "https://authenticate.opteryx.app",
    };
    var OPTERYX_CONFIG =
        window.OPTERYX_CONFIG && typeof window.OPTERYX_CONFIG === "object"
            ? window.OPTERYX_CONFIG
            : DEFAULT_OPTERYX_CONFIG;

    function api() {
        return new APIAdapter("odata", {
            baseURL: OPTERYX_CONFIG.ODATA_BASE_URL,
            debug: isDebug,
            unauthorizedHandler: function () {
                window.location.href = "/login.html";
            },
        });
    }

    /* authenticate.opteryx, for `/me` — the caller's own grants and
       entitlements. This page is standalone (no app.js, no shared session
       globals across page loads), so it asks for them itself, exactly as
       permissions.html does. */
    function authApi() {
        return new APIAdapter("auth", {
            baseURL:
                OPTERYX_CONFIG.AUTH_BASE_URL ||
                DEFAULT_OPTERYX_CONFIG.AUTH_BASE_URL,
            debug: isDebug,
            unauthorizedHandler: function () {
                window.location.href = "/login.html";
            },
        });
    }

    /* jobs.opteryx, for a step's run history. The same bearer token — the
       adapter reads it from the session — and the same handling of a lapsed
       one. */
    function jobsApi() {
        return new APIAdapter("jobs", {
            baseURL: OPTERYX_CONFIG.JOBS_BASE_URL,
            debug: isDebug,
            unauthorizedHandler: function () {
                window.location.href = "/login.html";
            },
        });
    }

    function dispatchApi() {
        return new APIAdapter("dispatch", {
            baseURL:
                OPTERYX_CONFIG.DISPATCH_BASE_URL ||
                DEFAULT_OPTERYX_CONFIG.DISPATCH_BASE_URL,
            debug: isDebug,
            unauthorizedHandler: function () {
                window.location.href = "/login.html";
            },
        });
    }

    function el(id) {
        return document.getElementById(id);
    }

    function text(node, value) {
        node.textContent = value == null ? "" : String(value);
        return node;
    }

    function make(tag, className, textContent) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (textContent != null) node.textContent = String(textContent);
        return node;
    }

    /* Service-supplied names go in as text nodes, never as markup, on every
       path in this file. A dataset name is user-chosen. */
    function fmtDate(value) {
        if (!value) return null;
        var d = new Date(value);
        if (isNaN(d.getTime())) return null;
        var month = d.toLocaleString("en-US", { month: "short" }).toUpperCase();
        return d.getDate() + " " + month + " " + d.getFullYear();
    }

    /* An absolute stamp, for a title= where the exact moment is the point. */
    function fmtStamp(value) {
        if (!value) return null;
        var d = new Date(value);
        if (isNaN(d.getTime())) return null;
        return (
            fmtDate(value) +
            " at " +
            d.toLocaleTimeString("en-GB", {
                hour: "2-digit",
                minute: "2-digit",
            })
        );
    }

    /* "2m ago" — because the question this column answers is not "on which
       day did this fire" but "is this current". A calendar date makes the
       reader do the subtraction, and does it worst exactly when it matters
       most: `31 AUG 2026` on the first of September is either forty minutes
       ago or nearly two days, and the column cannot say which.

       Elapsed time stops being the useful spelling once it is long enough
       that nobody counts in it, so beyond a month this falls back to the
       date. The absolute stamp is always on the title=, so the exact moment
       is never more than a hover away. */
    function fmtAgo(value) {
        if (!value) return null;
        var d = new Date(value);
        if (isNaN(d.getTime())) return null;
        var secs = Math.round((Date.now() - d.getTime()) / 1000);
        // Clock skew between this browser and the service is normal and small.
        // A fire stamped a few seconds in the future is "just now", not a
        // negative age.
        if (secs < 45) return "just now";
        var mins = Math.round(secs / 60);
        if (mins < 60) return mins + "m ago";
        var hours = Math.round(mins / 60);
        if (hours < 24) return hours + "h ago";
        var days = Math.round(hours / 24);
        if (days < 7) return days + "d ago";
        if (days < 31) return Math.round(days / 7) + "w ago";
        return fmtDate(value);
    }

    /* A firing floor as a phrase. Whole units only — a floor is set by a
       person, in the units they typed it in (SET MINIMUM INTERVAL TO 5
       MINUTES), so 300 should read back as they wrote it and not as "5m". */
    function fmtInterval(secs) {
        if (secs == null || isNaN(secs)) return null;
        if (secs <= 0) return null;
        function unit(n, word) {
            return n + " " + word + (n === 1 ? "" : "s");
        }
        if (secs % 86400 === 0) return unit(secs / 86400, "day");
        if (secs % 3600 === 0) return unit(secs / 3600, "hour");
        if (secs % 60 === 0) return unit(secs / 60, "minute");
        return unit(secs, "second");
    }

    /* A five-field cron expression as a phrase, for the shapes people
       actually write — daily, weekly, monthly, hourly, every N minutes.
       Anything else is shown as the expression itself: a schedule paraphrased
       wrongly is worse than one left in cron, and the panel always prints the
       raw expression beside this anyway. The time zone is not folded in here;
       the node and the panel say it separately. */
    var CRON_DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    function describeSchedule(cron) {
        var raw = String(cron || "").trim();
        if (!raw) return "On a schedule";
        var f = raw.split(/\s+/);
        if (f.length !== 5) return raw;
        var min = f[0], hour = f[1], dom = f[2], mon = f[3], dow = f[4];
        var num = /^\d+$/;
        function hhmm() {
            return (hour.length < 2 ? "0" : "") + hour + ":" + (min.length < 2 ? "0" : "") + min;
        }
        var step = /^\*\/(\d+)$/.exec(min);
        if (step && hour === "*" && dom === "*" && mon === "*" && dow === "*")
            return step[1] === "1" ? "Every minute" : "Every " + step[1] + " minutes";
        if (num.test(min) && hour === "*" && dom === "*" && mon === "*" && dow === "*")
            return "Hourly at :" + (min.length < 2 ? "0" : "") + min;
        if (!num.test(min) || !num.test(hour) || mon !== "*") return raw;
        if (dom === "*" && dow === "*") return "Daily at " + hhmm();
        if (dom === "*" && /^[0-7]$/.test(dow))
            return CRON_DAYS[Number(dow) % 7] + "s at " + hhmm();
        if (dom === "*" && dow === "1-5") return "Weekdays at " + hhmm();
        if (num.test(dom) && dow === "*")
            return "Monthly on day " + dom + " at " + hhmm();
        return raw;
    }

    function datasetUrl(fqName) {
        var p = new URLSearchParams({ dataset: fqName });
        ["dev", "debug"].forEach(function (flag) {
            var v = params.get(flag);
            if (v) p.set(flag, v);
        });
        return "/studio/manage-dataset.html?" + p.toString();
    }

    /* The kind ladder app.js already uses, on the `source` field of the
       service document. Kept in step with datasetTypeToken() rather than
       reimplemented loosely: "MaterializedView" and "Materialized View" and
       "materialized_view" all occur in the wild. */
    function kindOf(source) {
        var s = String(source == null ? "" : source)
            .toLowerCase()
            .replace(/[\s_-]/g, "");
        if (s === "materializedview") return "materialized-view";
        if (s === "task") return "task";
        if (s === "propertygraph") return "property-graph";
        if (s === "view") return "view";
        if (s === "virtual") return "virtual";
        if (s === "externaltable") return "external-table";
        return "table";
    }

    /* The workspaces no policy can name (opteryx-access patterns.py
       RESERVED_WORKSPACES). Access inside one is decided by the implicit
       grants, which cap it, and — for the automation actions — by an
       entitlement. canAutomate() answers for each of them directly rather
       than from the policy set. */
    var RESERVED_WORKSPACES = ["public", "personal", "samples"];

    /* ── Which workspaces can have workflows at all ──────────────────────
       A trigger is a property of OPTERYX'S OWN STORAGE. It hangs off a commit
       to a catalogued dataset — `fire_triggers()` runs on the commit path —
       and a workspace bound to an external catalog (Iceberg, Mabel) has no
       such commit path for Opteryx to hook. Its datasets cannot carry a
       trigger, so there is no workflow to draw and none that could be made.

       Fails OPEN, and that is the important part. `kindOf()` returns "" for
       BOTH "Opteryx storage" and "not known yet" — the map is filled off the
       critical path and is silent on every failure, so "" is the answer on a
       cold load and whenever control.opteryx is unreachable. Excluding on ""
       would blank this page for everyone in those cases: a page claiming you
       have no workflows is far worse than one that queries a workspace and
       truthfully finds none. Only a POSITIVELY named non-native kind is
       treated as external — the same rule permissions.html applies before it
       softens its deletion copy. */
    function externalCatalogKind(workspace) {
        var marks = window.OpteryxCatalogMarks;
        var kind = marks ? marks.kindOf(workspace) : "";
        return kind && kind !== "native" ? kind : null;
    }

    /* The workspaces this page has anything to say about.

       An externally-catalogued workspace is not listed at all. It cannot hold
       a trigger, so it can never have a workflow — not "has none yet", but
       "cannot" — and a nav entry whose only possible answer is a paragraph
       explaining why there is no answer is a row that costs a click to learn
       nothing. Every other page still lists them; this one is about a thing
       they structurally do not have.

       Inherits externalCatalogKind's fail-open: until control.opteryx has
       answered, nothing is positively external and nothing is dropped, so a
       cold load offers everything and settles a beat later rather than
       opening on a list with entries missing. */
    /* ── Where the caller may see tasks and triggers ────────────────────
       EVERY row on this page is AUTOMATE-gated, in the engine, not here.
       `information_schema.triggers` and `.tasks` self-govern their
       permissions and emit a row only where the caller holds AUTOMATE on the
       holder — and AUTOMATE is `owner` alone (opteryx-access actions.py:
       `"AUTOMATE": {"owner"}`; a writer and a reader both get nothing).

       So a workspace the caller merely READS could only ever answer with an
       empty page. `public` is the case that made this obvious: it is
       readable by everyone, so it is in everybody's service document and was
       therefore in everybody's nav, and no policy can ever confer owner
       there — `validate_pattern` refuses a reserved workspace outright, and
       the implicit grant caps everyone at reader. A nav entry that can only
       say "nothing here" is worse than no entry: it reads as "this workspace
       has no automation", when the truth is "you cannot see its automation".

       Two ways to hold AUTOMATE, and both are honoured:

       - an `owner` policy whose pattern starts with the workspace — whether
         it is workspace-wide (`acme.*`) or narrower (`acme.pipelines.orders`),
         since a collection-scoped owner does see that collection's rows; and
       - an `automation_admin::<scope>` entitlement, which confers AUTOMATE on
         its scope REGARDLESS of policies and reaches past a workspace's own
         owners. This is how `public` and `platform` have any AUTOMATE holder
         at all, so ignoring it here would hide this page from precisely the
         operators it exists for.

       A RESERVED workspace is decided entirely by the second of those, and
       this is the part the first cut of this gate got wrong. `public`,
       `samples` and `personal` cannot appear in ANY policy —
       `validate_pattern` refuses them outright — and the implicit grants that
       cover them are consulted BEFORE issued grants and CAP what they confer
       (opteryx-access checks.py `can_perform_action`). So an owner policy,
       including a platform-wide `*` one, confers nothing inside them: reading
       a `*` pattern as "every workspace" listed `public` for the one caller
       population most likely to be looking at this page, and the page it
       opened was an empty one they can never fill. Concretely:

       - `personal` — always answerable. The implicit grant makes every caller
         `owner` of `personal.<their own identity>`, and owner is AUTOMATE, so
         their own tasks and triggers are theirs to see. It is never in the
         policy set either, so gating it on policies hid it from anyone whose
         token DID carry a policy — the fail-open path was the only reason it
         has been showing at all.
       - `public` / `samples` — answerable ONLY with an `automation_admin`
         entitlement. Nothing else can ever confer AUTOMATE there.

       FAILS OPEN, like the catalog gate above it, but only where failing open
       means something. An absent `policies` claim is "unknown", never
       "nothing": /me has historically dropped that claim (see the
       me-endpoint-policies-claim note and app.js's own comment), and a page
       that hid every workspace on a claimless token would be a blank page for
       a user who owns plenty. `state.automateScopes` stays null until /me
       answers with something, and a null filters nothing.

       The `entitlement` claim carries no such history — /me has always passed
       it through, and it is a flat string that is either there or not — so a
       /me that ANSWERED is taken at its word about entitlements, and `public`
       is hidden from a caller whose token names no automation scope. Only a
       /me that never answered falls back to showing it. */
    function parseAutomateScopes(user) {
        var scopes = new Set();
        var entitlementScopes = new Set();

        var policies =
            typeof OpteryxBilling !== "undefined" && OpteryxBilling.parsePolicies
                ? OpteryxBilling.parsePolicies(user && user.policies)
                : [];
        policies.forEach(function (p) {
            if (!p || p.role !== "owner") return;
            var ws = String(p.pattern || "")
                .split(".")[0]
                .trim()
                .toLowerCase();
            /* A leading "*" names no workspace: it is a grant over
               EVERYTHING, which this page cannot enumerate. Kept verbatim —
               canAutomate() reads it as "every workspace" rather than as the
               name of one, so a platform-wide owner is not filtered down to
               nothing. It still stops at the reserved workspaces, which it
               does not reach in the engine either. */
            if (!ws) return;
            /* A policy over a reserved workspace should not exist — the
               access service refuses to write one — and if one somehow does,
               the implicit-grant cap means it authorises nothing. Dropped
               here so it cannot list a workspace this caller could only find
               empty. */
            if (RESERVED_WORKSPACES.indexOf(ws) !== -1) return;
            scopes.add(ws);
        });

        /* Same parsing app.js applies to this claim: whitespace/comma
           delimited, tolerating the urn:-namespaced form. */
        var entitlements = String((user && user.entitlement) || "")
            .split(/[\s,]+/)
            .filter(Boolean)
            .map(function (e) {
                return e.replace(/^urn:opteryx:entitlement:/, "");
            });
        entitlements.forEach(function (name) {
            var parts = String(name).split("::");
            if (parts.length !== 2) return;
            if (parts[0].trim().toLowerCase() !== "automation_admin") return;
            /* The scope is a workspace or a prefix within one
               (`acme`, `acme.pipelines`); either way its first segment is the
               workspace, and the entitlement covers everything beneath it. */
            var ws = parts[1].split(".")[0].trim().toLowerCase();
            if (!ws) return;
            entitlementScopes.add(ws);
        });

        return { policies: scopes, entitlements: entitlementScopes };
    }

    async function loadAutomateScopes() {
        try {
            var user = await authApi().get("/me");
            var scopes = parseAutomateScopes(user);
            state.meAnswered = true;
            state.automateEntitlements = scopes.entitlements;
            /* No POLICY scope came back — a token with no `policies` claim,
               or one carrying nothing but reader rows. Indistinguishable from
               "you own nothing", and the wrong one of those two answers
               empties the page, so it stays unknown and nothing ordinary is
               filtered. A user who genuinely owns nothing sees their
               workspaces and finds them empty, which is what this page did
               before. The reserved workspaces are not decided here — see
               canAutomate. */
            state.automateScopes = scopes.policies.size
                ? scopes.policies
                : null;
        } catch (err) {
            if (isDebug) console.debug("/me unavailable", err);
            state.meAnswered = false;
            state.automateEntitlements = new Set();
            state.automateScopes = null;
        }
    }

    function hasAutomateEntitlement(ws) {
        var held = state.automateEntitlements;
        if (!held || !held.size) return false;
        return held.has("*") || held.has(ws);
    }

    function canAutomate(workspace) {
        var ws = String(workspace).toLowerCase();
        /* An entitlement is consulted first here for the same reason the
           engine consults it first: it reaches past the implicit-grant cap
           and past a workspace's own owners. */
        if (hasAutomateEntitlement(ws)) return true;
        /* Your own `personal.<you>` is yours by implicit grant, at `owner`,
           so you always hold AUTOMATE somewhere inside this workspace. No
           policy will ever say so. */
        if (ws === "personal") return true;
        /* `public` and `samples`: capped at reader for everyone, ungrantable
           by policy, so with no entitlement there is nothing here to see.
           Hidden only once /me has actually answered — if it never did we
           know nothing about this caller's entitlements, and the page falls
           back to offering the workspace rather than asserting an absence it
           cannot evidence. */
        if (RESERVED_WORKSPACES.indexOf(ws) !== -1) return !state.meAnswered;
        if (!state.automateScopes) return true; // not known — fail open
        if (state.automateScopes.has("*")) return true; // owner of everything
        return state.automateScopes.has(ws);
    }

    function answerableWorkspaces() {
        return state.workspaces.filter(function (ws) {
            return !externalCatalogKind(ws) && canAutomate(ws);
        });
    }

    var KIND_LABEL = {
        // Not objects: what sets off a trigger that no commit fires.
        schedule: "Schedule",
        signal: "Signal",
        "materialized-view": "Materialized view",
        task: "Task",
        view: "View",
        virtual: "Virtual dataset",
        "external-table": "External table",
        table: "Table",
        unknown: "Not visible to you",
    };

    // ── icons ───────────────────────────────────────────────────────────

    /* The object kinds are drawn from the app's OWN icon set, by URL, not by
       hand-copied path data. `/icons/object-*.svg` is the canonical set — the
       Studio tree, manage-dataset and this page must not disagree about what a
       task looks like, and a second copy of a hand-cut glyph is a second copy
       to keep in step. (This page originally inlined its own; the task glyph
       it invented was a cog, where the real object-task is Tabler's `replace`
       — a different idea entirely.)

       Masked rather than <img>, the same technique .nav-icon and
       catalog-marks' markEl use: an image cannot follow the page's theme, and
       these render on a light sheet and a dark one. */
    var OBJECT_ICON = {
        table: "object-table",
        view: "object-view",
        "materialized-view": "object-materialized-view",
        "external-table": "object-external-table",
        virtual: "object-virtual",
        task: "object-task",
        "property-graph": "object-property-graph",
        // Not object kinds: the clock or inbound signal at the head of a
        // chain no commit fires. Their own files, not `type-time`, so a column
        // type and a trigger event never have to share one glyph.
        schedule: "trigger-schedule",
        signal: "trigger-signal",
        // Not an object kind: a step the caller has no access to. `slash-circle`
        // is the app's existing "not available" glyph, so it reads as a denial
        // rather than as a sixth kind of dataset.
        unknown: "slash-circle",
    };

    function objectIcon(kind, size) {
        var span = make("span", "wf-oicon");
        span.style.setProperty(
            "--wf-oicon",
            "url('/icons/" + (OBJECT_ICON[kind] || OBJECT_ICON.table) + ".svg')",
        );
        if (size) {
            span.style.width = size + "px";
            span.style.height = size + "px";
        }
        span.setAttribute("aria-hidden", "true");
        return span;
    }

    /* The two glyphs with no file of their own, inlined because they are
       used once each and are not part of the object vocabulary.

       `bolt` marks a TRIGGER — the thing that fires — which is this page's own
       convention and deliberately not one of the object icons: a trigger is
       not an object you can open. */
    var ICONS = {
        bolt: '<path d="M13 3v7h6l-8 11v-7h-6l8 -11"/>',
        /* The step table's spine. It joins the source column to the action
           column and says nothing else — which is the whole point: the bolt
           that used to sit here looked like a status (fired? failed?) on a
           row that already has a status column, and readers asked what it
           meant. An arrow is read once and then correctly ignored. */
        arrow:
            '<path d="M5 12l14 0"/><path d="M15 16l4 -4"/><path d="M15 8l4 4"/>',
        // The disclosure on a collapsed card. Points down when open, right
        // when shut — rotated in CSS, one glyph.
        chevron: '<path d="M6 9l6 6l6 -6"/>',
        alert:
            '<path d="M12 9v4"/><path d="M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0z"/><path d="M12 16h.01"/>',
        pause:
            '<path d="M6 5m0 1a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1z"/><path d="M14 5m0 1a1 1 0 0 1 1 -1h2a1 1 0 0 1 1 1v12a1 1 0 0 1 -1 1h-2a1 1 0 0 1 -1 -1z"/>',
        /* Tabler `bell` / `bell-off` — subscribe and unsubscribe. The bell is
           the same object the Studio's status bar rings, so the button that
           starts the notifications and the place they arrive read as one
           thing; `bell-off` is the same glyph struck through, which is the
           pair a reader already knows from every notification control they
           have used. Two icons rather than one, because the button toggles:
           the label says what the click DOES, and so must the glyph. */
        /* Tabler `player-play` — Resume. Pairs with `pause` above, which is
           Tabler `player-pause`: the transport pair a reader already knows, and
           the two states of one button. `Run now` deliberately keeps no glyph -
           a play triangle there would say the same thing as Resume while
           meaning something else. */
        play: '<path d="M7 4v16l13 -8l-13 -8"/>',
        /* Tabler `tool` - the remedy block under a failed step. A spanner
           says "fix" where an alert triangle would repeat the status the
           panel's head already carries. */
        tool: '<path d="M7 10h3v-3l-3.5 -3.5a6 6 0 0 1 8 8l6 6a2 2 0 0 1 -3 3l-6 -6a6 6 0 0 1 -8 -8l3.5 3.5"/>',
        bell:
            '<path d="M10 5a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3a4 4 0 0 0 2 3h-16a4 4 0 0 0 2 -3v-3a7 7 0 0 1 4 -6"/><path d="M9 17v1a3 3 0 0 0 6 0v-1"/>',
        bellOff:
            '<path d="M9.346 5.353c.21 -.129 .428 -.246 .654 -.353a2 2 0 1 1 4 0a7 7 0 0 1 4 6v3m-1 3h-13a4 4 0 0 0 2 -3v-3a6.996 6.996 0 0 1 1.273 -3.707"/><path d="M9 17v1a3 3 0 0 0 6 0v-1"/><path d="M3 3l18 18"/>',
        /* Tabler `external-link` — the out-stub's glyph: this dataset feeds
           something that isn't drawn here, so the box that stands for it
           should look like a door out of the card, not like a sixth kind of
           dataset next to `table`/`view`/`task`. */
        externalLink:
            '<path d="M12 6h-6a2 2 0 0 0 -2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-6"/><path d="M11 13l9 -9"/><path d="M15 4h5v5"/>',
    };

    function icon(name, size) {
        return (
            '<svg width="' +
            (size || 14) +
            '" height="' +
            (size || 14) +
            '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            (ICONS[name] || "") +
            "</svg>"
        );
    }

    // ── feeds ───────────────────────────────────────────────────────────

    /* Every object the caller can read, everywhere. One request. This is the
       only thing that knows a node's KIND — information_schema.triggers names
       a target but never says what sort of thing it is, so without this a task
       and a materialized view are the same string. */
    /* How specific a kind is, for the deduplication below. Higher wins. */
    var KIND_RANK = {
        unknown: 0,
        table: 1,
        view: 2,
        virtual: 2,
        "external-table": 3,
        "materialized-view": 4,
        task: 4,
    };

    async function fetchObjects() {
        var resp = await api().get("/");
        var out = new Map();
        ((resp && resp.value) || []).forEach(function (item) {
            var name = item && item.name;
            if (!name || typeof name !== "string") return;
            if (name.split(".").length < 3) return; // collection-only entries
            var key = name.trim().toLowerCase();
            var kind = kindOf(item.source);
            /* A NAME CAN APPEAR TWICE, with two different kinds. A
               materialized view is listed once from the datasets listing as
               `MaterializedView` and again from the views listing as `View`
               (odata.opteryx's service_document labels by the subcollection a
               document came from, and an MV is in both). Last-write-wins made
               every MV in the workspace a plain view — which is what the
               diagram then called it, and what stopped this page looking up
               its owner. The more specific kind wins instead: "View" is not
               wrong about a materialized view, just less true, and nothing
               here needs the vaguer of two answers. */
            var existing = out.get(key);
            if (
                existing &&
                (KIND_RANK[existing.kind] || 0) >= (KIND_RANK[kind] || 0)
            )
                return;
            out.set(key, {
                name: name.trim(),
                kind: kind,
                role: item.role || null,
            });
        });
        return out;
    }

    /* Every trigger in one workspace.
     *
     * No $select, deliberately. The column list this feed exposes has drifted
     * between the engine and the OData service — the engine renames
     * `target_view` to `target` and adds `runs_as`, the service's hand-written
     * mirror of the same schema still declares the old shape, and nothing
     * compares the two (odata.opteryx virtual_datasets.py says as much in its
     * own comment). A $select naming a column one side doesn't have is a
     * failed page; taking every column and reading whichever spelling arrived
     * is a page that works against both. See WORKFLOWS-DESIGN.md §"Column
     * drift".
     *
     * $top is well above any plausible trigger count, but a cap is a cap: if
     * the service says it held rows back, the page says so rather than
     * presenting a partial graph as the whole one. A truncated trigger listing
     * is uniquely bad here, because a missing EDGE doesn't look like missing
     * data — it looks like a dataset that nothing depends on.
     */
    async function fetchTriggers(workspace) {
        var resp = await api().get(
            "/" + encodeURIComponent(workspace) + "/information_schema/triggers",
            null,
            { $top: "1000" },
        );
        return {
            rows: (resp && resp.value) || [],
            truncated: !!(resp && resp["@odata.nextLink"]),
        };
    }

    /* Every task in the workspace, in ONE request.

       This is what lets a chain be followed THROUGH a task. A trigger records
       which dataset FIRES a task; until `writes` existed nothing recorded which
       dataset it FEEDS, so a pipeline of `raw -> task -> curated -> ...` drew
       as disconnected cards with nothing joining them. `writes` is derived from
       the statement's own AST when the task is registered — never declared, so
       it cannot disagree with the statement.

       Absence is not an error. A deployment without this table 404s, and the
       page must go on drawing what it can rather than failing whole: it then
       behaves exactly as it did before, with chains ending at their tasks, and
       the limits section keeps saying so. Same reasoning as the column drift
       handled in fetchTriggers. */
    async function fetchTasks(workspace) {
        try {
            var resp = await api().get(
                "/" + encodeURIComponent(workspace) + "/information_schema/tasks",
                null,
                { $top: "1000" },
            );
            return { rows: (resp && resp.value) || [], available: true };
        } catch (err) {
            if (isDebug)
                console.debug("information_schema.tasks unavailable", err);
            return { rows: [], available: false };
        }
    }

    /* The caller's subscriptions, in ONE request. Self-scoped by the engine:
       it returns your rows and nobody else's, which is why it needs no owner
       tier and why it is the right source for the Subscribe/Unsubscribe state
       - it answers for a reader who does not own the task, and for a view.

       Absence is not an error, but it IS a fact the page must not paper
       over: a deployment without this table cannot say whether you are
       subscribed, and "Subscribe" drawn in that state would be a guess. So
       `available` is carried and the control says what it cannot tell. */
    async function fetchListeners(workspace) {
        try {
            var resp = await api().get(
                "/" + encodeURIComponent(workspace) + "/information_schema/listeners",
                null,
                { $top: "1000" },
            );
            return { rows: (resp && resp.value) || [], available: true };
        } catch (err) {
            if (isDebug)
                console.debug("information_schema.listeners unavailable", err);
            return { rows: [], available: false };
        }
    }

    /* ── the per-node read behind the outgoing stub ──────────────────────

       One question about ONE dataset, one request, answered by the service
       from an index rather than a walk. Asked under the node's OWN
       workspace — the path is what the caller's read grant is checked
       against, and a target in another workspace than the path is refused.

       There used to be two more: what is wired to write this dataset, from
       ANYWHERE ($inbound-edges), and what has actually read it, from
       ANYWHERE ($consumers). Both pulled back out, and both routes removed
       from the service: answering "anywhere" for a card scoped to one
       workspace's read grant means telling a caller with read on this
       dataset alone that some OTHER workspace exists and how much of it
       targets or reads this dataset — existence and cardinality the ACL
       model does not otherwise leak across workspace boundaries. See the
       file header and WORKFLOWS-DESIGN.md. */

    /* The triggers a FOREIGN node's own workspace fires off it. The same
       feed the card is built from, filtered to one source — exactly what
       manage-dataset.html reads for one dataset's downstream — because a
       trigger is recorded where its source lives, and a node drawn here from
       another workspace has its outgoing steps recorded there. Shaped as
       edges so edgeState() and edgeCaption() read them like any wire. */
    async function fetchFiredFrom(fqName) {
        var parts = fqName.split(".");
        var resp = await api().get(
            "/" + encodeURIComponent(parts[0]) + "/information_schema/triggers",
            null,
            {
                $filter:
                    "event_object_table eq '" +
                    parts.slice(1).join(".").replace(/'/g, "''") +
                    "'",
                $top: "500",
            },
        );
        return ((resp && resp.value) || [])
            .filter(function (row) {
                return row && (row.target || row.target_view);
            })
            .map(function (row) {
                return {
                    kind: String(row.action_kind || "").trim(),
                    name: row.trigger_name || null,
                    target: String(row.target || row.target_view || "").trim(),
                    lastFiredAt: row.last_fired_at || null,
                    lastFiredStatus: row.last_fired_status || null,
                    suspendedAt: row.suspended_at || null,
                };
            });
    }

    /* The read above, for the FOREIGN nodes one card draws, AFTER the card
       is drawn. The stub annotates the drawing rather than makes it, so
       nothing here is allowed to delay or fail the card the reader asked
       for; a failure is held as the answer (no stub) and logged in debug,
       never shown.

       Asked once per node for the page's life, and only for a node the read
       can answer for: a task is contracted out of the drawing and has no
       edge to hang a stub on, a native node's outgoing steps are the card
       already, and a node the caller cannot read would be refused.

       A few at a time, not all at once: a card of thirty foreign datasets is
       thirty requests, and they are indexed queries with no need to race. */
    var PROVENANCE_CONCURRENCY = 4;

    function loadProvenance(view) {
        var jobs = [];
        function hold(held, field, promise) {
            jobs.push(function () {
                return promise().then(
                    function (rows) {
                        held[field] = rows;
                    },
                    function (err) {
                        if (isDebug)
                            console.debug("provenance read failed", field, err);
                        held[field] =
                            err instanceof Error ? err : new Error(String(err));
                    },
                );
            });
        }
        view.members.forEach(function (node) {
            if (node.kind === "task" || !node.visible) return;
            if (node.name.split(".").length < 3) return;
            var foreign = node.name.split(".")[0].toLowerCase() !== state.workspace;
            if (!foreign) return;
            var held = state.provenance.get(node.key);
            if (!held) {
                held = { firedFrom: "pending" };
                state.provenance.set(node.key, held);
                hold(held, "firedFrom", function () {
                    return fetchFiredFrom(node.name);
                });
            }
        });
        if (!jobs.length) return;
        var index = 0;
        function next() {
            if (index >= jobs.length) return Promise.resolve();
            var job = jobs[index++];
            return job().then(next);
        }
        var lanes = [];
        for (var i = 0; i < PROVENANCE_CONCURRENCY && i < jobs.length; i++)
            lanes.push(next());
        Promise.all(lanes).then(function () {
            /* Redrawn only if it would change something. A full repaint a
               second after load is worth a stub that was missing; it is not
               worth nothing at all, and most nodes have no step outside
               their card. render() rebuilds the open cards, which asks again
               and finds nothing left to ask. */
            if (stubsFor(view).size) render();
        });
    }

    /* A task reads as the single row describing itself — statement, owner,
       last firing, and (the field nothing else exposes) `suspended_at`.
       Fetched lazily, on expand, because it is one request per task and a
       workspace with thirty tasks would otherwise open with thirty requests
       in flight to render detail nobody has asked to see yet. */
    async function fetchTaskDetail(fqName) {
        var parts = fqName.split(".");
        var path =
            "/" +
            parts
                .slice(0, 2)
                .map(encodeURIComponent)
                .join("/") +
            "/" +
            encodeURIComponent(parts.slice(2).join("."));
        var resp = await api().get(path);
        var rows = (resp && resp.value) || [];
        return rows[0] || null;
    }

    /* The runs a step's target has had — the jobs its trigger fired — read
       when the row is opened. Never blocks the panel: it draws with "Loading…"
       and fills in when this resolves. A failure is stored as the model so the
       panel says it could not load rather than showing an empty record as if
       nothing had ever run. */
    async function loadRunHistory(target) {
        if (!(await fetchRunHistoryInto(target))) return;
        render();
        resolveOwners();
    }

    /* Every step's run history, read once when the page is drawn so the
       rows, chips and wires say whether the last run FAILED without the
       row having to be opened first. One request per target, all in
       flight together, and one redraw when they have all landed. */
    function prefetchRunHistory(graph) {
        var seen = new Set();
        var loads = [];
        graph.edges.forEach(function (e) {
            if (e.kind === WRITES_KIND || !e.to || seen.has(e.to.key)) return;
            seen.add(e.to.key);
            loads.push(fetchRunHistoryInto(e.to));
        });
        if (!loads.length) return;
        Promise.all(loads).then(function (done) {
            if (!done.some(Boolean)) return;
            render();
            resolveOwners();
        });
    }

    /** Read one target's runs into state.runHistory. Resolves true when it
        read something (or failed trying), false when there was nothing to
        do. Never rejects: a failure is stored as the model. */
    async function fetchRunHistoryInto(target) {
        if (!target || !target.visible) return false;
        if (typeof RunHistory === "undefined") return false;
        if (state.runHistory.has(target.key)) return false;
        state.runHistory.set(target.key, "pending");
        try {
            state.runHistory.set(
                target.key,
                await RunHistory.fetch(jobsApi(), target.name),
            );
        } catch (err) {
            if (isDebug) console.debug("run history failed", target.key, err);
            state.runHistory.set(
                target.key,
                err instanceof Error ? err : new Error(String(err)),
            );
        }
        return true;
    }

    /* Who a materialized view's refreshes run as, for a trigger row that
       does not say.
    
       The identity lives on each REFRESH TRIGGER, pinned when the trigger is
       landed and moved with ALTER MATERIALIZED VIEW ... OWNER TO (every
       trigger of the view at once) or ALTER TRIGGER ... OWNER TO (one), and
       the feed this page is built from carries it: as of opteryx-catalog
       0.4.132 `information_schema.triggers.runs_as` is populated for refresh
       rows exactly as it is for task rows. The view itself carries no
       identity, exactly as a task carries none.
    
       A null therefore means a trigger written before the identity moved
       onto triggers and not yet run through the catalog's backfill. For that
       case only, the view's own $metadata is asked (the annotation
       manage-dataset.html reads, which the service now derives from the
       view's triggers and falls back to the legacy view field for). It is an
       expensive third feed — one request per view — so it is fired AFTER the
       page has drawn, never blocks it, and is asked once per view: the
       answers are held for the life of the page by this module, since
       $metadata itself is no longer cached or revalidated. A failure is not
       an error state on this page; the cell keeps naming the role.
    
       Note this is the TRIGGER's owner, not the committer whose write fired
       the refresh. Those are different identities and conflating them is the
       one mistake trigger_firing.py calls out by name. */
    var OWNER_TERM = "Custom.MaterializedView.RunsAs";
    var OWNER_CONCURRENCY = 3;

    function accessToken() {
        try {
            return (
                sessionStorage.getItem("opteryx_access_token") ||
                sessionStorage.getItem("opteryx_auth_token") ||
                localStorage.getItem("opteryx_auth_token") ||
                null
            );
        } catch (e) {
            return null;
        }
    }

    async function fetchMvOwner(fqName) {
        return fetchMetadataTerm(fqName, OWNER_TERM);
    }

    async function fetchMetadataTerm(fqName, term) {
        var parts = fqName.split(".");
        if (parts.length < 3) return null;
        var url =
            OPTERYX_CONFIG.ODATA_BASE_URL +
            "/" +
            encodeURIComponent(parts[0]) +
            "/" +
            encodeURIComponent(parts[1]) +
            "/" +
            encodeURIComponent(parts.slice(2).join(".")) +
            "/$metadata";
        var token = accessToken();
        var xmlText = await fetchODataMetadata(
            url,
            function (target, init) {
                return fetch(target, {
                    headers: Object.assign(
                        {},
                        token ? { Authorization: "Bearer " + token } : {},
                        (init && init.headers) || {},
                    ),
                    credentials: "include",
                });
            },
        );
        var doc = new DOMParser().parseFromString(String(xmlText), "text/xml");
        var found = null;
        var annotations = doc.getElementsByTagName("Annotation");
        for (var i = 0; i < annotations.length; i++) {
            if (annotations[i].getAttribute("Term") === term) {
                found = (
                    annotations[i].getAttribute("String") ||
                    annotations[i].getAttribute("Int") ||
                    ""
                ).trim();
                break;
            }
        }
        return found || null;
    }

    /* Fill in every "Runs as" cell the trigger feed left blank.
    
       Driven off the DOM rather than off the graph, because the cells are what
       needs filling and a card can be re-rendered under it: a cell carries the
       view it is waiting on, and painting looks up whatever is on the page
       now. Nothing here can throw into the render path — this runs after it,
       and a view we cannot ask about simply keeps the fallback text. */
    function paintOwnerCell(cell, owner) {
        if (!owner) return; // keep the role fallback already rendered
        cell.textContent = owner;
        cell.title =
            "Refreshes of this view run with " +
            owner +
            "'s authority — pinned on the refresh trigger, not taken from whoever's write fired it.";
    }

    function resolveOwners() {
        var cells = Array.prototype.slice.call(
            document.querySelectorAll("[data-wf-owner-of]"),
        );
        if (!cells.length) return;
        if (typeof fetchODataMetadata !== "function") return;

        var pending = [];
        var byKey = new Map();
        cells.forEach(function (cell) {
            var key = cell.getAttribute("data-wf-owner-of");
            var known = state.mvOwners.get(key);
            if (typeof known === "string" && known !== "pending") {
                paintOwnerCell(cell, known);
                return;
            }
            if (known === null) return; // asked, nothing to show
            if (!byKey.has(key)) byKey.set(key, cell.dataset.wfOwnerName || key);
            if (known !== "pending" && pending.indexOf(key) === -1)
                pending.push(key);
        });

        var queue = pending.slice();
        function next() {
            var key = queue.shift();
            if (!key) return Promise.resolve();
            state.mvOwners.set(key, "pending");
            return fetchMvOwner(byKey.get(key) || key)
                .catch(function (err) {
                    if (isDebug) console.debug("owner lookup failed", key, err);
                    return null;
                })
                .then(function (owner) {
                    state.mvOwners.set(key, owner || null);
                    document
                        .querySelectorAll('[data-wf-owner-of="' + key + '"]')
                        .forEach(function (cell) {
                            paintOwnerCell(cell, owner);
                        });
                    return next();
                });
        }
        for (var i = 0; i < OWNER_CONCURRENCY; i++) next();
    }

    // ── graph ───────────────────────────────────────────────────────────

    /* Turn trigger rows into a graph.
     *
     * Node key is the fully-qualified lowercased name. `event_object_table` is
     * `collection.dataset` — the workspace is the path segment it was fetched
     * under — while `target` is already fully qualified by the catalog's
     * _qualify, so one gets a prefix and the other does not. Getting that
     * wrong doesn't error; it silently produces two disconnected halves of
     * every chain, which is why it is done in one place.
     */
    function buildGraph(workspace, rows, taskRows) {
        var nodes = new Map();
        var edges = [];

        /* A second witness to a task's existence. The service document has
           been seen to omit a task that information_schema.tasks reports in
           full — statement, writes and all — and a task the caller can read
           the definition of is not one they "can't see". Without this the
           page labelled such a task "Not visible to you", drew it as a box
           instead of contracting it out, and refused to load its statement,
           all on the strength of one listing's silence. */
        var knownTasks = new Map(); // fq lowercase name -> display name
        (taskRows || []).forEach(function (row) {
            if (!row) return;
            var taskName = [row.task_catalog, row.task_collection, row.task_name]
                .filter(Boolean)
                .join(".");
            if (taskName.split(".").length >= 3)
                knownTasks.set(taskName.toLowerCase(), taskName);
        });

        function node(key, displayName) {
            var existing = nodes.get(key);
            if (existing) return existing;
            var known = state.objects.get(key);
            if (!known && knownTasks.has(key)) {
                known = { name: knownTasks.get(key), kind: "task" };
            }
            var created = {
                key: key,
                name: known ? known.name : displayName,
                // A node we cannot find in the service document is one the
                // caller cannot READ. It is still drawn — see the visibility
                // note in WORKFLOWS-DESIGN.md — because a chain with a hole
                // in it reads as a shorter chain, which is worse than a chain
                // with a step you're told you can't see.
                kind: known ? known.kind : "unknown",
                visible: !!known,
                out: [],
                in: [],
            };
            nodes.set(key, created);
            return created;
        }

        /* A trigger that fires on a CLOCK or an inbound SIGNAL rather than a
           commit (CREATE TRIGGER … ON SCHEDULE '<cron>' / ON SIGNAL). It has
           no source dataset — it hangs off the task it fires — so it is drawn
           as a node of its own at the head of the chain: the thing that sets
           the step off, in the same place a source dataset would sit.

           `event_object_table` is NOT its source. For these kinds it is the
           OVER table the fired run's window is bound from, or null; reading
           it as a source would draw a commit edge that does not exist and
           claim writes to that table fire the task. It is kept on the node
           for the panel to name instead.

           One node per trigger, never shared: two schedules are two clocks,
           and merging them on an equal cron string would join two unrelated
           chains into one card. */
        function eventNode(row, eventKind, targetName) {
            var holderLocal = String(row.trigger_holder || "").trim();
            var holderName = holderLocal
                ? workspace + "." + holderLocal
                : targetName;
            var key =
                "@" +
                eventKind +
                ":" +
                holderName.toLowerCase() +
                ":" +
                String(row.trigger_name || "").toLowerCase();
            var existing = nodes.get(key);
            if (existing) return existing;
            var over = String(row.event_object_table || "").trim();
            var created = {
                key: key,
                name:
                    eventKind === "schedule"
                        ? describeSchedule(row.schedule)
                        : "On signal",
                kind: eventKind === "schedule" ? "schedule" : "signal",
                visible: true,
                schedule: row.schedule || null,
                timeZone: row.time_zone || null,
                nextDueAt: row.next_due_at || null,
                over: over ? workspace + "." + over : null,
                out: [],
                in: [],
            };
            nodes.set(key, created);
            return created;
        }

        rows.forEach(function (row) {
            if (!row) return;
            // Both spellings — see fetchTriggers. `target` is the current
            // engine column; `target_view` is what the OData service still
            // declares and what older deployments emit.
            var targetName = String(row.target || row.target_view || "").trim();
            if (!targetName) return;
            /* A row with no `event_kind` is from before events were told
               apart, and is a commit trigger — the only kind there was. */
            var eventKind = String(row.event_kind || "commit")
                .trim()
                .toLowerCase();
            var sourceLocal = String(row.event_object_table || "").trim();
            if (eventKind === "commit" && !sourceLocal) return;

            var sourceName = workspace + "." + sourceLocal;
            var targetKey = targetName.toLowerCase();

            var from =
                eventKind === "commit"
                    ? node(sourceName.toLowerCase(), sourceName)
                    : eventNode(row, eventKind, targetName);
            var to = node(targetKey, targetName);

            var edge = {
                from: from,
                to: to,
                name: row.trigger_name || null,
                eventKind: eventKind,
                /* What the trigger HANGS OFF — the `ON <x>` every statement
                   about it is addressed by. The source dataset for a commit
                   trigger, the task it fires for a schedule or signal. */
                holder:
                    eventKind === "commit"
                        ? sourceName
                        : row.trigger_holder
                          ? workspace + "." + String(row.trigger_holder).trim()
                          : targetName,
                kind: String(row.action_kind || "").trim(),
                runsAs: row.runs_as || null,
                createdBy: row.created_by || null,
                createdAt: row.created_at || null,
                lastFiredAt: row.last_fired_at || null,
                lastFiredStatus: row.last_fired_status || null,
                /* Stored state, not an inference. Until these columns existed
                   the only evidence a trigger was paused was a REFUSED FIRE
                   stamping `last_fired_status: suspended` — so on a source
                   nobody had written to since, a paused trigger was
                   indistinguishable from a healthy one. This says so with
                   nobody writing. */
                suspendedAt: row.suspended_at || null,
                suspendedBy: row.suspended_by || null,
                /* The firing floor, in seconds — what THROTTLED is measured
                   against. Not `|| null`: 0 is a real, meaningful value here
                   ("no floor, every write fires it") and must survive, while
                   null means the record predates the column and we know
                   nothing. The panel distinguishes the two. */
                minimumIntervalSeconds:
                    row.minimum_interval_seconds == null
                        ? null
                        : Number(row.minimum_interval_seconds),
            };
            edges.push(edge);
            from.out.push(edge);
            to.in.push(edge);
        });

        /* The edge OUT of a task — the one the trigger feed cannot supply.
        
           A different kind of edge from the ones above, and drawn as one: a
           trigger is something that FIRES, with a time and an outcome, while
           this is a statement of what the task's SQL touches. It has no firing
           of its own and never reports a health colour, because there is no
           firing to report — the task's own last run is on the edge that fires
           IT. Conflating them would put a green line on a fact that was never
           an event.
        
           Names come from the statement's AST, so they are written however the
           author wrote them: `collection.dataset` far more often than fully
           qualified. Everything else in this graph is keyed on the fully
           qualified name, so a short name is completed with the workspace it
           was read under — the workspace is the path segment this feed was
           fetched from, so there is nothing to guess. */
        /* What a task's statement writes, read off the statement itself.
        
           ONLY when the feed's own `writes` is empty, and it is empty more
           often than it looks: the column is stamped at REGISTRATION from the
           statement's AST, so every task created before the column existed
           carries "" for ever — the platform is not saying "this writes
           nothing", it is saying nothing. Re-registering the task fills it in
           properly and this stops being consulted; until somebody does, the
           choice is between a derived answer and drawing one chain as two.
        
           Deliberately narrow. One statement per task, one leading write
           clause per statement, and only the forms the engine's own
           extract_write_targets recognises (Insert, CreateTable, Update,
           Merge, Truncate, Delete). A name it cannot settle is left alone: a
           missing edge is a chain drawn short, which is what happens anyway,
           while a wrong one joins two chains that have nothing to do with
           each other. Requires at least a `collection.dataset`, because a
           bare name cannot be completed into a key that means anything. */
        var WRITE_CLAUSE =
            /\b(?:insert\s+into|merge\s+into|update|delete\s+from|truncate(?:\s+table)?|create\s+(?:or\s+replace\s+)?(?:temporary\s+)?table(?:\s+if\s+not\s+exists)?)\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)/i;

        function derivedWriteTargets(statement) {
            var match = WRITE_CLAUSE.exec(String(statement || ""));
            return match ? [match[1]] : [];
        }

        (taskRows || []).forEach(function (row) {
            if (!row) return;
            var taskName = [row.task_catalog, row.task_collection, row.task_name]
                .filter(Boolean)
                .join(".");
            if (!taskName || taskName.split(".").length < 3) return;
            var taskKey = taskName.toLowerCase();
            // Only tasks already in the graph: a task nothing fires has no
            // chain to extend, and drawing its output would add a floating
            // pair to a page about what fires what.
            var from = nodes.get(taskKey);
            if (!from) return;

            var reported = String(row.writes || "")
                .split(",")
                .map(function (name) {
                    return name.trim();
                })
                .filter(Boolean);
            var derived = reported.length ? false : true;
            (reported.length ? reported : derivedWriteTargets(row.statement))
                .forEach(function (written) {
                    var parts = written.split(".");
                    var full =
                        parts.length >= 3 ? written : workspace + "." + written;
                    var toKey = full.toLowerCase();
                    // A task writing back to a dataset that fires it is a real
                    // loop and is drawn as one rather than dropped — it is
                    // exactly the thing somebody needs to see. The layout's
                    // cycle fallback handles it.
                    var to = node(toKey, full);
                    var edge = {
                        from: from,
                        to: to,
                        name: null,
                        kind: "writes",
                        // Read off the statement rather than reported by the
                        // catalog — see derivedWriteTargets.
                        derived: derived,
                        runsAs: null,
                        createdBy: null,
                        createdAt: null,
                        lastFiredAt: null,
                        lastFiredStatus: null,
                    };
                    edges.push(edge);
                    from.out.push(edge);
                    to.in.push(edge);
                });
        });

        return { nodes: nodes, edges: edges };
    }

    /* Connected components over the UNDIRECTED graph, each rendered as one
       card. A component is the honest unit: two triggers that share a dataset
       are one thing that breaks together, and splitting them into two cards
       because they have different roots hides exactly the coupling somebody
       came to this page to find. */
    function components(graph) {
        var parent = new Map();
        function find(k) {
            while (parent.get(k) !== k) {
                parent.set(k, parent.get(parent.get(k)));
                k = parent.get(k);
            }
            return k;
        }
        function union(a, b) {
            a = find(a);
            b = find(b);
            if (a !== b) parent.set(a, b);
        }
        graph.nodes.forEach(function (n) {
            parent.set(n.key, n.key);
        });
        graph.edges.forEach(function (e) {
            union(e.from.key, e.to.key);
        });

        var groups = new Map();
        graph.nodes.forEach(function (n) {
            var root = find(n.key);
            if (!groups.has(root)) groups.set(root, []);
            groups.get(root).push(n);
        });

        return Array.from(groups.values()).map(function (members) {
            // Roots are the nodes nothing fires INTO: where a chain starts,
            // and where the reader should start reading it. A component with
            // no root is a cycle — which the catalog refuses to create, but
            // which a hand-edited catalog document could still produce, so
            // rendering falls back to every member rather than drawing
            // nothing at all.
            var roots = members.filter(function (n) {
                return n.in.length === 0;
            });
            /* What the card is CALLED. A clock or signal is a root but not a
               name anyone looks for: a nightly retention task that deletes
               from raw_logs.requests belongs on the raw_logs.requests card,
               under that name, not on a card titled "Daily at 03:00". So the
               title reads past the clocks — and past the tasks only clocks
               fire — to the first datasets. A chain that is nothing but a
               clock and its task is titled by the task. */
            var clocked = new Set();
            members.forEach(function (n) {
                if (isEventNode(n)) clocked.add(n.key);
            });
            members.forEach(function (n) {
                if (
                    n.kind === "task" &&
                    n.in.length &&
                    n.in.every(function (e) {
                        return clocked.has(e.from.key);
                    })
                )
                    clocked.add(n.key);
            });
            var named = members.filter(function (n) {
                if (clocked.has(n.key)) return false;
                return n.in.every(function (e) {
                    return clocked.has(e.from.key);
                });
            });
            if (!named.length)
                named = members.filter(function (n) {
                    return clocked.has(n.key) && !isEventNode(n);
                });
            return {
                /* Stable across renders, which is what lets a card stay open
                   through the re-render a node selection causes. The
                   alphabetically first member, not the union-find root: that
                   root is an artefact of the order the edges arrived in. */
                key: members
                    .map(function (n) {
                        return n.key;
                    })
                    .sort()[0],
                members: members,
                roots: roots.length ? roots : members,
                named: named.length ? named : roots.length ? roots : members,
                edgeCount: members.reduce(function (acc, n) {
                    // Triggers only — a task's write is not a step that fires.
                    return (
                        acc +
                        n.out.filter(function (e) {
                            return e.kind !== WRITES_KIND;
                        }).length
                    );
                }, 0),
                lastFiredAt: members.reduce(function (acc, n) {
                    n.out.forEach(function (e) {
                        var t = e.lastFiredAt
                            ? new Date(e.lastFiredAt).getTime()
                            : null;
                        if (t != null && !isNaN(t) && (acc == null || t > acc))
                            acc = t;
                    });
                    return acc;
                }, null),
                /* Counted apart, because they are different calls to action:
                   a failed step needs somebody to fix something, a suspended
                   one needs somebody to decide whether to resume it. Merging
                   them into "didn't fire" hid that distinction. */
                failed: members.reduce(function (acc, n) {
                    n.out.forEach(function (e) {
                        if (edgeState(e) === "failed") acc.push(e);
                    });
                    return acc;
                }, []),
                suspended: members.reduce(function (acc, n) {
                    n.out.forEach(function (e) {
                        if (edgeState(e) === "suspended") acc.push(e);
                    });
                    return acc;
                }, []),
            };
        });
    }

    // ── layout ──────────────────────────────────────────────────────────

    /* A layered (Sugiyama-style) layout, done here rather than pulled in:
       longest-path layering, barycentre ordering to pull the wires straight,
       then place. A workspace's whole trigger graph is tens of nodes, not
       thousands, and a layout library is a lot of bytes for what fits in a
       screenful of arithmetic — this page vendors nothing else, and the
       rest of Studio ships no graph dependency to share.

       This replaced an indented list. The list was right on manage-dataset's
       one-hop block and wrong here for one reason: at workspace scope, chains
       CONVERGE — two sources refreshing one view is the common shape — and an
       indented list has to draw that view twice and annotate the second copy
       as a repeat. A join is precisely what a reader comes to this page to
       see, so the drawing that can show it wins. */
    var NODE_W = 190;
    var NODE_H = 48;
    // Just enough to read the wire's direction. This was more than twice as
    // wide when the wires carried captions; the diagram now answers only
    // "what feeds what", so the gap is sized for the arrow, not for text.
    var H_GAP = 66;
    var V_GAP = 18;
    var PAD = 22;
    /* A stub is a short wire out of a node into something that counts the
       steps this card cannot draw — see stubsFor.

       There used to be two more kinds here, hanging vertically off a node's
       own top and bottom edge (what was WIRED to write it, and what had READ
       it) — both gone along with the cross-workspace routes they read (see
       stubsFor). Only DOWNSTREAM steps recorded in another workspace (`out`)
       remain, and they were never vertical: there is no real node in THIS
       component contending for the space to their right, so drawing one
       there cannot reproduce the corridor bug the vertical ones existed to
       dodge — it only ever adds space of its own. It is drawn full-size, in
       the node's own row, because a count worth following (it can be clicked
       through to the workspace that holds it) reads better as a peer of the
       chain than as a caption under one. See layoutComponent's `colExtra`
       and outStubBox. */
    // Gap between a node's right edge and its out-stub box, sized like a
    // node's own name so the two never read as a wired hop of the chain.
    var STUB_OUT_GAP = 32;

    /* The diagram's own view of a component: DATA ONLY.

       A task is work, not data. Drawn as a node it took a column of its own
       and split every pipeline that ran through one into "table, thing,
       table" — three boxes for one hop, where the question the diagram
       answers is which datasets feed which. So a task is contracted out of
       the picture: each trigger that fires it is joined straight to whatever
       its statement writes, and the flow reads table → table across it.

       The spliced wire carries the TRIGGER's health, not the write's. That is
       the half of the hop that is an event — the write is a structural fact
       about the SQL and has no outcome of its own — so the wire says whether
       the step fired, exactly as every other wire does.

       Nothing is hidden by this: the step table still names the task in its
       Execute column, and that name opens the task's panel. `via` records
       which task a wire passes through, so selecting one still lights up the
       wires it sits on the middle of.

       Shadow nodes rather than the real ones, because `in`/`out` here are the
       DISPLAY edges the layout must lay out. The real adjacency is kept
       alongside as `realIn`/`realOut`, which is what "is this node next to the
       selection" has to be answered from — that question is about the graph,
       not about the drawing. */
    function displayView(comp) {
        var shadows = new Map();
        function shadow(node) {
            var existing = shadows.get(node.key);
            if (existing) return existing;
            var created = {
                key: node.key,
                name: node.name,
                kind: node.kind,
                visible: node.visible,
                // A clock's own facts, which nodeLabel reads for its subtitle.
                schedule: node.schedule,
                timeZone: node.timeZone,
                in: [],
                out: [],
                realIn: node.in,
                realOut: node.out,
            };
            shadows.set(node.key, created);
            return created;
        }
        function join(fromNode, toNode, trigger, via) {
            var from = shadow(fromNode);
            var to = shadow(toNode);
            var edge = {
                from: from,
                to: to,
                kind: trigger.kind,
                lastFiredAt: trigger.lastFiredAt,
                lastFiredStatus: trigger.lastFiredStatus,
                suspendedAt: trigger.suspendedAt,
                suspendedBy: trigger.suspendedBy,
                via: via || null,
                /* The trigger row this wire stands for, so the wire can be
                   found again from the step table: an open row lights up
                   its wire, and a spliced wire is still one trigger's. */
                trigger: trigger,
            };
            from.out.push(edge);
            to.in.push(edge);
            return edge;
        }

        var edges = [];
        comp.members.forEach(function (node) {
            if (node.kind === "task") return;
            shadow(node);
            node.out.forEach(function (edge) {
                if (edge.to.kind !== "task") {
                    edges.push(join(node, edge.to, edge, null));
                    return;
                }
                /* Through the task to what it writes. A task whose writes we
                   don't know contributes nothing here — the chain stops, which
                   is what it does anyway, and the step table still says a task
                   runs. */
                var spliced = 0;
                edge.to.out.forEach(function (write) {
                    if (write.to.kind === "task") return;
                    edges.push(join(node, write.to, edge, edge.to));
                    spliced++;
                });
                /* Except under a clock or signal. A dataset whose chain stops
                   at an unknown task is still a box worth drawing; a clock
                   with nothing after it is a box that says nothing at all. So
                   there the task itself is drawn, and the wire ends on it. */
                if (!spliced && isEventNode(node))
                    edges.push(join(node, edge.to, edge, null));
            });
        });

        return { members: Array.from(shadows.values()), edges: edges };
    }

    /* ── steps this dataset fires, recorded in another workspace ──────────

       A trigger is stored against the dataset that FIRES it, so a chain that
       crosses a workspace boundary is only half-recorded in either half: a
       node drawn here that actually lives in another workspace has its own
       triggers recorded THERE, not in this card's feed.

       This used to also carry an INCOMING half (every trigger or task,
       ANYWHERE, wired to write the node, via $inbound-edges) and a READ BY
       half (every commit, anywhere, whose receipt names the node, via
       $consumers). Both are gone, along with the routes themselves: both
       required asking, under THIS card's own workspace grant, about
       triggers, tasks or commits living in some OTHER workspace entirely,
       which tells a reader with read on one dataset that a foreign
       workspace exists and how much of it targets or reads this dataset —
       not something the workspace-scoped ACL model hands out anywhere else.
       A dataset with a producer or a reader nobody here can see now simply
       draws as a root or a leaf, same as one with none; that is the honest
       answer for a card scoped to one workspace's own grant. See the file
       header and WORKFLOWS-DESIGN.md for the full history.

       ONE read remains, PER FOREIGN NODE, not a fan-out (see loadProvenance
       for when it is asked): that workspace's triggers filtered to it — the
       steps its own workspace fires off it, which this card's feed cannot
       hold. The plan. Not task-contracted: a trigger that runs a task
       counts as a step to the task, and the other workspace's card is where
       that hop is followed. Scoped to a single NAMED foreign workspace the
       diagram already knows about (a node native to it is drawn here) — not
       a search across every workspace, so it tells the reader nothing they
       could not already see on the card.

       The far dataset is not drawn — it belongs to its own chain, has its own
       card, and pulling it in here would merge two workspaces' cards into
       one. The stub says the step is there and where to go for it. */
    function stubsFor(view) {
        var stubs = new Map();
        view.members.forEach(function (node) {
            var held = state.provenance.get(node.key);
            if (!held || !Array.isArray(held.firedFrom) || !held.firedFrom.length) return;
            var far = node.name.split(".")[0].toLowerCase();
            var outgoing = held.firedFrom.map(function (edge) {
                return {
                    workspace: far,
                    visible: true,
                    edge: edge,
                    reads: null,
                    title:
                        node.name +
                        " " +
                        edgeCaption(edge) +
                        " " +
                        (edge.target || "an unnamed target") +
                        " · " +
                        far,
                };
            });
            stubs.set(node.key, { out: outgoing });
        });
        return stubs;
    }

    /* The leaf of a fully-qualified name, for a chip too narrow to hold the
       whole thing. The whole thing is on the title. */
    function leafOf(fqName) {
        var parts = String(fqName).split(".");
        return parts.length > 2 ? parts.slice(2).join(".") : fqName;
    }

    /* One colour for a bundle of steps, and it is the worst of them: a stub
       standing for four healthy refreshes and one failure must not read
       green. Same vocabulary as a wire, because it IS the end of one. */
    function stubHealth(entries) {
        var rank = { failed: 5, suspended: 4, unknown: 3, ok: 2, writes: 1, idle: 0 };
        var worst = "idle";
        entries.forEach(function (item) {
            var health = edgeState(item.edge);
            if ((rank[health] || 0) > (rank[worst] || 0)) worst = health;
        });
        return worst;
    }

    /* "1 step" / "in opteryx" — a count and where it is recorded, on two
       lines so the chip stays narrower than a node. Several workspaces are
       counted rather than listed; the title has the full detail.

       The second line prefers WHAT IS READ over WHERE, when it can say it:
       for a task in another workspace writing this node, "from raw_runs" is
       the far end of the hop — the thing the stub exists to point at — where
       "in benchmarks" only says which card to open. The workspace stays on
       the title and on the click. A step whose source the caller may not be
       told counts, and says so if that is all there is. */
    function stubLabel(entries) {
        var seen = [];
        var hidden = 0;
        var reads = [];
        var hiddenReads = 0;
        var allReads = entries.length > 0;
        entries.forEach(function (item) {
            if (!item.visible) hidden += 1;
            else if (item.workspace && seen.indexOf(item.workspace) === -1)
                seen.push(item.workspace);
            if (!item.reads) {
                allReads = false;
                return;
            }
            item.reads.forEach(function (read) {
                if (!read.name) hiddenReads += 1;
                else if (reads.indexOf(read.name) === -1) reads.push(read.name);
            });
        });
        var where;
        if (allReads && (reads.length || hiddenReads)) {
            where =
                reads.length === 1 && !hiddenReads
                    ? "from " + leafOf(reads[0])
                    : reads.length === 0 && hiddenReads === 1
                      ? "from a dataset you can't see"
                      : "from " + (reads.length + hiddenReads) + " datasets";
        } else if (seen.length === 1) {
            where = "in " + seen[0];
        } else if (seen.length > 1) {
            where = "in " + seen.length + " workspaces";
        } else {
            where = "you can't see";
        }
        return {
            count:
                entries.length + (entries.length === 1 ? " step" : " steps"),
            where: where,
            workspaces: seen,
            hidden: hidden,
        };
    }

    function layoutComponent(comp, stubs) {
        var members = comp.members;

        // Kahn's algorithm. The catalog refuses to create a cycle in the
        // refresh graph, but a hand-edited catalog document could still
        // produce one and longest-path layering over a cycle does not
        // terminate — so whatever the sort can't reach is appended and laid
        // out leniently rather than hanging the page.
        var indegree = new Map();
        members.forEach(function (n) {
            indegree.set(n.key, n.in.length);
        });
        var queue = members
            .filter(function (n) {
                return n.in.length === 0;
            })
            .sort(function (a, b) {
                return a.name.localeCompare(b.name);
            });
        var topo = [];
        var reached = new Set();
        while (queue.length) {
            var current = queue.shift();
            topo.push(current);
            reached.add(current.key);
            current.out.forEach(function (e) {
                var left = indegree.get(e.to.key) - 1;
                indegree.set(e.to.key, left);
                if (left === 0) queue.push(e.to);
            });
        }
        members.forEach(function (n) {
            if (!reached.has(n.key)) topo.push(n);
        });

        /* Layer = LONGEST path from a root, so every edge points at a strictly
           later column. Shortest-path layering would let a diamond's long arm
           land in the same column as the join it feeds, and the wire would
           run backwards. */
        var layerOf = new Map();
        topo.forEach(function (n) {
            var depth = 0;
            n.in.forEach(function (e) {
                var up = layerOf.get(e.from.key);
                if (up != null && up + 1 > depth) depth = up + 1;
            });
            layerOf.set(n.key, depth);
        });

        var layers = [];
        topo.forEach(function (n) {
            var index = layerOf.get(n.key);
            if (!layers[index]) layers[index] = [];
            layers[index].push(n);
        });
        for (var i = 0; i < layers.length; i++) if (!layers[i]) layers[i] = [];

        /* Barycentre sweeps: put each node opposite the average position of
           what it connects to, alternating direction. Four passes is well past
           where these stop moving at this size. Name is the tie-break, so the
           same graph always lays out the same way — a diagram that reshuffles
           between two loads of identical data reads as data that changed. */
        var rank = new Map();
        var score = new Map();
        function reindex() {
            layers.forEach(function (row) {
                row.forEach(function (n, index) {
                    rank.set(n.key, index);
                });
            });
        }
        function sweep(row, side) {
            row.forEach(function (n) {
                var edges = side === "in" ? n.in : n.out;
                var total = 0;
                var count = 0;
                edges.forEach(function (e) {
                    var otherKey = side === "in" ? e.from.key : e.to.key;
                    if (rank.has(otherKey)) {
                        total += rank.get(otherKey);
                        count += 1;
                    }
                });
                score.set(n.key, count ? total / count : rank.get(n.key));
            });
            row.sort(function (a, b) {
                var da = score.get(a.key);
                var db = score.get(b.key);
                if (da !== db) return da - db;
                return a.name.localeCompare(b.name);
            });
        }
        reindex();
        for (var pass = 0; pass < 4; pass++) {
            for (var down = 1; down < layers.length; down++)
                sweep(layers[down], "in");
            reindex();
            for (var up = layers.length - 2; up >= 0; up--)
                sweep(layers[up], "out");
            reindex();
        }

        var positions = new Map();
        /* Nothing hangs above or below a node any more — the incoming and
           read-receipt stubs both hung there and both are gone (see
           stubsFor); `out` sits beside the node instead (see STUB_OUT_GAP
           above) and reserves column width, not row height. So a column is
           just its nodes stacked V_GAP apart, exactly as it would be with no
           provenance to show at all. */
        function stackColumn(row) {
            var offsets = [];
            var y = 0;
            row.forEach(function (n, index) {
                if (index > 0) y += V_GAP;
                offsets.push(y);
                y += NODE_H;
            });
            return { offsets: offsets, span: y };
        }
        var columns = layers.map(stackColumn);
        // The tallest column decides the canvas.
        var tallestSpan = columns.reduce(function (acc, c) {
            return Math.max(acc, c.span);
        }, 0);
        var padY = PAD;

        /* Columns are spaced evenly EXCEPT where a column holds an out-stub:
           that column alone gets extra width after it, for the stub box —
           never shared with the real inter-column gap, so a wired hop's
           length still never depends on what any node feeds outside this
           card. */
        var colExtra = layers.map(function (row) {
            return row.some(function (n) {
                var stub = stubs && stubs.get(n.key);
                return !!(stub && stub.out.length);
            })
                ? STUB_OUT_GAP + NODE_W
                : 0;
        });
        var colX = [];
        var cursor = PAD;
        layers.forEach(function (row, column) {
            colX[column] = cursor;
            cursor +=
                NODE_W +
                colExtra[column] +
                (column < layers.length - 1 ? H_GAP : 0);
        });

        layers.forEach(function (row, column) {
            var x = colX[column];
            var stack = columns[column];
            // Each column is centred against the tallest, so a one-node column
            // sits opposite the middle of a four-node column rather than
            // hugging the top edge and dragging every wire upward.
            var top = padY + (tallestSpan - stack.span) / 2;
            row.forEach(function (n, index) {
                var y = top + stack.offsets[index];
                var pos = { node: n, x: x, y: y };
                var stub = stubs && stubs.get(n.key);
                if (stub && stub.out.length) {
                    pos.outAt = { x: x + NODE_W + STUB_OUT_GAP, y: y };
                }
                positions.set(n.key, pos);
            });
        });

        return {
            positions: positions,
            width: cursor + PAD,
            height: padY * 2 + tallestSpan,
        };
    }

    // ── rendering ───────────────────────────────────────────────────────

    /* Every name here is fully qualified, which inside a card about ONE
       workspace makes every node start with the same twelve characters — and
       at node width that pushed the only distinguishing part of the name into
       an ellipsis. So the box carries the leaf name, and says where it lives
       only when that isn't "right here".

       "Right here" is the selected workspace's same-named default collection
       (`opteryx.opteryx.*`), which is where most datasets sit. A different
       collection keeps its collection; another workspace keeps both — there
       the qualifier is the whole point, and dropping it would turn a
       cross-workspace edge into an invisible one. The full name is on the
       element's title either way. */
    /* The clock or signal at the head of a chain no commit fires — see
       buildGraph's eventNode. Not an object: it has no workspace, no page of
       its own, and nothing writes to it. */
    function isEventNode(node) {
        return !!node && (node.kind === "schedule" || node.kind === "signal");
    }

    /* The `source` half of a step's identity for the run history (see
       RunHistory.runsForStep). A schedule or signal fire has no source
       dataset, so its runs are matched on the trigger name alone — passing
       the clock's description would match nothing. */
    function stepSource(edge) {
        if (!edge.from || isEventNode(edge.from)) return null;
        return edge.from.name;
    }

    function nodeLabel(node) {
        if (isEventNode(node))
            // UTC when unset: the catalog's own default (schedules.py
            // DEFAULT_TIME_ZONE), which it normally writes onto the record.
            return {
                leaf: node.name,
                where: node.kind === "schedule" ? node.timeZone || "UTC" : null,
                foreign: false,
            };
        var parts = node.name.split(".");
        if (parts.length < 3)
            return { leaf: node.name, where: null, foreign: false };
        var workspace = parts[0].toLowerCase();
        var collection = parts[1].toLowerCase();
        var where = null;
        var foreign = workspace !== state.workspace;
        if (foreign) {
            where = parts[0] + "." + parts[1];
        } else if (collection !== state.workspace) {
            where = parts[1];
        }
        return {
            leaf: parts.slice(2).join("."),
            where: where,
            foreign: foreign,
        };
    }

    /* The card heading and the detail strip want one line, not two, so they
       take the same trim without the split. */
    function shortName(fqName) {
        var parts = fqName.split(".");
        if (parts.length > 2 && parts[0].toLowerCase() === state.workspace) {
            return parts.slice(1).join(".");
        }
        return fqName;
    }

    /* Four states, and the wire is drawn in the matching colour.

       "ok" is the one to be careful with. It means THE TRIGGER FIRED — not
       that the refresh or task it started then succeeded, which is recorded on
       the target and is a different field with a different vocabulary (see
       WORKFLOWS-DESIGN.md §2.4). A coloured line is a stronger claim than the
       chip it replaced, so the legend says exactly what it means rather than
       leaving "not red = fine" to be assumed.

       There is no success token to test for: a working fire writes `enqueued`
       or `deduplicated`, and the vocabulary is open. So the known non-ok
       statuses are named and everything else that has a firing time is ok —
       blacklist, never a guessed-at whitelist. */
    function edgeState(edge) {
        // A write edge is not a firing and has no outcome — see buildGraph.
        if (edge.kind === WRITES_KIND) return "writes";
        var status = edge.lastFiredStatus
            ? String(edge.lastFiredStatus).toLowerCase()
            : null;
        // The stored flag first: it is true whether or not anything has tried
        // to fire since, which is the whole point of recording it.
        if (edge.suspendedAt) return "suspended";
        if (status === SUSPENDED_STATUS) return "suspended";
        if (status && FIRE_FAILED_STATUSES.indexOf(status) !== -1)
            return "failed";
        // Never fired is not a fault and must not be drawn as one: the trigger
        // is wired up correctly and nothing has been written to its source
        // since it was created.
        if (!edge.lastFiredAt) return "idle";
        /* The fire worked but the job it started failed, as the target's
           run history (loaded for every step when the page is drawn)
           records. The target was not refreshed, so to everything that
           reads a step's state - the row, the chips, the wire, the stale
           boxes - this is a failure. */
        var outcome = latestJobOutcome(edge);
        if (outcome === "failed") return "failed";
        /* The fire worked but whether its job did is not known yet — the
           run history is still in flight, or could not be read. Drawn grey
           rather than green: a dot that turns red a second after the page
           loads has told the reader something false in the meantime. */
        if (outcome === "unknown") return "unknown";
        return "ok";
    }

    /** Whether a failed step failed at the FIRE (a status the fire path
        wrote) rather than in the job the fire started. */
    function fireFailed(edge) {
        var status = String(edge.lastFiredStatus || "").toLowerCase();
        return FIRE_FAILED_STATUSES.indexOf(status) !== -1;
    }

    /** Whether the status word carries something the date does not — which is
        true of exactly the two states somebody has to do something about. */
    function isProblem(edge) {
        var health = edgeState(edge);
        return health === "failed" || health === "suspended";
    }

    /** Whether the last reach was throttled: healthy, but nothing fired, so
        the date alone would overstate what happened. Only meaningful on an
        "ok" edge — a suspended or failed one has its own word. */
    function isThrottled(edge) {
        return (
            edgeState(edge) === "ok" &&
            !!edge.lastFiredStatus &&
            String(edge.lastFiredStatus).toLowerCase() === THROTTLED_STATUS
        );
    }

    function nodeBox(node, at, stale, active) {
        var selected = state.selected === node.key;
        var isStale = !!(stale && stale.has(node.key));
        /* Either end of the open row's wire — ringed in that wire's colour,
           so the highlighted hop reads as box, wire, box and not as a line
           floating between two unmarked nodes. */
        var isEnd = !!(active && active.keys.has(node.key));
        /* A neighbour of the selection stays at full strength; everything
           else fades. Fading rather than hiding — the shape of the whole chain
           is still the context you are reading the selection against. */
        /* Adjacency from the REAL graph, not the drawing: "is this next to
           the selection" is a question about the trigger graph, and a task
           contracted out of the picture is still between the two datasets
           either side of it. */
        var adjacency = (node.realIn || node.in).concat(node.realOut || node.out);
        var related =
            selected ||
            (state.selected &&
                adjacency.some(function (e) {
                    return (
                        e.from.key === state.selected ||
                        e.to.key === state.selected
                    );
                }));
        /* Read before the box is built: whether this node is in the workspace
           being managed decides how the box is drawn, not just what its
           subtitle says. */
        var parsed = nodeLabel(node);
        var box = make(
            "button",
            "wf-gnode wf-gnode--" +
                node.kind +
                (parsed.foreign ? " wf-gnode--foreign" : "") +
                (node.visible ? "" : " wf-gnode--hidden") +
                (selected ? " is-selected" : "") +
                (isStale ? " wf-gnode--stale" : "") +
                (isEnd ? " is-endpoint is-endpoint--" + active.health : "") +
                (state.selected && !related ? " is-faded" : ""),
        );
        box.type = "button";
        box.style.left = at.x + "px";
        box.style.top = at.y + "px";
        box.style.width = NODE_W + "px";
        box.style.height = NODE_H + "px";
        /* Pressed, not expanded: a node no longer opens anything. It
           filters the step table to its own steps and fades the rest of the
           diagram — a selection, which is what a toggle button is for. */
        box.setAttribute("aria-pressed", String(selected));
        // Marks the node a cross-workspace stub landed on, for render() to
        // scroll to once the card it is in has been built.
        if (selected && state.scrollToSelected) box.dataset.wfLanded = "1";
        box.title =
            (isStale
                ? node.name + " — not refreshed since a step upstream of it failed"
                : node.name) +
            (parsed.foreign
                ? " — in the " + node.name.split(".")[0] + " workspace, not " + state.workspace
                : "");

        /* EVERY node selects, including one the caller can't read — its
           relationships come from trigger rows already on this page and in the
           table below, so the panel discloses nothing new; it just saves
           reading them out of the table by eye.

           This replaced a mix of links and buttons: non-task nodes used to be
           anchors straight to manage-dataset. One interaction model is worth
           more than the direct link, and the panel carries that link anyway —
           inspect here, navigate deliberately. */
        box.addEventListener("click", function () {
            selectNode(node.key);
        });

        var glyph = make("span", "wf-gnode-icon");
        glyph.appendChild(objectIcon(node.kind, 16));
        box.appendChild(glyph);

        var stack = make("span", "wf-gnode-text");
        stack.appendChild(make("span", "wf-gnode-name", parsed.leaf));
        stack.appendChild(
            make(
                "span",
                "wf-gnode-kind",
                (KIND_LABEL[node.kind] || node.kind) +
                    (parsed.where ? " · " + parsed.where : ""),
            ),
        );
        box.appendChild(stack);
        return box;
    }

    /* The out-stub, drawn full-size in the node's own row (see STUB_OUT_GAP
       and layoutComponent's colExtra). It is still not a node — no workspace
       named on the box (it can be several), a grey solid border and a light
       hatch instead of a kind-coloured one, and the external-link glyph
       instead of an object icon — so "4 external" reads as a count leaving
       the card, not as a seventh dataset in it. Clickable when every step
       lives in one workspace, same as the old chip: it switches there and
       selects THIS SAME dataset, which is drawn as a foreign node with the
       missing half of the chain attached to it. */
    function outStubBox(nodeKey, sides, at) {
        var entries = sides.out;
        var label = stubLabel(entries);
        var health = stubHealth(entries);
        var single = label.workspaces.length === 1;
        var box = make(
            single ? "button" : "span",
            "wf-gnode wf-gnode--external wf-stub--" +
                health +
                (state.selected && state.selected !== nodeKey
                    ? " is-faded"
                    : ""),
        );
        if (single) box.type = "button";
        box.style.left = at.x + "px";
        box.style.top = at.y + "px";
        box.style.width = NODE_W + "px";
        box.style.height = NODE_H + "px";
        box.title =
            "Steps this dataset fires, recorded in its own workspace:\n" +
            entries
                .map(function (item) {
                    return item.title;
                })
                .join("\n") +
            (single ? "\n\nOpen the " + label.workspaces[0] + " workspace" : "");

        var glyph = make("span", "wf-gnode-icon");
        glyph.innerHTML = icon("externalLink", 16);
        box.appendChild(glyph);

        var stack = make("span", "wf-gnode-text");
        stack.appendChild(
            make("span", "wf-gnode-name", entries.length + " external"),
        );
        box.appendChild(stack);

        if (single) {
            box.addEventListener("click", function () {
                state.pendingSelect = nodeKey;
                selectWorkspace(label.workspaces[0]);
            });
        }
        return box;
    }


    /* What the trigger does, short enough to sit on a wire. The long form
       ("on write → refresh") belongs to a list; here the wire itself already
       says "and then". */
    /* The statement keyword a fire of this trigger issues. A write edge is
       not a fire and has no statement; an unknown kind is shown as itself,
       for the reason edgeCaption gives. */
    function stepKeyword(edge) {
        var kind = edge.kind.toLowerCase();
        if (kind === WRITES_KIND) return "writes";
        if (kind === MV_REFRESH_KIND) return "REFRESH";
        if (kind === TASK_KIND) return "EXECUTE";
        return edge.kind || "unknown action";
    }

    function edgeCaption(edge) {
        var kind = edge.kind.toLowerCase();
        if (kind === WRITES_KIND) return "writes";
        if (kind === MV_REFRESH_KIND) return "refreshes";
        if (kind === TASK_KIND) return "runs";
        // An unrecognised kind is shown as itself. The vocabulary is open and
        // the catalog adds to it; inventing a friendly phrase for a kind we
        // have never seen is how a page starts lying.
        return edge.kind || "unknown action";
    }

    /* The detail the diagram deliberately doesn't carry.
    
       The graph answers exactly one question — what feeds what — and every
       fact beyond that used to hang off the wires as a caption. That cost the
       thing the diagram is for: captions set the row pitch, collided wherever
       several edges crossed one gap, and truncated the one word (the failure
       status) anyone reads when it is amber. Connectivity above, facts below,
       and neither is compromised for the other.
    
       One row per TRIGGER, not per target: two sources refreshing one view is
       two rows, because they are two triggers that fire at different times,
       fail independently, and are dropped separately. Collapsing them would
       hide the same convergence the diagram exists to show. */
    function stepTable(comp) {
        var wrap = make("div", "wf-steps");
        /* The open panel is a row of THIS table, so without help it is as wide
           as the widest step row - and a table wider than the card sends the
           panel's prose off the right-hand edge, where it can only be read by
           dragging the card sideways. The panel is pinned to the scroller's
           visible width instead (`position: sticky` in the stylesheet, this
           custom property for the width), so the step rows still scroll and
           the guidance never does. Read from the wrapper rather than assumed:
           the modal is resizable and the workspace nav collapses. */
        if (typeof ResizeObserver === "function") {
            new ResizeObserver(function () {
                wrap.style.setProperty(
                    "--wf-steps-view",
                    wrap.clientWidth + "px",
                );
            }).observe(wrap);
        }
        var table = document.createElement("table");

        var head = document.createElement("thead");
        var headRow = document.createElement("tr");
        // The last header is empty on purpose: it sits over the disclosure
        // caret, which is not a column.
        /* "On update to" is only true of a commit trigger. A card with a
           schedule or signal step in it has rows whose first cell is a clock,
           so the heading says only what every row has in common. */
        var hasEventStep = comp.members.some(function (n) {
            return isEventNode(n) && n.out.length;
        });
        [hasEventStep ? "When" : "On update to", "", "Fires", "Last fired", "Runs as", ""].forEach(
            function (label, index) {
                var th = make(
                    "th",
                    index === 1
                        ? "wf-steps-arrow"
                        : index === 5
                          ? "wf-steps-caret"
                          : null,
                    label,
                );
                headRow.appendChild(th);
            },
        );
        head.appendChild(headRow);
        table.appendChild(head);

        var body = document.createElement("tbody");
        var edges = [];
        comp.members.forEach(function (node) {
            node.out.forEach(function (edge) {
                /* Triggers only. This table's first column is the dataset
                   whose update fires a step, which is a question about a
                   trigger; a task's
                   write has no firing, no time and no identity, so it would be
                   three dashes and a wrong heading. It is connectivity, and
                   connectivity is what the diagram above is for — the task's
                   own panel names it in words. */
                if (edge.kind !== WRITES_KIND) edges.push(edge);
            });
        });

        /* SELECTING A NODE FILTERS THIS TABLE to the steps into and out of it.
           A card is a whole chain and its table is the chain's full record;
           once you have picked one dataset out of the diagram, the other
           fifteen rows are the thing you now have to read past. The diagram
           fades to the same neighbourhood, so picture and table agree.

           Splice-aware, exactly as the diagram is: a step that runs a task
           counts as a step into whatever that task writes. Otherwise selecting
           `ops_archive` — which is fed by a task — would filter to nothing,
           having hidden the one row that explains how it gets written.

           The unfiltered table stays the fallback: if nothing matches, every
           row is shown rather than an empty table, because an empty table
           reads as "this chain has no steps". */
        var focus = null;
        if (state.selected) {
            var picked = comp.members.filter(function (n) {
                return n.key === state.selected;
            })[0];
            if (picked) {
                var matching = edges.filter(function (edge) {
                    if (
                        edge.from.key === picked.key ||
                        edge.to.key === picked.key
                    )
                        return true;
                    // Through a task, to what the task writes.
                    return (
                        edge.to.kind === "task" &&
                        edge.to.out.some(function (write) {
                            return write.to.key === picked.key;
                        })
                    );
                });
                if (matching.length && matching.length < edges.length) {
                    focus = picked;
                    edges = matching;
                }
            }
        }

        if (focus) {
            var note = make("div", "wf-steps-filter");
            note.appendChild(
                document.createTextNode(
                    edges.length === 1
                        ? "The one step into or out of "
                        : "The " + edges.length + " steps into and out of ",
                ),
            );
            note.appendChild(
                make("span", "wf-step-name", shortName(focus.name)),
            );
            var all = make("button", "wf-steps-showall", "Show the whole chain");
            all.type = "button";
            all.addEventListener("click", function () {
                selectNode(null);
            });
            note.appendChild(all);
            wrap.appendChild(note);
        }

        edges
            .sort(function (a, b) {
                if (a.from.name !== b.from.name)
                    return a.from.name.localeCompare(b.from.name);
                return a.to.name.localeCompare(b.to.name);
            })
            .forEach(function (edge) {
                var health = edgeState(edge);
                var problem = isProblem(edge);
                var throttled = isThrottled(edge);
                var row = make("tr", problem ? "wf-step--" + health : null);
                /* THE ROW IS THE CONTROL. It opens the trigger's own panel
                   directly under it — the trigger is what a row IS, one row
                   per trigger, so the row is the thing to click. A whole-row
                   target rather than a button in one cell, for the same
                   reason the card header is: it is the common thing to want
                   and should not need aiming for. */
                var key = stepKey(edge);
                var isOpen = state.openStep === key;
                row.classList.add("wf-step-row");
                if (isOpen) row.classList.add("is-open");
                row.tabIndex = 0;
                row.setAttribute("role", "button");
                row.setAttribute("aria-expanded", String(isOpen));
                row.addEventListener("click", function () {
                    toggleStep(edge);
                });
                row.addEventListener("keydown", function (ev) {
                    if (ev.key === "Enter" || ev.key === " ") {
                        ev.preventDefault();
                        toggleStep(edge);
                    }
                });

                if (isEventNode(edge.from)) {
                    var whenCell = make("td", "wf-step-event");
                    whenCell.appendChild(objectIcon(edge.from.kind, 13));
                    whenCell.appendChild(document.createTextNode(edge.from.name));
                    if (edge.from.schedule)
                        whenCell.title =
                            edge.from.schedule +
                            (edge.from.timeZone ? " (" + edge.from.timeZone + ")" : "");
                    row.appendChild(whenCell);
                } else {
                    row.appendChild(make("td", "wf-step-name", shortName(edge.from.name)));
                }

                var arrow = make("td", "wf-steps-arrow");
                arrow.innerHTML = icon("arrow", 13);
                row.appendChild(arrow);

                /* The statement the fire issues, spelled as the statement:
                   the keyword on one line and the object under it, so the
                   column reads `REFRESH <view>` / `EXECUTE <task>` - the same
                   words the Run now control shows and the audit trail
                   records - rather than a prose verb. */
                var what = make("td", "wf-step-what");
                what.appendChild(
                    make("span", "wf-step-verb", stepKeyword(edge)),
                );
                /* Plain text, task or not. The row itself opens the panel,
                   and for a task that panel carries the statement it runs —
                   so the name no longer needs to be a second control. */
                what.appendChild(
                    make("span", "wf-step-name", shortName(edge.to.name)),
                );
                row.appendChild(what);

                var when = fmtAgo(edge.lastFiredAt);
                var whenExact = fmtStamp(edge.lastFiredAt);
                var fired = make("td");
                // The same mark the wire is drawn in, so the colours in the
                // diagram have a text companion in the table — and so the
                // four states are distinguishable without relying on hue.
                // Throttled is the one exception: the wire stays "ok" (see
                // THROTTLED_STATUS above — the edge IS healthy), but the dot
                // sitting right beside "throttled, not fired" read as a fire
                // that happened when it was teal. Orange here — the same
                // --rh-throttled hue the run-history chart already fills its
                // throttled bars with, so one state is one colour across the
                // page.
                fired.appendChild(healthDot(throttled ? "throttled" : health));
                if (!when) {
                    /* Not a gap in the data: the trigger is wired up and
                       nothing has been written to its source since. A trigger
                       suspended before it ever fired says both — "Never" alone
                       would hide the pause, and the pause is the reason it
                       will go on saying Never. */
                    fired.appendChild(make("span", "wf-step-quiet", "Never"));
                    if (health === "suspended") {
                        fired.appendChild(document.createElement("br"));
                        fired.appendChild(
                            make("span", "wf-step-status", "suspended"),
                        );
                    }
                } else {
                    fired.appendChild(document.createTextNode(when));
                    /* Throttled is the one healthy state whose date is not
                       a firing: the commit reached the trigger and was
                       deliberately not fired. Said quietly — it is not a
                       problem — but said, or "2 minutes ago" reads as a fire
                       that did not happen. */
                    if (throttled) {
                        fired.appendChild(document.createElement("br"));
                        fired.appendChild(
                            make("span", "wf-step-quiet", "throttled, not fired"),
                        );
                    }
                    /* The status word is printed only when it carries
                       something the date does not — suspended, or one of the
                       two failures. A successful fire writes `enqueued` or
                       `deduplicated`, which say nothing a date doesn't, and
                       printing them would train the eye to skip the column
                       that matters. */
                    if (problem) {
                        fired.appendChild(document.createElement("br"));
                        /* The word must describe the STATE, not echo
                           last_fired_status. A trigger suspended AFTER a clean
                           fire still carries `deduplicated` there, so echoing
                           the field printed "deduplicated" in the failure slot
                           of a row the page had correctly worked out was
                           paused. For a real failure the raw status IS the
                           information — which of the two it was. */
                        fired.appendChild(
                            make(
                                "span",
                                "wf-step-status",
                                health === "suspended"
                                    ? "suspended"
                                    : fireFailed(edge)
                                      ? edge.lastFiredStatus
                                      : "run failed",
                            ),
                        );
                    }
                }
                /* The distinction the field itself makes: this is whether the
                   TRIGGER fired, not whether the work it started succeeded —
                   that is recorded on the target. */
                fired.title = throttled
                    ? "Reached " +
                      whenExact +
                      " but not fired: the commit landed inside this " +
                      "trigger's minimum interval, and the first commit in " +
                      "that interval had already fired it. Change the floor " +
                      "with ALTER TRIGGER … SET MINIMUM INTERVAL TO."
                    : health === "suspended"
                        ? "Suspended" +
                          (edge.suspendedBy ? " by " + edge.suspendedBy : "") +
                          (edge.suspendedAt
                              ? " on " + fmtDate(edge.suspendedAt)
                              : "") +
                          ". It will not fire until it is resumed" +
                          (whenExact
                              ? "; it last fired " + whenExact + "."
                              : ".")
                        : whenExact
                          ? "Last fired " +
                            whenExact +
                            ". Whether the work it started then succeeded is recorded on the target, not here."
                          : "This trigger has never fired — nothing has been written to the source since it was created.";
                row.appendChild(fired);

                var who = make("td", "wf-step-who");
                if (edge.runsAs) {
                    who.textContent = edge.runsAs;
                    who.title =
                        "Unattended runs of this trigger carry this identity's authority.";
                } else if (
                    String(edge.lastFiredStatus || "").toLowerCase() ===
                    "owner-missing"
                ) {
                    /* The fire path has already read this trigger and found
                       nobody - that IS the failure. Not marked for
                       resolveOwners: the view's $metadata may still carry
                       the legacy RunsAs field, and painting it here would
                       show an owner the engine deliberately does not use,
                       beside a status saying there is none. */
                    who.appendChild(make("span", "wf-fix-caveat", "nobody"));
                    who.title =
                        "The trigger carries no runs-as identity. That is what owner-missing means - open the row for the fix.";
                } else {
                    /* NOT "whoever wrote". A refresh runs as its TRIGGER'S
                       PINNED OWNER, never as the committer who fired it — and
                       trigger_firing.py calls defaulting to the committer "the
                       one answer guaranteed to be wrong", because it silently
                       reinstates invoker semantics. A missing owner is refused
                       as a damaged record rather than defaulted.

                       The feed carries `runs_as` for a refresh row now, so a
                       null here is a trigger written before the identity
                       moved onto triggers and not yet backfilled. The page
                       names the ROLE it cannot name the holder of, which is
                       true, rather than filling the null with a guess that
                       is false. */
                    who.appendChild(
                        make("span", "wf-step-quiet", "the trigger's owner"),
                    );
                    who.title =
                        "A refresh runs as its trigger's pinned owner — not as whoever's write fired it. This trigger's row doesn't carry it; the view is asked instead.";
                    /* Marked for resolveOwners, which asks the view's own
                       $metadata after the page has drawn and replaces the
                       role with the name. Only for a view we can see: an
                       unreadable target has no $metadata to ask for, and a
                       target that isn't a materialized view has no refresh
                       triggers in the first place. */
                    /* Gated on the TRIGGER's kind, not the target's. What
                       is being asked for is the identity a refresh runs as,
                       and the thing that knows this is a refresh is the
                       trigger — the service document's label for the target
                       has been wrong about exactly this (see fetchObjects),
                       and a lookup that can only help should not be skipped
                       on the strength of the field that was wrong. */
                    if (edge.to.visible && edge.kind === MV_REFRESH_KIND) {
                        who.setAttribute("data-wf-owner-of", edge.to.key);
                        who.dataset.wfOwnerName = edge.to.name;
                    }
                }
                row.appendChild(who);

                var caret = make("td", "wf-steps-caret");
                var caretMark = make("span", "wf-step-caret");
                caretMark.innerHTML = icon("chevron", 14);
                caretMark.setAttribute("aria-hidden", "true");
                caret.appendChild(caretMark);
                row.appendChild(caret);

                body.appendChild(row);

                if (isOpen) {
                    var detailRow = make("tr", "wf-step-detail");
                    var cell = document.createElement("td");
                    cell.colSpan = 6;
                    cell.appendChild(stepPanel(edge));
                    detailRow.appendChild(cell);
                    body.appendChild(detailRow);
                }
            });
        table.appendChild(body);
        wrap.appendChild(table);
        return wrap;
    }

    /* A trigger has a name, but the name is not unique across sources — the
       fixtures carry one refresh trigger name reported under two sources —
       so the row is keyed by name AND both ends. */
    function stepKey(edge) {
        return (edge.name || "") + "|" + edge.from.key + "|" + edge.to.key;
    }

    /* Open a step's panel, or shut it if it is the one already open. */
    async function toggleStep(edge) {
        var key = stepKey(edge);
        if (state.openStep === key) {
            state.openStep = null;
            render();
            return;
        }
        state.openStep = key;
        render();
        resolveOwners();

        // The step's run history, from jobs. Fire-and-forget: it re-renders
        // on its own when it lands, and a task's detail read below must not
        // wait behind it.
        loadRunHistory(edge.to);

        // Only a task has a record of its own to fetch; everything else the
        // panel shows is already in hand.
        var target = edge.to;
        if (target.kind !== "task" || !target.visible) return;
        if (state.taskDetail.has(target.key)) return;
        try {
            state.taskDetail.set(target.key, await fetchTaskDetail(target.key));
        } catch (err) {
            if (isDebug) console.debug("task detail failed", target.key, err);
            state.taskDetail.set(
                target.key,
                err instanceof Error ? err : new Error(String(err)),
            );
        }
        // The row may have been shut, or another opened, while that was in
        // flight; render() reads current state either way.
        render();
        resolveOwners();
    }

    /* What a trigger does, in a sentence. */
    function describeStep(edge) {
        var kind = edge.kind.toLowerCase();
        var target = shortName(edge.to.name);
        if (kind === MV_REFRESH_KIND)
            return "Refreshes the materialized view " + target;
        if (kind === TASK_KIND) return "Runs the task " + target;
        return (edge.kind || "unknown action") + " → " + target;
    }

    /** The newest finished job's outcome for this step: "failed", "ok", or
        "unknown" while the target's run history has not landed (or could not
        be read). A step whose history is never loaded is "ok" — there is
        nothing to wait for, and the fire itself worked. */
    function latestJobOutcome(edge) {
        if (typeof RunHistory === "undefined") return "ok";
        // A stub's edge is a raw trigger row from another workspace: it
        // names its target but has no node, and that target's run history
        // is never loaded on this card.
        if (!edge.to || !edge.to.visible) return "ok";
        var model = state.runHistory.get(edge.to.key);
        if (!model || model === "pending" || model instanceof Error)
            return "unknown";
        var runs = RunHistory.runsForStep(model.runs, {
            trigger: edge.name || null,
            source: stepSource(edge),
        });
        for (var i = 0; i < runs.length; i++) {
            var h = RunHistory.describeRun(runs[i]).health;
            if (h === "failed") return "failed";
            if (h === "ok") return "ok";
            // The newest run is still queued or running: the last outcome
            // is not known yet, and an older failure behind it is not the
            // step's state - it may be the very thing this run is fixing.
            if (h === "running") return "ok";
        }
        return "ok";
    }

    /* RUN NOW fires the TRIGGER - the same fire a write to its source makes,
       through dispatch.opteryx, which checks AUTOMATE on the source and hands
       it to the catalog's fire path. Not the REFRESH or EXECUTE the trigger
       would issue: firing records `last_fired_*` and the run's provenance
       like any other fire, runs as the trigger's owner rather than as the
       person clicking, and goes through suspension and egress the same way.
       The one difference is the minimum interval, which a manual fire skips.

       Outcomes, as the route answers them: 202 enqueued; 200 for an outcome
       the trigger chose (suspended, superseded, skipped-unread); 502 for a
       fire that failed, carrying the recorded status. After any answer the
       trigger listing and this target's run history are read again, so the
       row shows the fire it just made. */
    var FIRE_OUTCOME_TEXT = {
        enqueued: "Fired. The run is queued — its outcome appears in the history below.",
        suspended: "Not fired: this trigger or its target is suspended.",
        superseded: "Not fired: nothing new has landed in the source since the last successful run.",
        "skipped-unread": "Not fired: the view hasn't been read since its last refresh, so the refresh was skipped. The next read catches it up.",
        deduplicated: "Fired, but an identical run was already queued, so that one stands.",
    };

    async function fireStep(edge, button, noteHost) {
        var parts = String(edge.from.name).split(".");
        if (parts.length !== 3 || !edge.name) {
            showFireNote(noteHost, "error", "This trigger can't be fired from here: its source isn't a workspace dataset.");
            return;
        }
        var path =
            "/api/v1/triggers/" +
            parts.map(encodeURIComponent).join("/") +
            "/" +
            encodeURIComponent(edge.name) +
            "/fire";
        button.disabled = true;
        var label = button.textContent;
        button.textContent = "Firing…";
        noteHost.innerHTML = "";
        var status = null;
        var message;
        try {
            var body = await dispatchApi().post(path, null);
            status = (body && body.status) || "enqueued";
            var executionId = (body && body.execution_id) || null;
            message = FIRE_OUTCOME_TEXT[status] || "Answered: " + status + ".";
        } catch (err) {
            var failed = err && err.body;
            if (err && err.statusCode === 401) {
                message = "The trigger service didn't accept your sign-in, so nothing was fired. Reload the page and try again; if it keeps happening, the service can't verify sign-ins.";
            } else if (err && err.statusCode === 403) {
                message = "You need owner (AUTOMATE) on " + shortName(edge.from.name) + " to fire its triggers.";
            } else if (err && err.statusCode === 404) {
                message = "This trigger no longer exists.";
            } else if (failed && failed.status) {
                status = failed.status;
                message = "The fire failed: " + failed.status + (failed.detail ? " — " + failed.detail : "");
            } else {
                message = "Couldn't reach the service that fires triggers. Nothing was fired. " + ((err && err.message) || "");
            }
        }
        button.disabled = false;
        button.textContent = label;
        var tone = status === "enqueued" || status === "deduplicated" ? "ok" : "error";
        state.fireNote = { key: stepKey(edge), tone: tone, message: message };
        showFireNote(noteHost, tone, message);
        /* What the fire changed: `last_fired_*` on the trigger, and a new
           run on the target. Both read again, then one redraw. */
        if (status) {
            state.runHistory.delete(edge.to.key);
            try {
                var res = await fetchTriggers(state.workspace);
                state.triggers = res.rows;
                state.truncated = res.truncated;
            } catch (e) {
                if (isDebug) console.debug("trigger reload after fire failed", e);
            }
            await fetchRunHistoryInto(edge.to);
            render();
            resolveOwners();
        }
        if (status === "enqueued" && executionId) watchRun(edge, executionId);
    }

    /* Follow the run Run now started until it finishes, so the history and
       the step's state show how it ended rather than the "queued" they were
       read at. Re-reads the target's history every few seconds and redraws
       only when the run's status moves, so an idle wait does not keep
       rebuilding the page under the reader. Gives up after a few minutes -
       a run still going then is shown as it stands, and the next page load
       reads the rest. */
    var WATCH_INTERVAL_MS = 4000;
    var WATCH_LIMIT_MS = 5 * 60 * 1000;

    async function watchRun(edge, executionId) {
        var key = stepKey(edge);
        var started = Date.now();
        var seen = null;
        while (Date.now() - started < WATCH_LIMIT_MS) {
            await new Promise(function (resolve) {
                setTimeout(resolve, WATCH_INTERVAL_MS);
            });
            state.runHistory.delete(edge.to.key);
            await fetchRunHistoryInto(edge.to);
            var model = state.runHistory.get(edge.to.key);
            var runs = model && model.runs ? model.runs : [];
            var run = runs.filter(function (r) {
                return r && r.execution_id === executionId;
            })[0];
            var health = run ? RunHistory.describeRun(run).health : null;
            var done = health === "ok" || health === "failed";
            if (done && state.fireNote && state.fireNote.key === key) {
                state.fireNote = {
                    key: key,
                    tone: health === "ok" ? "ok" : "error",
                    message:
                        health === "ok"
                            ? "The run finished and succeeded."
                            : "The run finished and failed — see the history below for the error.",
                };
            }
            var now = run ? run.status : null;
            if (now !== seen || done) {
                seen = now;
                render();
                resolveOwners();
            }
            if (done) return;
        }
    }

    function showFireNote(noteHost, tone, message) {
        noteHost.innerHTML = "";
        var note = make("div", "wf-step-action-note");
        if (tone === "error") note.classList.add("wf-step-action-note--danger");
        note.appendChild(make("p", "wf-step-action-text", message));
        noteHost.appendChild(note);
    }

    /* The state word the panel prints beside its dot. Describes the STATE
       (see the table's status cell for why not the raw field). */
    function statusWord(edge, health) {
        if (health === "suspended") return "Suspended";
        if (health === "failed")
            return fireFailed(edge)
                ? "Last fire failed: " + edge.lastFiredStatus
                : "Fired " + (fmtAgo(edge.lastFiredAt) || "") + " · the run failed";
        if (health === "idle") return "Never fired";
        if (health === "unknown") {
            var model = edge.to && state.runHistory.get(edge.to.key);
            return (
                "Fired " +
                (fmtAgo(edge.lastFiredAt) || "") +
                (model instanceof Error
                    ? " · the run's outcome could not be read"
                    : " · checking the run…")
            );
        }
        /* Healthy, but the date is a reach and not a fire — see
           THROTTLED_STATUS. "Fired" here would claim a job that was never
           enqueued. */
        if (isThrottled(edge))
            return "Throttled " + (fmtAgo(edge.lastFiredAt) || "") + " (inside the minimum interval)";
        return "Fired " + (fmtAgo(edge.lastFiredAt) || "");
    }

    /* ── MOCK ── Suspend, Resume, Delete and Subscribe are not wired up yet:
       each shows the statement it will issue and stops there. The statements
       are the platform's own DDL (WORKFLOWS-DESIGN.md §0). Run now IS wired:
       it fires the trigger through dispatch.opteryx - see fireStep. */
    /* The caller's OWN subscription to a task, as `information_schema.tasks`
       reports it — "ERROR", "SUCCESS", "EVERYTHING", or null for none.

       Deliberately not a subscriber count: the column is the caller's own row
       and nobody else's, because a count would tell everyone who can read the
       table how many people watch a task, which on a small team is the list.
       odata runs the read as the calling user, so this is already the right
       person's answer without anything here saying who is asking. */
    /* Which objects a step can be subscribed to. LISTEN names whatever a
       trigger TARGETS - the task it runs, or the materialized view it
       refreshes - so this is the target's kind, not the edge's action kind
       (an MV edge is `materialized_view_refresh`; its target is a
       `materialized-view`). */
    function subscribableKind(edge) {
        var kind = edge && edge.to ? edge.to.kind : null;
        return kind === "task" || kind === "materialized-view" ? kind : null;
    }

    /* The caller's own subscription outcome for this step's target -
       "ERROR" | "SUCCESS" | "EVERYTHING" - or null. Keyed on the target's
       fully-qualified name, lowercased on both sides as `knownTasks` is. */
    function listeningFor(edge) {
        if (!subscribableKind(edge)) return null;
        var wanted = edge.to.key;
        var found = null;
        (state.listeners || []).forEach(function (row) {
            if (!row || found) return;
            var name = [row.object_catalog, row.object_collection, row.object_name]
                .filter(Boolean)
                .join(".");
            if (name.toLowerCase() === wanted) found = row.outcome || null;
        });
        return found;
    }

    function stepActionStatement(edge, action, outcome) {
        // The trigger's holder, not its drawn source: a schedule or signal
        // trigger hangs off the task it fires, and is addressed ON that task.
        var source = edge.holder || edge.from.name;
        var name = edge.name || "<trigger>";
        /* Subscribe/unsubscribe name the TARGET - the task, or the view -
           not the trigger: a task can be fired by more than one trigger, and
           somebody who wants to be told the nightly load broke means the
           load, not whichever wire reached it. The `FOR` clause carries the outcome the reader picked from the
           Subscribe menu; EVERYTHING is what the engine records for a bare
           LISTEN, and is spelled out here so a copied statement does not
           depend on the reader knowing that default. */
        if (action === "subscribe")
            return (
                "LISTEN TO " + edge.to.name + " FOR " + (outcome || "EVERYTHING")
            );
        if (action === "unsubscribe") return "UNLISTEN " + edge.to.name;
        if (action === "suspend")
            return "ALTER TRIGGER " + name + " ON " + source + " SUSPEND";
        if (action === "resume")
            return "ALTER TRIGGER " + name + " ON " + source + " RESUME";
        if (action === "delete")
            return "DROP TRIGGER " + name + " ON " + source;
        return "";
    }

    function sqlBlock(statement) {
        var block = make("div", "sql-block");
        var pre = make("pre", "sql-block-pre");
        if (typeof OpteryxSql !== "undefined" && OpteryxSql.highlightHtml) {
            pre.innerHTML = OpteryxSql.highlightHtml(statement);
        } else {
            pre.textContent = statement;
        }
        block.appendChild(pre);
        return block;
    }

    /* Hand a statement to the editor. Embedded in Studio's panel this is the
       "populate-query" contract manage-dataset.html and the uploader use,
       followed by closing the panel - a query sent to an editor the reader
       can't see looks like nothing happened. Opened standalone there is no
       parent to post to, so the statement travels in the URL, which
       sql_ide.js reads once and strips. */
    function openInEditor(sql) {
        if (window.parent && window.parent !== window) {
            window.parent.postMessage(
                { type: "populate-query", query: sql },
                window.location.origin,
            );
            window.parent.postMessage({ type: "close-panel" }, "*");
            return;
        }
        // Not ?query=: a URL can only open a single SELECT (sql-readonly.js),
        // and these are ALTER/DROP TRIGGER and OWNER TO. sessionStorage is
        // per-tab and same-origin, so the handoff can't be forged by a link;
        // sql_ide.js reads it once and removes it.
        try {
            sessionStorage.setItem("opteryx_editor_handoff", sql);
        } catch (e) {
            /* storage blocked: Studio opens on its last query instead */
        }
        var p = new URLSearchParams();
        ["dev", "debug"].forEach(function (flag) {
            var v = params.get(flag);
            if (v) p.set(flag, v);
        });
        var qs = p.toString();
        window.location.href = "/studio/" + (qs ? "?" + qs : "");
    }

    /* A principal as ALTER … OWNER TO takes it: the keyword bare, anything
       else a quoted string with its quotes doubled. */
    function principalLiteral(principal) {
        if (principal === "CURRENT_USER") return principal;
        return "'" + String(principal).replace(/'/g, "''") + "'";
    }

    /* The caller's own role on an object, as the service document reported
       it - "owner", "writer", "reader" - or null for one they cannot see. */
    function roleOn(node) {
        var known = state.objects.get(node.key);
        return known && known.role ? String(known.role).toLowerCase() : null;
    }

    /* What to do about a step that is failing for a reason this page can
       name. Under the facts and above the history, because a reader who
       arrived from a red chip wants the remedy before the record.

       Only `owner-missing` today. It is the one failure whose cure is a
       statement this page can write out in full: the trigger carries no
       `runs-as` identity, trigger_firing.py refuses to run the work as
       whoever's write happened to fire it (defaulting silently would run a
       refresh with authority the view never had), and `ALTER … OWNER TO` is
       the fix. The useful part is naming a GOOD owner, and every candidate
       here comes from what the page has already read - the target's other
       triggers, the trigger's author, the caller's own role on the source -
       never from a fourth feed. The engine's own gates (relation.py) are
       restated beside each statement, so a reader learns who has to run it
       before pasting it and being refused.

       `egress-blocked` deliberately gets nothing here: it is a setting on
       another workspace working as intended, and there is no statement this
       page could offer without guessing at that workspace's policy. */
    function fixPanel(edge, health) {
        if (health !== "failed") return null;
        var status = String(edge.lastFiredStatus || "").toLowerCase();
        if (status !== "owner-missing") return null;

        var isTask = edge.kind.toLowerCase() === TASK_KIND;
        var isRefresh = edge.kind === MV_REFRESH_KIND;
        /* For a schedule or signal step the trigger hangs off the TASK, so
           that is what the gates and the readable-source check are about —
           there is no source dataset to own or read. */
        var event = isEventNode(edge.from);
        var source = event ? edge.to : edge.from;
        var target = edge.to;
        var sourceRole = roleOn(source);
        var targetWorkspace = target.name.split(".")[0];
        var targetWord = isTask ? "task" : "view";

        /* The other triggers that fire the SAME target. For a view these
           are its other refresh triggers, and the binder's own reason for
           ALTER MATERIALIZED VIEW … OWNER TO is to keep them agreeing, so
           an owner they already share is the strongest candidate there is:
           the work keeps running as one identity, and that identity has
           already been accepted by the platform for this target. */
        var siblings = (target.in || []).filter(function (other) {
            return other !== edge && other.kind !== WRITES_KIND;
        });
        var siblingOwners = [];
        siblings.forEach(function (s) {
            if (s.runsAs && siblingOwners.indexOf(s.runsAs) === -1)
                siblingOwners.push(s.runsAs);
        });

        var box = make("section", "wf-fix");
        var title = make("h4", "wf-fix-title");
        title.innerHTML = icon("tool", 15);
        title.appendChild(document.createTextNode("How to fix this"));
        box.appendChild(title);

        var why = make("p");
        why.appendChild(
            document.createTextNode(
                "This trigger has no owner. A triggered " +
                    (isTask ? "run" : "refresh") +
                    " carries the authority of the identity pinned on the trigger — never of whoever's write fired it — and with nobody pinned, the platform refuses to " +
                    (isTask ? "run " : "refresh ") +
                    shortName(target.name) +
                    " rather than guess. Pin an owner and " +
                    (event
                        ? "its next " + (edge.from.kind === "schedule" ? "scheduled fire" : "signal") + " runs it again."
                        : "the next write to " + shortName(source.name) + " fires it again."),
            ),
        );
        box.appendChild(why);

        // ── candidates, best first ──
        var candidates = [];
        if (siblingOwners.length === 1) {
            candidates.push({
                principal: siblingOwners[0],
                why:
                    "already runs " +
                    (siblings.length === 1
                        ? "the other trigger that " + (isTask ? "fires" : "refreshes")
                        : "the other " +
                          siblings.length +
                          " triggers that " +
                          (isTask ? "fire" : "refresh")) +
                    " this " +
                    targetWord +
                    ", so it keeps running as one identity — and the platform has already accepted that identity for it",
                recommended: true,
            });
        } else if (siblingOwners.length > 1) {
            candidates.push({
                principal: siblingOwners.join(" or "),
                literal: siblingOwners[0],
                why:
                    "the " +
                    targetWord +
                    "'s other triggers run as different identities. Pick one, or use the second statement below to move all of them to it at once — a " +
                    targetWord +
                    " that runs as two identities depending on which source was written to last is a bug waiting for a reader",
                recommended: true,
            });
        }
        if (edge.createdBy && siblingOwners.indexOf(edge.createdBy) === -1) {
            candidates.push({
                principal: edge.createdBy,
                why:
                    "wrote this trigger, so could read everything it touches when it was made. A person's authority leaves with them, though — see the service account below if this needs to outlive its author",
                recommended: candidates.length === 0,
            });
        }
        var youCaveat = null;
        if (!source.visible) {
            youCaveat =
                "refused for you: you can't read " +
                shortName(source.name) +
                ", and the platform will not pin a trigger on an owner who can't read every source it uses.";
        } else if (isTask && roleOn(target) === "reader") {
            youCaveat =
                "refused for you: the owner of a task's trigger must be able to write what the task writes, and you only read " +
                shortName(target.name) +
                ".";
        }
        candidates.push({
            principal: "CURRENT_USER",
            label: "you",
            why: youCaveat
                ? null
                : "the quickest fix. CURRENT_USER names your own session, so nothing has to be typed exactly. It runs as you from then on, which is fine for something you look after and wrong for something a team relies on",
            caveat: youCaveat,
            recommended: !youCaveat && candidates.length === 0,
        });
        candidates.push({
            principal: null,
            label: "a service account",
            why:
                "the durable choice for anything a team relies on: it never leaves, and its grants are only what it needs. Give it " +
                (event
                    ? "writer on " + shortName(target.name)
                    : "reader on " +
                      shortName(source.name) +
                      (isTask ? " and writer on " + shortName(target.name) : "")) +
                ", then name its client id here. The platform's own identities (federator and the like) are refused — they carry no billing account.",
            href: "/studio/service-accounts.html",
        });

        box.appendChild(make("div", "wf-fix-label", "Who should own it"));
        var list = make("ol", "wf-fix-candidates");
        candidates.forEach(function (c) {
            var li = make(
                "li",
                "wf-fix-candidate" +
                    (c.recommended ? " wf-fix-candidate--recommended" : "") +
                    (c.caveat ? " wf-fix-candidate--refused" : ""),
            );
            var who = make("span", "wf-fix-who");
            if (c.principal) {
                who.appendChild(make("code", "wf-fix-principal", c.principal));
                if (c.label)
                    who.appendChild(
                        make("span", "wf-step-panel-muted", " · " + c.label),
                    );
            } else if (c.href) {
                var a = document.createElement("a");
                a.className = "wf-step-ref";
                a.href = c.href;
                a.textContent = c.label;
                who.appendChild(a);
            } else {
                who.appendChild(document.createTextNode(c.label));
            }
            if (c.recommended)
                who.appendChild(make("span", "wf-chip wf-chip--ok", "best fit"));
            li.appendChild(who);
            var text = make("span", "wf-fix-why");
            if (c.caveat) {
                text.appendChild(make("span", "wf-fix-caveat", c.caveat));
            } else {
                text.textContent = c.why;
            }
            li.appendChild(text);
            list.appendChild(li);
        });
        box.appendChild(list);

        // ── the statement(s) ──
        var chosen = null;
        for (var i = 0; i < candidates.length; i++) {
            if (candidates[i].recommended) {
                chosen = candidates[i].literal || candidates[i].principal;
                break;
            }
        }
        var owner = chosen ? principalLiteral(chosen) : "'<principal>'";

        function statement(sql, label, gate, gateOk) {
            var wrap = make("div", "wf-fix-stmt");
            wrap.appendChild(make("div", "wf-fix-label", label));
            wrap.appendChild(sqlBlock(sql));
            var row = make("div", "wf-fix-stmt-actions");
            var open = make("button", "btn btn-secondary btn-sm", "Open in editor");
            open.type = "button";
            open.title = "Put this statement in the SQL editor to run it";
            open.addEventListener("click", function () {
                openInEditor(sql);
            });
            row.appendChild(open);
            var gateText = make(
                "span",
                "wf-fix-gate" + (gateOk === false ? " wf-fix-caveat" : ""),
                gate,
            );
            row.appendChild(gateText);
            wrap.appendChild(row);
            return wrap;
        }

        // ALTER TRIGGER … OWNER TO: one trigger, gated on owning the dataset
        // it hangs off (AUTOMATE on the holder - relation.py).
        var triggerGate;
        var triggerGateOk;
        if (sourceRole === "owner") {
            triggerGate = "You own " + shortName(source.name) + ", so you can run this.";
            triggerGateOk = true;
        } else if (source.visible) {
            triggerGate =
                "Needs an owner of " +
                shortName(source.name) +
                " — you're a " +
                (sourceRole || "reader") +
                " on it.";
            triggerGateOk = false;
        } else {
            triggerGate =
                "Needs an owner of " +
                shortName(source.name) +
                ", which you can't see — ask whoever manages the " +
                source.name.split(".")[0] +
                " workspace.";
            triggerGateOk = false;
        }
        var triggerSql =
            "ALTER TRIGGER " +
            (edge.name || "<trigger>") +
            " ON " +
            source.name +
            " OWNER TO " +
            owner +
            ";";

        /* Which statement leads. A view whose OTHER triggers already have
           an owner is one trigger short, so the one-trigger form is the
           fix and the batch form is the alternative; a view where none of
           them is pinned, or they disagree, wants the batch. A task has
           only the one form. */
        var mvSql = null;
        var mvGate = null;
        var mvGateOk = null;
        if (isRefresh) {
            mvSql =
                "ALTER MATERIALIZED VIEW " + target.name + " OWNER TO " + owner + ";";
            var targetRole = roleOn(target);
            mvGate =
                "Needs an owner of the " +
                targetWorkspace +
                " workspace — a grant on the view alone isn't enough" +
                (targetRole === "owner"
                    ? "; you own the view, which may or may not be the workspace."
                    : ".");
            mvGateOk = null;
        }
        var batchFirst =
            isRefresh && siblings.length > 0 && siblingOwners.length !== 1;
        var oneLabel =
            "This trigger only" +
            (siblings.length && siblingOwners.length === 1
                ? " — the others keep the owner they have"
                : "");
        var allLabel =
            "Every trigger of the view at once" +
            (siblings.length
                ? " — all " + (siblings.length + 1) + " of them"
                : " — the same thing here, under a different gate");
        if (batchFirst) {
            box.appendChild(statement(mvSql, allLabel, mvGate, mvGateOk));
            box.appendChild(statement(triggerSql, oneLabel, triggerGate, triggerGateOk));
        } else {
            box.appendChild(statement(triggerSql, oneLabel, triggerGate, triggerGateOk));
            if (mvSql) box.appendChild(statement(mvSql, allLabel, mvGate, mvGateOk));
        }

        var note = make("p", "wf-step-panel-note");
        note.textContent =
            (chosen
                ? ""
                : "Replace <principal> with the identity you chose. ") +
            "Whoever you name must already be able to read " +
            shortName(source.name) +
            (isTask ? " and write " + shortName(target.name) : "") +
            " — the statement checks that and refuses otherwise, so a transfer can never hand out authority the owner doesn't have. " +
            "Nothing runs until the next write to " +
            shortName(source.name) +
            " — or, once an owner is set, press Run now below to fire it straight away.";
        box.appendChild(note);
        return box;
    }

    /* The panel under an open row: status and management for ONE trigger.

       Four blocks, top to bottom: what it is (name, what it does, state),
       the facts (who wrote it, whose authority it runs with, when it last
       fired), its run history (the jobs it has fired, from jobs.opteryx —
       the trigger itself keeps only the last firing), and the controls. */
    function stepPanel(edge) {
        var health = edgeState(edge);
        var throttled = isThrottled(edge);
        var panel = make("div", "wf-step-panel wf-step-panel--" + health);
        // A click inside the panel must not toggle the row above it — the
        // panel is in its own <tr>, but belt and braces for buttons.
        panel.addEventListener("click", function (ev) {
            ev.stopPropagation();
        });

        // ── head ──
        var head = make("div", "wf-step-panel-head");
        var glyph = make("span", "wf-step-panel-icon");
        glyph.innerHTML = icon("bolt", 18);
        head.appendChild(glyph);
        var titles = make("div", "wf-step-panel-titles");
        titles.appendChild(
            make("div", "wf-step-panel-title", edge.name || "Unnamed trigger"),
        );
        titles.appendChild(make("div", "wf-step-panel-sub", describeStep(edge)));
        head.appendChild(titles);
        var status = make(
            "span",
            "wf-step-panel-status wf-step-panel-status--" + health,
        );
        /* The trigger firing and the job it started succeeding are two
           facts. The run history is loaded for this panel, so when the job
           most recently failed say so here instead of a green "Fired". */
        status.appendChild(healthDot(throttled ? "throttled" : health));
        status.appendChild(document.createTextNode(statusWord(edge, health)));
        head.appendChild(status);
        panel.appendChild(head);

        // ── facts ──
        var facts = make("dl", "wf-step-facts");
        function fact(label, value, title) {
            var dt = make("dt", null, label);
            var dd = make("dd");
            if (typeof value === "string") dd.textContent = value;
            else dd.appendChild(value);
            if (title) dd.title = title;
            facts.appendChild(dt);
            facts.appendChild(dd);
            return dd;
        }
        function objectRef(node) {
            if (!node.visible)
                return make("span", "wf-step-quiet", "a dataset you can't see");
            var a = document.createElement("a");
            a.className = "wf-step-ref";
            a.href = datasetUrl(node.name);
            a.textContent = node.name;
            return a;
        }
        var on = document.createDocumentFragment();
        if (edge.from.kind === "schedule") {
            /* The raw expression beside the phrase, always: describeSchedule
               only paraphrases the common shapes, and the expression is what
               ALTER and SHOW CREATE TRIGGER speak. */
            on.appendChild(document.createTextNode("a schedule — "));
            on.appendChild(make("code", "wf-step-cron", edge.from.schedule || "?"));
            on.appendChild(
                make(
                    "span",
                    "wf-step-panel-muted",
                    " · " + (edge.from.timeZone || "UTC"),
                ),
            );
        } else if (edge.from.kind === "signal") {
            on.appendChild(
                document.createTextNode("an inbound signal to the task"),
            );
        } else {
            on.appendChild(document.createTextNode("a write to "));
            on.appendChild(objectRef(edge.from));
        }
        fact("Fires on", on);
        if (edge.from.kind === "schedule" && edge.from.nextDueAt && !edge.suspendedAt) {
            fact(
                "Next due",
                fmtStamp(edge.from.nextDueAt) + " your time",
                "The schedule is read in " + (edge.from.timeZone || "UTC") +
                    "; this is the same instant in your browser's time zone.",
            );
        }
        /* The OVER table, for a clock or signal: not what fires the step,
           what the fired run's window is read from. */
        if (isEventNode(edge.from) && edge.from.over) {
            var overRef = document.createDocumentFragment();
            overRef.appendChild(document.createTextNode("changes to "));
            overRef.appendChild(
                objectRef({
                    name: edge.from.over,
                    visible: state.objects.has(edge.from.over.toLowerCase()),
                }),
            );
            fact("Reads", overRef);
        }
        var does = document.createDocumentFragment();
        does.appendChild(
            document.createTextNode(
                (edge.kind.toLowerCase() === TASK_KIND ? "runs " : "refreshes ") ,
            ),
        );
        does.appendChild(objectRef(edge.to));
        fact("Then", does);
        var wrote = document.createDocumentFragment();
        if (edge.createdBy) {
            wrote.appendChild(make("span", "wf-step-who", edge.createdBy));
            if (edge.createdAt)
                wrote.appendChild(
                    make(
                        "span",
                        "wf-step-panel-muted",
                        " · " + fmtAgo(edge.createdAt),
                    ),
                );
        } else {
            wrote.appendChild(make("span", "wf-step-quiet", "not recorded"));
        }
        fact(
            "Written by",
            wrote,
            edge.createdAt ? "Created " + fmtStamp(edge.createdAt) : null,
        );
        var runs = make("span");
        if (edge.runsAs) {
            runs.textContent = edge.runsAs;
            runs.title =
                "Unattended runs of this trigger carry this identity's authority.";
        } else if (
            String(edge.lastFiredStatus || "").toLowerCase() === "owner-missing"
        ) {
            /* Not "the trigger's owner" with a lookup behind it: the fire
               path has already read this trigger and found nobody, which is
               the failure. The view's own $metadata may still carry the
               legacy RunsAs field, and painting that here would show an
               owner the engine deliberately ignores. */
            runs.appendChild(make("span", "wf-fix-caveat", "nobody"));
            runs.title =
                "The trigger carries no runs-as identity. That is what owner-missing means — see the fix below.";
        } else {
            runs.appendChild(make("span", "wf-step-quiet", "the trigger's owner"));
            runs.title =
                "A refresh runs as its trigger's pinned owner — not as whoever's write fired it. This trigger's row doesn't carry it yet.";
            if (edge.to.visible && edge.kind === MV_REFRESH_KIND) {
                runs.setAttribute("data-wf-owner-of", edge.to.key);
                runs.dataset.wfOwnerName = edge.to.name;
            }
        }
        fact("Runs as", runs);
        var last = document.createDocumentFragment();
        if (edge.lastFiredAt) {
            last.appendChild(document.createTextNode(fmtStamp(edge.lastFiredAt)));
            if (edge.lastFiredStatus)
                last.appendChild(
                    make(
                        "span",
                        "wf-step-panel-muted",
                        " · " + edge.lastFiredStatus,
                    ),
                );
        } else {
            last.appendChild(make("span", "wf-step-quiet", "Never"));
        }
        fact("Last fired", last);
        /* The setting THROTTLED is measured against. Printed for every
           trigger that carries one, not only the ones currently throttled:
           "why did this not fire" is asked of a row that looks idle, and the
           floor is the answer whether or not the last commit hit it.

           Three states, and the null one is not "0". A record from before
           the column existed reports null, and printing "no floor" for it
           would be a claim the feed has not made — so that row is left out
           entirely rather than guessed at. */
        if (edge.minimumIntervalSeconds != null && !isEventNode(edge.from)) {
            var floor = make("span");
            var floorText = fmtInterval(edge.minimumIntervalSeconds);
            if (floorText) {
                floor.appendChild(
                    document.createTextNode("at most once every " + floorText),
                );
                floor.title =
                    "A commit that lands inside " +
                    floorText +
                    " of the last firing is throttled: it is counted, but no " +
                    "job is enqueued for it. Change it with ALTER TRIGGER … " +
                    "SET MINIMUM INTERVAL TO.";
            } else {
                floor.appendChild(
                    make("span", "wf-step-quiet", "no floor · every write fires it"),
                );
                floor.title =
                    "No minimum interval is set, so this trigger cannot be " +
                    "throttled. Set one with ALTER TRIGGER … SET MINIMUM " +
                    "INTERVAL TO.";
            }
            fact("Fires at most", floor);
        }
        if (health === "suspended") {
            fact(
                "Suspended",
                (edge.suspendedBy ? "by " + edge.suspendedBy : "") +
                    (edge.suspendedAt ? " on " + fmtDate(edge.suspendedAt) : "") ||
                    "yes",
            );
        }
        panel.appendChild(facts);

        // ── the fix, for a failure this page can name ──
        var fix = fixPanel(edge, health);
        if (fix) panel.appendChild(fix);

        // ── the task's own record, for a step that runs one ──
        if (edge.to.kind === "task" && edge.to.visible) {
            panel.appendChild(
                make("div", "wf-step-panel-label", "The task it runs"),
            );
            panel.appendChild(taskPanel(edge.to));
        }

        // ── history ──
        // The runs this trigger's target has had, from jobs.opteryx — one row
        // per firing that became a job, newest first, as deep as the job TTL.
        // Narrowed to THIS step — the trigger AND the source it sits on. A
        // view fed by two sources has two rows in the table above and each
        // panel should show its own firings, and the name alone does not
        // separate them: a refresh trigger's name is derived from the target
        // view, so every source's trigger for that view carries it. Passing
        // the name by itself put one source's runs under the other's step,
        // which read as a suspended step still firing. A target the reader
        // cannot see is not asked about; the service would refuse, and the
        // reason is already known here.
        var hist = make("section", "wf-step-history");
        if (typeof RunHistory !== "undefined") {
            RunHistory.render(hist, state.runHistory.get(edge.to.key), {
                key: stepKey(edge),
                trigger: edge.name || null,
                source: stepSource(edge),
                fmtAgo: fmtAgo,
                fmtStamp: fmtStamp,
                unavailable: edge.to.visible
                    ? null
                    : "The runs are recorded on the target, which you can't see.",
            });
        }
        panel.appendChild(hist);

        // ── actions ──
        var actions = make("div", "wf-step-actions");
        var noteHost = make("div", "wf-step-action-note-host");
        if (state.fireNote && state.fireNote.key === stepKey(edge))
            showFireNote(noteHost, state.fireNote.tone, state.fireNote.message);
        function showNote(action, outcome) {
            state.fireNote = null;
            noteHost.innerHTML = "";
            var note = make("div", "wf-step-action-note");
            if (action === "delete") {
                note.classList.add("wf-step-action-note--danger");
                note.appendChild(
                    make(
                        "p",
                        "wf-step-action-text",
                        "Deleting this trigger stops " +
                            shortName(edge.to.name) +
                            " from " +
                            (edge.kind.toLowerCase() === TASK_KIND
                                ? "running"
                                : "refreshing") +
                            (isEventNode(edge.from)
                                ? edge.from.kind === "schedule"
                                    ? " on its schedule"
                                    : " when it is signalled"
                                : " when " + shortName(edge.from.name) + " is written to") +
                            ". Nothing else is dropped — " +
                            (edge.kind.toLowerCase() === TASK_KIND
                                ? "the task stays as it is."
                                : "the view and its data stay as they are."),
                    ),
                );
                note.appendChild(sqlBlock(stepActionStatement(edge, "delete")));
                var confirmRow = make("div", "wf-step-action-confirm");
                var yes = make("button", "btn btn-danger btn-sm", "Delete trigger");
                yes.type = "button";
                yes.addEventListener("click", function () {
                    noteHost.innerHTML = "";
                    noteHost.appendChild(
                        make(
                            "p",
                            "wf-step-panel-note",
                            "Mock — not wired up. Nothing was deleted.",
                        ),
                    );
                });
                var no = make("button", "btn btn-secondary btn-sm", "Keep it");
                no.type = "button";
                no.addEventListener("click", function () {
                    noteHost.innerHTML = "";
                });
                confirmRow.appendChild(yes);
                confirmRow.appendChild(no);
                note.appendChild(confirmRow);
            } else {
                note.appendChild(
                    make(
                        "p",
                        "wf-step-action-text",
                        action === "subscribe"
                              ? "Mock — not wired up. This would notify you about this " + (subscribableKind(edge) === "task" ? "task's runs" : "view's refreshes") + ", until you unsubscribe:"
                              : action === "unsubscribe"
                                ? "Mock — not wired up. This would stop notifying you about this " + (subscribableKind(edge) === "task" ? "task" : "view") + ":"
                                : action === "suspend"
                                  ? "Mock — not wired up. This would suspend the trigger; it stays in place and fires again once resumed:"
                                  : "Mock — not wired up. This would resume the trigger:",
                    ),
                );
                note.appendChild(
                    sqlBlock(stepActionStatement(edge, action, outcome)),
                );
            }
            noteHost.appendChild(note);
        }

        var run = make("button", "btn btn-primary btn-sm", "Run now");
        run.type = "button";
        run.title =
            "Fire this trigger now, as a write to " +
            shortName(edge.from.name) +
            " would — it " +
            (edge.kind.toLowerCase() === TASK_KIND ? "runs the task" : "refreshes the view") +
            " as " +
            (edge.runsAs || "the trigger's owner") +
            ". The minimum interval does not apply.";
        /* dispatch.opteryx's manual fire is a COMMIT-trigger route — it is
           addressed by the source dataset and refuses a trigger with none. A
           schedule or signal step is shown the control, disabled and saying
           why, rather than offered a click that can only fail. */
        if (isEventNode(edge.from)) {
            run.disabled = true;
            run.title =
                edge.from.kind === "schedule"
                    ? "This step fires on its schedule. Firing a scheduled trigger by hand isn't available here yet."
                    : "This step fires when the task is signalled. Firing it from here isn't available yet.";
        }
        run.addEventListener("click", function () {
            fireStep(edge, run, noteHost);
        });
        actions.appendChild(run);
        var paused = health === "suspended";
        /* SUSPEND, not "pause", because that is the word the statement uses
           (`ALTER TRIGGER … SUSPEND`) and the word this page already uses for
           the state it produces - a suspended step, a wf-wire--suspended wire.
           A button labelled "Pause" above SQL saying SUSPEND leaves the reader
           to guess they are the same thing. */
        /* Red outline, like Delete, and sat beside it: suspending is the other
           way this trigger stops running. It is the reversible one - kept, not
           dropped - so it is an outline next to Delete rather than a solid, and
           Resume drops back to a plain secondary because putting a trigger back
           into service destroys nothing. */
        var pause = make(
            "button",
            "btn btn-sm wf-step-actions__stop " +
                (paused ? "btn-secondary" : "btn-danger-outline"),
            "",
        );
        pause.innerHTML =
            icon(paused ? "play" : "pause", 14) +
            (paused ? "Resume" : "Suspend");
        pause.type = "button";
        pause.title = paused
            ? "Let this trigger fire again"
            : "Stop this trigger firing until it is resumed — it is kept, not dropped";
        pause.addEventListener("click", function () {
            showNote(paused ? "resume" : "suspend");
        });
        /* Subscribe only on a TASK. The engine's LISTEN takes a task and
           refuses anything else, so offering it on a view's refresh step would
           hand the reader a statement that fails — see the note under this
           page's limits. */
        var subKind = subscribableKind(edge);
        if (subKind) {
            var listening = listeningFor(edge);
            var thing = subKind === "task" ? "task" : "view";
            var doing = subKind === "task" ? "runs" : "refreshes";
            /* WHICH outcomes the subscription covers. The engine takes it as
               `LISTEN TO <task> FOR <outcome>` and there is no ALTER - changing
               it is UNLISTEN then LISTEN - so the choice belongs with the verb
               that creates the subscription, not somewhere after it.

               A menu rather than a select beside the button: the choice IS the
               action here, and a picker sitting next to a button leaves a
               reader to work out that the two are connected. Only when not
               already subscribed - UNLISTEN takes no FOR clause, so a menu on
               Unsubscribe would offer a choice the statement cannot carry. */
            var OUTCOMES = [
                // EVERYTHING first: it is what a bare LISTEN with no FOR clause
                // records, so the menu opens on the same answer the short
                // statement would give.
                ["EVERYTHING", "Every outcome", "Runs and failures"],
                ["ERROR", "Failures only", "When a run does not complete"],
                ["SUCCESS", "Successes only", "When a run completes"],
            ];

            var sub = make("button", "btn btn-secondary btn-sm", "");
            /* No separator between the glyph and the label: `.btn` is already
               inline-flex with its own 6px gap, so a space here is a third
               flex item and doubles the spacing. 14px against the button's
               12px text is the usual relationship for these outline icons -
               a glyph matched exactly to the cap height reads undersized. */
            sub.innerHTML =
                icon(listening ? "bellOff" : "bell", 14) +
                (listening ? "Unsubscribe" : "Subscribe") +
                (listening
                    ? ""
                    : '<span class="wf-caret">' + icon("chevron", 12) + "</span>");
            sub.type = "button";
            sub.title = listening
                ? "You are notified about this " + thing + "'s " + doing + " (" +
                  String(listening).toLowerCase() +
                  "). Stop being notified."
                : state.canSeeListeners
                  ? "Be notified about this " + thing + "'s " + doing
                  : "Be notified about this " + thing + "'s " + doing +
                    ". This deployment cannot say whether you already are.";

            if (listening) {
                sub.addEventListener("click", function () {
                    showNote("unsubscribe");
                });
                actions.appendChild(sub);
            } else {
                var host = make("span", "wf-menu-host", "");
                var menu = make("div", "wf-menu", "");
                menu.hidden = true;
                menu.setAttribute("role", "menu");
                sub.setAttribute("aria-haspopup", "menu");
                sub.setAttribute("aria-expanded", "false");

                function closeMenu() {
                    menu.hidden = true;
                    sub.setAttribute("aria-expanded", "false");
                    document.removeEventListener("click", onDocClick, true);
                    document.removeEventListener("keydown", onKey, true);
                    window.removeEventListener("scroll", closeMenu, true);
                    window.removeEventListener("resize", closeMenu);
                }
                function onDocClick(ev) {
                    if (!host.contains(ev.target)) closeMenu();
                }
                function onKey(ev) {
                    if (ev.key === "Escape") {
                        closeMenu();
                        sub.focus();
                    }
                }

                OUTCOMES.forEach(function (row) {
                    var item = make("button", "wf-menu__item", "");
                    item.type = "button";
                    item.setAttribute("role", "menuitem");
                    item.appendChild(document.createTextNode(row[1]));
                    item.appendChild(make("small", "", row[2]));
                    item.addEventListener("click", function () {
                        closeMenu();
                        showNote("subscribe", row[0]);
                    });
                    menu.appendChild(item);
                });

                /* Place the fixed menu against the button, flipping above it
                   when there is not room below. Read at OPEN time: the panel
                   scrolls and redraws, so a position computed when the row was
                   built would be stale by the time anyone clicked. */
                function placeMenu() {
                    var r = sub.getBoundingClientRect();
                    menu.style.left = r.left + "px";
                    menu.style.top = r.bottom + 4 + "px";
                    var h = menu.offsetHeight;
                    if (r.bottom + 4 + h > window.innerHeight && r.top - 4 - h > 0) {
                        menu.style.top = r.top - 4 - h + "px";
                    }
                }

                sub.addEventListener("click", function (ev) {
                    ev.stopPropagation();
                    if (menu.hidden) {
                        menu.hidden = false;
                        placeMenu();
                        sub.setAttribute("aria-expanded", "true");
                        // Capture phase, so a click anywhere - including on
                        // another step's controls - closes this menu before
                        // that click does its own work.
                        document.addEventListener("click", onDocClick, true);
                        document.addEventListener("keydown", onKey, true);
                        // A fixed menu does not travel with the content it is
                        // anchored to, so it is dismissed rather than left
                        // floating beside the wrong button.
                        window.addEventListener("scroll", closeMenu, true);
                        window.addEventListener("resize", closeMenu);
                    } else {
                        closeMenu();
                    }
                });

                host.appendChild(sub);
                host.appendChild(menu);
                actions.appendChild(host);
            }
        }
        /* Suspend rides with Delete at the right-hand end - the two ways this
           trigger stops running, kept together and away from the actions that
           make it do something. */
        actions.appendChild(pause);
        var del = make(
            "button",
            "btn btn-danger-outline btn-sm",
            "Delete",
        );
        del.type = "button";
        del.title = "Drop this trigger";
        del.addEventListener("click", function () {
            showNote("delete");
        });
        actions.appendChild(del);
        panel.appendChild(actions);
        panel.appendChild(noteHost);

        return panel;
    }

    /* The datasets a failed step has left behind.

       A failed fire means the target was not refreshed. Everything below it
       that has not fired SINCE that failure is then also sitting on old data,
       and the diagram boxes each of those in red — so a reader sees how far
       a failure reaches without tracing the wires by eye.

       The rule is "has not been updated since", not "descends from". A step
       further down that DID fire after the failure refreshed its target from
       whatever its source then held, so that target was updated — from stale
       input, but updated — and it is not boxed. A task's write is structural
       rather than a firing: a task that did not run wrote nothing, so what it
       writes is as stale as the task. */
    function staleNodes(comp) {
        var stale = new Map(); // node key -> the failed edge behind it
        function mark(node, cause, since) {
            if (stale.has(node.key)) return;
            stale.set(node.key, cause);
            node.out.forEach(function (e) {
                var fired = e.lastFiredAt
                    ? new Date(e.lastFiredAt).getTime()
                    : NaN;
                var firedAfter =
                    !isNaN(fired) && since != null && fired > since;
                if (e.kind === WRITES_KIND || !firedAfter)
                    mark(e.to, cause, since);
            });
        }
        comp.members.forEach(function (n) {
            n.out.forEach(function (e) {
                if (edgeState(e) !== "failed") return;
                var t = e.lastFiredAt
                    ? new Date(e.lastFiredAt).getTime()
                    : NaN;
                mark(e.to, e, isNaN(t) ? null : t);
            });
        });
        return stale;
    }

    /** The legend's mark, reused in the table and the relation rows so the
        wire colours have a text companion everywhere they appear. */
    function healthDot(health) {
        var dot = make("span", "wf-dot wf-dot--" + health);
        dot.setAttribute("aria-hidden", "true");
        return dot;
    }

    /* One card per chain.

       COLLAPSED WHEN THERE IS MORE THAN ONE. A workspace with a single chain
       is a page about that chain and opens showing it; a workspace with six
       is a page about which of the six you want, and six diagrams stacked
       above six tables is a scroll before it is an answer. Collapsed, the
       headers are the list: each names the dataset the chain starts from and
       carries its step count and its problems, which is exactly what the
       choice is made on.

       The body is built on FIRST OPEN, not built-then-hidden. Laying out a
       diagram nobody asked to see is cheap but not free, and the "Runs as"
       lookups behind it are a request per view — a page of shut cards should
       cost nothing but its two feeds. */
    function renderComponent(comp, collapsible) {
        var card = make("div", "wf-card");
        var open = !collapsible || state.expanded.has(comp.key);
        if (collapsible) card.classList.add("wf-card--collapsible");
        if (open) card.classList.add("is-open");

        // A button only when it does something. A single, always-open card
        // keeps a plain header rather than offering a control that cannot
        // change anything.
        var head = collapsible
            ? make("button", "wf-card-head wf-card-head--toggle")
            : make("div", "wf-card-head");
        var bodyId = "wf-card-body-" + comp.key.replace(/[^a-z0-9]+/gi, "-");
        if (collapsible) {
            head.type = "button";
            head.setAttribute("aria-expanded", open ? "true" : "false");
            head.setAttribute("aria-controls", bodyId);
            var chev = make("span", "wf-card-chevron");
            chev.innerHTML = icon("chevron", 15);
            chev.setAttribute("aria-hidden", "true");
            head.appendChild(chev);
        }
        /* Spans, not divs: the header is a <button> in the collapsible case
           and a button may only contain phrasing content. Same classes, so
           one set of styles covers both forms. */
        var title = make("span", "wf-card-title");
        var rootNames = comp.named
            .map(function (n) {
                return shortName(n.name);
            })
            .sort();
        title.textContent =
            rootNames.length === 1
                ? rootNames[0]
                : rootNames[0] + " and " + (rootNames.length - 1) + " more";
        head.appendChild(title);

        var summary = make("span", "wf-card-summary");
        summary.appendChild(
            make(
                "span",
                "wf-chip wf-chip--quiet",
                comp.edgeCount + (comp.edgeCount === 1 ? " step" : " steps"),
            ),
        );
        if (comp.failed.length) {
            var failedChip = make("span", "wf-chip wf-chip--failed");
            failedChip.innerHTML = icon("alert", 12);
            failedChip.appendChild(
                document.createTextNode(comp.failed.length + " failed"),
            );
            summary.appendChild(failedChip);
        }
        if (comp.suspended.length) {
            var suspChip = make("span", "wf-chip wf-chip--suspended");
            suspChip.innerHTML = icon("pause", 12);
            suspChip.appendChild(
                document.createTextNode(comp.suspended.length + " suspended"),
            );
            summary.appendChild(suspChip);
        }
        head.appendChild(summary);
        card.appendChild(head);

        var body = make("div", "wf-card-body");
        body.id = bodyId;
        card.appendChild(body);
        if (open) fillCardBody(body, comp);

        if (collapsible) {
            head.addEventListener("click", function () {
                var nowOpen = !state.expanded.has(comp.key);
                if (nowOpen) state.expanded.add(comp.key);
                else state.expanded.delete(comp.key);
                head.setAttribute("aria-expanded", nowOpen ? "true" : "false");
                card.classList.toggle("is-open", nowOpen);
                /* Shutting the card the selected node is in drops the
                   selection with it. Otherwise the page keeps every other
                   card faded around a highlight nobody can see any more. */
                if (
                    !nowOpen &&
                    state.selected &&
                    comp.members.some(function (n) {
                        return n.key === state.selected;
                    })
                ) {
                    selectNode(null);
                    return;
                }
                /* Toggled in place rather than through a full re-render: a
                   re-render rebuilds every other card too, and closing one
                   card would silently rebuild the diagram of the one you were
                   reading. The body is kept once built — reopening a card is
                   free, and it keeps its horizontal scroll position. */
                if (nowOpen && !body.firstChild) {
                    fillCardBody(body, comp);
                    resolveOwners();
                }
            });
        }

        return card;
    }

    /* Everything below a card's header: the diagram, the selected node's
       panel, and the step table. Split out so it can be built lazily. */
    function fillCardBody(body, comp) {
        var view = displayView(comp);
        var stale = staleNodes(comp);
        /* A component whose only steps run tasks we can't follow has nothing
           left to draw once the tasks are contracted out — one box and no
           wires, which says less than the step table underneath it. So the
           canvas is skipped rather than shown empty. */
        /* Read before the layout, because a stub takes room the layout has to
           allow for — not decoration painted on afterwards. */
        var stubs = stubsFor(view);
        var plan = view.edges.length ? layoutComponent(view, stubs) : null;
        if (plan) {

        // The canvas scrolls sideways on its own. A long chain must not widen
        // the page — a horizontally scrolling document would take the limits
        // section and the workspace nav with it.
        var canvas = make("div", "wf-canvas");
        var stage = make("div", "wf-stage");
        stage.style.width = plan.width + "px";
        stage.style.height = plan.height + "px";

        var paths = [];
        /* The wire of the OPEN ROW, if any. Drawn after every other wire so
           it sits on top where they cross, thicker, and with a trace
           running along it from source to sink — the table row and the
           wire are the same trigger, and this is what says so. */
        var activePaths = [];
        var active = { keys: new Set(), health: null };
        view.edges.forEach(function (edge) {
            var from = plan.positions.get(edge.from.key);
            var to = plan.positions.get(edge.to.key);
            if (!from || !to) return;
            var isActive =
                !!state.openStep &&
                !!edge.trigger &&
                stepKey(edge.trigger) === state.openStep;
            var x1 = from.x + NODE_W;
            var y1 = from.y + NODE_H / 2;
            var x2 = to.x;
            var y2 = to.y + NODE_H / 2;
            // Horizontal control points, so a wire leaves and arrives flat
            // and the curvature lives in the middle — the shape that reads
            // as "flows into" rather than as a connector.
            var bend = Math.max(34, (x2 - x1) * 0.45);
            var health = edgeState(edge);
            // A spliced wire counts as touching the task it runs through,
            // or selecting a task would fade the very wires it is on.
            var related =
                state.selected &&
                (edge.from.key === state.selected ||
                    edge.to.key === state.selected ||
                    (edge.via && edge.via.key === state.selected));
            var d =
                "M" +
                x1 +
                "," +
                y1 +
                " C" +
                (x1 + bend) +
                "," +
                y1 +
                " " +
                (x2 - bend) +
                "," +
                y2 +
                " " +
                x2 +
                "," +
                y2;
            var cls =
                "wf-wire wf-wire--" +
                health +
                (state.selected ? (related ? " is-related" : " is-faded") : "");
            if (!isActive) {
                paths.push('<path class="' + cls + '" d="' + d + '"/>');
                return;
            }
            active.keys.add(edge.from.key);
            active.keys.add(edge.to.key);
            active.health = health;
            activePaths.push(
                '<path class="' + cls + ' is-active" d="' + d + '"/>',
            );
            /* The trace: a short dash in the wire's colour, run along the
               same path. pathLength="100" normalises the dash arithmetic so
               the CSS need not know how long any wire is. Reduced-motion
               users get the thick wire and no trace — see the CSS. */
            activePaths.push(
                '<path class="wf-wire-trace wf-wire--' +
                    health +
                    '" pathLength="100" d="' +
                    d +
                    '"/>',
            );
        });

        /* The steps this card cannot draw, drawn as an end without a
           beginning: a short wire out of the node's edge into a box that
           counts them and says which workspace records them. Deliberately
           NOT a ghost box for the far dataset — that dataset is a chain of
           its own with a card of its own, and importing it would merge two
           workspaces into one drawing. The wire is the claim ("something
           feeds this"), the box is where to go for it.

           Drawn beside the node — see STUB_OUT_GAP — on a horizontal wire
           from its right edge, because there is no real node in this
           component past it to be mistaken for one. */
        var stubChips = [];
        stubs.forEach(function (sides, key) {
            var at = plan && plan.positions.get(key);
            if (!at) return;
            if (sides.out.length && at.outAt) {
                var wireY = at.y + NODE_H / 2;
                var outHealth = stubHealth(sides.out);
                paths.push(
                    '<path class="wf-wire wf-wire--' +
                        outHealth +
                        (state.selected && state.selected !== key
                            ? " is-faded"
                            : "") +
                        '" d="M' +
                        (at.x + NODE_W) +
                        "," +
                        wireY +
                        " L" +
                        at.outAt.x +
                        "," +
                        wireY +
                        '"/>',
                );
                stubChips.push(outStubBox(key, sides, at.outAt));
            }
        });

        var wires = document.createElementNS(
            "http://www.w3.org/2000/svg",
            "svg",
        );
        wires.setAttribute("class", "wf-wires");
        wires.setAttribute("width", String(plan.width));
        wires.setAttribute("height", String(plan.height));
        // Decorative: the same relationships are in the node text and the step
        // table, which a screen reader reads in order.
        wires.setAttribute("aria-hidden", "true");
        /* No arrowheads, and no <defs> at all. Layering is longest-path, so
           every edge necessarily lands in a strictly later column and the
           whole diagram reads left to right — an arrow at each end restated
           what the layout already guarantees, on every wire. Dropping them
           also removed the need for per-card unique marker ids: several cards
           render into one document and `url(#id)` resolves to the FIRST match
           in it, so shared ids had every card's arrowheads pointing at the
           first card's marker. A feature that isn't there can't have that bug. */
        wires.innerHTML = paths.concat(activePaths).join("");
        stage.appendChild(wires);

        plan.positions.forEach(function (at) {
            stage.appendChild(nodeBox(at.node, at, stale, active));
        });
        stubChips.forEach(function (chip) {
            stage.appendChild(chip);
        });

        canvas.appendChild(stage);
        body.appendChild(canvas);
        }

        /* No panel between the diagram and the table any more. Selecting a
           node filters the table; the thing that OPENS is a row of the
           table, and it opens in place — see stepPanel. */
        body.appendChild(stepTable(comp));

        /* After the card is drawn, never before: the stubs fill in as the
           per-node reads arrive, and nothing here waits on them. */
        loadProvenance(view);
    }

    /* The expanded half of a task node: the statement it runs, and the two
       facts that live nowhere else — whether it is suspended, and how far its
       incremental window has got. Both come from the task's own single-row
       read; neither is in information_schema.triggers. */
    function taskPanel(node) {
        var panel = make("div", "wf-task-panel");

        var detail = state.taskDetail.get(node.key);
        if (detail === undefined) {
            panel.appendChild(make("p", "loading-text text-sm", "Loading…"));
            return panel;
        }
        if (detail instanceof Error) {
            panel.appendChild(
                make(
                    "p",
                    "text-sm wf-task-error",
                    "We couldn't load this task's details just now.",
                ),
            );
            return panel;
        }
        if (detail === null) {
            panel.appendChild(
                make(
                    "p",
                    "text-sm wf-task-error",
                    "The service returned no definition for this task.",
                ),
            );
            return panel;
        }

        // `suspended_at` is a real column on the task's row and it is the ONE
        // suspension flag any feed here exposes. It is also, at the time of
        // writing, never set: nothing in the catalog writes `suspended-at-ms`
        // on a task document — suspension is expressed on the TRIGGER, which
        // this feed does not carry. Read anyway, so the day it starts being
        // written this page shows it without a change.
        if (detail.suspended_at) {
            var susp = make("p", "wf-task-suspended");
            susp.innerHTML = icon("alert", 14);
            susp.appendChild(
                document.createTextNode(
                    " Suspended" +
                        (detail.suspended_by ? " by " + detail.suspended_by : "") +
                        " — it will not run until it is resumed.",
                ),
            );
            panel.appendChild(susp);
        }

        var dl = make("dl", "wf-task-facts");
        function fact(label, value) {
            if (!value) return;
            dl.appendChild(make("dt", null, label));
            dl.appendChild(make("dd", null, value));
        }
        fact("Created by", detail.created_by);
        fact("Created", fmtDate(detail.created_at));
        fact("Last changed by", detail.last_updated_by);
        fact("Last run", fmtDate(detail.last_fired_at) || "Never");
        fact("Last run status", detail.last_fired_status);
        // A version number, not a time: the point the last SUCCESSFUL run
        // consumed to, stamped only on success so a gap behind a failed run
        // stays visible. Shown because "processed up to" is the only progress
        // signal an incremental task has.
        if (detail.last_window_to != null)
            fact("Processed up to version", String(detail.last_window_to));
        if (dl.childNodes.length) panel.appendChild(dl);

        if (detail.statement) {
            panel.appendChild(make("div", "wf-task-label", "Statement"));
            var block = make("div", "sql-block");
            var pre = make("pre", "sql-block-pre");
            var pretty =
                typeof OpteryxSql !== "undefined"
                    ? OpteryxSql.format(detail.statement)
                    : String(detail.statement);
            if (typeof OpteryxSql !== "undefined" && OpteryxSql.highlightHtml) {
                pre.innerHTML = OpteryxSql.highlightHtml(pretty);
            } else {
                pre.textContent = pretty;
            }
            block.appendChild(pre);
            panel.appendChild(block);
        }

        var link = document.createElement("a");
        link.className = "wf-task-link";
        link.href = datasetUrl(node.name);
        link.textContent = "Open this task";
        panel.appendChild(link);

        return panel;
    }

    /* A node selection is a FILTER, nothing more: the table narrows to the
       steps into and out of it and the diagram fades to the same
       neighbourhood. It opens no panel — the panel belongs to a trigger, and
       a trigger is a row of the table. */
    function selectNode(key) {
        if (!key || state.selected === key) {
            state.selected = null;
        } else {
            state.selected = key;
        }
        render();
        resolveOwners();
    }

    /* Objects that COULD be in a workflow and aren't.
     *
     * A materialized view with no trigger pointing at it is the failure this
     * section exists for: it stays queryable and stops refreshing, which is
     * how the platform expresses "paused" and is indistinguishable, from a
     * query, from a view whose sources have simply gone quiet. A task with no
     * trigger is a milder version of the same thing — it works, it just only
     * ever runs when someone runs it by hand.
     *
     * Derived from the two feeds alone: an object in the service document, of
     * one of those two kinds, in this workspace, that is not the target of any
     * trigger row. No extra requests. */
    function unwired(graph) {
        var targeted = new Set();
        graph.edges.forEach(function (e) {
            targeted.add(e.to.key);
        });
        var out = [];
        state.objects.forEach(function (obj, key) {
            if (key.split(".")[0] !== state.workspace) return;
            if (obj.kind !== "materialized-view" && obj.kind !== "task") return;
            if (targeted.has(key)) return;
            out.push(obj);
        });
        return out.sort(function (a, b) {
            return a.name.localeCompare(b.name);
        });
    }

    function render() {
        var nav = el("workspace-nav");
        nav.innerHTML = "";
        answerableWorkspaces().forEach(function (ws) {
            var li = document.createElement("li");
            var btn = make(
                "button",
                "section-btn" + (ws === state.workspace ? " active" : ""),
            );
            var mark = make("span", "nav-icon");
            mark.style.setProperty("--nav-icon", "url('/icons/database.svg')");
            btn.appendChild(mark);
            btn.appendChild(document.createTextNode(ws));
            /* The catalog mark, exactly as permissions.html's rail carries
               it. Every workspace in this list is on Opteryx's own storage,
               so in practice this draws nothing — it stays because kindOf()
               is silent until control.opteryx answers, and on that first
               paint a workspace with a mark is one that is about to leave the
               list. Keeping it means the mark and the disappearance agree
               rather than the row simply vanishing unexplained.

               markEl(), not markHtml(): this render builds nodes, and the
               element form sets the icon URL through the CSSOM instead of
               interpolating a server-supplied kind into a style attribute. */
            var marks = window.OpteryxCatalogMarks;
            // markElFor resolves the observed server with the kind, so a
            // workspace on CockroachDB is not marked by its wire protocol. A
            // workspace whose catalog we may not read is simply unmarked.
            // Opteryx-storage rows stay unmarked here: that is every row, so
            // a mark on each would say nothing.
            var mark =
                marks && marks.markElFor && !(marks.isNative && marks.isNative(ws))
                    ? marks.markElFor(ws, "nav-mark")
                    : null;
            if (mark) {
                btn.appendChild(mark);
            }
            btn.addEventListener("click", function () {
                selectWorkspace(ws);
            });
            li.appendChild(btn);
            nav.appendChild(li);
        });

        var host = el("workflows-host");
        host.innerHTML = "";

        if (!state.workspace) {
            /* Three different nothings, and they are not interchangeable.
               "You can't read any datasets" is an access answer; "every
               workspace you can read is on somebody else's catalog" is a
               structural one; and "you can read them but you don't administer
               any of them" is a third — the common case, since every row on
               this page needs AUTOMATE and reading a workspace confers none.
               Saying the wrong one of these tells a reader their workspaces
               have no automation when the truth is that they cannot see it. */
            var native = state.workspaces.filter(function (ws) {
                return !externalCatalogKind(ws);
            });
            var message;
            if (!state.workspaces.length) {
                message = "No workspaces with datasets you can read.";
            } else if (!native.length) {
                message =
                    "None of your workspaces store their datasets in Opteryx. A trigger fires on a commit to a dataset Opteryx stores, so a workspace backed by another catalog can't have a workflow — there is nothing to show, and nothing that could be set up.";
            } else {
                message =
                    "Tasks and triggers are visible to a workspace's owners. You can read datasets in these workspaces, but you don't own any of them, so there is nothing here for you to see or set up — ask an owner if you need access.";
            }
            host.appendChild(make("p", "loading-text text-sm", message));
            return;
        }

        if (state.loading) {
            host.appendChild(make("p", "loading-text text-sm", "Loading…"));
            return;
        }

        /* An external catalog gets an explanation instead of an empty
           "Tasks & triggers" heading. The ordinary empty state — "nothing in this
           workspace fires anything else" — would be a quiet lie here: it
           reads as "you haven't set any up yet", when the truth is that none
           can exist. Same rule as the limits section at the foot of the page:
           name the reason rather than render a blank and let the reader
           supply the wrong one. */
        var external = externalCatalogKind(state.workspace);
        if (external && !answerableWorkspaces().length) {
            /* Every workspace turned out to be external, so the nav is empty
               and this one is only still selected because it was selected
               before the catalogs were known. Answering about it alone would
               invite clicking the next one, and there is no next one. */
            host.appendChild(
                make(
                    "p",
                    "loading-text text-sm",
                    "None of your workspaces store their datasets in Opteryx. A trigger fires on a commit to a dataset Opteryx stores, so a workspace backed by another catalog can't have a workflow — there is nothing to show, and nothing that could be set up.",
                ),
            );
            return;
        }
        if (external) {
            var extSection = make("div", "settings-section");
            extSection.appendChild(make("h3", null, "No tasks or triggers here"));
            var marksApi = window.OpteryxCatalogMarks;
            var kindName = marksApi ? marksApi.labelFor(external) : external;
            extSection.appendChild(
                make(
                    "p",
                    "section-desc",
                    "This workspace's datasets live in " +
                        kindName +
                        ", not in Opteryx's own storage. A trigger fires on a commit to a dataset Opteryx stores, so nothing here can refresh a view or run a task — there is nothing to show, and nothing that could be set up.",
                ),
            );
            host.appendChild(extSection);
            return;
        }

        if (state.error) {
            var errBox = make("p", "error-bar");
            errBox.textContent =
                "We couldn't read the triggers for this workspace. " +
                (state.error.message || "");
            host.appendChild(errBox);
            return;
        }

        var graph = buildGraph(state.workspace, state.triggers, state.tasks);
        // Published so selectNode() can resolve a key without rebuilding.
        state.graph = graph;
        var comps = components(graph).sort(function (a, b) {
            // Chains that have gone wrong first, then the longest, then by
            // name: the page is read top-down and the top is where the
            // attention should land.
            if (!!b.failed.length !== !!a.failed.length)
                return b.failed.length - a.failed.length;
            if (!!b.suspended.length !== !!a.suspended.length)
                return b.suspended.length - a.suspended.length;
            if (b.edgeCount !== a.edgeCount) return b.edgeCount - a.edgeCount;
            return a.named[0].name.localeCompare(b.named[0].name);
        });

        /* A stub was followed into this workspace: open the card the dataset
           sits in and select it, so the reader lands on the other half of the
           chain they were looking at rather than on a list of cards they now
           have to find it in. */
        if (state.pendingSelect) {
            var wanted = state.pendingSelect;
            state.pendingSelect = null;
            var holder = comps.filter(function (c) {
                return c.members.some(function (n) {
                    return n.key === wanted;
                });
            })[0];
            if (holder) {
                state.expanded.add(holder.key);
                state.selected = wanted;
                state.scrollToSelected = true;
            }
        }

        var section = make("div", "settings-section");
        var headRow = make("div", "section-header-row");
        var headLeft = document.createElement("div");
        headLeft.appendChild(make("h3", null, "Tasks & triggers"));
        headLeft.appendChild(
            make(
                "p",
                "section-desc",
                comps.length
                    ? "Each card is one chain of work that fires together. A step runs when the dataset before it takes a write, or when its schedule comes due." +
                      (comps.length > 1 ? " Open one to see its steps." : "")
                    : "",
            ),
        );
        headRow.appendChild(headLeft);
        section.appendChild(headRow);

        /* Colours with non-obvious meanings, said once. Two lines: the wire
           states, then the two marks that sit on NODES rather than wires. */
        if (comps.length) {
            var legend = make("div", "wf-legend");
            /* Two lines, not one wrapped run: the box marks belong to nodes
               rather than wires, and reading them as a continuation of the
               dot row was the whole problem with letting a single row wrap
               wherever it happened to. */
            var dotRow = make("div", "wf-legend-row");
            [
                ["ok", "fired"],
                ["idle", "never fired"],
                ["suspended", "suspended"],
                ["throttled", "throttled"],
                ["failed", "failed"],
            ].forEach(function (pair) {
                var item = make("span", "wf-legend-item");
                item.appendChild(healthDot(pair[0]));
                item.appendChild(document.createTextNode(pair[1]));
                dotRow.appendChild(item);
            });
            legend.appendChild(dotRow);
            var markRow = make("div", "wf-legend-row");
            /* The one mark that is on a NODE rather than a wire: a dataset
               nothing has refreshed since a step above it failed. */
            var staleItem = make("span", "wf-legend-item");
            var swatch = make("span", "wf-legend-swatch wf-legend-swatch--stale");
            swatch.setAttribute("aria-hidden", "true");
            staleItem.appendChild(swatch);
            staleItem.appendChild(
                document.createTextNode("not refreshed since a failure upstream"),
            );
            markRow.appendChild(staleItem);
            /* The other mark on a node rather than a wire. Triggers are
               readable one workspace at a time, so a chain that crosses a
               boundary is only ever half a chain here - the dotted box says
               which end of it this page can speak for. */
            var foreignItem = make("span", "wf-legend-item");
            var foreignSwatch = make(
                "span",
                "wf-legend-swatch wf-legend-swatch--foreign",
            );
            foreignSwatch.setAttribute("aria-hidden", "true");
            foreignItem.appendChild(foreignSwatch);
            foreignItem.appendChild(
                document.createTextNode("in another workspace"),
            );
            markRow.appendChild(foreignItem);
            /* The stub. Named in the legend because a wire that ends in mid
               air is the one mark here that could be read as a drawing
               error rather than as a statement. */
            var stubItem = make("span", "wf-legend-item");
            var stubSwatch = make("span", "wf-legend-swatch wf-legend-swatch--stub");
            stubSwatch.setAttribute("aria-hidden", "true");
            stubItem.appendChild(stubSwatch);
            stubItem.appendChild(
                document.createTextNode("steps recorded in another workspace"),
            );
            markRow.appendChild(stubItem);
            legend.appendChild(markRow);
            section.appendChild(legend);
        }

        if (state.truncated) {
            section.appendChild(
                make(
                    "p",
                    "notice",
                    "The service cut this trigger listing short, so some steps are missing from the chains below. A missing step looks like a dataset nothing depends on — treat this page as incomplete until it loads in full.",
                ),
            );
        }

        if (!comps.length) {
            section.appendChild(
                make(
                    "p",
                    "section-desc",
                    "Nothing in this workspace fires anything else. Materialized views refresh, and tasks run, when a trigger is attached to the dataset whose writes should set them off — or, for a task, to a schedule.",
                ),
            );
        } else {
            var list = make("div", "wf-list");
            // One chain is the page; several are a list to choose from.
            var collapsible = comps.length > 1;
            comps.forEach(function (comp) {
                list.appendChild(renderComponent(comp, collapsible));
            });
            section.appendChild(list);
        }
        host.appendChild(section);

        var orphans = unwired(graph);
        if (orphans.length) {
            var orphanSection = make("div", "settings-section");
            orphanSection.appendChild(make("h3", null, "Not wired to anything"));
            orphanSection.appendChild(
                make(
                    "p",
                    "section-desc",
                    "These exist and are queryable, but no trigger points at them — a view here never refreshes on its own, and a task here only runs when somebody runs it. This isn't the platform's pause: a suspended trigger still exists and resumes with ALTER TRIGGER … RESUME. These have no trigger to resume.",
                ),
            );
            var ul = make("ul", "token-list wf-orphans");
            orphans.forEach(function (obj) {
                var li = make("li", "token-row");
                var info = make("div", "token-row-info");
                var glyph = make("span", "wf-node-icon wf-node-icon--" + obj.kind);
                glyph.appendChild(objectIcon(obj.kind, 15));
                info.appendChild(glyph);
                var a = document.createElement("a");
                a.className = "token-name";
                a.href = datasetUrl(obj.name);
                a.textContent = obj.name;
                info.appendChild(a);
                li.appendChild(info);
                li.appendChild(make("span", "wf-kind", KIND_LABEL[obj.kind]));
                ul.appendChild(li);
            });
            orphanSection.appendChild(ul);
            host.appendChild(orphanSection);
        }

        /* After the page is drawn, never before: the identities fill in as
           they arrive and nothing waits on them. */
        resolveOwners();
        prefetchRunHistory(graph);

        // Arriving from a stub in another workspace: the card is open and the
        // dataset selected, but both may be well below the fold.
        if (state.scrollToSelected) {
            state.scrollToSelected = false;
            var landed = host.querySelector("[data-wf-landed]");
            if (landed && landed.scrollIntoView)
                landed.scrollIntoView({ block: "center" });
        }
    }

    async function selectWorkspace(ws) {
        state.workspace = ws;
        state.loading = true;
        state.error = null;
        state.selected = null;
        var url = new URL(window.location.href);
        url.searchParams.set("workspace", ws);
        window.history.replaceState(null, "", url.pathname + url.search);
        /* No request at all for an external catalog. Not just cosmetic: this
           is the most expensive read in the information schema (one catalog
           round trip per dataset in the workspace), and here it is guaranteed
           to come back empty. */
        if (externalCatalogKind(ws)) {
            state.triggers = [];
            state.tasks = [];
            state.listeners = [];
            state.canSeeListeners = false;
            state.truncated = false;
            state.loading = false;
            render();
            return;
        }
        render();
        try {
            /* All three feeds at once: they are independent reads of the same
               workspace and the graph needs the first two before it can be
               drawn; the third only decorates it. */
            var pair = await Promise.all([
                fetchTriggers(ws),
                fetchTasks(ws),
                fetchListeners(ws),
            ]);
            var res = pair[0];
            var tasks = pair[1];
            var listeners = pair[2];
            state.triggers = res.rows;
            state.truncated = res.truncated;
            state.tasks = tasks.rows;
            state.listeners = listeners.rows;
            state.canSeeListeners = listeners.available;
        } catch (err) {
            state.triggers = [];
            state.tasks = [];
            state.listeners = [];
            state.canSeeListeners = false;
            state.truncated = false;
            state.error = err instanceof Error ? err : new Error(String(err));
            if (isDebug) console.debug("triggers failed", ws, err);
        }
        state.loading = false;
        render();
    }

    async function boot() {
        try {
            if (window.opteryxSessionReady) await window.opteryxSessionReady;
        } catch (e) {
            /* session-boot bounces to login itself */
        }
        /* The caller's own grants, alongside the object listing rather than
           after it: the nav cannot be drawn correctly without both, and they
           are independent reads of two services. loadAutomateScopes never
           rejects — it settles to "unknown" and fails open — so this cannot
           turn a working page into a failed one. */
        var scopesLoaded = loadAutomateScopes();
        try {
            state.objects = await fetchObjects();
            await scopesLoaded;
        } catch (err) {
            el("page-loading").classList.add("hidden");
            el("page-content").classList.remove("hidden");
            var host = el("workflows-host");
            host.innerHTML = "";
            host.appendChild(
                make(
                    "p",
                    "error-bar",
                    "We couldn't list your datasets just now. This is usually temporary — try again in a moment.",
                ),
            );
            return;
        }

        var seen = {};
        state.objects.forEach(function (obj, key) {
            seen[key.split(".")[0]] = true;
        });
        state.workspaces = Object.keys(seen).sort();

        el("page-loading").classList.add("hidden");
        el("page-content").classList.remove("hidden");

        /* Identify the catalogs off the critical path, then redraw. Deferred
           rather than awaited, deliberately: this module never blocks a paint
           and is silent on failure, and the gate it feeds fails open — so the
           worst case is that an external workspace is briefly offered and
           then answers "no workflows here" a beat later, rather than the page
           waiting on control.opteryx before it can show anything.

           Within a session the answer is already in sessionStorage and this
           costs nothing — a workspace's catalog is fixed when the workspace
           is created and can never change, which is what makes that cache
           honest rather than a bet. */
        var marks = window.OpteryxCatalogMarks;
        if (marks) {
            marks.refreshWhenIdle(state.workspaces, function () {
                /* The selected workspace may have just turned out to be
                   external — in which case it is no longer in the list at
                   all, and leaving it selected would leave the page showing
                   a workspace nothing points at. Move to the first one that
                   can be answered; if none can, the empty state above says
                   why. This re-runs the gate, not only the nav marks. */
                var answerable = answerableWorkspaces();
                if (
                    state.workspace &&
                    answerable.indexOf(state.workspace) === -1
                ) {
                    if (answerable.length) {
                        selectWorkspace(answerable[0]);
                        return;
                    }
                    state.workspace = null;
                }
                render();
            });
        }

        var wanted = String(params.get("workspace") || "").toLowerCase();
        /* Chosen from the ANSWERABLE list, not from every workspace in the
           service document. A workspace this caller only reads is not on this
           page at all (see answerableWorkspaces), so opening on it — whether
           from `?workspace=` or just by being first alphabetically — would
           select a workspace the nav does not list and then query it for rows
           the engine will never return. */
        var openable = answerableWorkspaces();
        var initial = openable.indexOf(wanted) !== -1 ? wanted : openable[0];
        if (!initial) {
            render();
            return;
        }
        await selectWorkspace(initial);
    }

    // ✕ — the shared close, see return-to.js.
    window.OpteryxReturnTo.bindClose("close-btn");

    boot();
})();
