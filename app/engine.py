"""Workspace registration and statement execution.

This is the box's equivalent of worker.opteryx's `app/worker.py`, minus everything
cloud-shaped: no Firestore job documents, no GCS uploads, no Cloud Tasks, no billing
attribution, no access policies. opteryx-core allows everything unless a permissions
capability is registered, and a single-admin box has nothing to deny, so none is.
"""

from __future__ import annotations

import logging
import threading
import uuid

import opteryx
from opteryx.connectors import register_workspace
from opteryx.connectors.opteryx_connector import OpteryxConnector
from opteryx_iceberg import UnrestrictedIcebergMetastore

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
            #
            # UnrestrictedIcebergMetastore is for configuration the operator writes,
            # which the box's environment is. IcebergMetastore is for a tenant's: it
            # accepts only public https REST catalogs. `access` is set here so that a
            # catalog property of that name cannot turn writes on: it fails instead.
            register_workspace(
                catalog.workspace,
                OpteryxConnector,
                catalog=UnrestrictedIcebergMetastore,
                catalog_type=catalog.catalog_type,
                access="read",
                **catalog.load_catalog_kwargs(),
            )
            logger.info(
                "registered workspace %r against %s catalog %s",
                catalog.workspace,
                catalog.catalog_type,
                catalog.uri,
            )

        _registered.set()


def session(query_id: str | None = None):
    """A session for one statement.

    `access_policies` is deliberately absent, which opteryx-core reads as owner-on-
    everything. That is correct here and ONLY here: the box has exactly one identity
    and it owns the container's data. The fleet must never construct a session this
    way -- see worker.opteryx, where an unset policy set would hand a caller the
    whole estate.
    """
    register()
    return opteryx.session(user=settings.admin_user, query_id=query_id or uuid.uuid4().hex)
