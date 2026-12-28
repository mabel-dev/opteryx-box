# opteryx-box on Postgres: first slice

Status: proposed, 2026-12-28. Nothing here is built. The SQL has not been run.

## What the box becomes

One customer, four servers, S3-compatible storage. No Firestore, no Cloud Tasks, and no
other Google service. It must run on Hetzner, OVH, or a customer's own hardware.

| Server | Runs | State |
|---|---|---|
| `front` | Studio, TLS, sign-in, access control, uploads | none |
| `worker` | worker and odata: everything that executes a query | scratch disk only |
| `postgres` | catalog, users, policies, job queue, schedules | **all of it** |
| `jobs` | jobs API, scheduler, triggers, maintenance | none |

Table data, manifests and query results live in object storage.

This replaces today's box, which is stateless, read-only, has a single login and reads an
external Iceberg catalog.

Two rules hold throughout:

1. **`jobs` never executes a statement.** A schedule, trigger or maintenance pass inserts a job.
2. **The worker and odata have separate memory limits.** Both run the engine, and one large
   query must not take the other down.

## What the slice proves

The biggest risk is whether the native catalog, written for Firestore, behaves correctly on
Postgres. The slice is the shortest path that would show it does not:

1. `CREATE TABLE ... AS SELECT`
2. `INSERT INTO`
3. `SELECT`, with a predicate that prunes files
4. `CREATE TASK` on a schedule, which fires once and inserts rows

These run through a real queue, a separate worker process and an S3-compatible bucket.

**Not in the slice:** Studio changes, odata, uploads, multi-user administration, commit
triggers, materialized views, compaction, expiry, customer secrets, backups, installers.

## What already helps

| Need | Already there |
|---|---|
| Swap the database client | `OpteryxCatalog(firestore_client=...)` accepts any object |
| Swap storage | `OpteryxCatalog(io=...)` and `iops/s3.py::S3FileIO` |
| Read table data from S3 | the engine signs `s3://` reads; `AWS_S3_ENDPOINT` selects the store |
| Use our own catalog constructor | `OpteryxConnector` accepts a callable catalog factory |
| Run schedules | `fire_due_schedules(client, now_ms, catalog_factory)` keeps no state between ticks |
| Fire a task | firing already submits over HTTP to the jobs API, not through Cloud Tasks |
| Resolve policies | `policies_for` reads them through the catalog's own client |

## Changes in opteryx-catalog

### 1. A document-store interface

Add `opteryx_catalog/store/`, the only place allowed to import a database client:

```
store/
  __init__.py    transactional, FieldFilter, FieldPath, DELETE_FIELD, Increment, errors
  firestore.py   passes straight through to google-cloud-firestore
  postgres.py    the implementation below
```

The interface is the part of the Firestore client the catalog uses, and no more:

- **Client:** `collection`, `collection_group`, `get_all`, `batch`, `transaction`
- **Collection:** `document`, `stream`, `list_documents`, `where`, `select`, `limit`
- **Document:** `get`, `set(merge=)`, `create`, `update`, `delete`, `collection`, `collections`,
  `id`, `path`
- **Filters:** `==`, `<=`, `in`, `array_contains`
- **Transaction:** document `get` and collection `stream` inside it, then `set`, `update`, `delete`

Keeping this shape leaves the catalog's logic alone. The hosted service stays on Firestore
through the same interface, so there is one catalog, not a fork.

The Google packages move from required dependencies to a `gcp` extra. Today `clients.py` and
`opteryx_catalog.py` import them at module level, so the catalog cannot be imported without them.

### 2. A storage root

Locations are built as `gs://{gcs_bucket}/...` in `_name_location`, `_mint_location`,
`_require_creation_location`, `_blob_name` and the dataset loader. Replace these with one
`storage_root`, such as `s3://acme-opteryx`. An existing `gcs_bucket="x"` means `gs://x`, so
hosted callers do not change.

`_catalog_for`, which opens another workspace, must also pass on `io` and `storage_root`. It
passes neither `io` nor any non-GCS location today, so it would silently lose the S3 settings.

`S3FileIO.exists` returns `False` on *any* client error, including a refused credential. That
must become "not found" only, with every other error raised, before the box relies on it.

### 3. A job submitter

`trigger_firing._post_job` gets a federator token and posts to `JOBS_URL`. Make the transport
replaceable, with HTTP as the default. The box's scheduler sits beside the jobs API and submits
directly, so the slice needs no service-to-service login.

## Postgres: catalog documents

