"""The jobs API: the contract Studio is written against.

Paths, status values and response shapes match jobs.opteryx exactly. Where the
fleet reads Firestore and GCS, this reads SQLite and local disk; everything above
that is the same conversation.
"""

from __future__ import annotations

import asyncio
import json
import logging
import secrets
import time

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response

from app.config import settings
from app.identity import current_identity
from app.jobs import models, runner, store
from app.jobs.results import render_columns

logger = logging.getLogger("opteryx.box")

router = APIRouter(prefix="/api/v1")

# The fleet's bounds, kept so a client tuned against it behaves identically here.
# num_rows=0 is also accepted: everything but the rows (status, timings, declared
# columns). Studio reads a result's rows from /odata/api/v4/job/{id} and this for
# the rest.
_MIN_ROWS, _MAX_ROWS = 100, 10000

# A long-poll (`wait`) is held at most this long, as on jobs.opteryx.
_MAX_WAIT_S = 20.0
_WAIT_POLL_S = 0.1


def _status_response(execution_id: str, record: dict) -> models.JobStatusResponse:
    return models.JobStatusResponse(
        execution_id=execution_id,
        status=record["status"],
        started_at=record["started_at"],
        finished_at=record["finished_at"],
        results_url=(
            f"/api/v1/jobs/{execution_id}/results"
            if record["status"] == store.COMPLETED
            else None
        ),
        error_message=record["error"],
        error_position=record["error_position"],
    )


async def _wait_for_change(execution_id: str, wait: float, seen: str | None) -> None:
    """Hold until the job's status changes or turns terminal, or `wait` runs out.

    "Changes" is measured from `seen`, the status the client last saw, when it
    sends one -- otherwise from the first read here. Without it a job that moved
    to EXECUTING between the submit and this request would do so unseen, and the
    hold would last until it COMPLETED. Same rule as jobs.opteryx.
    """
    deadline = time.monotonic() + min(wait, _MAX_WAIT_S)
    record = _require_job(execution_id)
    initial = record["status"]
    if initial in store.TERMINAL_STATUSES or (seen and initial != seen):
        return
    while time.monotonic() < deadline:
        await asyncio.sleep(min(_WAIT_POLL_S, max(0.0, deadline - time.monotonic())))
        record = store.get(execution_id)
        if record is None or record["status"] != initial:
            return


def _require_job(execution_id: str) -> dict:
    record = store.get(execution_id)
    if record is None:
        raise HTTPException(status_code=404, detail="job not found")
    return record


@router.post("/jobs", response_model=models.JobCreateResponse, status_code=201)
async def create_job(
    request: models.JobCreateRequest,
    identity: str = Depends(current_identity),
) -> models.JobCreateResponse:
    if not request.sql_text.strip():
        raise HTTPException(status_code=400, detail="sql_text cannot be empty")

    execution_id = secrets.token_urlsafe(16)
    record = store.create(
        execution_id,
        request.sql_text,
        request.parameters,
        request.client_info,
    )
    runner.submit(execution_id)

    return models.JobCreateResponse(
        execution_id=execution_id,
        status=record["status"],
        created_at=record["created_at"],
        status_url=f"/api/v1/jobs/{execution_id}/status",
    )


# NOTE: declared BEFORE /jobs/{identifier}/... so that "recent" is not captured as
# an identifier. FastAPI matches in declaration order.
@router.get("/jobs/recent", response_model=list[models.QueryJob])
async def recent_jobs(
    filter: str | None = None,  # noqa: A002 - the fleet's parameter name
    identity: str = Depends(current_identity),
) -> list[models.QueryJob]:
    if settings.sandbox:
        # A sandbox has one identity shared by every visitor, so "recent queries"
        # is everyone's queries -- a stranger's browsing history handed to the next
        # stranger, and an obvious thing to fill with abuse. The listing is refused
        # rather than filtered: there is no per-visitor identity to filter BY.
        return []
    return [models.QueryJob(**record) for record in store.recent(limit=50, contains=filter)]


@router.get("/jobs/{execution_id}/status", response_model=models.JobStatusResponse)
async def job_status(
    execution_id: str,
    identity: str = Depends(current_identity),
) -> models.JobStatusResponse:
    return _status_response(execution_id, _require_job(execution_id))


