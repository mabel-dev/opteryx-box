"""The jobs API contract, end to end against a real engine and a real catalog."""

import pytest


class TestSubmitAndPoll:
    def test_submit_returns_a_handle_and_a_status_url(self, client):
        response = client.post("/api/v1/jobs", json={"sql_text": "SELECT 1"})
        assert response.status_code == 201
        body = response.json()
        assert body["execution_id"]
        assert body["status"] in ("QUEUED", "RUNNING", "COMPLETED")
        # Studio follows status_url rather than building the path itself.
        assert body["status_url"] == f"/api/v1/jobs/{body['execution_id']}/status"

    def test_empty_sql_is_rejected_before_a_job_exists(self, client):
        assert client.post("/api/v1/jobs", json={"sql_text": "   "}).status_code == 400

    def test_completed_status_carries_a_results_url(self, run_query):
        handle, status = run_query("SELECT * FROM main.ns.people")
        assert status["status"] == "COMPLETED", status
        assert status["results_url"] == f"/api/v1/jobs/{handle}/results"
        assert status["error_message"] is None

    def test_unknown_job_is_404_everywhere(self, client):
        assert client.get("/api/v1/jobs/nope/status").status_code == 404
        assert client.get("/api/v1/jobs/nope/results").status_code == 404
        assert client.post("/api/v1/jobs/nope/cancel").status_code == 404


class TestResults:
    def test_results_are_columns_not_rows(self, client, run_query):
        handle, _ = run_query("SELECT id, name FROM main.ns.people ORDER BY id")
        body = client.get(f"/api/v1/jobs/{handle}/results").json()

        assert body["total_rows"] == 5
        assert [column["name"] for column in body["data"]] == ["id", "name"]
        by_name = {column["name"]: column for column in body["data"]}
        assert by_name["id"]["values"] == [1, 2, 3, 4, 5]
        assert by_name["name"]["values"] == ["ada", "grace", "alan", "edsger", "barbara"]
        assert by_name["id"]["type"]

    def test_float_predicates_return_the_right_rows(self, client, run_query):
        """The defect that blocked phase 1: floats pruned the datafile away.

        Fixed in opteryx-core 0.9.77, which pyproject pins as a hard floor. If this
        ever returns 0 rows again, the engine has regressed -- do not "fix" the test.
        """
        handle, _ = run_query("SELECT score FROM main.ns.people WHERE score > 8")
        body = client.get(f"/api/v1/jobs/{handle}/results").json()
        assert body["total_rows"] == 3, body["data"]
        assert sorted(body["data"][0]["values"]) == [8.25, 9.0, 9.5]

    def test_empty_result_still_declares_its_columns(self, client, run_query):
        handle, _ = run_query("SELECT id, name FROM main.ns.people WHERE id > 1000")
        body = client.get(f"/api/v1/jobs/{handle}/results").json()
        assert body["total_rows"] == 0
        # An empty grid with real headers beats an empty grid with none.
        assert [column["name"] for column in body["data"]] == ["id", "name"]

    def test_pagination_walks_the_result_and_then_stops(self, client, run_query):
        handle, _ = run_query("SELECT id FROM main.ns.people ORDER BY id")

        first = client.get(f"/api/v1/jobs/{handle}/results?num_rows=100&offset=0").json()
        assert first["data"][0]["values"] == [1, 2, 3, 4, 5]
        # Only 5 rows, so a 100-row page is the last one.
        assert first["next_page"] is None

        past_the_end = client.get(f"/api/v1/jobs/{handle}/results?num_rows=100&offset=100").json()
        assert past_the_end["data"][0].get("values") is None

    @pytest.mark.parametrize("num_rows", [1, 99, 10001])
    def test_num_rows_is_bounded(self, client, run_query, num_rows):
        handle, _ = run_query("SELECT 1")
        response = client.get(f"/api/v1/jobs/{handle}/results?num_rows={num_rows}")
        assert response.status_code == 400

    def test_negative_offset_is_rejected(self, client, run_query):
        handle, _ = run_query("SELECT 1")
        assert client.get(f"/api/v1/jobs/{handle}/results?offset=-1").status_code == 400


