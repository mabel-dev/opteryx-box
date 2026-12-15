"""Workspace registration and statement execution.

This is the box's equivalent of worker.opteryx's `app/worker.py`, minus everything
cloud-shaped: no Firestore job documents, no GCS uploads, no Cloud Tasks, no billing
attribution, no access policies. opteryx-core allows everything unless a permissions
capability is registered, and a single-admin box has nothing to deny, so none is.
"""

from __future__ import annotations

import logging
import threading

import opteryx
from opteryx.connectors import register_workspace
from opteryx.connectors.opteryx_connector import OpteryxConnector
from opteryx_iceberg import IcebergMetastore

from app.config import settings

logger = logging.getLogger("opteryx.box")

_registered = threading.Event()
_registration_lock = threading.Lock()


def register() -> None:
    """Register every configured Iceberg catalog as an Opteryx workspace.

    Runs ONCE. opteryx-core keys its connector cache by workspace name, and the
    fleet's per-query re-registration exists to pick up changes from a config
    service the box does not have -- its environment cannot change while the
    process is running.
    """
    if _registered.is_set():
        return
    with _registration_lock:
        if _registered.is_set():
            return

        for catalog in settings.catalogs:
            # NOTE: `workspace` is not passed. OpteryxConnector injects it as the
            # registered prefix when it constructs the metastore, and passing it
            # here raises a duplicate-keyword-argument error.
            register_workspace(
                catalog.workspace,
                OpteryxConnector,
                catalog=IcebergMetastore,
                catalog_type=catalog.catalog_type,
                **catalog.load_catalog_kwargs(),
            )
            logger.info(
                "registered workspace %r against %s catalog %s",
                catalog.workspace,
                catalog.catalog_type,
                catalog.uri,
            )

        _registered.set()


def _apply_sandbox_row_limit(query_session) -> None:
    """Lower `sql_select_limit` for this session.

    `sql_select_limit` is SERVER-owned, and the write gate is the VARIABLES
    CONTAINER's owner rank -- not the caller's entitlements, so no amount of
    `platform_admin` on the session lets it through. A deployment lowering its own
    limit is exactly what SERVER ownership is for; the engine simply exposes no
    public seam for it, so the container's rank is raised for the assignment and
    put back immediately.

    Put back deliberately: with the rank left raised, a visitor's own
    `SET sql_select_limit = 2000000000` would succeed and undo the cap. Restoring
    it means the engine refuses that with a PermissionsError, which is the whole
    point of setting it here rather than trusting the query not to ask.
    """
    from types import SimpleNamespace

    from opteryx.variables import SYSTEM_VARIABLES_DEFAULTS
    from opteryx.variables import VariableOwner

    variables = query_session.context.variables
    original_owner = variables._owner
    variables._owner = VariableOwner.SERVER
    try:
        # The setter reads only `.type` and `.value`. A plain object rather than the
        # engine's expression node class, which has moved between releases and
        # broke this import once (opteryx-core 0.9.9x dropped `opteryx.models.Node`).
        variables["sql_select_limit"] = SimpleNamespace(
            type=SYSTEM_VARIABLES_DEFAULTS["sql_select_limit"][0],
            value=settings.sandbox_row_limit,
        )
    finally:
        variables._owner = original_owner


def session(query_id: str):
    """A session for one statement.

    `access_policies` is deliberately absent, which opteryx-core reads as owner-on-
    everything. That is correct here and ONLY here: the box has exactly one identity
    and it owns the container's data. The fleet must never construct a session this
    way -- see worker.opteryx, where an unset policy set would hand a caller the
    whole estate.
    """
    register()
    query_session = opteryx.session(user=settings.admin_user, query_id=query_id)
    if settings.sandbox:
        _apply_sandbox_row_limit(query_session)
    return query_session
