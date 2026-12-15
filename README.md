# opteryx-box

Self-contained Opteryx: the engine, the jobs API, an identity issuer and the Studio
UI, in one container, over an Iceberg catalog — local or remote — with no GCP, no
Firestore, no GCS, no Cloud Tasks and no Stripe.

**Status: all seven phases done.** Engine, jobs API, built-in identity, trimmed
Studio, an OData surface, and a Dockerfile.

## Deploy it

One click to your own cloud account. Both build this repository's Dockerfile and ask
for `OPTERYX_ADMIN_PASSWORD` before the first deploy.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/mabel-dev/opteryx-box)
[![Deploy to DigitalOcean](https://www.deploytodo.com/do-btn-blue.svg)](https://cloud.digitalocean.com/apps/new?repo=https://github.com/mabel-dev/opteryx-box/tree/main)

Neither attaches persistent storage, so the job history resets on every redeploy.
Set `OPTERYX_SIGNING_KEY` to a PEM private key or every redeploy signs everyone out.
The demo catalog is baked into the image, and a remote catalog (see
[Configuration](#configuration)) lives outside the container, so neither is lost.
The blueprints are `render.yaml` and `.do/deploy.template.yaml`; both ask for a
2 GB instance and exactly one of it, since job state is SQLite inside the container.

Anywhere else that runs a container works the same way: see below.

## Run it

```bash
pip install -e ".[test]"
python scripts/seed_demo.py --data-dir ./data
OPTERYX_DATA_DIR=./data OPTERYX_ADMIN_PASSWORD=something-long \
  uvicorn app.main:service --port 8080
```

Or as a container:

```bash
make image
docker run -p 8080:8080 -e OPTERYX_ADMIN_PASSWORD=something-long opteryx-box:latest
```

The image carries a seeded demo catalog (`main.demo.orders`, `main.demo.planets`),
so `docker run` with no volume and no configuration still shows a working Studio.

With no catalog configured the box uses a SQLite catalog and a local-disk warehouse
under `OPTERYX_DATA_DIR`, so it starts with no external anything. It is **read-only**
and never writes tables — seed one with plain pyiceberg:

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

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `OPTERYX_DATA_DIR` | `/data` | Job database, results, default catalog and warehouse |
| `OPTERYX_ADMIN_USER` | `admin` | The single identity |
| `OPTERYX_ADMIN_PASSWORD` | **required** | No default. The box refuses to start without one |
| `OPTERYX_SIGNING_KEY` | generated | PEM signing key. **Required where the data dir is not persistent** |
| `OPTERYX_WORKSPACE` | `main` | The SQL prefix, and the pyiceberg catalog name |
| `OPTERYX_CATALOG_TYPE` | `sql` | `sql`, `rest`, `hive`, `glue` — anything pyiceberg loads |
| `OPTERYX_CATALOG_URI` | SQLite under the data dir | Catalog URI |
| `OPTERYX_CATALOG_WAREHOUSE` | `file://` under the data dir | Warehouse location |
| `OPTERYX_CATALOG_OPT_*` | — | Forwarded to `load_catalog` verbatim, e.g. `OPTERYX_CATALOG_OPT_token` |
| `OPTERYX_MAX_CONCURRENT_JOBS` | `1` | Statements running at once |
| `OPTERYX_RESULT_BATCH_ROWS` | `50000` | Rows per result part |

| `OPTERYX_CATALOG_PROPERTIES` | — | A JSON object of catalog properties, for names an env var cannot spell |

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
on Cloud Run the attached service account is the whole credential: nothing goes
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

## How it differs from the fleet

| Fleet | Box |
|---|---|
| Firestore job documents | SQLite (`data/jobs.db`) |
| GCS result Parquet | Local files (`data/results/<id>/`) |
| Cloud Tasks → worker.opteryx | A bounded thread pool, same process |
| authenticate.opteryx | A built-in issuer: one user, two grants, real signed JWTs |
| control.opteryx | Nothing. No accounts, no billing, no grants |

The jobs API keeps its **asynchronous shape** — submit, poll, fetch — because that
is what Studio does (`web.opteryx/static/js/sql_ide.js`). A synchronous endpoint
would mean forking the UI's query path to gain nothing: the work is the same work.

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

**On an ephemeral filesystem, supply the key.** A generated key is persisted to the
data directory, which assumes the data directory survives. On Cloud Run, or anything
that scales to zero, it does not: every cold start minted a **new** key and silently
invalidated every token already in a browser. Studio reports that as *"session
failed to initialize, sign in again"* — which reads exactly like a rejected
password, and recurs every time the user comes back. Set `OPTERYX_SIGNING_KEY` and
sessions survive restarts:

```bash
python -c "from cryptography.hazmat.primitives import serialization as s; from cryptography.hazmat.primitives.asymmetric import rsa; k=rsa.generate_private_key(public_exponent=65537,key_size=2048); print(k.private_bytes(s.Encoding.PEM,s.PrivateFormat.PKCS8,s.NoEncryption()).decode())"
```

## Building the UI

`scripts/build_ui.py` copies from a `web.opteryx` checkout using an explicit
manifest, drops the pages and scripts for features the box does not have, strips the
corresponding menu entries, rewrites the endpoints `app.js` hardcodes, and writes a
`config.js` pointing every base URL at `window.location.origin`.

The build **fails** if any manifest rule stops matching. Upstream moves, and a trim
that quietly stops trimming ships a Studio with a live "Billing" link that 404s.
`app/static` is generated, but it is committed, so the repository builds on its own
(the deploy buttons build from it). Re-run the script against a current
`web.opteryx` checkout and commit the result to pick up Studio changes.

Assets are served with `Cache-Control: no-cache`. Studio's `?v=<APP_VERSION>` stamp
comes from upstream and a box rebuild does not change it, so without revalidation a
browser keeps running yesterday's `app.js` against today's container.

## OData (discovery only)

Two read-only endpoints, both there because Studio's catalog panel calls them:

```
GET /odata/api/v4/                                        the service document
GET /odata/api/v4/{workspace}/{schema}/{table}/$metadata  EDMX (ETag, 304 on revalidate)
```

**There is no entity-set read.** An earlier version served rows with a subset of
`$select`/`$filter`/`$orderby`/`$top`/`$skip`/`$count`, which meant parsing
attacker-controlled `$filter` text into SQL. Nothing used it — the panel lists
datasets and reads schemas, and the box's own query path is the jobs API — so it was
removed rather than left switched off, taking the `odata-query` dependency with it.

If Excel or Power BI support is wanted later, the thing to port is odata.opteryx's
`app/odata/` logical-plan builder (~1800 lines): real `$filter` and `$apply` against
the engine's own planner, rather than a second hand-rolled SQL renderer.

`app/odata_svc/edm_types.py` is copied verbatim from odata.opteryx — it is the
considered answer to "what EDM type is an opteryx column", narrowing decisions and
all, and a second mapping would drift from the fleet's.

Known gap: the details pane's ROWS / SIZE / UPDATED show `-`. The OData service
document does not carry them and nothing here supplies them yet.

## Sandbox mode

For a public "try Opteryx" deployment. One environment variable, on the same image:

```bash
OPTERYX_SANDBOX=true
OPTERYX_SANDBOX_ROW_LIMIT=1000000   # default
```

It changes two things:

- **The result-row cap comes down.** The engine's `sql_select_limit` defaults to
  1,073,741,824 rows — a backstop, not a budget. In a sandbox the result set is the
  thing a visitor can make expensive, so it drops to a million. The engine's
  result-size guard rejects an oversized query at **plan time**, before any work is
  done, with a message telling the caller to add a `LIMIT`. A visitor cannot raise
  it back: `sql_select_limit` is SERVER-owned, the box restores the variables
  container's owner rank immediately after lowering it, and `SET` then fails.
- **Shared query history goes away.** A sandbox has one identity shared by every
  visitor, so "recent queries" is *everyone's* queries — one stranger's browsing
  handed to the next, and an obvious thing to fill with abuse. `/api/v1/jobs/recent`
  returns empty and the rail is removed from the UI. Refused rather than filtered:
  there is no per-visitor identity to filter by.

`config.js` is served by a route that shadows the built file, so one image covers
both an ordinary box and a sandbox with no second UI build to keep in step.

**Sandbox mode is not a security boundary.** It narrows what a stranger can cost
you; it does not make arbitrary SQL from the internet safe. Before putting one on a
public URL, also consider: a per-visitor job store (or none), an execution-time
limit, and how `--max-instances 1` interacts with more than one visitor at a time.

### The public playground (sandbox.opteryx.app)

Cloud Run service `sandbox-opteryx-app` (project `mabeldev`, `us-east1`) runs this
image with `OPTERYX_SANDBOX=1` and two catalogs:

| Workspace | Catalog | Data |
|---|---|---|
| `main` | SQLite, baked into the image | `main.demo.orders`, `main.demo.planets` |
| `public` | BigLake Iceberg REST catalog `opteryx-sandbox-data` (type `gcs-bucket`) | bucket `gs://opteryx-sandbox-data` (`us-east1`) |

`public.*` uses the same table names as opteryx.app's `public` workspace, so a query
copies between the two. Loaded so far: `public.astronomy.{planets, moons, stars,
exoplanets, moon_orbits}`, copied from the current snapshots under
`gs://opteryx_data/public/astronomy/`.

**What a visitor can reach.** Every visitor runs arbitrary SQL as the service's
account, `opteryx-sandbox@mabeldev.iam.gserviceaccount.com`. It has **no project
roles**, only:

- `roles/biglake.viewer` on the catalog `opteryx-sandbox-data`, and nothing else in
  BigLake;
- `roles/storage.objectViewer` on `gs://opteryx-sandbox-data`, and no other bucket.

So the bucket must only ever hold playground data. The catalog config is the
BigLake block above, with no secret. The only Secret Manager entry is the signing
key, `sandbox-opteryx-signing-key`.

**Adding a dataset.** Writes never use the sandbox's account. Load with pyiceberg
as a person with write access to the catalog and the bucket, using user ADC (`env -u
GOOGLE_APPLICATION_CREDENTIALS` if a key file is set in your shell):

```python
import pyarrow.parquet as pq
from pyiceberg.catalog import load_catalog

catalog = load_catalog(
    "public", type="rest",
    uri="https://biglake.googleapis.com/iceberg/v1/restcatalog",
    warehouse="gs://opteryx-sandbox-data",
    auth={"type": "google", "google": {"scopes": ["https://www.googleapis.com/auth/cloud-platform"]}},
    **{"header.x-goog-user-project": "mabeldev", "header.X-Iceberg-Access-Delegation": ""},
)
catalog.create_namespace("astronomy")
data = pq.read_table("planets.parquet")
catalog.create_table("astronomy.planets", schema=data.schema).append(data)
```

New tables show up in Studio within the OData listing's 30-second cache. No
redeploy is needed.

## Read-only

There is no upload and no `CREATE TABLE`. opteryx-iceberg is Tier 1, which is reads
only; anything else would mean either a second, writable catalog implementation or
writing Iceberg behind Opteryx's back.

## opteryx-core >= 0.9.77 is a hard floor

0.9.76 and earlier assume ordinal manifest bounds unconditionally and silently
return **zero rows** for any predicate over a FLOAT32/FLOAT64 column on an
Iceberg-backed table. No error — just an empty result that looks legitimate.
`tests/test_jobs_api.py::TestResults::test_float_predicates_return_the_right_rows`
is the regression guard. If it fails, the engine has regressed; do not adjust the test.

## Running it on Cloud Run

It deploys, but understand what a stateless host does to it:

- **`OPTERYX_SIGNING_KEY` is required**, ideally from Secret Manager
  (`--set-secrets`). Without it every cold start invents a new key and every
  existing session dies. See Identity above.
- **`--max-instances 1` is load-bearing, not tuning.** Job state is SQLite inside
  the container. A submit landing on instance A with its poll landing on instance B
  is a 404 on a job that really did run.
- **Job history does not survive a cold start.** The container filesystem is
  ephemeral. Results and history go with the instance; the seeded demo catalog comes
  back with the image, because it is baked in.

None of this is a problem for a demo, and all of it is why the box is really meant
to be run with a volume.

## Tests

```bash
pytest              # 57 tests
make verify-deps    # the same suite in a venv built from pyproject alone
```

Nothing is mocked: the suite writes a real Iceberg table with pyiceberg, points the
box at it, and drives the real app. `verify-deps` exists because this project has
already shipped a container that died at startup on an undeclared dependency that
was sitting installed in a dev venv.
