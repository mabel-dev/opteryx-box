"""Configuration, entirely from the environment.

The box has no config service, no Secret Manager client and no settings file. Every
knob is an environment variable, read once at import, because a container's
environment does not change under it.

**Import order matters.** These values are captured when this module is imported, so
anything that imports `app.config` before the environment is set freezes the wrong
configuration. The test suite sets its environment in `conftest.py` at import time
for exactly this reason.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from dataclasses import field
from pathlib import Path


def _json_properties(variable: str) -> dict:
    """A JSON object of catalog properties, for names an env var cannot spell.

    pyiceberg uses dotted and hyphenated property names -- `gcs.oauth2.token-expires-at`,
    `header.X-Iceberg-Access-Delegation` -- and a shell will not export a variable
    with a dot or a hyphen in its name, nor will most orchestrators accept one.
    """
    raw = os.environ.get(variable, "").strip()
    if not raw:
        return {}
    try:
        supplied = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"{variable} is not valid JSON: {exc}") from exc
    if not isinstance(supplied, dict):
        raise RuntimeError(f"{variable} must be a JSON object")
    return {str(key): value for key, value in supplied.items()}


def _prefixed_properties(prefix: str) -> dict:
    """Every `<prefix><key>` variable, forwarded to pyiceberg verbatim.

    The box deliberately adds no config schema of its own on top of pyiceberg's:
    whatever `load_catalog` accepts is spelled the way pyiceberg spells it, with a
    prefix bolted on. The key keeps its case, and underscores are NOT turned into
    dots -- guessing at a transformation would mangle names that contain both.
    """
    return {
        key[len(prefix) :]: value
        for key, value in os.environ.items()
        if key.startswith(prefix) and key != prefix
    }


@dataclass(frozen=True)
class CatalogConfig:
    """One Iceberg catalog, mounted at one SQL workspace prefix."""

    workspace: str
    catalog_type: str
    uri: str
    warehouse: str
    properties: dict = field(default_factory=dict)

    def load_catalog_kwargs(self) -> dict:
        return {"uri": self.uri, "warehouse": self.warehouse, **self.properties}


def _catalog_from_env(index: int, data_dir: Path) -> CatalogConfig | None:
    """Read catalog `index` from the environment, or None if it is not configured.

    Catalog 1 is the unprefixed set (`OPTERYX_WORKSPACE`, `OPTERYX_CATALOG_URI`, …)
    and always exists, defaulting to a SQLite catalog under the data directory so
    the box starts with no external anything. Catalogs 2+ are numbered groups
    (`OPTERYX_CATALOG_2_WORKSPACE`, …) and exist only when named.

    Numbered groups rather than one JSON blob because a credential belongs in its
    own variable: that is what lets Cloud Run's `--set-secrets` put a secret in it
    without the rest of the configuration having to live in the secret too.
    """
    if index == 1:
        workspace = os.environ.get("OPTERYX_WORKSPACE", "main")
        prefix = "OPTERYX_CATALOG_"
        return CatalogConfig(
            workspace=workspace,
            catalog_type=os.environ.get("OPTERYX_CATALOG_TYPE", "sql"),
            uri=os.environ.get("OPTERYX_CATALOG_URI") or f"sqlite:///{data_dir / 'catalog.db'}",
            warehouse=os.environ.get("OPTERYX_CATALOG_WAREHOUSE")
            or f"file://{data_dir / 'warehouse'}",
            properties={
                **_prefixed_properties(f"{prefix}OPT_"),
                **_json_properties("OPTERYX_CATALOG_PROPERTIES"),
            },
        )

    prefix = f"OPTERYX_CATALOG_{index}_"
    workspace = os.environ.get(f"{prefix}WORKSPACE", "").strip()
    if not workspace:
        return None

    uri = os.environ.get(f"{prefix}URI", "").strip()
    if not uri:
        raise RuntimeError(f"{prefix}WORKSPACE is set but {prefix}URI is not")

    return CatalogConfig(
        workspace=workspace,
        catalog_type=os.environ.get(f"{prefix}TYPE", "rest"),
        uri=uri,
        warehouse=os.environ.get(f"{prefix}WAREHOUSE", "").strip(),
        properties={
            **_prefixed_properties(f"{prefix}OPT_"),
            **_json_properties(f"{prefix}PROPERTIES"),
        },
    )


def _catalogs(data_dir: Path) -> list[CatalogConfig]:
    found = [_catalog_from_env(1, data_dir)]
    # Stops at the first gap rather than scanning a fixed range: a configuration
    # with 2 and 4 but not 3 is a typo, and silently mounting 2 while dropping 4
    # would be a puzzle to debug.
    index = 2
    while (catalog := _catalog_from_env(index, data_dir)) is not None:
        found.append(catalog)
        index += 1

    names = [catalog.workspace for catalog in found]
    duplicates = {name for name in names if names.count(name) > 1}
    if duplicates:
        # Two catalogs on one prefix means one of them is unreachable, and which
        # one wins depends on registration order. Refuse rather than pick.
        raise RuntimeError(
            f"more than one catalog is configured for workspace(s): {', '.join(sorted(duplicates))}"
        )
    return found


# `_iceberg_properties` is kept as the name the config tests use for catalog 1's
# property parsing.
def _iceberg_properties() -> dict:
    return {
        **_prefixed_properties("OPTERYX_CATALOG_OPT_"),
        **_json_properties("OPTERYX_CATALOG_PROPERTIES"),
    }


_DATA_DIR = Path(os.environ.get("OPTERYX_DATA_DIR", "/data"))


@dataclass(frozen=True)
class Settings:
    data_dir: Path = _DATA_DIR

    catalogs: list = field(default_factory=lambda: _catalogs(_DATA_DIR))

    # --- identity ------------------------------------------------------------
    admin_user: str = os.environ.get("OPTERYX_ADMIN_USER", "admin")
    # No default, and no "admin/admin" fallback behind a flag. A box that boots with
    # a guessable password is a box that gets found: this one is meant to be run on
    # a laptop, a VM, or a public URL, and the failure mode of a weak default is
    # someone else's queries running on your data.
    admin_password: str = os.environ.get("OPTERYX_ADMIN_PASSWORD", "")

    # --- sandbox -------------------------------------------------------------
    # A public "try Opteryx" deployment. Not a security boundary on its own -- it
    # narrows what a stranger can cost you, it does not make arbitrary SQL safe.
    sandbox: bool = os.environ.get("OPTERYX_SANDBOX", "").strip().lower() in (
        "1",
        "true",
        "yes",
    )
    # The engine's own `sql_select_limit` defaults to 1,073,741,824 rows, which is
    # a backstop rather than a budget. In a sandbox the result set is the thing a
    # visitor can make expensive, so it comes down to something a small container
    # can hold. Rejected at PLAN time by the engine's result-size guard, with a
    # message telling the caller to add a LIMIT -- not aborted mid-stream after the
    # work is already done.
    sandbox_row_limit: int = int(os.environ.get("OPTERYX_SANDBOX_ROW_LIMIT", "1000000"))

    # --- execution -----------------------------------------------------------
    # One statement at a time by default. The box is a single container, usually on
    # a laptop or a small VM, and the engine is itself multi-threaded -- letting
    # several statements run concurrently oversubscribes the machine rather than
    # going faster, and makes an OOM far likelier.
    max_concurrent_jobs: int = int(os.environ.get("OPTERYX_MAX_CONCURRENT_JOBS", "1"))
    result_batch_rows: int = int(os.environ.get("OPTERYX_RESULT_BATCH_ROWS", "50000"))
    statement_timeout_s: float = float(os.environ.get("OPTERYX_STATEMENT_TIMEOUT_S", "300"))

    @property
    def workspace(self) -> str:
        """The first catalog's prefix.

        Kept because plenty of the box only ever deals with one, and because the
        single-catalog configuration is still the common case.
        """
        return self.catalogs[0].workspace

    @property
    def workspaces(self) -> list[str]:
        return [catalog.workspace for catalog in self.catalogs]

    def catalog_for(self, workspace: str) -> CatalogConfig | None:
        for catalog in self.catalogs:
            if catalog.workspace == workspace:
                return catalog
        return None

    @property
    def jobs_db(self) -> Path:
        return self.data_dir / "jobs.db"

    @property
    def results_dir(self) -> Path:
        return self.data_dir / "results"

    def require_valid(self) -> None:
        """Refuse to serve rather than serve insecurely.

        Called at startup, not at import, so the test suite and `--help` can load
        the module without a password in the environment.
        """
        if not self.admin_password:
            raise RuntimeError(
                "OPTERYX_ADMIN_PASSWORD is not set. The box refuses to start without "
                "one: there is no default password and no way to disable sign-in."
            )
        if len(self.admin_password) < 8:
            raise RuntimeError("OPTERYX_ADMIN_PASSWORD must be at least 8 characters")


settings = Settings()
