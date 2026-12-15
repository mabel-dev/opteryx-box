"""What the box's Studio is made of, stated explicitly.

Every entry is checked against the source tree at build time and the build FAILS if
one no longer matches. That is the whole point: a trim that silently no-ops is how
you ship a Studio with a live "Billing" link that 404s, and nobody notices until a
user clicks it.
"""

# Copied wholesale. Anything not listed here does not reach the image.
INCLUDE_DIRS = [
    "css",
    # The webfonts style.css declares. Missing them is not fatal -- the browser
    # falls back -- but every page load 404s three times and the type is wrong.
    "fonts",
    "icons",
    "img",
    "js",
    "vendor",
]

INCLUDE_FILES = [
    "studio/index.html",
    "404.html",
    "50x.html",
    "sql-reference.html",
]

# Dropped from the copied directories. Each is a feature the box does not have, and
# shipping its script would mean shipping a UI that calls a service that isn't there.
EXCLUDE_FILES = [
    "js/billing-client.js",
    "js/service-accounts.js",
    "js/access-list.js",
    "js/link-account.js",
    "js/upload-drawer.js",
    "js/upload-drawer-v2.js",
    "js/upload-contract.js",
    "js/catalog-marks.js",
    "js/dev-mock.js",
    "js/system-status.js",
    # "Load sample data" copies TPC-H from the fleet's bucket into a workspace the
    # caller owns. The box is read-only and has neither.
    "js/load-sample.js",
    # The notifications bell polls control.opteryx.app with the signed-in
    # token. A box must never send its token to the fleet, and has no feed.
    "js/notifications.js",
    # "Connect a bucket" stores secrets and creates tables: a read-only box
    # with no secret store can do neither.
    "js/connect-bucket.js",
    # "Open in Excel / Power BI" hands out an OData feed of a query's rows,
    # which needs the entity-set read and $translate the box does not serve.
    "js/spreadsheet-connect.js",
]

# Elements removed from studio/index.html by id. These are the user-menu entries for
# features the box does not have.
STRIP_ELEMENT_IDS = [
    # User-menu entries for services the box does not have.
    "billing-btn",
    "service-accounts-btn",
    "permissions-btn",
    "sys-status-btn",
    # Upload. The box is READ-ONLY: opteryx-iceberg is Tier 1. Leaving the rail
    # button and its drawer in place with the scripts stripped produced a drawer
    # that opened onto nothing -- worse than not offering it, because it looks
    # like a feature that broke rather than one that was never there.
    "rail-upload",
    "drawer-upload",
    # The AI assistant talks to agent.opteryx, which the box does not run.
    "rail-assistant",
    "drawer-assistant",
    # Saved query variables. The fleet stores these per-identity in Firestore
    # behind /api/v1/variables; the box has no such endpoint, so the panel could
    # only ever show an error. `:name` parameters still work -- a caller passes
    # them with the statement -- there is just nowhere to save one.
    "rail-variables",
    "pane-variables",
    # The execution-plan tab. It draws the plan DAG from `edges` and `sensor_data`,
    # which the box's results do not carry, so it renders an empty panel.
    "tab-graph",
    "execution-graph-panel",
    # The trace tab. Gated on `has_trace`, which is always false here because the
    # box never arms the engine's native tracer -- so the tab could never appear.
    # Removed rather than left permanently hidden.
    "tab-trace",
    "trace-panel",
    # Writes. The box is read-only over its catalog, and "Save as dataset"
    # posts to jobs.opteryx.app by a hard-coded URL besides.
    "save-as-dataset-btn",
    "save-as-view-btn",
    # The OData-feed dialog (spreadsheet-connect.js, excluded above).
    "connect-tool-btn",
    # The bucket drawer and its rail button (connect-bucket.js, excluded above).
    "rail-bucket",
    "drawer-bucket",
]

