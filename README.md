# opteryx-box

Opteryx in your own data centre: Studio and the query engine as two containers, over
an Iceberg catalog you already run. No GCP, no Firestore, no GCS, no Cloud Tasks, no
Stripe, and nothing phoning home.

It exists to answer one question — *"I like your service, but I can't host on a
cloud provider: does it work in my data centre?"* — with *"yes, here it is running"*.
It is deliberately small. It is not a copy of the hosted fleet.

```
 browser ──▶ ui   (static Studio + config.js; nginx, no state, no logic)
    │
    └─────▶ api  (sign-in, /api/v1/query, catalog discovery; stateless, scale out)
               │
               └──▶ your Iceberg catalog + object store   (external; read-only)
```

## Deploy it

[![Deploy to DigitalOcean](https://www.deploytodo.com/do-btn-blue.svg)](https://cloud.digitalocean.com/apps/new?repo=https://github.com/mabel-dev/opteryx-box/tree/main)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/mabel-dev/opteryx-box)

Both build the two images from this repository, put Studio and the API on one URL,
and ask for `OPTERYX_ADMIN_PASSWORD`. Also set `OPTERYX_SIGNING_KEY`, or every
redeploy signs everyone out, and before running more than one `api` instance.
Point the API at your own catalog with the `OPTERYX_CATALOG_*` variables on `api`.
Nothing needs a disk.

**DigitalOcean** (`.do/deploy.template.yaml`) is one App Platform app with both containers on one URL. Its ingress rules
(`.do/deploy.template.yaml`) send `/api/`, `/odata/`, `/token`, `/me`,
`/.well-known/` and `/health` to `api` and everything else to `ui`.

**Render** (`render.yaml`) has no routing between services, so the `ui` service
forwards those same paths to `api` over Render's private network
(`OPTERYX_API_UPSTREAM`, filled in from the api service's `hostport`). Open the
`opteryx-box` service's URL; the `opteryx-box-api` one works too, but nothing
needs it.

Either way Studio and the API share one origin, so neither `OPTERYX_API_URL` nor
CORS is needed. The same layout, one reverse proxy routing those prefixes, is how to run it behind
any ingress of your own.

## Run it

```bash
OPTERYX_ADMIN_PASSWORD=something-long docker compose up --build
```

Studio is at <http://localhost:8080>, its API at <http://localhost:8081>. The API
image carries a seeded demo catalog (`main.demo.orders`, `main.demo.planets`), so
it works with no configuration at all; point it at your own catalog with the
`OPTERYX_CATALOG_*` variables below.

Without Docker, in two terminals:

```bash
pip install -e ".[test]"
OPTERYX_ADMIN_PASSWORD=something-long make run     # API on :8081, demo catalog in ./data
make ui-run                                        # Studio on :8080
```

### The two containers

| | `api` (`Dockerfile`) | `ui` (`ui/Dockerfile`) |
|---|---|---|
| What | Engine, catalog access, sign-in | Studio as static files, nginx |
| State | None. Nothing is written per request | None |
| Needs | `OPTERYX_ADMIN_PASSWORD`, a catalog | `OPTERYX_API_URL`, or `OPTERYX_API_UPSTREAM` |
| Scale | Out: any number, behind any load balancer | Out, or put it on any static host |

`OPTERYX_API_URL` is where the **browser** reaches the API (written into
`config.js` when the `ui` container starts). Leave it unset to mean "this page's own
origin", for a reverse proxy that serves `/` from `ui` and the API paths (`/token`,
`/me`, `/.well-known/`, `/health`, `/api/`, `/odata/`) from `api`. On separate
origins, set `OPTERYX_CORS_ORIGINS` on the API to the UI's origin.

**Scaling the API out.** Nothing ties a request to the instance that served an
earlier one: a query is answered in the response that ran it, and sign-in is a
signed token. So run as many `api` containers as the load needs — with the **same
`OPTERYX_SIGNING_KEY`** on every one, or each will reject the others' tokens (see
[Identity](#identity)). There is no `--max-instances 1` constraint any more; that was
the job store, which is gone. Each instance runs `OPTERYX_MAX_CONCURRENT_QUERIES`
statements at a time (default 1, because the engine is itself multi-threaded) and
queues the rest.

## Configuration

API container:

| Variable | Default | Meaning |
|---|---|---|
| `OPTERYX_ADMIN_USER` | `admin` | The single identity |
| `OPTERYX_ADMIN_PASSWORD` | **required** | No default. The API refuses to start without one |
| `OPTERYX_SIGNING_KEY` | generated | PEM signing key. **Required with more than one API container** |
| `OPTERYX_CORS_ORIGINS` | — | Comma-separated origins allowed to call the API, e.g. the UI's |
| `OPTERYX_MAX_CONCURRENT_QUERIES` | `1` | Statements running at once, per instance |
| `OPTERYX_MAX_RESULT_ROWS` | `100000` | Most rows one response carries; past it the result is cut and says so |
| `OPTERYX_RESULT_BATCH_ROWS` | `50000` | Rows per batch pulled from the engine (tuning, not a limit) |
| `OPTERYX_DATA_DIR` | `/data` | The demo catalog, and a generated signing key |
| `OPTERYX_WORKSPACE` | `main` | The SQL prefix, and the pyiceberg catalog name |
| `OPTERYX_CATALOG_TYPE` | `sql` | `sql`, `rest`, `hive`, `glue` — anything pyiceberg loads |
| `OPTERYX_CATALOG_URI` | SQLite under the data dir | Catalog URI |
| `OPTERYX_CATALOG_WAREHOUSE` | `file://` under the data dir | Warehouse location |
| `OPTERYX_CATALOG_OPT_*` | — | Forwarded to `load_catalog` verbatim, e.g. `OPTERYX_CATALOG_OPT_token` |
| `OPTERYX_CATALOG_PROPERTIES` | — | A JSON object of catalog properties, for names an env var cannot spell |
| `OPTERYX_CATALOG_<n>_*` | — | A second, third, … catalog under its own workspace prefix (`_WORKSPACE`, `_TYPE`, `_URI`, `_WAREHOUSE`, `_OPT_*`, `_PROPERTIES`) |

UI container:

| Variable | Default | Meaning |
|---|---|---|
| `OPTERYX_API_URL` | this page's origin | Where the browser reaches the API |
| `OPTERYX_API_UPSTREAM` | — | `host:port` of the api container. Set, the ui container forwards the API's paths there itself, so both share its origin: for hosts with no path routing (Render) |

The ui container's own liveness check is `/healthz`; `/health` is the API's
wherever the two share an origin.

The box is **read-only** and never writes tables. To try it against data of your own
without a catalog server, seed a SQLite catalog with plain pyiceberg:

```python
import pyarrow as pa
from pyiceberg.catalog.sql import SqlCatalog

# The catalog NAME must equal OPTERYX_WORKSPACE. IcebergMetastore calls
# load_catalog(workspace, ...) and SqlCatalog stores that name in its own metadata
# table, so a mismatch makes every table invisible with a bare "cannot be found".
catalog = SqlCatalog("main", uri="sqlite:///data/catalog.db", warehouse="file://data/warehouse")
catalog.create_namespace("ns")
table = pa.table({"id": [1, 2, 3], "name": ["ada", "grace", "alan"]})
catalog.create_table("ns.people", schema=table.schema).append(table)
```

Pointing at a remote catalog is three variables:

```bash
OPTERYX_CATALOG_TYPE=rest
OPTERYX_CATALOG_URI=https://my-catalog/iceberg/v1
OPTERYX_CATALOG_WAREHOUSE=s3://my-bucket/warehouse
```

### Property names an environment variable cannot spell

pyiceberg uses dotted and hyphenated property names — `gcs.oauth2.token-expires-at`,
`header.X-Iceberg-Access-Delegation` — and a shell will not export a variable with a
dot or a hyphen in its name, nor will most orchestrators accept one. Pass those as a
JSON object instead:

```bash
OPTERYX_CATALOG_PROPERTIES='{"header.X-Iceberg-Access-Delegation":""}'
```

It merges over the `OPTERYX_CATALOG_OPT_*` variables, so an explicit JSON entry wins.

### Verified against a real remote catalog

An Apache Polaris Iceberg REST catalog (`polaris.opteryx`'s standing fixture),
authenticating with OAuth2 client credentials, warehouse in GCS:

```bash
OPTERYX_WORKSPACE=polaris
OPTERYX_CATALOG_TYPE=rest
OPTERYX_CATALOG_URI=https://<polaris-host>/api/catalog
OPTERYX_CATALOG_WAREHOUSE=opteryx_fixture
OPTERYX_CATALOG_OPT_credential=<client-id>:<client-secret>
OPTERYX_CATALOG_OPT_scope=PRINCIPAL_ROLE:ALL
OPTERYX_CATALOG_PROPERTIES='{"header.X-Iceberg-Access-Delegation":""}'
```

`SELECT * FROM polaris.interop_ns.people` and a `COUNT(*)` over a 1,000,000-row
table both return correctly, with no code change — only configuration.

The empty `X-Iceberg-Access-Delegation` header is not optional: pyiceberg otherwise
requests `vended-credentials`, which Polaris 1.7 rejects.

### Google BigLake metastore (no catalog secret)

BigLake's Iceberg REST catalog authenticates the caller's own Google identity, so
on Cloud Run or GKE the attached service account is the whole credential: nothing goes
in Secret Manager and nothing can leak. pyiceberg's `google` auth manager does it,
passed as JSON because `auth` is a nested property:

```bash
OPTERYX_CATALOG_2_WORKSPACE=public
OPTERYX_CATALOG_2_TYPE=rest
OPTERYX_CATALOG_2_URI=https://biglake.googleapis.com/iceberg/v1/restcatalog
OPTERYX_CATALOG_2_WAREHOUSE=gs://<bucket>            # a gcs-bucket catalog is named after its bucket
OPTERYX_CATALOG_2_PROPERTIES='{"auth":{"type":"google"},"header.X-Iceberg-Access-Delegation":""}'
```

The reader needs `roles/biglake.viewer` **on the catalog** (`gcloud biglake iceberg
catalogs set-iam-policy`), plus `roles/storage.objectViewer` on the bucket for the
data files (see below). Neither needs a project-level grant, and no
`x-goog-user-project` header is needed for a service account in the catalog's own
project. A fresh catalog grant takes a minute or two to apply: until then queries
fail with `Permission 'biglake.catalogs.get' denied`.

Off Cloud Run, `google.auth.default()` with a service-account key file asks for a
token with **no scope** and fails with `invalid_scope`. Pass one:
`{"auth":{"type":"google","google":{"scopes":["https://www.googleapis.com/auth/cloud-platform"]}}, ...}`.
The metadata server on Cloud Run does not need it.

### Two credential paths, not one

A remote catalog whose warehouse lives in cloud storage needs credentials **twice**,
and they are configured in different places:

1. **Manifests** are read by pyiceberg's FileIO, configured through catalog
   properties (`gcs.oauth2.token`, `s3.access-key-id`, …).
2. **Data files** are read by opteryx-core's own reader
   (`opteryx/connectors/io_systems/gcs_filesystem.py`), which calls
   `google.auth.default()` — **ambient credentials only**. No catalog property
   reaches it.

On Cloud Run both are satisfied by the attached service account, which is why this
works there and why the fleet never had to think about it. On a laptop without
`gcloud auth application-default login`, step 1 **hangs** rather than failing — the
GCS client waits on the GCE metadata server that is not there. If a remote query
appears to freeze during planning, that is what has happened.

## How a query runs

```
POST /api/v1/query   {"sql_text": "...", "parameters": {...}}
  → 200 {"status": "COMPLETED" | "FAILED", "columns": [...], "data": [{name, type, values}],
         "total_rows", "truncated", "error_message", "error_position", timings, ...}
```

**Synchronous, and nothing is stored.** The statement runs, its rows are rendered
straight from the engine's column buffers to JSON, and the response carries them.
There is no job id to come back with, no result files, no polling. A statement that
fails is still a 200 with `status: "FAILED"` and, where the engine can locate it,
the span to underline; a 4xx is kept for a request that could not be tried at all.
A result larger than `OPTERYX_MAX_RESULT_ROWS` is cut there — the engine stops being
pulled, so the rest is never computed — and the response says so in `truncated` and
in `messages`.

### How Studio runs against it

Studio is written against the hosted jobs protocol: submit a job, long-poll it, then
read its rows from OData in pages, sorted and filtered there. That protocol needs
the result stored somewhere between the request that runs it and the requests that
read it — which is exactly the state that stopped the box scaling out.

Two ways to close that gap were considered:

- **The API answers the calls Studio makes.** It cannot do that statelessly: the
  follow-up reads may land on another instance, so it would need the store back.
- **A small synchronous endpoint, and Studio adapted to it.** Chosen. The API serves
  `/api/v1/query`; `scripts/box_adapter.js` (shipped as `/js/box-adapter.js`,
  loaded straight after `config.js`) runs Studio's submit through it and answers
  Studio's job, status, results, cancel, recent and OData row reads from that one
  response, in the tab that asked. Paging, sorting and CSV/JSON download all work on
  the in-memory result.

Adapting at the protocol level rather than rewriting Studio's run path keeps the
copied Studio unmodified — the run path is thousands of lines of upstream code,
and literal rewrites through it would break on every upstream change. The adapter
is one small file that changes only when the protocol does.

What that costs: results live as long as the tab. Recent Queries lists the tab's own
runs, and reloading the page or opening a shared link to an old run means running
the statement again. Parquet download is not offered (CSV and JSON are).

## Identity

The box issues real, signed, JWKS-discoverable JWTs, rather than skipping auth or
waving a static string around. The claim shape matches the fleet's, so ported fleet
code is *satisfied* rather than bypassed, and there is no second, weaker path to
keep in step.

Two grants, because those are the two the browser uses: `client_credentials` (the
sign-in form) and `refresh_token` (TokenManager's renewal). No redirect flows, no
PKCE, no federation, no password reset.

The signing key is never baked into the image — an image with a key in it has the
*same* key on every machine that pulls it.

**Supply the key** whenever there is more than one API container, or the container's
filesystem does not survive a restart. A generated key is persisted to the data
directory, so a second container generates a *different* one and rejects every token
the first issued, and a restarted one forgets its own. Studio reports either as *"session
failed to initialize, sign in again"* — which reads exactly like a rejected
password. Set `OPTERYX_SIGNING_KEY` (from your secret store) on every API container:

```bash
python -c "from cryptography.hazmat.primitives import serialization as s; from cryptography.hazmat.primitives.asymmetric import rsa; k=rsa.generate_private_key(public_exponent=65537,key_size=2048); print(k.private_bytes(s.Encoding.PEM,s.PrivateFormat.PKCS8,s.NoEncryption()).decode())"
```

## Building the UI

`scripts/build_ui.py` builds `ui/site` from a `web.opteryx` checkout using an
explicit manifest (`scripts/ui_manifest.py`): it copies what is listed, drops pages,
scripts and controls for features the box does not have (billing, upload, the
assistant, saved variables, the plan and trace tabs, notifications, bucket
connection, saving results, OData feeds), rewrites the few literals that would
reach the fleet, adds the adapter, and writes `config.js`.

```bash
python scripts/build_ui.py --source ../web.opteryx/static
```

The build **fails** when:

- a manifest rule stops matching — upstream moved, and a trim that quietly stops
  trimming ships a dead link;
- **the built Studio calls an endpoint nothing answers.** Every API path in the
  scripts the kept pages load (literal paths, and paths built on a configured base
  URL, followed through local aliases) must be served by the API (`SERVED_BY_API`,
  which a test checks against the API's real route table), answered by the adapter
  (`ANSWERED_IN_BROWSER`), or listed in `NOT_SERVED` with the reason that is
  acceptable. A literal `https://<service>.opteryx.app/...` call, or a config key
  `config.js` does not set, fails it too: a box must never send a request — or its
  token — to the fleet. This is what would have caught Studio moving to a newer
  results protocol before a user pressed Run.

`ui/site` is generated but committed, so both images build from this repository
alone. Re-run the script against a current `web.opteryx` checkout and commit the
result to pick up Studio changes.

The `ui` container serves everything with `Cache-Control: no-cache`. Studio's
`?v=<APP_VERSION>` stamp comes from upstream and a box rebuild does not change it,
so without revalidation a browser keeps running yesterday's `app.js`.

## OData (discovery only)

Two read-only endpoints, both there because Studio's catalog panel calls them:

```
GET /odata/api/v4/                                        the service document
GET /odata/api/v4/{workspace}/{schema}/{table}/$metadata  EDMX (ETag, 304 on revalidate)
```

`$metadata` carries the table's current Iceberg snapshot as the `Custom.*`
annotations Studio's details pane reads — `Custom.Snapshot.TotalRecords`,
`Custom.Snapshot.TotalDataSize`, `Custom.LastModified`, `Custom.Snapshot.Id` —
taken from the snapshot summary the writer recorded, so no data file is opened. A
figure the catalog did not record is left out rather than sent as zero.

**There is no entity-set read.** An earlier version served rows with a subset of
`$select`/`$filter`/`$orderby`/`$top`/`$skip`/`$count`, which meant parsing
attacker-controlled `$filter` text into SQL. Nothing used it — the panel lists
datasets and reads schemas, and the box's own query path is `/api/v1/query` — so it was
removed rather than left switched off, taking the `odata-query` dependency with it.

If Excel or Power BI support is wanted later, the thing to port is odata.opteryx's
`app/odata/` logical-plan builder (~1800 lines): real `$filter` and `$apply` against
the engine's own planner, rather than a second hand-rolled SQL renderer.

`app/odata_svc/edm_types.py` is copied verbatim from odata.opteryx — it is the
considered answer to "what EDM type is an opteryx column", narrowing decisions and
all, and a second mapping would drift from the fleet's.

## Read-only

There is no upload and no `CREATE TABLE`. opteryx-iceberg is Tier 1, which is reads
only; anything else would mean either a second, writable catalog implementation or
writing Iceberg behind Opteryx's back.

## opteryx-core >= 0.9.77 is a hard floor

0.9.76 and earlier assume ordinal manifest bounds unconditionally and silently
return **zero rows** for any predicate over a FLOAT32/FLOAT64 column on an
Iceberg-backed table. No error — just an empty result that looks legitimate.
`tests/test_query_api.py::TestRun::test_float_predicates_return_the_right_rows`
is the regression guard. If it fails, the engine has regressed; do not adjust the test.

## Tests

```bash
pytest              # the suite
make verify-deps    # the same suite in a venv built from pyproject alone
```

Nothing is mocked: the suite writes a real Iceberg table with pyiceberg, points the
API at it, and drives the real app. `verify-deps` exists because this project has
already shipped a container that died at startup on an undeclared dependency that
was sitting installed in a dev venv. Run it rather than trusting a global Python: an
`opteryx-iceberg` 0.2.x installed there supports only REST catalogs and breaks the
SQLite demo catalog.
