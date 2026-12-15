"""A box wired to a real, local Iceberg catalog in a temp directory.

Nothing is mocked: the tests write a genuine Iceberg table with pyiceberg, point
the box's config at it, and drive the real FastAPI app. A jobs API that passes
against a fake engine would tell us nothing -- the whole question is whether the
contract survives contact with the actual query path.

The environment is set at IMPORT time, not in a fixture. `app.config.Settings`
reads `os.environ` when the dataclass is defined, so anything that imports
`app.config` before the environment is set freezes the wrong configuration -- and
which test imports first is alphabetical accident. Doing it here, in a conftest
pytest imports before collection, makes the order irrelevant.
"""

import os
import tempfile

import pyarrow as pa
import pytest
from pyiceberg.catalog.sql import SqlCatalog

WORKSPACE = "main"

_ROOT = tempfile.mkdtemp(prefix="opteryx-box-tests-")
_WAREHOUSE = os.path.join(_ROOT, "warehouse")
os.makedirs(_WAREHOUSE, exist_ok=True)
_CATALOG_URI = f"sqlite:///{_ROOT}/catalog.db"
_WAREHOUSE_URI = f"file://{_WAREHOUSE}"

os.environ["OPTERYX_DATA_DIR"] = os.path.join(_ROOT, "data")
os.environ["OPTERYX_ADMIN_USER"] = "tester"
os.environ["OPTERYX_ADMIN_PASSWORD"] = "correct-horse-battery"
os.environ["OPTERYX_WORKSPACE"] = WORKSPACE
os.environ["OPTERYX_CATALOG_TYPE"] = "sql"
os.environ["OPTERYX_CATALOG_URI"] = _CATALOG_URI
os.environ["OPTERYX_CATALOG_WAREHOUSE"] = _WAREHOUSE_URI

TABLE = pa.table(
    {
        "id": pa.array([1, 2, 3, 4, 5], pa.int64()),
        "name": pa.array(["ada", "grace", "alan", "edsger", "barbara"]),
        "score": pa.array([9.5, 8.25, 7.0, 6.5, 9.0], pa.float64()),
    }
)


@pytest.fixture(scope="session")
def box_env():
    """Seed the catalog the environment above already points at.

    The pyiceberg catalog NAME must equal the Opteryx workspace prefix:
    IcebergMetastore calls load_catalog(workspace, ...) and SqlCatalog stores that
    name in its metadata table, so a mismatch makes every table invisible.
    """
    writer = SqlCatalog(WORKSPACE, **{"uri": _CATALOG_URI, "warehouse": _WAREHOUSE_URI})
    writer.create_namespace("ns")
    writer.create_table("ns.people", schema=TABLE.schema).append(TABLE)
    return _ROOT


@pytest.fixture(scope="session")
def anonymous_client(box_env):
    """A client with no credentials, for asserting that routes actually refuse."""
    from fastapi.testclient import TestClient

    from app.main import service

    with TestClient(service) as test_client:
        yield test_client


@pytest.fixture(scope="session")
def client(box_env, anonymous_client):
    """Signed in, the way the browser signs in: a real token from a real grant.

    A SEPARATE TestClient from `anonymous_client` rather than the same one with a
    header bolted on -- sharing the instance meant the "anonymous" client stopped
    being anonymous as soon as this fixture ran, and the tests asserting that routes
    refuse were quietly testing nothing.
    """
    from fastapi.testclient import TestClient

    from app.main import service

    response = anonymous_client.post(
        "/token",
        data={
            "grant_type": "client_credentials",
            "client_id": "tester",
            "client_secret": "correct-horse-battery",
        },
    )
    assert response.status_code == 200, response.text
    token = response.json()["access_token"]

    with TestClient(service, headers={"Authorization": f"Bearer {token}"}) as authenticated:
        yield authenticated


@pytest.fixture
def run_query(client):
    """Submit a statement and poll to a terminal state, as Studio does."""
    import time

    def _run(sql, timeout=30):
        created = client.post("/api/v1/jobs", json={"sql_text": sql})
        assert created.status_code == 201, created.text
        handle = created.json()["execution_id"]

        deadline = time.time() + timeout
        while time.time() < deadline:
            status = client.get(f"/api/v1/jobs/{handle}/status").json()
            if status["status"] in ("COMPLETED", "FAILED", "CANCELLED"):
                return handle, status
            time.sleep(0.05)
        raise AssertionError(f"job {handle} did not finish within {timeout}s")

    return _run
