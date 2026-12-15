"""Sandbox mode: a public "try Opteryx" deployment.

Two behaviours, both aimed at what a stranger can cost you rather than at what
they can reach -- the box is read-only, so there is nothing to write.
"""

import pytest


class TestRowLimit:
    """The engine's own `sql_select_limit` defaults to ~1.07 billion rows, which is
    a backstop rather than a budget."""

    def _sandbox_session(self, limit=100):
        import opteryx

        from app.config import settings
        from app.engine import _apply_sandbox_row_limit, register

        register()
        query_session = opteryx.session(user="sandbox", query_id=f"sandbox-{limit}")
        object.__setattr__(settings, "sandbox_row_limit", limit)
        _apply_sandbox_row_limit(query_session)
        return query_session

    def test_the_cap_is_lowered(self, box_env):
        assert self._sandbox_session(100).context.variables["sql_select_limit"] == 100

    def test_an_oversized_result_is_refused_at_plan_time(self, box_env):
        """Rejected BEFORE execution, not aborted after the work is done -- and the
        engine's own message tells the caller to add a LIMIT."""
        from opteryx.exceptions import ResultTooLargeError

        session = self._sandbox_session(2)
        with pytest.raises(ResultTooLargeError) as failure:
            list(session.execute_to_morsels("SELECT * FROM main.ns.people"))
        assert "LIMIT" in str(failure.value)

    def test_a_query_under_the_cap_still_runs(self, box_env):
        session = self._sandbox_session(100)
        rows = sum(m.num_rows for m in session.execute_to_morsels("SELECT * FROM main.ns.people"))
        assert rows == 5

    def test_a_visitor_cannot_raise_the_cap(self, box_env):
        """The container's owner rank is restored after the deployment lowers it.
        Left raised, `SET sql_select_limit = 2000000000` would undo the cap."""
        from opteryx.exceptions import PermissionsError

        session = self._sandbox_session(2)
        with pytest.raises(PermissionsError):
            list(session.execute_to_morsels("SET sql_select_limit = 2000000000"))


class TestNoSharedHistory:
    def test_recent_is_empty_in_sandbox(self, client, monkeypatch):
        """A sandbox has ONE identity shared by every visitor, so "recent queries"
        is everyone's queries -- a stranger's browsing handed to the next stranger.

        Refused rather than filtered: there is no per-visitor identity to filter by.
        """
        from app.jobs import routes

        class _Sandbox:
            sandbox = True

        monkeypatch.setattr(routes, "settings", _Sandbox)
        assert client.get("/api/v1/jobs/recent").json() == []

    def test_recent_still_works_when_not_a_sandbox(self, client, run_query):
        run_query("SELECT 'ordinary-box-history'")
        recent = client.get("/api/v1/jobs/recent").json()
        assert any("ordinary-box-history" in job["sql_text"] for job in recent)


class TestServedConfig:
    def test_config_is_served_not_only_built(self, anonymous_client):
        """One image, two behaviours: the route shadows the static file so a
        sandbox needs no second UI build to keep in step."""
        body = anonymous_client.get("/config.js")
        assert body.status_code == 200
        assert "window.OPTERYX_CONFIG" in body.text
        assert body.headers["cache-control"] == "no-cache"

    def test_an_ordinary_box_keeps_its_recents_rail(self, anonymous_client):
        assert "rail-recent" not in anonymous_client.get("/config.js").text

    def test_an_ordinary_box_does_not_publish_its_password(self, anonymous_client):
        body = anonymous_client.get("/config.js").text
        assert "OPTERYX_SANDBOX_SIGNIN" not in body

    def test_a_sandbox_publishes_its_shared_account(self, anonymous_client, monkeypatch):
        """Every visitor shares the one account, so the sign-in page is handed it."""
        import json

        from app import main

        class _Sandbox:
            sandbox = True
            admin_user = "visitor"
            admin_password = 'pa"ss</script>'

        monkeypatch.setattr(main, "settings", _Sandbox)
        body = anonymous_client.get("/config.js").text
        line = next(l for l in body.splitlines() if l.startswith("window.OPTERYX_SANDBOX_SIGNIN"))
        assert json.loads(line.split("=", 1)[1].rstrip(";").strip()) == {
            "username": "visitor",
            "password": 'pa"ss</script>',
        }

    def test_the_sign_in_page_reads_the_shared_account(self, anonymous_client):
        html = anonymous_client.get("/login.html").text
        assert "OPTERYX_SANDBOX_SIGNIN" in html
