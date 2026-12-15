"""Enumerating what the box can query, across every configured catalog.

Studio's catalog panel asks the OData service document "what datasets are there",
so something has to walk each catalog. `IcebergMetastore` can list the datasets in
a namespace but cannot list the namespaces themselves, so this loads pyiceberg's
catalog directly with the same configuration -- pyiceberg's public
`load_catalog`/`list_namespaces`, not the metastore's private `_catalog`.
"""

from __future__ import annotations

import datetime
import logging
import threading
import time

from pyiceberg.catalog import load_catalog

from app.config import CatalogConfig
from app.config import settings

logger = logging.getLogger("opteryx.box")

# Listing a remote REST catalog is a network round trip per namespace, and the
# panel refreshes on a timer. A short TTL keeps a poll from turning into a
# stampede without making a newly created table invisible for long.
_CACHE_TTL_S = 30

_lock = threading.Lock()
_cache: tuple[float, list[str]] | None = None


def _open(catalog: CatalogConfig):
    return load_catalog(
        catalog.workspace, type=catalog.catalog_type, **catalog.load_catalog_kwargs()
    )


def _datasets_in(catalog: CatalogConfig) -> list[str]:
    names: list[str] = []
    handle = _open(catalog)
    for namespace in handle.list_namespaces():
        for identifier in handle.list_tables(namespace):
            names.append(f"{catalog.workspace}.{'.'.join(identifier)}")
    return names


def list_datasets(refresh: bool = False) -> list[str]:
    """Every dataset in every catalog, as `workspace.namespace.table`.

    The workspace prefix is what makes these names usable: it is what a caller
    types in SQL, and Studio's panel splits on it to fill its tree.

    A catalog that cannot be reached contributes nothing and logs; it does NOT
    fail the listing. With more than one catalog configured, an unreachable remote
    would otherwise blank out the local datasets too -- and a panel showing what it
    can reach beats a panel showing nothing.
    """
    global _cache

    with _lock:
        if not refresh and _cache is not None and time.monotonic() - _cache[0] < _CACHE_TTL_S:
            return _cache[1]

    names: list[str] = []
    for catalog in settings.catalogs:
        try:
            names.extend(_datasets_in(catalog))
        except Exception as exc:  # noqa: BLE001 - an unreachable catalog is not a crash
            logger.warning("could not list catalog %r: %s", catalog.workspace, exc)

    names.sort()
    with _lock:
        _cache = (time.monotonic(), names)
    return names


def load_schema(workspace: str, schema: str, table: str):
    """The dataset's columns, or None when there is no such dataset."""
    from opteryx_catalog.exceptions import DatasetNotFound
    from opteryx_iceberg import IcebergMetastore

    catalog = settings.catalog_for(workspace)
    if catalog is None:
        return None

    metastore = IcebergMetastore(
        workspace=catalog.workspace,
        catalog_type=catalog.catalog_type,
        **catalog.load_catalog_kwargs(),
    )
    try:
        return metastore.load_dataset(f"{schema}.{table}").schema()
    except DatasetNotFound:
        return None


def load_snapshot(workspace: str, schema: str, table: str) -> dict | None:
    """The table's current Iceberg snapshot, as the details pane shows it.

    Every figure comes from the snapshot summary the writer recorded -- no data
    file is opened -- so this is one catalog round trip. None when the table has
    no snapshot yet, or the catalog cannot say; the pane then shows the schema
    alone rather than failing.
    """
    catalog = settings.catalog_for(workspace)
    if catalog is None:
        return None
    try:
        snapshot = _open(catalog).load_table((schema, table)).current_snapshot()
    except Exception as exc:  # noqa: BLE001 - figures are optional, the schema is not
        logger.info("no snapshot for %s.%s.%s: %s", workspace, schema, table, exc)
        return None
    if snapshot is None:
        return None

    summary = snapshot.summary
    properties = getattr(summary, "additional_properties", None) or {}

    def _int(key: str) -> int | None:
        value = properties.get(key)
        try:
            return int(value) if value is not None else None
        except (TypeError, ValueError):
            return None

    return {
        "id": str(snapshot.snapshot_id),
        "total_records": _int("total-records"),
        "total_data_size": _int("total-files-size"),
        "last_modified": datetime.datetime.fromtimestamp(
            snapshot.timestamp_ms / 1000, tz=datetime.timezone.utc
        ).isoformat(),
    }
