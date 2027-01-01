"""The query API, end to end against a real engine and a real catalog."""

import tomllib
from pathlib import Path

import pytest


class TestRun:
    def test_results_are_columns_not_rows(self, run_query):
        body = run_query("SELECT id, name FROM main.ns.people ORDER BY id")

        assert body["status"] == "COMPLETED", body
        assert body["total_rows"] == 5
        assert body["truncated"] is False
        assert [column["name"] for column in body["data"]] == ["id", "name"]
        by_name = {column["name"]: column for column in body["data"]}
        assert by_name["id"]["values"] == [1, 2, 3, 4, 5]
        assert by_name["name"]["values"] == ["ada", "grace", "alan", "edsger", "barbara"]
        assert by_name["id"]["type"]
        assert [column["name"] for column in body["columns"]] == ["id", "name"]

    def test_it_says_what_ran_and_when(self, run_query):
        body = run_query("SELECT 1 AS one")
        assert body["sql_text"] == "SELECT 1 AS one"
        assert body["submitted_by"] == "tester"
        assert body["created_at"] and body["finished_at"]
        assert body["total_size_estimate"] > 0

    def test_it_reports_time_and_bytes(self, run_query):
        body = run_query("SELECT id FROM main.ns.people")
        assert body["bytes_processed"] > 0
        assert body["time_taken_s"] >= body["time_planning_s"] > 0
        assert body["time_executing_s"] > 0
        assert body["engine_timings"]

    def test_float_predicates_return_the_right_rows(self, run_query):
        """The defect that blocked phase 1: floats pruned the datafile away.

        Fixed in opteryx-core 0.9.77. If this ever returns 0 rows again, the engine
        has regressed -- do not "fix" the test.
        """
        body = run_query("SELECT score FROM main.ns.people WHERE score > 8")
        assert body["total_rows"] == 3, body["data"]
        assert sorted(body["data"][0]["values"]) == [8.25, 9.0, 9.5]

    def test_empty_result_still_declares_its_columns(self, run_query):
        body = run_query("SELECT id, name FROM main.ns.people WHERE id > 1000")
        assert body["total_rows"] == 0
        # An empty grid with real headers beats an empty grid with none.
        assert [column["name"] for column in body["data"]] == ["id", "name"]
        assert all(column["values"] == [] for column in body["data"])

    def test_parameters_bind(self, run_query):
        body = run_query(
            "SELECT name FROM main.ns.people WHERE id = :wanted", parameters={"wanted": 2}
        )
        assert body["data"][0]["values"] == ["grace"]

    def test_empty_sql_is_rejected(self, client):
        assert client.post("/api/v1/query", json={"sql_text": "   "}).status_code == 400

    def test_it_needs_a_token(self, anonymous_client):
        assert anonymous_client.post("/api/v1/query", json={"sql_text": "SELECT 1"}).status_code == 401


class TestRowCap:
    def test_a_result_past_the_cap_is_cut_and_says_so(self, run_query, monkeypatch):
        from app.query import execute

        class _Capped:
            max_result_rows = 3
            result_batch_rows = 2

        monkeypatch.setattr(execute, "settings", _Capped)
        body = run_query("SELECT id FROM main.ns.people ORDER BY id")
        assert body["status"] == "COMPLETED"
        assert body["truncated"] is True
        assert body["total_rows"] == 3
        assert body["data"][0]["values"] == [1, 2, 3]
        assert any("first 3 rows" in message["message"] for message in body["messages"])


class TestFailures:
    def test_a_bad_statement_fails_the_query_not_the_request(self, client):
        response = client.post(
            "/api/v1/query", json={"sql_text": "SELECT * FROM main.ns.does_not_exist"}
        )
        assert response.status_code == 200
        body = response.json()
        assert body["status"] == "FAILED"
        assert body["error_message"]
        assert body["data"] == []

    def test_a_parse_error_carries_its_position(self, run_query):
        body = run_query("SELECT FROM WHERE")
        assert body["status"] == "FAILED"
        assert body["error_position"] is not None
        assert body["error_position"]["start_line"] == 1

    def test_a_dataset_error_has_no_position_and_that_is_fine(self, run_query):
        body = run_query("SELECT * FROM main.ns.does_not_exist")
        assert body["status"] == "FAILED"
        assert body["error_position"] is None


class TestTheContainerIsNotReadable:
    def test_local_files_are_refused(self, run_query, tmp_path):
        file = tmp_path / "secrets.csv"
        file.write_text("name\nsigning-key\n")
        body = run_query(f"SELECT * FROM READ_CSV('{file}')")
        assert body["status"] == "FAILED"
        assert "reading local files is disabled" in body["error_message"]

    def test_private_addresses_are_refused(self, run_query):
        body = run_query("SELECT * FROM READ_CSV('http://127.0.0.1:9/x.csv')")
        assert body["status"] == "FAILED"
        assert "ALLOW_LOCAL_READS" in body["error_message"]


class TestNothingIsStored:
    """The backend keeps nothing between requests: that is what lets it scale out."""

    @pytest.mark.parametrize(
        "method, path",
        [
            ("post", "/api/v1/jobs"),
            ("get", "/api/v1/jobs/recent"),
            ("get", "/api/v1/jobs/x/status"),
            ("get", "/api/v1/jobs/x/results"),
            ("get", "/odata/api/v4/job/x"),
        ],
    )
    def test_there_is_no_job_resource(self, client, method, path):
        assert getattr(client, method)(path).status_code in (404, 405)

    def test_running_a_query_writes_nothing_to_the_data_dir(self, run_query):
        from app.config import settings

        before = sorted(p.name for p in settings.data_dir.rglob("*"))
        run_query("SELECT * FROM main.ns.people")
        assert sorted(p.name for p in settings.data_dir.rglob("*")) == before


class TestCheck:
    def test_a_good_statement_checks_clean(self, client):
        body = client.post("/api/v1/check", json={"sql_text": "SELECT * FROM main.ns.people"}).json()
        assert body["valid"] is True
        assert body["error_message"] is None

    def test_a_bad_statement_is_reported_not_raised(self, client):
        body = client.post("/api/v1/check", json={"sql_text": "SELECT FROM WHERE"}).json()
        assert body["valid"] is False
        assert body["error_message"]
        assert body["error_position"]["start_line"] == 1


class TestCors:
    def test_no_cors_headers_unless_configured(self, anonymous_client):
        response = anonymous_client.get("/health", headers={"Origin": "https://elsewhere.example"})
        assert "access-control-allow-origin" not in response.headers


def test_health(client):
    assert client.get("/health").json()["status"] == "ok"


def test_health_reports_the_packaged_version(client):
    project = tomllib.loads((Path(__file__).parent.parent / "pyproject.toml").read_text())
    assert client.get("/health").json()["version"] == project["project"]["version"]
