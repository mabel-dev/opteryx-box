"""The built-in issuer: enough of authenticate.opteryx for one user.

Two grants, because those are the two the browser actually uses:
`client_credentials` (the login form posts the username as `client_id` and the
password as `client_secret` -- see web.opteryx's `auth/js/login.js`) and
`refresh_token` (TokenManager's proactive renewal).

No OAuth redirect flows, no PKCE, no device code, no GitHub/Google buttons, no
password reset, no key rotation. Those exist in the fleet because it has many users,
many clients and an identity provider to federate with. This has one person.
"""

from __future__ import annotations

import hmac
import logging

from fastapi import APIRouter, Form, HTTPException, Request

from app.config import settings
from app.identity_svc import tokens

logger = logging.getLogger("opteryx.box")

router = APIRouter()


@router.post("/token", include_in_schema=False)
async def token_endpoint(
    request: Request,
    grant_type: str = Form("client_credentials"),
    client_id: str | None = Form(None),
    client_secret: str | None = Form(None),
    refresh_token: str | None = Form(None),
) -> dict:
    if grant_type == "refresh_token":
        if not refresh_token:
            raise HTTPException(status_code=400, detail="refresh_token is required")
        try:
            claims = tokens.verify(refresh_token, expect_type="refresh")
        except Exception as exc:  # noqa: BLE001 - any verification failure is a 401
            logger.info("refresh rejected: %s", exc)
            raise HTTPException(status_code=401, detail="invalid refresh token") from exc
        return tokens.token_response(claims["sub"])

    if grant_type == "client_credentials":
        if not client_id or not client_secret:
            raise HTTPException(status_code=400, detail="client_id and client_secret are required")
        if not _credentials_ok(client_id, client_secret):
            # One message for both a bad username and a bad password: saying which
            # was wrong tells an attacker which half to keep.
            logger.info("sign-in refused for %r", client_id)
            raise HTTPException(status_code=401, detail="invalid credentials")
        return tokens.token_response(client_id)

    raise HTTPException(status_code=400, detail=f"unsupported grant_type: {grant_type}")


def _credentials_ok(user: str, password: str) -> bool:
    # compare_digest on BOTH halves: a plain `==` on the password leaks its length
    # and prefix through timing, and there is no rate limiter in front of this.
    return hmac.compare_digest(user, settings.admin_user) and hmac.compare_digest(
        password, settings.admin_password
    )


@router.get("/me", include_in_schema=False)
async def me(request: Request) -> dict:
    from app.identity import require_identity

    subject = await require_identity(request)
    return {
        # `sub` is what the fleet's /me returns and what Studio reads first when
        # filling the account fields (`user.username || user.name || user.sub`).
        # Leaving it out left the Settings page showing empty placeholders, which
        # made the earlier claim that this matches the fleet's shape untrue.
        "sub": subject,
        "username": subject,
        "name": subject,
        "identity": subject,
        "user_id": subject,
        "email": subject,
        "display_name": subject,
        # Studio reads these to decide which menu items to show. The box has no
        # billing account and no service accounts, so it says so plainly rather
        # than inventing one -- the UI hides those entries itself.
        "entitlements": ["data_admin", "user_admin"],
        "billing_account": subject,
        "billing_admin": False,
    }


@router.get("/.well-known/jwks.json", include_in_schema=False)
async def jwks() -> dict:
    return tokens.key().jwks()


@router.get("/.well-known/openid-configuration", include_in_schema=False)
async def openid_configuration(request: Request) -> dict:
    base = str(request.base_url).rstrip("/")
    return {
        "issuer": tokens.issuer(),
        "token_endpoint": f"{base}/token",
        "jwks_uri": f"{base}/.well-known/jwks.json",
        "grant_types_supported": ["client_credentials", "refresh_token"],
        "id_token_signing_alg_values_supported": [tokens.key().algorithm],
    }
