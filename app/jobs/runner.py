"""Statement execution: the box's replacement for Cloud Tasks plus worker.opteryx.

A submitted statement is handed to a bounded thread pool and the request returns
immediately with a handle, exactly as the fleet's async job API does. The pool is
the queue; there is no broker.

The API keeps its asynchronous SHAPE on purpose. Studio submits, polls
`/status`, then fetches `/results` (see web.opteryx's `js/sql_ide.js`), so a
synchronous endpoint would mean forking the UI's query path to gain nothing --
the work is the same work either way.
"""

from __future__ import annotations

import datetime
import logging
import traceback
from concurrent.futures import ThreadPoolExecutor

from draken.morsels.morsel import Morsel
from rugo import parquet as rugo_parquet

from app.config import settings
from app.engine import session
from app.jobs import store

logger = logging.getLogger("opteryx.box")

_pool = ThreadPoolExecutor(
    max_workers=settings.max_concurrent_jobs, thread_name_prefix="opteryx-box-job"
)


def _manifest_columns(morsel: Morsel) -> list[dict]:
    """Name and SQL type for each result column.

    Reads `Vector.type_name`, NOT `Morsel.schema`: the latter is the PHYSICAL type,
    which would publish an IPv4 column as UINT32 and a DECIMAL(10,2) as bare
    DECIMAL. This manifest is the only schema the results endpoint ever sees, so a
    physical name here is the type the caller gets told.
    """
    columns = []
    for raw_name in morsel.column_names:
        name = raw_name.decode("utf-8") if isinstance(raw_name, bytes) else str(raw_name)
        try:
            type_name = morsel.column(name).type_name
        except Exception as exc:  # noqa: BLE001 - a nameless type must not fail a good job
            logger.warning("no SQL type name for result column %r: %s", name, exc)
            dtype = morsel.schema.get(name)
            type_name = getattr(dtype, "name", str(dtype))
        columns.append({"name": name, "type": type_name})
    return columns


def _write_part(execution_id: str, morsel: Morsel, index: int) -> tuple[str, int, int]:
    path = store.result_dir(execution_id) / f"part-{index:05d}.parquet"
    data = rugo_parquet.write_parquet(morsel, compression="zstd", bloom_filters=False)
    path.write_bytes(data)
    return str(path), morsel.num_rows, len(data)


def _error_position(exc: BaseException) -> dict | None:
    """The failure's span in the submitted SQL, if the engine located one.

    opteryx's SqlError subclasses carry a `SourcePosition` whose fields are exactly
    the ones ErrorPosition declares, so this is a shape conversion and nothing more.
    Absent for most failures -- a permission, a timeout, a missing dataset has
    nowhere in the statement to point -- and that is ordinary, not missing data.
    """
    position = getattr(exc, "position", None)
    if position is None:
        return None
    try:
        return {
            "start_line": position.start_line,
            "start_column": position.start_column,
            "end_line": position.end_line,
            "end_column": position.end_column,
            "start_offset": position.start_offset,
            "end_offset": position.end_offset,
        }
    except AttributeError:
        # An engine that changes the shape must not turn a located failure into a
        # crash inside the failure handler.
        logger.warning("unrecognised error position shape: %r", position)
        return None


def _execute(execution_id: str) -> None:
    record = store.get(execution_id)
    if record is None:
        logger.error("job %s vanished before execution", execution_id)
        return
    # A job cancelled while it sat in the queue must not then run. The pool has no
    # way to withdraw a submitted callable, so the check happens here instead.
    if record["status"] != store.QUEUED:
        logger.info("job %s is %s, not running it", execution_id, record["status"])
        return

    store.mark_started(execution_id)
    try:
        query_session = session(execution_id)
        morsels = query_session.execute_to_morsels(
            record["sql_text"],
            params=record["parameters"] or None,
            max_size=settings.result_batch_rows,
        )

        parts: list[tuple[str, int, int]] = []
        columns: list[dict] | None = None
        total_rows = 0
        total_size = 0
        for index, morsel in enumerate(morsels):
            if columns is None:
                columns = _manifest_columns(morsel)
            # An empty trailing morsel still carries the schema, which is why
            # `columns` is taken from the first morsel regardless of its row count,
            # but it is not worth a parquet file.
            if morsel.num_rows == 0:
                continue
            path, rows, size = _write_part(execution_id, morsel, index)
            parts.append((path, rows, size))
            total_rows += rows
            total_size += size

        manifest = {
            "parts": [
                {"path": path, "rows": rows, "approx_size": size} for path, rows, size in parts
            ],
            "total_parts": len(parts),
            "total_rows": total_rows,
            "total_size_estimate": total_size,
            "compression": "zstd",
            "columns": columns or [],
            "created_at": datetime.datetime.now(tz=datetime.timezone.utc).isoformat(),
        }
        manifest_location = store.write_manifest(execution_id, manifest)

        telemetry = {}
        try:
            telemetry = dict(query_session.statistics or {})
        except Exception as exc:  # noqa: BLE001 - telemetry must not fail a good job
            logger.warning("no telemetry for job %s: %s", execution_id, exc)

        store.mark_finished(
            execution_id,
            store.COMPLETED,
            telemetry=telemetry,
            columns=columns or [],
            total_rows=total_rows,
            total_size_estimate=total_size,
            result_manifest=manifest_location,
        )
        logger.info("job %s completed: %s rows", execution_id, total_rows)

    except Exception as exc:  # noqa: BLE001 - any engine failure is this job's failure
        logger.warning("job %s failed: %s", execution_id, exc)
        logger.debug(traceback.format_exc())
        store.mark_finished(
            execution_id, store.FAILED, error=str(exc), error_position=_error_position(exc)
        )


def submit(execution_id: str) -> None:
    _pool.submit(_execute, execution_id)
