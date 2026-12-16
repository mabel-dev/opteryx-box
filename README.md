# opteryx-box

**Opteryx Studio and the Opteryx query engine, on your own infrastructure.**

Your data stays where it is. Your queries stay on your network. Point the box at the
Iceberg catalog you already run and get a full SQL workbench in your browser,
without sending a single byte to anyone's cloud.

> *"I like your service, but I can't host on a cloud provider. Does it work in my
> data centre?"*
>
> Yes. Here it is running.

## Why opteryx-box

- **Runs anywhere containers run.** Your data centre, an air-gapped rack, a laptop,
  or any cloud you choose. It doesn't need GCP, Firestore, GCS, Cloud Tasks or
  Stripe.
- **Nothing phones home.** No telemetry, no licence server, no calls to the hosted
  fleet. The build fails if Studio would ever send a request there.
- **Works with your Iceberg catalog.** REST (Polaris, BigLake, and others), Hive,
  Glue, or SQL: anything pyiceberg can load. You can attach several catalogs at once.
- **Read-only.** The box never writes to your tables.
- **Stateless and horizontally scalable.** Two small containers with no database and
  no disk. Run as many API instances as your load needs, behind any load balancer.
- **Real auth out of the box.** Signed, JWKS-discoverable JWTs rather than a shared
  secret in a header.
- **The same Studio.** The editor, catalog browser, result grid, sorting, paging and
  CSV/JSON export from the hosted product.

## Quick start

You need Docker. Then run:

```bash
git clone https://github.com/mabel-dev/opteryx-box && cd opteryx-box
```

```bash
OPTERYX_ADMIN_PASSWORD=change-me docker compose up --build
```

Open **<http://localhost:8080>** and sign in as `admin` with the password you set.
A demo catalog is built in, so you can run a query straight away:

```sql
SELECT * FROM main.demo.planets;
```

## Deploy in one click

[![Deploy to DigitalOcean](https://www.deploytodo.com/do-btn-blue.svg)](https://cloud.digitalocean.com/apps/new?repo=https://github.com/mabel-dev/opteryx-box/tree/main)
[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/mabel-dev/opteryx-box)

Both buttons build the two images from this repository and serve Studio and the API
on one URL. You'll be asked for `OPTERYX_ADMIN_PASSWORD`. Also set
`OPTERYX_SIGNING_KEY`: without it, every redeploy signs everyone out.

## Connect your own catalog

Set three variables on the `api` container:

```bash
OPTERYX_CATALOG_TYPE=rest
OPTERYX_CATALOG_URI=https://my-catalog/iceberg/v1
OPTERYX_CATALOG_WAREHOUSE=s3://my-bucket/warehouse
```

Credentials and other catalog properties go in `OPTERYX_CATALOG_OPT_*` or
`OPTERYX_CATALOG_PROPERTIES`. The [reference](docs/reference.md#configuration) has
tested recipes for Apache Polaris and Google BigLake.

## How it fits together

```
 browser ──▶ ui   static Studio, served by nginx (no state)
    │
    └─────▶ api  sign-in, SQL queries, catalog discovery (no state, scale out)
               │
               └──▶ your Iceberg catalog + object store (read-only)
```

Queries run synchronously: the statement executes, its results come back in the
response, and nothing is stored. Any API instance can serve any request.

## Key settings

| Variable | Container | What it does |
|---|---|---|
| `OPTERYX_ADMIN_PASSWORD` | api | **Required.** Password for the sign-in user |
| `OPTERYX_SIGNING_KEY` | api | PEM key for sign-in tokens. Required for more than one API instance |
| `OPTERYX_CATALOG_TYPE` / `_URI` / `_WAREHOUSE` | api | Your Iceberg catalog |
| `OPTERYX_MAX_CONCURRENT_QUERIES` | api | Queries per instance at once (default `1`) |
| `OPTERYX_MAX_RESULT_ROWS` | api | Row cap per result (default `100000`) |
| `OPTERYX_API_URL` | ui | Where the browser reaches the API, if it's not on the same origin |

See the [full configuration reference](docs/reference.md#configuration) for every
setting.

## Learn more

[docs/reference.md](docs/reference.md) covers the rest:

- deploying behind your own reverse proxy, and scaling the API out
- every setting for the `api` and `ui` containers
- catalog recipes (Polaris, BigLake, a local SQLite catalog) and cloud-storage credentials
- how queries, sign-in and the Studio adapter work
- rebuilding the UI from upstream Studio
- running without Docker, and the test suite
