"""The box's signing key.

Read from `OPTERYX_SIGNING_KEY` if set, otherwise generated on first boot and
persisted to the data directory.

The key is never shipped in the image: an image with a key baked in has the SAME
key on every machine that pulls it, so anyone holding the image can mint tokens for
anyone's box.

`OPTERYX_SIGNING_KEY` exists because "persisted to the data directory" assumes the
data directory persists. On Cloud Run it does not: the container filesystem is
ephemeral, so every cold start generated a FRESH key, which silently invalidated
every token already in a browser. The symptom is not an obvious one -- Studio
reports "session failed to initialize, sign in again", which reads like a wrong
password rather than a server that has forgotten how it signs things. On any host
that scales to zero, that happened every time the user came back.
"""

from __future__ import annotations

import base64
import hashlib
import logging
import os

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa

from app.config import settings

logger = logging.getLogger("opteryx.box")

_ALGORITHM = "RS256"


def _b64(value: int, length: int) -> str:
    return base64.urlsafe_b64encode(value.to_bytes(length, "big")).decode().rstrip("=")


class SigningKey:
    def __init__(self, private_key: rsa.RSAPrivateKey):
        self._private_key = private_key
        self._public_key = private_key.public_key()

    @property
    def algorithm(self) -> str:
        return _ALGORITHM

    @property
    def private_pem(self) -> bytes:
        return self._private_key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )

    @property
    def public_pem(self) -> bytes:
        return self._public_key.public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )

    @property
    def kid(self) -> str:
        """A stable id derived from the key itself, so it survives a restart."""
        return hashlib.sha256(self.public_pem).hexdigest()[:16]

    def jwks(self) -> dict:
        numbers = self._public_key.public_numbers()
        return {
            "keys": [
                {
                    "kty": "RSA",
                    "use": "sig",
                    "alg": _ALGORITHM,
                    "kid": self.kid,
                    "n": _b64(numbers.n, (numbers.n.bit_length() + 7) // 8),
                    "e": _b64(numbers.e, (numbers.e.bit_length() + 7) // 8),
                }
            ]
        }


def load_or_create() -> SigningKey:
    supplied = os.environ.get("OPTERYX_SIGNING_KEY", "").strip()
    if supplied:
        # Newlines survive a shell or a Cloud Run env var badly; accept the
        # escaped form as well as the real thing.
        pem = supplied.replace("\\n", "\n").encode()
        try:
            private_key = serialization.load_pem_private_key(pem, password=None)
        except Exception as exc:
            raise RuntimeError(
                "OPTERYX_SIGNING_KEY is set but is not a readable unencrypted PEM "
                "private key"
            ) from exc
        logger.info("using the signing key supplied in OPTERYX_SIGNING_KEY")
        return SigningKey(private_key)

    path = settings.data_dir / "signing-key.pem"
    if path.exists():
        private_key = serialization.load_pem_private_key(path.read_bytes(), password=None)
        return SigningKey(private_key)

    # Worth saying out loud: if the data directory is not persistent, this line
    # runs on every start and every existing session dies with it.
    logger.warning(
        "generating a new signing key at %s - any session issued by a previous run "
        "is now invalid. Set OPTERYX_SIGNING_KEY to keep sessions across restarts "
        "on a host with an ephemeral filesystem.",
        path,
    )
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    key = SigningKey(private_key)
    settings.data_dir.mkdir(parents=True, exist_ok=True)
    path.write_bytes(key.private_pem)
    # The key is the box's whole authentication story; nobody else on the host
    # needs to read it.
    path.chmod(0o600)
    return key
