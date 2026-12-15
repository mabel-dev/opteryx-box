"""The backend: engine, catalog access and identity, behind one HTTP API.

    /token, /me, /.well-known/*          sign-in (app/identity_svc)
    /api/v1/query, /api/v1/check         run or check a statement (app/query)
    /odata/api/v4/, .../$metadata        what there is to query (app/odata_svc)
    /health                              liveness, and what this deployment serves

Studio is NOT served from here. It is a separate, static frontend container
(Dockerfile.ui) whose config.js points at this API, so the two scale and ship
independently. Nothing here keeps state between requests: a statement is
answered in the response that ran it, and sign-in is a signed token any
instance can verify given the same OPTERYX_SIGNING_KEY. That is what lets this
run as many instances as the load needs, behind any load balancer.
"""

from __future__ import annotations

import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.config import settings
from app.engine import register
from app.identity_svc.routes import router as identity_router
from app.odata_svc.routes import router as odata_router
from app.query.routes import router as query_router

logging.basicConfig(
    level=os.environ.get("OPTERYX_LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
logger = logging.getLogger("opteryx.box")


@asynccontextmanager
async def lifespan(_: FastAPI):
    settings.require_valid()
    # Registering at startup rather than on the first query turns a bad catalog
    # configuration into a loud failure at boot, instead of a puzzling error on
    # someone's first statement.
    register()
    logger.info("opteryx-box API ready: workspaces=%s", ", ".join(settings.workspaces))
    yield


service = FastAPI(
    title="Opteryx Box API",
    description="Self-hosted Opteryx: engine and catalog access over an Iceberg catalog.",
    version="0.2.0",
    lifespan=lifespan,
)
service.include_router(identity_router)
service.include_router(query_router)
service.include_router(odata_router)

if settings.cors_origins:
    # allow_credentials because Studio's API adapter sends every request with
    # `credentials: "include"`, and a browser refuses the response unless the
    # preflight agrees. The box sets no cookies -- sign-in is a bearer token --
    # and the origins are an explicit list, never "*".
    service.add_middleware(
        CORSMiddleware,
        allow_origins=list(settings.cors_origins),
        allow_credentials=True,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type", "If-None-Match"],
        expose_headers=["ETag"],
        max_age=600,
    )


@service.get("/health", include_in_schema=False)
async def health() -> dict:
    return {
        "status": "ok",
        "workspace": settings.workspace,
        # Every mounted catalog, so the settings page can show what this
        # deployment actually serves rather than just the first one.
        "workspaces": settings.workspaces,
        "version": service.version,
    }
