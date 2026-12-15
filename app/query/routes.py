"""The query API: run a statement, or check one.

    POST /api/v1/query    run it; the response carries the rows
    POST /api/v1/check    bind it without running it, for as-you-type hints

There is no job resource. jobs.opteryx is asynchronous because the fleet's
statements can outlive a request and its results are shared across services;
the box has neither problem, and a job that outlives its request has to be
stored somewhere, which is exactly what stops a service scaling out. So a
statement here is answered in the response that asked for it.
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response

from app.config import settings
from app.identity import current_identity
from app.query import models
from app.query.execute import run

router = APIRouter(prefix="/api/v1")

# Statements in flight in THIS process. The engine is itself multi-threaded, so
# running many statements at once on one instance oversubscribes it rather than
# going faster; more throughput comes from more instances, which is what being
# stateless buys. Excess requests wait here rather than fail.
_slots = asyncio.Semaphore(settings.max_concurrent_queries)


@router.post("/query", response_model=models.QueryResponse)
async def run_query(
    request: models.QueryRequest,
    identity: str = Depends(current_identity),
) -> Response:
    if not request.sql_text.strip():
        raise HTTPException(status_code=400, detail="sql_text cannot be empty")
    async with _slots:
        body = await asyncio.to_thread(run, request.sql_text, request.parameters, identity)
    return Response(content=body, media_type="application/json")


@router.post("/check", response_model=models.CheckResponse)
async def check_statement(
    request: models.CheckRequest,
    identity: str = Depends(current_identity),
) -> models.CheckResponse:
    """Validate a statement without running it.

    Studio calls this as you type, so it must be cheap and must never execute.
    """
    from app.query.checker import check_sql

    return await asyncio.to_thread(check_sql, request.sql_text)