```sql
CREATE TABLE catalog_doc (
    path    text COLLATE "C" PRIMARY KEY,  -- acme/sales/datasets/orders
    parent  text COLLATE "C" NOT NULL,     -- acme/sales/datasets
    kind    text COLLATE "C" NOT NULL,     -- datasets
    id      text COLLATE "C" NOT NULL,     -- orders
    data    jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object')
);

CREATE UNIQUE INDEX catalog_doc_parent ON catalog_doc (parent, id);
CREATE INDEX catalog_doc_kind ON catalog_doc (kind);

CREATE INDEX catalog_doc_due ON catalog_doc (((data ->> 'next-due-at-ms')::bigint))
    WHERE kind = 'triggers' AND data ->> 'event-kind' = 'schedule';
```

`COLLATE "C"` matches Firestore's document-id order for the names we use and makes prefix
ranges on `path` usable.

Documents, not relational tables, because the catalog reads and writes whole documents and
changes shape often. Splitting them up would mean rewriting the catalog twice, once per backend.
Jobs do get a real table, because nothing about them needs to match Firestore.

### Behaviour that must match

| Firestore behaviour | On Postgres |
|---|---|
| Transactions retry when something they read changes | `SERIALIZABLE`; retry on `40001` and `40P01`, 5 attempts |
| A transaction can depend on a document being **absent** | covered by `SERIALIZABLE`. `SELECT ... FOR UPDATE` is **not** enough: it cannot lock a missing row |
| A transaction can depend on a whole **collection** (rename, tags) | also covered by `SERIALIZABLE`; row locks would miss a row added later |
| Writes are held until commit | queue in memory, apply at commit; a read after a write raises |
| `create` fails if the document exists | plain `INSERT`; unique violation becomes `AlreadyExists` |
| `update` fails if it does not | no matching row becomes `NotFound` |
| `set(merge=True)` merges nested maps | merge in Python under a row lock. `jsonb \|\|` is shallow and would lose keys |
| `update` accepts dotted and backtick-quoted paths | parse as `FieldPath` does; catalog field names contain hyphens |
| Deleting a document leaves its children | same: no cascade |
| `list_documents` returns parents with children but no document | derive ids from the path range, not only from rows |

Absence matters because commits rely on it. `_set_if_pointer_unmoved` checks that a snapshot id
is unused before writing it; two writers passing that check once dropped a commit's files from a
dataset (2026-12-07). `create_dataset_with_files` checks a name is free in the same way.

**Values.** Accept JSON types only. Datetimes, bytes and non-finite floats raise an error rather
than being converted quietly. JSONB also refuses NUL characters in text.

**Connections.** Every single-document write runs in its own transaction. Threads take
connections from a pool; a transaction holds one connection for its whole life.

## Postgres: jobs

```sql
CREATE TABLE job (
    execution_id      text COLLATE "C" PRIMARY KEY,
    status            text NOT NULL CHECK (status IN
                        ('SUBMITTED','EXECUTING','COMPLETED','FAILED','CANCELLED')),
    pool              text NOT NULL CHECK (pool IN ('interactive','background')),
    sql_text          text NOT NULL,
    parameters        jsonb,
    submitted_by      text NOT NULL,
    policies          jsonb NOT NULL CHECK (jsonb_typeof(policies) = 'array'),
    origin            text,
    trigger           jsonb,
    statement_kind    text,
    attempt           integer NOT NULL DEFAULT 0,
    claimed_by        text,
    claimed_at        timestamptz,
    lease_expires_at  timestamptz,
    result_manifest   text,
    error             text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    finished_at       timestamptz
);

CREATE INDEX job_pending ON job (pool, created_at, execution_id) WHERE status = 'SUBMITTED';
CREATE INDEX job_leases ON job (lease_expires_at) WHERE status = 'EXECUTING';
```

`policies` is `NOT NULL` with no default on purpose. The engine reads missing policies as *owner
of everything*, so a job without them must be impossible to store. An empty array means no access.
This is a live hazard: `policies_for` returns `None`, not `[]`, for a user with no grants. The jobs
API must turn that into `[]`, and the constraint catches any path that forgets.

Claiming a job, trying `interactive` before `background`:

```sql
UPDATE job SET status = 'EXECUTING', claimed_by = $1, claimed_at = now(),
               lease_expires_at = now() + $2::interval, attempt = attempt + 1
WHERE execution_id = (
    SELECT execution_id FROM job
    WHERE status = 'SUBMITTED' AND pool = $3
    ORDER BY created_at, execution_id
    FOR UPDATE SKIP LOCKED LIMIT 1)
RETURNING *;
```

- **Waking:** submission calls `NOTIFY job_ready` in the inserting transaction. Workers `LISTEN`,
  and still poll every 2 seconds. Notifications can be missed; the poll is what guarantees work runs.
  `LISTEN` needs a direct connection, not a transaction-mode pooler.
- **Leases:** the worker renews while running, matching on `execution_id`, `claimed_by` and
  `attempt`. Finishing a job uses the same match, so a worker that lost its lease cannot overwrite
  a newer attempt.
- **Lost workers:** as in the hosted fleet, an expired read-only statement is requeued up to its
  attempt limit. Anything else is marked failed, because it may already have committed.