# Elements removed by attribute rather than id -- the settings nav buttons carry
# `data-section` and no id of their own. Same rule: the build fails if one stops
# matching, because a nav button left pointing at a removed section is a dead link.
# Nothing is currently removed by attribute: the settings page, which was the only
# thing needing it, is now generated rather than trimmed. The mechanism stays for
# the next page that needs it.
STRIP_ELEMENT_ATTRS = [
    # The notifications bell (notifications.js, excluded above). Its wrapper
    # carries a class and no id.
    ("class", "notif-host"),
]

# <script src="..."> tags removed from every page, matched on substring. A page that
# keeps the tag for a file EXCLUDE_FILES deleted would 404 on load.
# Only files the KEPT pages actually reference belong here. The upload, service-
# account and access-list scripts are deleted by EXCLUDE_FILES but referenced only
# by pages the box does not ship, so listing them here would fail the build for the
# wrong reason.
STRIP_SCRIPT_SRCS = [
    "billing-client.js",
    "catalog-marks.js",
    "dev-mock.js",
    "system-status.js",
    "load-sample.js",
    "notifications.js",
    "connect-bucket.js",
    "spreadsheet-connect.js",
]

STRIP_STYLE_HREFS = [
    "upload-drawer.css",
]


# Literal rewrites applied to the copied JS.
#
# EMPTY, and that is the goal reached rather than a gap. `app.js` used to hardcode
# four fleet endpoints with no runtime configuration, so the box patched them here.
# It now reads `window.OPTERYX_CONFIG` like `sql_ide.js` and `token_manager.js`
# already did, so `config.js` alone is enough and there is nothing left to rewrite.
#
# The mechanism stays: it is the right home for the next literal upstream grows,
# and it fails the build rather than rotting.
REWRITES = [
    # --- History lives in the tab ----------------------------------------------
    # Results are not stored, so Recent Queries lists this tab's runs (answered
    # by box-adapter.js), not ten days of server-side history.
    (
        "js/sql_ide.js",
        "const RETENTION_LINE = `Query history is kept for ${RESULT_RETENTION_DAYS} days.`;",
        'const RETENTION_LINE = "Results are not stored: this lists queries run in this tab.";',
    ),
    (
        "studio/index.html",
        "Query history is kept for 10 days.",
        "Results are not stored: this lists queries run in this tab.",
    ),
    # --- Sign-out stays on the frontend ---------------------------------------
    # The fleet's auth service ends a server-side session at /logout. The box
    # has none -- its tokens are stateless and app.js has just cleared them --
    # and the backend is on another origin, so navigating there lands on a 404.
    (
        "js/app.js",
        "window.location.href = `${authBaseURL}/logout`;",
        'window.location.href = "/login.html";',
    ),
    # --- The details pane reads the box's $metadata, not the fleet's ----------
    # Both reads hard-code odata.opteryx.app rather than reading config, so a
    # box's details pane asked the FLEET about the box's datasets -- with the
    # box's token -- and showed nothing. Pointed at ODATA_BASE_URL like every
    # other odata read in Studio.
    (
        "js/sql_ide.js",
        "const odataUrl = `https://odata.opteryx.app/api/v4/${enc(workspace)}/${enc(schema)}/${enc(table)}/$metadata`;",
        "const odataUrl = `${OPTERYX_CONFIG.ODATA_BASE_URL}/${enc(workspace)}/${enc(schema)}/${enc(table)}/$metadata`;",
    ),
    (
        "js/sql_ide.js",
        "`https://odata.opteryx.app/api/v4/${enc(workspace)}/${enc(schema)}/${enc(table)}`,",
        "`${OPTERYX_CONFIG.ODATA_BASE_URL}/${enc(workspace)}/${enc(schema)}/${enc(table)}`,",
    ),
    # Studio's own copy still advertises the panels this build removes. The markup
    # is gone but the prose lives in sql_ide.js, so a user is told to look at an
    # "Explain" (execution plan) tab that is not there, and offered a tour of Upload and
    # Variables. Text that describes a UI the user cannot see is its own kind of
    # broken.
    (
        "js/sql_ide.js",
        "<strong>Explain</strong>, <strong>Details</strong> and <strong>Chart</strong>\n          fill in at the same time.",
        "<strong>Details</strong> and <strong>Chart</strong>\n          fill in at the same time.",
    ),
    (
        "js/sql_ide.js",
        '${guideRow("variables", "Variables", "Save a value once and reference it in SQL with :name, instead of retyping it every query.")}\n          ',
        "",
    ),
    (
        "js/sql_ide.js",
        '${guideRow("upload", "Upload", "Bring your own CSV, JSON, or Parquet file and query it like any other dataset.")}\n          ',
        "",
    ),
    (
        # The "Run your first query" copy, same problem.
        "js/sql_ide.js",
        "Rows land in this tab. <strong>Explain</strong> shows how Opteryx answered it,\n          <strong>Details</strong> shows timings and how much data was scanned, and\n          <strong>Chart</strong> plots any numeric columns it returned.",
        "Rows land in this tab. <strong>Details</strong> shows timings and how much data was\n          scanned, and <strong>Chart</strong> plots any numeric columns it returned.",
    ),
    (
        # index.html lazy-loads the uploader on demand. The file is deleted, so
        # without this the page 404s reaching for a drawer that is not there.
        "studio/index.html",
        'loadScript("/js/upload-drawer-v2.js", null, "module");',
        "/* upload removed: the box is read-only */",
    ),
    (
        # The status dot polls a per-service health summary across the fleet's
        # hosts. There is one process here.
        "js/sql_ide.js",
        '${guideRow("status", "Status", "A dot showing platform health — click it for a per-service summary. While queries run, a spinner beside it counts them.")}\n          ',
        "",
    ),
    # --- Examples point at the box's own data --------------------------------
    # Studio's default query and its "Run example" cards name opteryx.app's
    # `public.*` datasets, which a box does not have, so a first visitor's first
    # Run failed. Both now read from config.js first (OPTERYX_DEFAULT_QUERY,
    # OPTERYX_SAMPLE_QUERIES, written by build_ui.py), keeping upstream's as the
    # fallback. A deployment with its own datasets changes them there.
    (
        "js/sql_ide.js",
        'const DEFAULT_QUERY =\n        "SELECT\\n  *\\nFROM\\n  public.examples.planets\\nLIMIT\\n  50;";',
        'const DEFAULT_QUERY = window.OPTERYX_DEFAULT_QUERY ||\n        "SELECT\\n  *\\nFROM\\n  public.examples.planets\\nLIMIT\\n  50;";',
    ),
    (
        "js/sql_ide.js",
        "const sampleQueries = [",
        "const sampleQueries = window.OPTERYX_SAMPLE_QUERIES || [",
    ),
    # --- Home tabs -------------------------------------------------------------
    # "Your data" is upload, object storage, CTAS and usage against an allowance;
    # "Grow" is the hosted product's onboarding. The box has none of it. The
    # panels are still built (hidden, and only ever shown by their tab), so
    # removing the tabs is enough and nothing that refreshes them breaks.
    (
        "js/sql_ide.js",
        '      { key: "data", label: "Your data" },\n      { key: "grow", label: "Grow" },\n',
        "",
    ),
    # --- No personal workspace -------------------------------------------------
    # The tree synthesises `personal.<user>` for everyone because the fleet gives
    # every identity one. The box has no such workspace, so it showed an empty
    # "sandbox (personal)" schema that nothing can be written to.
    (
        "js/app.js",
        'const workspaces = new Set(["personal"]);',
        "const workspaces = new Set();",
    ),
    (
        "js/app.js",
        '          if (!tree["personal"]) tree["personal"] = {};\n          if (!tree["personal"][currentUser])\n            tree["personal"][currentUser] = [];\n',
        "",
    ),
    (
        # Twice in app.js (both listing refresh paths); a rewrite replaces every
        # occurrence.
        "js/app.js",
        '                if (!newTree["personal"]) newTree["personal"] = {};\n                if (!newTree["personal"][currentUser])\n                  newTree["personal"][currentUser] = [];\n',
        "",
    ),
    # --- Copy that names removed features --------------------------------------
    (
        "studio/index.html",
        "Use the Results, Explain, and\n                                            Details tabs to inspect output.",
        "Use the Results and Details tabs\n                                            to inspect output.",
    ),
    (
        "studio/index.html",
        '<p class="help-line">\n                                            Upload prepares files first; commit\n                                            wiring comes later.\n                                        </p>\n',
        "",
    ),
    (
        "js/sql_ide.js",
        'title="Everything on this tab and the Explain tab, as JSON',
        'title="Everything on this tab, as JSON',
    ),
]


