"""The box: one FastAPI process serving everything.

Phase 2 is headless -- the jobs API and the engine, no UI and no identity. The
static Studio (phase 4) and the OData surface (phase 5) mount onto this same app,
on the same port, which is what keeps the container free of a reverse proxy and
the browser free of CORS.
"""

from __future__ import annotations

import json
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from starlette.types import Scope

from app.config import settings
from app.engine import register
from app.identity_svc.routes import router as identity_router
from app.jobs.routes import router as jobs_router
from app.odata_svc.routes import router as odata_router

logging.basicConfig(
    level=os.environ.get("OPTERYX_LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
logger = logging.getLogger("opteryx.box")

@asynccontextmanager
async def lifespan(_: FastAPI):
    settings.require_valid()
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    # Registering at startup rather than on the first query turns a bad catalog
    # configuration into a loud failure at boot, instead of a puzzling error on
    # someone's first statement.
    register()
    logger.info("opteryx-box ready: data_dir=%s workspace=%s", settings.data_dir, settings.workspace)
    yield


service = FastAPI(
    title="Opteryx Box",
    description="Self-contained Opteryx: engine, jobs API and Studio in one container.",
    version="0.1.0",
    lifespan=lifespan,
)
service.include_router(identity_router)
service.include_router(jobs_router)
service.include_router(odata_router)

@service.get("/config.js", include_in_schema=False)
async def runtime_config() -> Response:
    """The Studio's runtime configuration, served rather than baked.

    `build_ui.py` writes a static `config.js` too, but this route shadows it (routes
    are matched before the static mount) so one image can behave differently by
    environment variable. That is what lets the same build serve both an ordinary
    box and a sandbox without a second UI build to keep in step.
    """
    body = _CONFIG_JS
    if settings.sandbox:
        # Hide the Recent Queries rail. The listing is already refused server-side,
        # so this removes a control that would sit there returning nothing --
        # belt and braces, with the server as the belt.
        body += (
            "\ndocument.addEventListener('DOMContentLoaded', function () {\n"
            "  var rail = document.getElementById('rail-recent');\n"
            "  if (rail) rail.remove();\n"
            "});\n"
        )
        # The sign-in page fills these in. A sandbox's one account is shared by
        # every visitor, so its password is public by design: publishing it here
        # is what lets a stranger in without being handed it some other way.
        signin = json.dumps({"username": settings.admin_user, "password": settings.admin_password})
        body += f"\nwindow.OPTERYX_SANDBOX_SIGNIN = {signin};\n"
    return Response(content=body, media_type="application/javascript",
                    headers={"Cache-Control": "no-cache"})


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


_STATIC_DIR = Path(__file__).parent / "static"

# Read once at import from what build_ui.py generated, so the served copy and the
# built copy cannot drift.
_CONFIG_JS = (
    (_STATIC_DIR / "config.js").read_text(encoding="utf-8")
    if (_STATIC_DIR / "config.js").exists()
    else "window.OPTERYX_CONFIG = {};\n"
)


class RevalidatingStaticFiles(StaticFiles):
    """Serve the UI with `no-cache`, i.e. always revalidate.

    Studio's assets carry upstream's `?v=<APP_VERSION>` cache-busting stamp, and
    the box copies that stamp verbatim -- so rebuilding the box does NOT change it,
    and a browser holding yesterday's `app.js` keeps using it against today's
    container. That cost real debugging time once already: a fixed `/me` call
    looked unfixed because the page was running the cached copy.

    `no-cache` is not `no-store`: the browser still caches and still gets a cheap
    304 when nothing changed. It just may not use a copy without asking first,
    which for a single-container app is the right trade.
    """

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


@service.get("/", include_in_schema=False)
async def root() -> RedirectResponse:
    """Studio, or the sign-in page it bounces to when there is no session."""
    return RedirectResponse(url="/studio/index.html")


# Mounted LAST, and at the root. Routes registered above win, so /api, /token and
# /.well-known are reached before the static handler ever sees them; anything else
# is a file request. html=True serves index.html for a bare directory.
if _STATIC_DIR.is_dir():
    service.mount("/", RevalidatingStaticFiles(directory=_STATIC_DIR, html=True), name="studio")
else:
    # A headless box is a legitimate way to run this -- the API is complete without
    # the UI -- but it should say so rather than 404 in a way that looks like a bug.
    logger.warning(
        "no UI at %s: serving the API only. Build it with scripts/build_ui.py",
        _STATIC_DIR,
    )
