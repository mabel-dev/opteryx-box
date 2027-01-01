"""Run one statement and hand back its whole result.

Nothing is written anywhere: the result is read from the engine, rendered to JSON
and returned in the response that asked for it. That is what makes the backend
stateless, and so safe to run as many copies of as the load needs -- no request
ever depends on which instance answered an earlier one.

The cost of that is a ceiling. A result has to fit in this process while it is
rendered and in the browser once it arrives, so it is cut at
OPTERYX_MAX_RESULT_ROWS and the response says so. Anything that wants every row
of a large result should aggregate in SQL, which is where that work belongs.
"""

from __future__ import annotations

import datetime
import json
import logging
import traceback

from draken.morsels.morsel import Morsel

from app.config import settings
from app.engine import session
from app.query.models import QueryResponse

logger = logging.getLogger("opteryx.box")


def _now() -> datetime.datetime:
    return datetime.datetime.now(tz=datetime.timezone.utc)


def _columns(morsel: Morsel) -> list[dict]:
    """Name and SQL type for each result column.

    Reads `Vector.type_name`, NOT `Morsel.schema`: the latter is the PHYSICAL type,
    which would publish an IPv4 column as UINT32 and a DECIMAL(10,2) as bare
    DECIMAL.
    """
    columns = []
    for raw_name in morsel.column_names:
        name = raw_name.decode("utf-8") if isinstance(raw_name, bytes) else str(raw_name)
        try:
            type_name = morsel.column(name).type_name
        except Exception as exc:  # noqa: BLE001 - a nameless type must not fail a good query
            logger.warning("no SQL type name for result column %r: %s", name, exc)
            dtype = morsel.schema.get(name)
            type_name = getattr(dtype, "name", str(dtype))
        columns.append({"name": name, "type": type_name})
    return columns


def _error_position(exc: BaseException) -> dict | None:
    """The failure's span in the submitted SQL, if the engine located one.

    opteryx's SqlError subclasses carry a `SourcePosition` whose fields are exactly
    the ones ErrorPosition declares. Absent for most failures -- a missing dataset
    has nowhere in the statement to point -- and that is ordinary.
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
        logger.warning("unrecognised error position shape: %r", position)
        return None


def _render(columns: list[dict], table: Morsel | None) -> bytes:
    """The `data` array, as JSON bytes ready to splice into the envelope.

    Rendered straight from draken's columnar buffers (`Vector._to_json()`), not
    turned into Python objects and re-encoded: the rows ARE the payload, and this
    keeps the value semantics identical to the fleet's (RFC-3339 timestamps,
    scaled decimals, NaN/Inf and nulls as null) because it is the same encoder.
    """
    if table is None:
        # An empty result still declares its columns, so Studio can draw an empty
        # grid with real headers.
        return json.dumps([{**column, "values": []} for column in columns]).encode("utf-8")
    fragments = []
    for column in columns:
        values = table.column(column["name"])._to_json()
        head = json.dumps(column).encode("utf-8")
        fragments.append(head[:-1] + b',"values":' + values + b"}")
    return b"[" + b",".join(fragments) + b"]"


def run(sql_text: str, parameters: dict | None, identity: str) -> bytes:
    """Execute `sql_text` and return the QueryResponse as JSON bytes.

    Engine failures are part of the answer (status FAILED), not exceptions: the
    caller always gets a response body describing what happened.
    """
    created = _now()
    fields: dict = {
        "status": "FAILED", "created_at": created, "started_at": created,
        "sql_text": sql_text, "submitted_by": identity,
    }
    limit = settings.max_result_rows
    table: Morsel | None = None
    columns: list[dict] = []

    try:
        query_session = session()
        morsels = query_session.execute_to_morsels(
            sql_text, params=parameters or None, max_size=settings.result_batch_rows
        )

        kept: list[Morsel] = []
        total = 0
        truncated = False
        for morsel in morsels:
            if not columns:
                # An empty trailing morsel still carries the schema, so columns are
                # taken from the first morsel whatever its row count.
                columns = _columns(morsel)
            if morsel.num_rows == 0:
                continue
            room = limit - total
            if morsel.num_rows > room:
                if room > 0:
                    kept.append(morsel.slice(0, room))
                    total += room
                # Stop pulling: the engine produces morsels lazily, so the rows
                # past the cap are never computed, let alone held.
                truncated = True
                break
            kept.append(morsel)
            total += morsel.num_rows
        # A statement cut at the cap is still open, and telemetry needs it finished.
        morsels.close()

        if kept:
            table = kept[0] if len(kept) == 1 else Morsel.combine(kept)

        telemetry = query_session.telemetry
        messages = [
            message if isinstance(message, dict) else {"message": str(message)}
            for message in telemetry["messages"]
        ]
        if truncated:
            messages.append(
                {
                    "message": (
                        f"Showing the first {limit:,} rows. This deployment returns at "
                        "most that many; add a LIMIT or aggregate to see the rest."
                    )
                }
            )

        fields.update(
            {
                "status": "COMPLETED",
                "total_rows": total,
                "truncated": truncated,
                # A reading the statement never took is absent: `SELECT 1` reads no bytes.
                "bytes_processed": telemetry.get("read_bytes", 0),
                "time_taken_s": telemetry["time_total"],
                "time_planning_s": telemetry.get("time_planning", 0),
                "time_executing_s": telemetry.get("time_executing", 0),
                "engine_timings": {
                    key: value
                    for key, value in telemetry.items()
                    if key.startswith(("time_engine_", "time_binding_"))
                },
                "messages": messages,
                "columns": columns,
            }
        )
        logger.info("query completed: %s rows%s", total, " (truncated)" if truncated else "")

    except Exception as exc:  # noqa: BLE001 - any engine failure is this query's failure
        logger.info("query failed: %s", exc)
        logger.debug(traceback.format_exc())
        fields.update({"error_message": str(exc), "error_position": _error_position(exc)})
        table, columns = None, []

    data_json = _render(columns, table) if fields["status"] == "COMPLETED" else b"[]"
    envelope = QueryResponse(
        **fields, finished_at=_now(), total_size_estimate=len(data_json)
    )
    head = envelope.model_dump_json(exclude={"data"}).encode("utf-8")
    return head[:-1] + b',"data":' + data_json + b"}"