@router.post("/jobs/{execution_id}/cancel", response_model=models.JobCancelResponse)
async def cancel_job(
    execution_id: str,
    identity: str = Depends(current_identity),
) -> models.JobCancelResponse:
    outcome = store.cancel(execution_id)
    if outcome is None:
        raise HTTPException(status_code=404, detail="job not found")
    cancelled, status_value = outcome
    return models.JobCancelResponse(
        execution_id=execution_id, cancelled=cancelled, status=status_value
    )


@router.get("/jobs/{execution_id}/results")
async def job_results(
    execution_id: str,
    num_rows: int = Query(5000),
    offset: int = Query(0),
    verbose: bool = Query(False),
    wait: float = Query(0),
    seen: str | None = Query(None),
    identity: str = Depends(current_identity),
) -> Response:
    if num_rows != 0 and not _MIN_ROWS <= num_rows <= _MAX_ROWS:
        raise HTTPException(
            status_code=400,
            detail=f"num_rows must be 0, or between {_MIN_ROWS} and {_MAX_ROWS} inclusive",
        )
    if offset < 0:
        raise HTTPException(status_code=400, detail="offset cannot be negative")
    if wait < 0:
        raise HTTPException(status_code=400, detail="wait must be non-negative")

    if wait > 0:
        await _wait_for_change(execution_id, wait, (seen or "").upper() or None)

    record = _require_job(execution_id)

    # Not finished, or finished without results: 202 with the job's status, as
    # jobs.opteryx answers. A results body never has a `status` field and this one
    # always does, which is how Studio's long-poll tells the two apart.
    if record["status"] != store.COMPLETED:
        return Response(
            content=_status_response(execution_id, record).model_dump_json(),
            media_type="application/json",
            status_code=202,
        )

    telemetry = record["telemetry"] or {}

    envelope = models.JobResultsResponse(
        execution_id=execution_id,
        created_at=record["created_at"],
        started_at=record["started_at"],
        finished_at=record["finished_at"],
        sql_text=record["sql_text"],
        submitted_by=record["submitted_by"],
        description=record["description"],
        error_message=record["error"],
        error_position=record["error_position"],
        total_rows=record["total_rows"] or 0,
        total_size_estimate=record["total_size_estimate"] or 0,
        bytes_processed=telemetry.get("bytes_processed", 0) or 0,
        time_taken_s=telemetry.get("time_taken_s", 0) or 0,
        time_planning_s=telemetry.get("time_planning_s", 0) or 0,
        time_executing_s=telemetry.get("time_executing_s", 0) or 0,
        engine_timings=telemetry.get("engine_timings", {}) or {},
        sensor_data=telemetry.get("sensor_data", {}) or {} if verbose else {},
        edges=telemetry.get("edges", []) or [] if verbose else [],
        messages=[
            message if isinstance(message, dict) else {"message": str(message)}
            for message in telemetry.get("messages", []) or []
        ],
    )

    manifest = store.read_manifest(execution_id)
    if manifest is None:
        raise HTTPException(status_code=500, detail="result manifest missing for completed job")

    total = manifest.get("total_rows", 0)
    if num_rows and offset + num_rows < total:
        envelope.next_page = (
            f"/api/v1/jobs/{execution_id}/results?num_rows={num_rows}&offset={offset + num_rows}"
            + ("&verbose=true" if verbose else "")
        )

    # The column data is rendered straight from its columnar buffers to JSON bytes
    # and spliced into the envelope, rather than being materialised as Python
    # objects and re-encoded by pydantic. This is how jobs.opteryx does it, and it
    # is not premature: the payload bulk IS the result set.
    data_json = render_columns(manifest, offset=offset, limit=num_rows)
    head = envelope.model_dump_json(exclude={"data"}).encode("utf-8")
    body = head[:-1] + b',"data":' + data_json + b"}"

    store.update(execution_id, last_read_at=None)
    return Response(content=body, media_type="application/json")


@router.post("/check", response_model=models.CheckResponse)
async def check_statement(
    request: models.CheckRequest,
    identity: str = Depends(current_identity),
) -> models.CheckResponse:
    """Validate a statement without running it.

    Studio calls this as you type, so it must be cheap and must never execute.
    """
    from app.jobs.checker import check_sql

    return check_sql(request.sql_text)