## Schedules

The scheduler loop on `jobs` runs every few seconds:

1. Take a Postgres advisory lock, so a second scheduler stays idle.
2. Call `fire_due_schedules` with the Postgres client and the box's catalog factory.
3. Each due trigger is claimed in a transaction, then submitted as `EXECUTE <task>`.

There is no plan, clock VM or queue service. The advisory lock saves work; the claim is what
prevents double firing.

The jobs API resolves who a fired task runs as. It reads `runs-as` from the stored trigger, never
from the request, then calls `policies_for` for that user. This follows `_resolve_task_submission`
in jobs.opteryx, without billing.

**Known gap, same as hosted:** a crash between claiming a tick and submitting its job loses that
run. Here both steps share a database, so a later version can make them one transaction.

## Storage settings

The engine and boto3 read different variables. The box sets both from one value:

| Box setting | Sets |
|---|---|
| `BOX_S3_ENDPOINT` | `AWS_S3_ENDPOINT` (engine), `AWS_ENDPOINT_URL_S3` (boto3) |
| `BOX_S3_REGION` | `AWS_REGION` |
| `BOX_S3_ACCESS_KEY`, `BOX_S3_SECRET_KEY` | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` |
| `BOX_STORAGE_ROOT` | the catalog's `storage_root` |
| `BOX_DATABASE_URL` | the Postgres connection |

Results go to `{storage_root}/_results/{execution_id}/`, removed by a bucket lifecycle rule.
`_results` must be refused as a workspace name.

## Layout in this repository

```
app/box/         settings, catalog factory, session building, database migrations
app/jobs/        jobs API and scheduler
app/runner/      claim loop, leases, result writing
compose.yaml     postgres, storage, jobs, worker, front: one container per server
```

The box currently pins `opteryx-core <0.10` and `opteryx-iceberg <0.2`. The slice needs current
releases of the engine and catalog, published to PyPI. Dropping the SQLite demo catalog removes
the reason for the Iceberg pin.

## Build order

1. **Contract tests for the store interface,** run against the Firestore emulator. These define
   "correct". Existing catalog tests use hand-written fakes, which repeat our assumptions about
   Firestore and cannot prove them.
2. **The Postgres store,** until it passes the same tests.
3. **Decision point.** Run the catalog's commit, create, rename and schedule-claim paths on
   Postgres with concurrent writers. If matching behaviour needs changes throughout the catalog,
   stop and reconsider before building further.
4. **Storage root and S3,** then create, insert and select in one process.
5. **Queue and worker** as separate processes.
6. **Schedules.**

Steps 1 to 4 are in opteryx-catalog and ship to the hosted service too, so each must leave hosted
behaviour unchanged.

## Done when

1. The four statements work through `compose.yaml` from an empty database and bucket.
2. They work against a real Hetzner or OVH bucket. `hadro` is read-only, so it cannot test this.
3. The images contain no `google-*` package, and the run makes no request to a Google host.
4. Twenty concurrent inserts into one table lose no rows: each one commits or reports a conflict.
5. Two sessions creating the same table produce one table and one clear error.
6. Killing the worker mid-`SELECT` reruns it. Killing it mid-`INSERT` reports failure, and never
   inserts twice.
7. Two schedulers running together fire a due task once.
8. A user with no grants can read nothing, including through a scheduled task they own.
9. Restarting Postgres mid-run recovers without restarting the other servers by hand.
10. The hosted catalog test suite still passes on Firestore.

## After the slice

In order: backups with a tested restore, multi-user sign-in and policies, Studio, odata, uploads,
commit triggers and maintenance, customer secrets, then installation and upgrades. **Backups come
first: Postgres holds the only record of which files make up each table.** Losing it leaves the
data in the bucket with nothing to say what it is.

## Retiring the read-only box

Decided 2026-12-28: today's stateless, read-only Iceberg box is retired. There is one box.

1. Settle the three uncommitted Studio paging edits, then tag the last version.
2. Replace the README. It promises a stateless, read-only box with one-click deploys.
3. Remove the DigitalOcean and Render deploy templates, which would keep creating the old one.
4. Shut down the public Cloud Run service `opteryx-box`, then its secret `opteryx-box-signing-key`,
   after checking nobody uses it.
5. Drop the box from the security plans in opteryx-infrastructure (`docs/sec-01`, `docs/sec-02`),
   and correct the README links in opteryx-playground.

The old code stays on `main` until the slice replaces it, because Studio's build, the sign-in code
and the image recipe are worth reusing.

## Decisions needed

1. **Connecting a customer's Iceberg catalog:** with the old box gone, nothing offers this for
   self-hosting. Recommended as a later feature of the new box.
2. **Postgres:** ours on the third server, or the provider's managed one? Recommended: support any
   Postgres URL, and run our own by default because Hetzner may not offer a managed one.
