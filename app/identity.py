"""Who is calling.

Phase 3 made this real: every route depends on `current_identity`, and it now
verifies a bearer JWT against the box's own issuer instead of waving everyone
through. Nothing downstream changed when it did -- that was the point of putting
the seam here in phase 2.
"""

from __future__ import annotations

import logging

from fastapi import HTTPException, Request

from app.identity_svc import tokens

logger = logging.getLogger("opteryx.box")


async def require_identity(request: Request) -> str:
    header = request.headers.get("authorization") or ""
    scheme, _, token = header.partition(" ")

    if scheme.lower() != "bearer" or not token:
        # 401 with the challenge, not 403: the caller has not failed to be allowed,
        # it has failed to say who it is, and the header tells it how.
        raise HTTPException(
            status_code=401,
            detail="a bearer token is required",
            headers={"WWW-Authenticate": "Bearer"},
        )

    try:
        claims = tokens.verify(token, expect_type="access")
    except Exception as exc:  # noqa: BLE001 - any verification failure is a 401
        logger.info("token rejected: %s", exc)
        raise HTTPException(
            status_code=401,
            detail="invalid or expired token",
            headers={"WWW-Authenticate": "Bearer"},
        ) from exc

    return claims["sub"]


# The name every route already imports.
current_identity = require_identity
