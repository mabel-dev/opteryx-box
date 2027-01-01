"""Reading Iceberg tables the way a real catalog presents them.

The schema-evolution test reads the suite's SQLite catalog. The rest run local
stand-ins that serve that catalog's table: the Iceberg REST endpoint AWS Glue and
Amazon S3 Tables have (checking who signed, not the signature itself), Glue's own API,
and a Hive metastore. They prove the client library is installed and the box can use
it, not that the real service agrees.
"""

import json
import socket
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler
from http.server import ThreadingHTTPServer

import pyarrow as pa
import pytest
from pyiceberg.types import LongType


def _people_catalog():
    import os

    from pyiceberg.catalog.sql import SqlCatalog

    return SqlCatalog(
        "main",
        uri=os.environ["OPTERYX_CATALOG_URI"],
        warehouse=os.environ["OPTERYX_CATALOG_WAREHOUSE"],
    )


def _values(body):
    assert body["status"] == "COMPLETED", body["error_message"]
    return {column["name"]: column["values"] for column in body["data"]}


def test_a_renamed_column_keeps_its_rows_and_a_reused_name_starts_empty(run_query):
    """Before opteryx-iceberg 0.2.12 this returned `visits` as null for the old rows
    and the old `visits` values under `hits`' former name. No error, wrong answer."""
    writer = _people_catalog()
    integers = pa.int64()
    first = pa.table({"id": pa.array([1, 2], integers), "hits": pa.array([10, 20], integers)})
    table = writer.create_table("ns.renamed", schema=first.schema)
    table.append(first)
    with table.update_schema() as change:
        change.rename_column("hits", "visits")
    with table.update_schema() as change:
        change.add_column("hits", LongType())
    table.append(
        pa.table(
            {
                "id": pa.array([3], integers),
                "visits": pa.array([30], integers),
                "hits": pa.array([300], integers),
            }
        )
    )

    everything = _values(run_query("SELECT id, visits, hits FROM main.ns.renamed ORDER BY id"))
    assert everything == {"id": [1, 2, 3], "visits": [10, 20, 30], "hits": [None, None, 300]}
    assert _values(run_query("SELECT id FROM main.ns.renamed WHERE visits = 10")) == {"id": [1]}
    assert _values(run_query("SELECT id FROM main.ns.renamed WHERE hits = 10")) == {"id": []}


@contextmanager
def _mounted(catalog):
    """`catalog` served by the box beside the ones its environment configured."""
    from app import engine
    from app.config import settings
    from app.odata_svc import catalog as listing

    settings.catalogs.append(catalog)
    engine._registered.clear()
    listing._cache = None
    try:
        yield
    finally:
        settings.catalogs.remove(catalog)
        listing._cache = None


