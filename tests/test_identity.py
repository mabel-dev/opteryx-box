"""The built-in issuer, and that the API actually refuses without it."""

import time

import pytest


class TestSignIn:
    def test_the_browsers_grant_returns_a_usable_pair(self, anonymous_client):
        response = anonymous_client.post(
            "/token",
            data={
                "grant_type": "client_credentials",
                "client_id": "tester",
                "client_secret": "correct-horse-battery",
            },
        )
        assert response.status_code == 200
        body = response.json()
        # login.js checks `okay` before it looks for the token.
        assert body["okay"] is True
        assert body["access_token"] and body["refresh_token"]
        assert body["token_type"] == "Bearer"
        assert body["expires_in"] > 0

    @pytest.mark.parametrize(
        "user, password",
        [("tester", "wrong"), ("nobody", "correct-horse-battery"), ("nobody", "wrong")],
    )
    def test_bad_credentials_are_refused_identically(self, anonymous_client, user, password):
        response = anonymous_client.post(
            "/token",
            data={"grant_type": "client_credentials", "client_id": user, "client_secret": password},
        )
        assert response.status_code == 401
        # One message for every combination: saying which half was wrong tells an
        # attacker which half to keep.
        assert response.json()["detail"] == "invalid credentials"

    def test_an_unsupported_grant_is_rejected(self, anonymous_client):
        response = anonymous_client.post("/token", data={"grant_type": "password"})
        assert response.status_code == 400


class TestRefresh:
    def test_a_refresh_token_mints_a_new_pair(self, anonymous_client):
        signed_in = anonymous_client.post(
            "/token",
            data={
                "grant_type": "client_credentials",
                "client_id": "tester",
                "client_secret": "correct-horse-battery",
            },
        ).json()

        refreshed = anonymous_client.post(
            "/token",
            data={"grant_type": "refresh_token", "refresh_token": signed_in["refresh_token"]},
        )
        assert refreshed.status_code == 200
        assert refreshed.json()["access_token"]

    def test_an_access_token_cannot_be_used_to_refresh(self, anonymous_client):
        """Type confusion here would turn a 1-hour token into a 30-day one."""
        signed_in = anonymous_client.post(
            "/token",
            data={
                "grant_type": "client_credentials",
                "client_id": "tester",
                "client_secret": "correct-horse-battery",
            },
        ).json()
        response = anonymous_client.post(
            "/token",
            data={"grant_type": "refresh_token", "refresh_token": signed_in["access_token"]},
        )
        assert response.status_code == 401

    def test_garbage_is_refused(self, anonymous_client):
        response = anonymous_client.post(
            "/token", data={"grant_type": "refresh_token", "refresh_token": "not-a-token"}
        )
        assert response.status_code == 401


class TestProtectedRoutes:
    @pytest.mark.parametrize(
        "method, path",
        [
            ("get", "/api/v1/jobs/recent"),
            ("get", "/api/v1/jobs/anything/status"),
            ("get", "/api/v1/jobs/anything/results"),
            ("post", "/api/v1/jobs"),
            ("post", "/api/v1/check"),
            ("get", "/me"),
        ],
    )
    def test_no_token_is_a_401_with_a_challenge(self, anonymous_client, method, path):
        kwargs = {"json": {"sql_text": "SELECT 1"}} if method == "post" else {}
        response = getattr(anonymous_client, method)(path, **kwargs)
        assert response.status_code == 401, f"{path} served an anonymous caller"
        assert "Bearer" in response.headers.get("www-authenticate", "")

    def test_a_forged_token_is_refused(self, anonymous_client):
        response = anonymous_client.get(
            "/api/v1/jobs/recent", headers={"Authorization": "Bearer eyJhbGciOiJub25lIn0.e30."}
        )
        assert response.status_code == 401

    def test_an_expired_token_is_refused(self, anonymous_client):
        """Minted with an already-elapsed window, rather than waiting an hour."""
        import jose.jwt

        from app.identity_svc import tokens

        key = tokens.key()
        issued = int(time.time()) - 7200
        stale = jose.jwt.encode(
            {
                "sub": "tester",
                "iss": tokens.issuer(),
                "aud": tokens.AUDIENCE,
                "iat": issued,
                "nbf": issued,
                "exp": issued + 60,
                "token_type": "access",
            },
            key.private_pem.decode(),
            algorithm=key.algorithm,
        )
        response = anonymous_client.get(
            "/api/v1/jobs/recent", headers={"Authorization": f"Bearer {stale}"}
        )
        assert response.status_code == 401


