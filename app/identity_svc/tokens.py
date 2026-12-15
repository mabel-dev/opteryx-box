"""Minting and verifying the box's own JWTs.

The point of issuing REAL, signed, JWKS-discoverable tokens in a single-user box --
rather than skipping auth or waving a static string around -- is that every piece of
ported fleet code keeps working unchanged. The claim shape matches
authenticate.opteryx's, so the OData surface (phase 5) and anything else lifted from
the fleet is SATISFIED rather than bypassed, and there is no second, weaker code
path to keep in step.
"""

from __future__ import annotations

import time

from jose import jwt

from app.config import settings
from app.identity_svc.keys import SigningKey
from app.identity_svc.keys import load_or_create

ACCESS_TOKEN_TTL_S = 3600
REFRESH_TOKEN_TTL_S = 30 * 24 * 3600
AUDIENCE = "opteryx-api"

_key: SigningKey | None = None


def key() -> SigningKey:
    global _key
    if _key is None:
        _key = load_or_create()
    return _key


def issuer() -> str:
    """The box is its own issuer, and it is reached at its own origin.

    Fixed at `opteryx-box` rather than a URL: the container does not reliably know
    the hostname it is served on (behind Cloud Run, a proxy, or a port mapping it
    would be guessing), and a token whose `iss` does not match what the verifier
    expects fails for reasons nobody enjoys diagnosing. Both sides are this process.
    """
    return "opteryx-box"


def _mint(subject: str, token_type: str, ttl: int) -> str:
    now = int(time.time())
    claims = {
        "sub": subject,
        "iss": issuer(),
        "aud": AUDIENCE,
        "iat": now,
        "nbf": now,
        "exp": now + ttl,
        "token_type": token_type,
        # Claims the ported fleet code reads. The single admin bills to itself and
        # holds the admin entitlements, because there is nobody else here.
        "billing_account": subject,
        "entitlement": "data_admin,user_admin",
    }
    return jwt.encode(claims, key().private_pem.decode(), algorithm=key().algorithm,
                      headers={"kid": key().kid})


def mint_access(subject: str) -> str:
    return _mint(subject, "access", ACCESS_TOKEN_TTL_S)


def mint_refresh(subject: str) -> str:
    return _mint(subject, "refresh", REFRESH_TOKEN_TTL_S)


def verify(token: str, expect_type: str = "access") -> dict:
    """Verify signature, window, issuer and audience. Raises on any failure."""
    claims = jwt.decode(
        token,
        key().public_pem.decode(),
        algorithms=[key().algorithm],
        audience=AUDIENCE,
        issuer=issuer(),
    )
    if claims.get("token_type") != expect_type:
        # A refresh token is long-lived by design; accepting one as an access token
        # would quietly turn a 30-day credential into an API key.
        raise ValueError(f"expected a {expect_type} token")
    return claims


def token_response(subject: str) -> dict:
    """The body Studio's login page and TokenManager both expect."""
    return {
        "okay": True,
        "access_token": mint_access(subject),
        "refresh_token": mint_refresh(subject),
        "token_type": "Bearer",
        "expires_in": ACCESS_TOKEN_TTL_S,
    }
