"""The OData surface: discovery only.

Two endpoints, both read-only, and both there because Studio's catalog panel calls
them:

    GET /odata/api/v4/                                            the service document
    GET /odata/api/v4/{workspace}/{schema}/{table}/$metadata      EDMX

There is no `/job/{id}` row read: the box stores no results. Studio's reads of a
result's rows are answered in the browser from the response that ran it (see
scripts/box_adapter.js).

**There is deliberately no entity-set read over datasets.** An earlier version served rows with a
subset of `$select`/`$filter`/`$orderby`/`$top`/`$skip`/`$count`, which meant
parsing attacker-controlled `$filter` text into SQL. Nothing uses it: the panel
lists datasets and reads schemas, and the box's own query path is /api/v1/query.
Carrying a SQL-generating endpoint for a client that does not exist is cost and risk
for nothing, so it is gone rather than left switched off.

If Excel or Power BI support is wanted later, the thing to port is
odata.opteryx's `app/odata/` logical-plan builder — real `$filter` and `$apply`
against the engine's own planner — not a second hand-rolled SQL renderer.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from app.config import settings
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

    document = build_edmx(
        workspace, schema, table, relation_schema,
        snapshot=catalog_service.load_snapshot(workspace, schema, table),
    )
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