# --- Endpoints ----------------------------------------------------------------
#
# Every endpoint the shipped Studio calls must be one of these, or the build
# fails (build_ui.py's `check_endpoints`). That is the guard against the drift
# that once left every query failing: Studio moved to a newer results protocol
# and nothing noticed until a user pressed Run.
#
# Paths are normalised: anything interpolated becomes `{}`, the query string is
# dropped, and odata paths carry the `/odata/api/v4` prefix ODATA_BASE_URL has.

# Served by the backend (app/). tests/test_ui.py checks this list against the
# backend's own route table, so it cannot claim a route that is not there.
SERVED_BY_API = [
    "/token",
    "/me",
    "/health",
    "/.well-known/jwks.json",
    "/.well-known/openid-configuration",
    "/api/v1/query",
    "/api/v1/check",
    "/odata/api/v4/",
    "/odata/api/v4/{}/{}/{}/$metadata",
]

# Answered in the browser by js/box-adapter.js (scripts/box_adapter.js) from the
# response to /api/v1/query: Studio's asynchronous jobs protocol, kept so Studio
# runs unmodified while the backend stores nothing.
ANSWERED_IN_BROWSER = [
    "/api/v1/jobs",
    "/api/v1/jobs/recent",
    "/api/v1/jobs/{}/status",
    "/api/v1/jobs/{}/results",
    "/api/v1/jobs/{}/cancel",
    "/odata/api/v4/job/{}",
]