class TestFailures:
    def test_a_bad_statement_fails_the_job_not_the_request(self, run_query):
        """Submission succeeds; the FAILURE arrives through status, as Studio expects."""
        _, status = run_query("SELECT * FROM main.ns.does_not_exist")
        assert status["status"] == "FAILED"
        assert status["error_message"]
        assert status["results_url"] is None

    def test_results_of_a_failed_job_are_its_status(self, client, run_query):
        """As jobs.opteryx: 202 with the job's status, never a results body."""
        handle, _ = run_query("SELECT nonsense syntax from")
        response = client.get(f"/api/v1/jobs/{handle}/results")
        assert response.status_code == 202
        body = response.json()
        assert body["status"] == "FAILED"
        assert body["error_message"]
        assert "data" not in body


class TestRecent:
    def test_recent_lists_newest_first_and_filters_by_sql(self, client, run_query):
        run_query("SELECT 'findable-marker-query'")

        recent = client.get("/api/v1/jobs/recent").json()
        assert recent, "recent returned nothing after jobs were run"
        assert recent[0]["created_at"] >= recent[-1]["created_at"]

        filtered = client.get("/api/v1/jobs/recent?filter=findable-marker").json()
        assert len(filtered) == 1
        assert "findable-marker" in filtered[0]["sql_text"]

        assert client.get("/api/v1/jobs/recent?filter=no-such-text-anywhere").json() == []


class TestCancel:
    def test_cancelling_a_finished_job_reports_that_it_did_not_take(self, client, run_query):
        handle, _ = run_query("SELECT 1")
        body = client.post(f"/api/v1/jobs/{handle}/cancel").json()
        # Honest rather than agreeable: the job is COMPLETED and saying otherwise
        # would be a lie the results endpoint then has to explain.
        assert body["cancelled"] is False
        assert body["status"] == "COMPLETED"


class TestCheck:
    def test_a_good_statement_checks_clean(self, client):
        body = client.post("/api/v1/check", json={"sql_text": "SELECT * FROM main.ns.people"}).json()
        assert body["valid"] is True
        assert body["error_message"] is None

    def test_a_bad_statement_is_reported_not_raised(self, client):
        body = client.post("/api/v1/check", json={"sql_text": "SELECT FROM WHERE"}).json()
        assert body["valid"] is False
        assert body["error_message"]

    def test_checking_does_not_create_a_job(self, client):
        before = len(client.get("/api/v1/jobs/recent").json())
        client.post("/api/v1/check", json={"sql_text": "SELECT * FROM main.ns.people"})
        assert len(client.get("/api/v1/jobs/recent").json()) == before


def test_health(client):
    assert client.get("/health").json()["status"] == "ok"


class TestErrorPositions:
    """The editor underlines the failure, so the span has to survive the round trip."""

    def test_check_locates_a_parse_error(self, client):
        body = client.post("/api/v1/check", json={"sql_text": "SELECT FROM WHERE"}).json()
        assert body["valid"] is False
        position = body["error_position"]
        assert position is not None, "the engine located this error; the API dropped it"
        assert position["start_line"] == 1
        assert position["start_offset"] < position["end_offset"] or position["start_offset"] >= 0

    def test_a_failed_job_carries_its_position_through_status_and_results(
        self, client, run_query
    ):
        handle, status = run_query("SELECT FROM WHERE")
        assert status["status"] == "FAILED"
        assert status["error_position"] is not None
        results = client.get(f"/api/v1/jobs/{handle}/results").json()
        # Travels with the message wherever it goes: a client showing the error has
        # the same reason to underline the SQL whichever endpoint it asked.
        assert results["error_position"] == status["error_position"]

    def test_a_dataset_error_has_no_position_and_that_is_fine(self, client, run_query):
        _, status = run_query("SELECT * FROM main.ns.does_not_exist")
        assert status["status"] == "FAILED"
        assert status["error_message"]
        assert status["error_position"] is None