@contextmanager
def _http(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield server.server_port
    finally:
        server.shutdown()
        server.server_close()


def _reply(handler, status, answer, content_type="application/json"):
    body = json.dumps(answer).encode()
    handler.send_response(status)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def _assert_readable(workspace, run_query, client):
    """A query, the listing and the description: what Studio does with a catalog."""
    assert _values(run_query(f"SELECT COUNT(*) AS n FROM {workspace}.ns.people")) == {"n": [5]}
    found = _values(run_query(f"SELECT name FROM {workspace}.ns.people WHERE id = 2"))
    assert found == {"name": ["grace"]}
    names = [item["name"] for item in client.get("/odata/api/v4/").json()["value"]]
    assert f"{workspace}.ns.people" in names
    document = client.get(f"/odata/api/v4/{workspace}/ns/people/$metadata").text
    assert 'Term="Custom.Snapshot.TotalRecords" Int="5"' in document


def test_an_aws_rest_catalog_reads_with_the_process_key(
    box_env, run_query, client, monkeypatch
):
    from app.config import CatalogConfig

    for name in ("AWS_SESSION_TOKEN", "AWS_S3_ENDPOINT", "AWS_PROFILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "not-a-real-key")
    monkeypatch.setenv("AWS_REGION", "us-east-1")

    people = _people_catalog().load_table("ns.people")
    root = "/iceberg/v1/catalogs/111122223333"
    answers = {
        "/iceberg/v1/config": {
            "defaults": {},
            "overrides": {"prefix": "catalogs/111122223333"},
        },
        f"{root}/namespaces": {"namespaces": [["ns"]]},
        f"{root}/namespaces/ns/tables": {"identifiers": [{"namespace": ["ns"], "name": "people"}]},
        f"{root}/namespaces/ns/tables/people": {
            "metadata-location": people.metadata_location,
            "metadata": json.loads(people.metadata.model_dump_json()),
            "config": {},
        },
    }
    signed_by = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            signed_by.append(self.headers.get("Authorization", ""))
            answer = answers.get(self.path.partition("?")[0])
            missing = {"error": {"type": "NotFound", "message": "no such thing"}}
            _reply(self, 200 if answer else 404, answer or missing)

        def log_message(self, *_):
            pass

    signing = {
        "rest.sigv4-enabled": "true",
        "rest.signing-name": "glue",
        "rest.signing-region": "us-east-1",
    }
    with _http(Handler) as port:
        uri = f"http://127.0.0.1:{port}/iceberg"
        with _mounted(CatalogConfig("lake", "rest", uri, "111122223333", signing)):
            _assert_readable("lake", run_query, client)

    assert signed_by
    for authorization in signed_by:
        assert authorization.startswith("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/")
        assert "/us-east-1/glue/aws4_request" in authorization


def _pointer():
    """What Glue and Hive store for an Iceberg table: where its metadata file is."""
    location = _people_catalog().load_table("ns.people").metadata_location
    return {"table_type": "ICEBERG", "metadata_location": location}


def test_a_glue_catalog_reads(box_env, run_query, client):
    from app.config import CatalogConfig

    table = {"Name": "people", "DatabaseName": "ns", "Parameters": _pointer()}
    answers = {
        "AWSGlue.GetDatabases": {"DatabaseList": [{"Name": "ns"}]},
        "AWSGlue.GetTables": {"TableList": [table]},
        "AWSGlue.GetTable": {"Table": table},
    }

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            _reply(self, 200, answers[self.headers["X-Amz-Target"]], "application/x-amz-json-1.1")

        def log_message(self, *_):
            pass

    with _http(Handler) as port:
        properties = {
            "glue.endpoint": f"http://127.0.0.1:{port}",
            "glue.region": "us-east-1",
            "glue.access-key-id": "AKIDEXAMPLE",
            "glue.secret-access-key": "not-a-real-key",
        }
        with _mounted(CatalogConfig("aws", "glue", "", "", properties)):
            _assert_readable("aws", run_query, client)


def test_a_hive_catalog_reads(box_env, run_query, client):
    from hive_metastore import ThriftHiveMetastore
    from hive_metastore.ttypes import Table
    from thrift.protocol import TBinaryProtocol
    from thrift.server import TServer
    from thrift.transport import TSocket
    from thrift.transport import TTransport

    from app.config import CatalogConfig

    table = Table(tableName="people", dbName="ns", parameters=_pointer())

    class Metastore:
        def get_all_databases(self):
            return ["ns"]

        def get_all_tables(self, db_name):
            return ["people"]

        def get_table_objects_by_name(self, dbname, tbl_names):
            return [table]

        def get_table(self, dbname, tbl_name):
            return table

    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    transport = TSocket.TServerSocket("127.0.0.1", port)
    transport.listen()
    server = TServer.TThreadedServer(
        ThriftHiveMetastore.Processor(Metastore()),
        transport,
        TTransport.TBufferedTransportFactory(),
        TBinaryProtocol.TBinaryProtocolFactory(),
        daemon=True,
    )
    threading.Thread(target=server.serve, daemon=True).start()
    with _mounted(CatalogConfig("hive", "hive", f"thrift://127.0.0.1:{port}", "", {})):
        _assert_readable("hive", run_query, client)


def test_the_postgresql_driver_is_installed():
    """A SQL catalog in PostgreSQL needs it, and only connecting would say so."""
    import psycopg2

    assert psycopg2.connect


class TestReadOnly:
    @pytest.mark.parametrize(
        "statement",
        [
            "INSERT INTO main.ns.people SELECT 6, 'kathleen', 9.9",
            "DELETE FROM main.ns.people WHERE id = 1",
            "DROP TABLE main.ns.people",
            "CREATE TABLE main.ns.copied AS SELECT * FROM main.ns.people",
        ],
    )
    def test_a_write_is_refused(self, run_query, statement):
        body = run_query(statement)
        assert body["status"] == "FAILED"
        assert "read-only" in body["error_message"]
        assert _values(run_query("SELECT COUNT(*) AS n FROM main.ns.people")) == {"n": [5]}

    def test_no_catalog_property_turns_writes_on(self, box_env):
        from app.config import CatalogConfig
        from app.engine import register

        catalog = CatalogConfig("w", "rest", "https://w", "w", {"access": "read_write"})
        with _mounted(catalog), pytest.raises(TypeError, match="access"):
            register()
