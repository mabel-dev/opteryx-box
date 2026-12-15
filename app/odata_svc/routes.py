"""The OData surface: discovery only.

Two endpoints, both read-only, and both there because Studio's catalog panel calls
them:

    GET /odata/api/v4/                                            the service document
    GET /odata/api/v4/{workspace}/{schema}/{table}/$metadata      EDMX

One more serves a job's result rows, because Studio reads them from there:

    GET /odata/api/v4/job/{execution_id}      $top, $skip, $orderby, and one $filter

**There is deliberately no entity-set read over datasets.** An earlier version served rows with a
subset of `$select`/`$filter`/`$orderby`/`$top`/`$skip`/`$count`, which meant
parsing attacker-controlled `$filter` text into SQL. Nothing uses it: the panel
lists datasets and reads schemas, and the box's own query path is the jobs API.
Carrying a SQL-generating endpoint for a client that does not exist is cost and risk
for nothing, so it is gone rather than left switched off.

If Excel or Power BI support is wanted later, the thing to port is
odata.opteryx's `app/odata/` logical-plan builder — real `$filter` and `$apply`
against the engine's own planner — not a second hand-rolled SQL renderer.
"""

from __future__ import annotations

import logging
import re

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from app.config import settings
from app.jobs import store as job_store
from app.jobs.results import rows_page
from app.identity import current_identity
from app.odata_svc import catalog as catalog_service
from app.odata_svc.metadata import build_edmx, etag_for

logger = logging.getLogger("opteryx.box")

router = APIRouter(prefix="/odata/api/v4")


@router.get("/", include_in_schema=False)
async def service_document(
    request: Request, identity: str = Depends(current_identity)
) -> JSONResponse:
    """Every dataset the box can query.

    The shape is what Studio's panel parses: `value[]` of objects whose `name` is
    the fully-qualified `workspace.schema.table`. `role` is always "owner" -- the
    box has one identity and it owns everything in the container.
    """
    base = str(request.base_url).rstrip("/")
    value = []
    for name in catalog_service.list_datasets():
        workspace, _, remainder = name.partition(".")
        schema, _, table = remainder.partition(".")
        value.append(
            {
                "name": name,
                "kind": "EntitySet",
                "url": f"{base}/odata/api/v4/{workspace}/{schema}/{table}",
                "source": "Table",
                "role": "owner",
                "ordered": False,
                "orderBy": None,
                "orderDirection": None,
            }
        )
    return JSONResponse({"@odata.context": f"{base}/odata/api/v4/$metadata", "value": value})


@router.get("/{workspace}/{schema}/{table}/$metadata", include_in_schema=False)
async def dataset_metadata(
    workspace: str,
    schema: str,
    table: str,
    request: Request,
    identity: str = Depends(current_identity),
) -> Response:
    if workspace not in settings.workspaces:
        raise HTTPException(
            status_code=404,
            detail=(
                f"unknown workspace {workspace!r}; this box serves "
                f"{', '.join(repr(name) for name in settings.workspaces)}"
            ),
        )

    relation_schema = catalog_service.load_schema(workspace, schema, table)
    if relation_schema is None:
        raise HTTPException(status_code=404, detail=f"no such dataset: {schema}.{table}")

    document = build_edmx(workspace, schema, table, relation_schema)
    etag = etag_for(document)

    # Studio revalidates with If-None-Match; a schema that has not changed costs a
    # 304 rather than the whole document again.
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag})

    return Response(
        content=document,
        media_type="application/xml",
        headers={"ETag": etag, "OData-Version": "4.0"},
    )


# Studio pages an unsorted result with `$filter=__opteryx_row_number ge N`, the
# fleet's hidden row-position column. The box stores parts in order, so that is
# simply "from row N". It is the only $filter this route accepts: arbitrary
# $filter text is exactly the SQL-generation surface this module refuses (above).
_ROW_NUMBER_FILTER = re.compile(r"^\s*__opteryx_row_number\s+ge\s+(\d+)\s*$")
_MAX_TOP = 10000
_DEFAULT_TOP = 1000


def _parse_order(orderby: str, columns: list[str]) -> tuple[str, bool]:
    """`<column> [asc|desc]`, where the column is one of the result's own."""
    text = orderby.strip()
    descending = False
    head, _, tail = text.rpartition(" ")
    if head and tail.lower() in ("asc", "desc"):
        text, descending = head.strip(), tail.lower() == "desc"
    if text not in columns:
        raise HTTPException(status_code=400, detail=f"$orderby: no column named {text!r}")
    return text, descending


@router.get("/job/{execution_id}", include_in_schema=False)
async def job_rows(
    request: Request,
    execution_id: str,
    identity: str = Depends(current_identity),
) -> JSONResponse:
    """A finished job's rows, as odata.opteryx's `/api/v4/job/{id}` returns them."""
    params = request.query_params
    record = job_store.get(execution_id)
    if record is None:
        raise HTTPException(status_code=404, detail="job not found")
    if record["status"] != job_store.COMPLETED:
        raise HTTPException(status_code=409, detail=f"the job is {record['status']}, not COMPLETED")
    manifest = job_store.read_manifest(execution_id)
    if manifest is None:
        raise HTTPException(status_code=409, detail="the job has no results")

    def _int(name: str, default: int) -> int:
        raw = params.get(name)
        if raw is None:
            return default
        try:
            value = int(raw)
        except ValueError:
            raise HTTPException(status_code=400, detail=f"{name} must be an integer") from None
        if value < 0:
            raise HTTPException(status_code=400, detail=f"{name} cannot be negative")
        return value

    top = min(_int("$top", _DEFAULT_TOP), _MAX_TOP)
    offset = _int("$skip", 0)
    row_filter = params.get("$filter")
    if row_filter:
        match = _ROW_NUMBER_FILTER.match(row_filter)
        if match is None:
            raise HTTPException(
                status_code=400,
                detail="$filter: only `__opteryx_row_number ge <n>` is supported here",
            )
        offset += int(match.group(1))
    unsupported = [k for k in params if k.startswith("$") and k not in ("$top", "$skip", "$filter", "$orderby")]
    if unsupported:
        raise HTTPException(status_code=400, detail=f"not supported here: {', '.join(unsupported)}")

    columns = [column["name"] for column in manifest.get("columns") or []]
    order = _parse_order(params["$orderby"], columns) if params.get("$orderby") else None

    base = str(request.base_url).rstrip("/")
    return JSONResponse(
        {
            "@odata.context": f"{base}/odata/api/v4/$metadata#job_{execution_id}",
            "value": rows_page(manifest, offset, top, order),
        },
        headers={"OData-Version": "4.0"},
    )
