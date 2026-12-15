"""Job state in SQLite, result data in Parquet on local disk.

Replaces the fleet's Firestore job documents and GCS result objects. The manifest
format is deliberately identical to worker.opteryx's -- `parts`/`columns`/
`total_rows`/`total_size_estimate` -- because the results endpoint reads it the same
way, and a second manifest dialect would be a second thing to keep in step.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from datetime import datetime
from datetime import timezone
from pathlib import Path
from typing import Any

from app.config import settings

QUEUED = "QUEUED"
RUNNING = "RUNNING"
COMPLETED = "COMPLETED"
FAILED = "FAILED"
CANCELLED = "CANCELLED"

TERMINAL_STATUSES = frozenset({COMPLETED, FAILED, CANCELLED})

_SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    execution_id         TEXT PRIMARY KEY,
    sql_text             TEXT NOT NULL,
    parameters           TEXT,
    client_info          TEXT,
    status               TEXT NOT NULL,
    error                TEXT,
    error_position       TEXT,
    submitted_by         TEXT,
    description          TEXT,
    created_at           TEXT NOT NULL,
    started_at           TEXT,
    finished_at          TEXT,
    updated_at           TEXT,
    last_read_at         TEXT,
    telemetry            TEXT,
    columns              TEXT,
    total_rows           INTEGER,
    total_size_estimate  INTEGER,
    result_manifest      TEXT
);
-- /api/v1/jobs/recent is ordered by created_at and nothing else ever is.
CREATE INDEX IF NOT EXISTS jobs_created_at ON jobs (created_at DESC);
"""

# Columns stored as JSON text rather than as their own SQLite types.
_JSON_COLUMNS = ("parameters", "client_info", "error_position", "telemetry", "columns")

_local = threading.local()


def _now() -> str:
    return datetime.now(tz=timezone.utc).isoformat()


def connect() -> sqlite3.Connection:
    """One connection per thread.

    SQLite connections are not safe to share across threads, and the runner's pool
    means writes genuinely arrive from a different thread than the request that
    queued them. WAL lets the API thread read a row while the worker thread is
    mid-write instead of blocking on it.
    """
    existing = getattr(_local, "connection", None)
    if existing is not None:
        return existing

    settings.data_dir.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(settings.jobs_db, timeout=30, isolation_level=None)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA journal_mode=WAL")
    connection.execute("PRAGMA synchronous=NORMAL")
    connection.executescript(_SCHEMA)
    _local.connection = connection
    return connection


def _decode(row: sqlite3.Row | None) -> dict[str, Any] | None:
    if row is None:
        return None
    record = dict(row)
    for key in _JSON_COLUMNS:
        raw = record.get(key)
        record[key] = json.loads(raw) if raw else None
    return record


def create(execution_id: str, sql_text: str, parameters, client_info) -> dict[str, Any]:
    created_at = _now()
    connect().execute(
        """
        INSERT INTO jobs (execution_id, sql_text, parameters, client_info, status,
                          submitted_by, description, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            execution_id,
            sql_text,
            json.dumps(parameters) if parameters else None,
            json.dumps(client_info) if client_info else None,
            QUEUED,
            settings.admin_user,
            "SQL Statement",
            created_at,
            created_at,
        ),
    )
    return get(execution_id)


def get(execution_id: str) -> dict[str, Any] | None:
    cursor = connect().execute("SELECT * FROM jobs WHERE execution_id = ?", (execution_id,))
    return _decode(cursor.fetchone())


def update(execution_id: str, **fields: Any) -> None:
    if not fields:
        return
    fields["updated_at"] = _now()
    for key in _JSON_COLUMNS:
        if key in fields and fields[key] is not None and not isinstance(fields[key], str):
            fields[key] = json.dumps(fields[key])
    assignments = ", ".join(f"{key} = ?" for key in fields)
    connect().execute(
        f"UPDATE jobs SET {assignments} WHERE execution_id = ?",
        (*fields.values(), execution_id),
    )


def mark_started(execution_id: str) -> None:
    update(execution_id, status=RUNNING, started_at=_now())


def mark_finished(execution_id: str, status: str, **fields: Any) -> None:
    update(execution_id, status=status, finished_at=_now(), **fields)


def cancel(execution_id: str) -> tuple[bool, str] | None:
    """Best-effort cancel. Returns (cancelled, resulting_status), or None if unknown.

    A statement already running is NOT interrupted: opteryx-core offers no
    cancellation hook the box could call, and killing the thread would leave the
    engine's native state undefined. Marking a running job CANCELLED would be a
    lie the results endpoint then has to explain, so a running job reports back its
    real status and the caller learns the cancel did not take.
    """
    record = get(execution_id)
    if record is None:
        return None
    if record["status"] == QUEUED:
        mark_finished(execution_id, CANCELLED)
        return True, CANCELLED
    return False, record["status"]


def recent(limit: int = 50, contains: str | None = None) -> list[dict[str, Any]]:
    """Most recent jobs, newest first, optionally filtered by SQL substring.

    Mirrors the fleet's behaviour: an unfiltered call returns the newest `limit`,
    while a filtered one scans a wider window and returns the first `limit` matches,
    so a filter cannot silently return nothing just because the matches sit outside
    the newest 50.
    """
    if contains:
        cursor = connect().execute(
            "SELECT * FROM jobs WHERE lower(sql_text) LIKE ? ORDER BY created_at DESC LIMIT ?",
            (f"%{contains.lower()}%", limit),
        )
    else:
        cursor = connect().execute(
            "SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?", (limit,)
        )
    return [_decode(row) for row in cursor.fetchall()]


# --- results on disk --------------------------------------------------------


def result_dir(execution_id: str) -> Path:
    path = settings.results_dir / execution_id
    path.mkdir(parents=True, exist_ok=True)
    return path


def manifest_path(execution_id: str) -> Path:
    return result_dir(execution_id) / "manifest.json"


def write_manifest(execution_id: str, manifest: dict) -> str:
    path = manifest_path(execution_id)
    path.write_text(json.dumps(manifest))
    return str(path)


def read_manifest(execution_id: str) -> dict | None:
    path = manifest_path(execution_id)
    if not path.exists():
        return None
    return json.loads(path.read_text())