class TestStudioResultsProtocol:
    """Studio long-polls /results with num_rows=0 for everything but the rows, and
    reads the rows from /odata/api/v4/job/{id}. Both as the fleet serves them."""

    def test_num_rows_zero_is_metadata_only(self, client, run_query):
        handle, _ = run_query("SELECT * FROM main.ns.people")
        body = client.get(f"/api/v1/jobs/{handle}/results?num_rows=0&verbose=true").json()
        assert "status" not in body, "a results body must not look like a status body"
        assert body["total_rows"] == 5
        assert [c["name"] for c in body["data"]]
        assert all("values" not in c for c in body["data"])
        assert body["next_page"] is None

    def test_a_running_job_answers_202_with_its_status(self, client, monkeypatch):
        from app.jobs import routes, store

        record = {
            "status": "EXECUTING", "started_at": None, "finished_at": None,
            "error": None, "error_position": None,
        }
        monkeypatch.setattr(store, "get", lambda _id: record)
        response = client.get("/api/v1/jobs/anything/results?num_rows=0&wait=0")
        assert response.status_code == 202
        assert response.json()["status"] == "EXECUTING"

    def test_wait_returns_at_once_when_the_client_saw_an_older_status(self, client, monkeypatch):
        import time

        from app.jobs import store

        record = {
            "status": "EXECUTING", "started_at": None, "finished_at": None,
            "error": None, "error_position": None,
        }
        monkeypatch.setattr(store, "get", lambda _id: record)
        started = time.monotonic()
        response = client.get("/api/v1/jobs/x/results?num_rows=0&wait=5&seen=QUEUED")
        assert response.status_code == 202
        assert time.monotonic() - started < 2

    def test_wait_holds_until_the_status_changes(self, client, monkeypatch):
        import threading
        import time

        from app.jobs import store

        record = {
            "status": "EXECUTING", "started_at": None, "finished_at": None,
            "error": None, "error_position": None,
        }
        monkeypatch.setattr(store, "get", lambda _id: dict(record))
        threading.Timer(0.5, lambda: record.update(status="FAILED", error="boom")).start()
        started = time.monotonic()
        response = client.get("/api/v1/jobs/x/results?num_rows=0&wait=5&seen=EXECUTING")
        held = time.monotonic() - started
        assert response.json()["status"] == "FAILED"
        assert 0.3 < held < 4

    def test_odata_job_rows_in_the_jobs_order(self, client, run_query):
        handle, _ = run_query("SELECT id, name FROM main.ns.people ORDER BY id")
        body = client.get(f"/odata/api/v4/job/{handle}?$top=100").json()
        assert [row["id"] for row in body["value"]] == [1, 2, 3, 4, 5]
        assert set(body["value"][0]) == {"id", "name"}

    def test_odata_job_rows_page_by_row_number(self, client, run_query):
        handle, _ = run_query("SELECT id FROM main.ns.people ORDER BY id")
        url = f"/odata/api/v4/job/{handle}?$top=2&$filter=__opteryx_row_number%20ge%203"
        assert [row["id"] for row in client.get(url).json()["value"]] == [4, 5]

    def test_odata_job_rows_sort(self, client, run_query):
        handle, _ = run_query("SELECT id FROM main.ns.people ORDER BY id")
        url = f"/odata/api/v4/job/{handle}?$top=2&$orderby=id%20desc&$skip=1"
        assert [row["id"] for row in client.get(url).json()["value"]] == [4, 3]

    def test_odata_job_rows_refuse_other_filters_and_columns(self, client, run_query):
        handle, _ = run_query("SELECT id FROM main.ns.people")
        assert client.get(f"/odata/api/v4/job/{handle}?$filter=id%20eq%201").status_code == 400
        assert client.get(f"/odata/api/v4/job/{handle}?$orderby=nope").status_code == 400
        assert client.get(f"/odata/api/v4/job/{handle}?$apply=x").status_code == 400

    def test_odata_job_rows_of_a_failed_or_unknown_job(self, client, run_query):
        handle, _ = run_query("SELECT FROM WHERE")
        assert client.get(f"/odata/api/v4/job/{handle}").status_code == 409
        assert client.get("/odata/api/v4/job/nope").status_code == 404