# Called by the shipped Studio and NOT served, each with why that is acceptable.
# An entry that stops matching anything fails the build, like every other rule.
NOT_SERVED = {
    "/api/v1/estimate": (
        "the processed-volume estimate beside the editor. Studio shows "
        "'estimate unavailable' and everything else works."
    ),
    "/api/v1/usage": "only the 'Your data' home tab reads it, and that tab is removed.",
    "/api/v1/variables": "saved variables: the rail and pane are removed.",
    "/api/v1/variables/{}": "saved variables: the rail and pane are removed.",
    "/odata/api/v4/{}/information_schema/column_relationships": (
        "join suggestions from declared relationships. The read fails, the editor "
        "offers its ordinary suggestions, and an Iceberg catalog declares none anyway."
    ),
    "/odata/api/v4/$translate": (
        "the OData-feed dialog's SQL translation. Its button is stripped and its "
        "script excluded, so the code never runs."
    ),
    "/odata/api/v4/{}": (
        "the same property-graph row read, built from a joined dataset path for "
        "GRAPH_TABLE completions. Only property-graph datasets ask, and an Iceberg "
        "catalog has none."
    ),
    "/odata/api/v4/{}/{}/{}": (
        "the property-graph view's row read. Only property-graph datasets draw it, "
        "and an Iceberg catalog has none."
    ),
}

# Fleet hosts a shipped script may still name, by file. Any other literal
# `https://<service>.opteryx.app/...` that is not a config fallback fails the
# build: a box must never send a request -- or its token -- to the fleet.
FLEET_HOSTS_ALLOWED = {
    ("js/sql_ide.js", "agent.opteryx.app"): (
        "the assistant's endpoints. Its rail and drawer are stripped, so the code "
        "never runs."
    ),
    ("js/sql_ide.js", "jobs.opteryx.app"): (
        "'Save as dataset', whose button is stripped, so the code never runs."
    ),
}
