"""Rendering result columns to JSON.

The result set is the bulk of every response, so it is serialised straight from
draken's columnar buffers to JSON bytes (`Vector._to_json()`) and spliced into the
envelope, rather than being turned into Python objects and re-encoded by pydantic.
That also keeps the value semantics identical to the fleet's -- RFC-3339 +00:00
timestamps, scaled decimals, NaN/Inf and nulls as null -- because it is literally
the same encoder.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path

import rugo.parquet
from draken.morsels.morsel import Morsel

logger = logging.getLogger("opteryx.box")


def _iter_morsels(path: str):
    data = Path(path).read_bytes()
    with rugo.parquet.read_parquet(data) as reader:
        for morsel in reader:
            yield morsel


def _read_part(path: str) -> Morsel | None:
    morsels = [morsel for morsel in _iter_morsels(path) if morsel.num_rows > 0]
    if not morsels:
        return None
    return morsels[0] if len(morsels) == 1 else Morsel.combine(morsels)


def _collect(manifest: dict, offset: int, limit: int) -> Morsel | None:
    """The requested window, read only from the parts that actually overlap it."""
    current = 0
    remaining = limit
    slices: list[Morsel] = []

    for part in manifest.get("parts", []):
        if remaining <= 0:
            break
        rows = part.get("rows", 0)
        if current + rows <= offset:
            current += rows
            continue

        table = _read_part(part.get("path", ""))
        if table is None:
            current += rows
            continue

        start = max(0, offset - current)
        available = max(0, table.num_rows - start)
        take = min(available, remaining)
        if take > 0:
            slices.append(table.slice(start, take))
            remaining -= take
        current += rows

    if not slices:
        return None
    return slices[0] if len(slices) == 1 else Morsel.combine(slices)


def render_columns(manifest: dict, offset: int, limit: int) -> bytes:
    """The `data` array, as JSON bytes ready to splice into the envelope."""
    columns = manifest.get("columns") or []
    table = _collect(manifest, offset, limit)

    if table is None:
        # Empty result, or an offset past the end: publish the declared columns
        # with no `values` key. The caller still learns the shape of what it asked
        # for, which is what lets Studio draw an empty grid with real headers.
        return json.dumps(columns).encode("utf-8")

    fragments = []
    for column in columns:
        values = table.column(column["name"])._to_json()  # bytes: b"[...]"
        head = json.dumps({k: v for k, v in column.items() if k != "values"}).encode("utf-8")
        fragments.append(head[:-1] + b',"values":' + values + b"}")
    return b"[" + b",".join(fragments) + b"]"


def _null_last_key(value):
    """Sort key over decoded JSON values: nulls last, numbers numerically, then
    strings, then anything else (structs, lists) by its JSON text."""
    if value is None:
        return (3, 0)
    if isinstance(value, bool):
        return (0, int(value))
    if isinstance(value, (int, float)):
        return (0, value)
    if isinstance(value, str):
        return (1, value)
    return (2, json.dumps(value, sort_keys=True))


def rows_page(
    manifest: dict, offset: int, limit: int, order: tuple[str, bool] | None = None
) -> list[dict]:
    """One page of a result as row objects, for /odata/api/v4/job/{id}.

    Without `order`, only the parts overlapping the window are read, and rows come
    in the job's own order. With `order` (column, descending) the whole result is
    read and sorted here: the box keeps results small enough for that (the sandbox
    caps them at its row limit), and it keeps the sort out of SQL.
    """
    columns = [column["name"] for column in manifest.get("columns") or []]
    if order is None:
        table = _collect(manifest, offset, limit)
    else:
        table = _collect(manifest, 0, manifest.get("total_rows", 0) or 0)
    if table is None:
        return []

    values = {name: json.loads(table.column(name)._to_json()) for name in columns}
    count = table.num_rows
    indices = range(count)
    if order is not None:
        name, descending = order
        column = values[name]
        present = [i for i in indices if column[i] is not None]
        missing = [i for i in indices if column[i] is None]
        present.sort(key=lambda i: _null_last_key(column[i]), reverse=descending)
        indices = (present + missing)[offset : offset + limit]
    return [{name: values[name][i] for name in columns} for i in indices]
