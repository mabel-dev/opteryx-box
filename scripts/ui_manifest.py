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
]

# Elements removed by attribute rather than id -- the settings nav buttons carry
# `data-section` and no id of their own. Same rule: the build fails if one stops
# matching, because a nav button left pointing at a removed section is a dead link.
# Nothing is currently removed by attribute: the settings page, which was the only
# thing needing it, is now generated rather than trimmed. The mechanism stays for
# the next page that needs it.
STRIP_ELEMENT_ATTRS = []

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