class TestDiscovery:
    def test_jwks_publishes_the_signing_key(self, anonymous_client):
        body = anonymous_client.get("/.well-known/jwks.json").json()
        key = body["keys"][0]
        assert key["kty"] == "RSA"
        assert key["alg"] == "RS256"
        assert key["kid"] and key["n"] and key["e"]
        # No private material, ever.
        assert "d" not in key and "p" not in key and "q" not in key

    def test_openid_configuration_points_at_the_box_itself(self, anonymous_client):
        body = anonymous_client.get("/.well-known/openid-configuration").json()
        assert body["jwks_uri"].endswith("/.well-known/jwks.json")
        assert body["token_endpoint"].endswith("/token")
        assert "refresh_token" in body["grant_types_supported"]


class TestMe:
    def test_me_describes_the_single_identity(self, client):
        body = client.get("/me").json()
        assert body["identity"] == "tester"
        # `sub` is what the fleet's /me returns and what Studio's Settings page
        # reads first. Without it the account fields render empty.
        assert body["sub"] == "tester"
        for field in ("username", "name", "email"):
            assert body[field] == "tester", f"/me is missing {field}"
        # Studio hides billing and service-account entries when this is false.
        assert body["billing_admin"] is False


class TestSigningKeyStability:
    """A key that changes on restart kills every session that already exists.

    On an ephemeral filesystem -- Cloud Run, or anything that scales to zero -- the
    generate-and-persist path runs on every cold start, so a browser holding a
    perfectly good refresh token gets a 401 and Studio reports "session failed to
    initialize, sign in again". It reads like a rejected password. It is not.
    """

    def test_a_supplied_key_is_used_verbatim(self, monkeypatch):
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import rsa

        from app.identity_svc import keys

        generated = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        pem = generated.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        ).decode()

        monkeypatch.setenv("OPTERYX_SIGNING_KEY", pem)
        first = keys.load_or_create()
        second = keys.load_or_create()  # stands in for the next cold start
        assert first.kid == second.kid, "the same PEM produced two different key ids"
        assert first.kid == keys.SigningKey(generated).kid

    def test_an_escaped_pem_is_accepted(self, monkeypatch):
        """Real newlines survive shells and env vars badly; \\n is what arrives."""
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric import rsa

        from app.identity_svc import keys

        generated = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        pem = generated.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        ).decode()

        monkeypatch.setenv("OPTERYX_SIGNING_KEY", pem.replace("\n", "\\n"))
        assert keys.load_or_create().kid == keys.SigningKey(generated).kid

    def test_a_broken_key_fails_loudly(self, monkeypatch):
        from app.identity_svc import keys

        monkeypatch.setenv("OPTERYX_SIGNING_KEY", "not a pem")
        with pytest.raises(RuntimeError, match="readable unencrypted PEM"):
            keys.load_or_create()

    def test_a_generated_key_survives_a_restart_when_the_data_dir_does(
        self, tmp_path, monkeypatch
    ):
        monkeypatch.delenv("OPTERYX_SIGNING_KEY", raising=False)
        from app.identity_svc import keys

        # Settings is a frozen dataclass, so the module's reference is swapped
        # rather than the field being assigned.
        class _Settings:
            data_dir = tmp_path

        monkeypatch.setattr(keys, "settings", _Settings)
        first = keys.load_or_create()
        assert (tmp_path / "signing-key.pem").exists()
        assert first.kid == keys.load_or_create().kid
