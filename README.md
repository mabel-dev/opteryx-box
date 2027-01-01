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
- **Works with your Iceberg catalog.** AWS Glue, Amazon S3 Tables, Apache Polaris,
  Google BigLake and other Iceberg REST catalogs, plus Hive, and SQL catalogs in
  PostgreSQL or SQLite. You can attach several at once.
- **Read-only.** The box never writes to your tables.
- **Stateless and horizontally scalable.** Two small containers with no database and
  no disk. Run as many API instances as your load needs, behind any load balancer.
- **One admin user.** A box has a single sign-in, and whoever holds it can query
  everything the box can read. There are no separate users, roles or permissions.
  Sign-in issues signed, JWKS-discoverable JWTs.
- **The same Studio.** The editor, catalog browser, result grid, sorting, paging and
  CSV/JSON export from the hosted product.

## Quick start

You need Docker, on x86 or ARM. In an empty folder, create `compose.yaml`:

```yaml
services:
  api:
    image: ghcr.io/mabel-dev/opteryx-box-api:0.2.1
    env_file: .env
    restart: unless-stopped
  ui:
    image: ghcr.io/mabel-dev/opteryx-box-ui:0.2.1
    environment:
      OPTERYX_API_UPSTREAM: api:8080
    ports:
      - "127.0.0.1:8080:8080"
    restart: unless-stopped
```

Beside it, create `.env` with a password of at least 8 characters:

```ini
OPTERYX_ADMIN_PASSWORD='choose-a-long-password'
```

Then start it:

```bash
docker compose up --detach
```

Open **<http://localhost:8080>** and sign in as `admin` with that password.
A demo catalog is built in, so you can run a query straight away:

```sql
SELECT * FROM main.demo.planets;
```

The same images are on Docker Hub as `joocer/opteryx-box-api` and `joocer/opteryx-box-ui`.
To build them yourself, see [Run it](docs/reference.md#run-it).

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
`OPTERYX_CATALOG_PROPERTIES`. The reference has recipes for
[AWS Glue and Amazon S3 Tables](docs/reference.md#aws-glue-and-amazon-s3-tables),
Apache Polaris and Google BigLake.

The box queries Iceberg tables. It can't read plain Parquet files in a private
bucket: [see why, and what to do](docs/reference.md#plain-files-in-a-bucket).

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
- catalog recipes (Glue, S3 Tables, Polaris, BigLake, a local SQLite catalog) and cloud-storage credentials
- how queries, sign-in and the Studio adapter work
- rebuilding the UI from upstream Studio
- running without Docker, and the test suite

## Licence

opteryx-box is licensed under [Apache-2.0](LICENSE). The third-party software in
`vendor/`, `ui/site/vendor/` and `ui/site/fonts/` keeps its own licence.
