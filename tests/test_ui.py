"""The served UI: that it is there, trimmed, and pointed at this box.

These assert on the BUILT output, so they only run where scripts/build_ui.py has
been run -- a headless install is a legitimate way to run the box.
"""

from pathlib import Path

import pytest

STATIC = Path(__file__).resolve().parents[1] / "app" / "static"

pytestmark = pytest.mark.skipif(
    not STATIC.is_dir(), reason="UI not built; run scripts/build_ui.py"
)


class TestServed:
    def test_root_redirects_to_studio(self, anonymous_client):
        response = anonymous_client.get("/", follow_redirects=False)
        assert response.status_code in (302, 307)
        assert response.headers["location"] == "/studio/index.html"

    def test_the_studio_page_is_served_without_a_token(self, anonymous_client):
        """The PAGE is public; the DATA is not. Studio bounces to sign-in itself."""
        response = anonymous_client.get("/studio/index.html")
        assert response.status_code == 200
        assert "Opteryx Studio" in response.text

    def test_the_sign_in_page_is_served(self, anonymous_client):
        response = anonymous_client.get("/login.html")
        assert response.status_code == 200
        assert "Sign in" in response.text

    def test_api_routes_are_not_shadowed_by_the_static_mount(self, anonymous_client):
        # The mount is at "/", so a regression here silently turns the whole API
        # into 404s from the file handler.
        assert anonymous_client.get("/health").json()["status"] == "ok"
        assert anonymous_client.get("/.well-known/jwks.json").status_code == 200
        assert anonymous_client.get("/api/v1/jobs/recent").status_code == 401


class TestConfig:
    def test_config_points_every_service_at_this_origin(self, anonymous_client):
        body = anonymous_client.get("/config.js").text
        assert "window.OPTERYX_CONFIG" in body
        for key in ("AUTH_BASE_URL", "JOBS_BASE_URL", "ODATA_BASE_URL"):
            assert key in body
        # Resolved in the browser: one image has to work on localhost, a LAN
        # address and a Cloud Run URL without being rebuilt.
        assert "window.location.origin" in body
        # `odata.opteryx.app` may appear in the COMMENT explaining why
        # ODATA_BASE_URL carries a path; what must not appear is a configured
        # value pointing at the fleet.
        for key in ("AUTH_BASE_URL", "JOBS_BASE_URL", "ODATA_BASE_URL"):
            assigned = body.split(key + ":")[1].split(",")[0]
            assert "opteryx.app" not in assigned, f"{key} points at the fleet: {assigned}"


class TestTrim:
    def test_removed_features_have_no_pages(self, anonymous_client):
        for path in (
            "/studio/billing.html",
            "/studio/service-accounts.html",
            "/studio/permissions.html",
            "/studio/manage-dataset.html",
        ):
            assert anonymous_client.get(path).status_code == 404, f"{path} is still served"

    def test_removed_scripts_are_not_shipped(self, anonymous_client):
        for path in ("/js/billing-client.js", "/js/service-accounts.js", "/js/dev-mock.js"):
            assert anonymous_client.get(path).status_code == 404, f"{path} is still served"

    def test_studio_does_not_reference_what_was_removed(self, anonymous_client):
        html = anonymous_client.get("/studio/index.html").text
        # Script TAGS, not prose: the page keeps comments mentioning these files.
        for needle in ("billing-client.js", "dev-mock.js", "system-status.js"):
            assert f'src="/js/{needle}' not in html
        for element_id in ('id="billing-btn"', 'id="service-accounts-btn"'):
            assert element_id not in html, f"{element_id} survived the trim"

    def test_what_studio_needs_is_still_there(self, anonymous_client):
        """The trim must not take the app with it."""
        for path in (
            "/js/sql_ide.js",
            "/js/studio-app-shell.js",
            "/js/session-boot.js",
            "/vendor/pulsar/token_manager.js",
            "/vendor/pulsar/api_adapter.js",
            "/vendor/monaco/vs/loader.js",
            "/css/style.css",
        ):
            assert anonymous_client.get(path).status_code == 200, f"{path} was lost"


class TestNoProductionCalls:
    """The box must never quietly reach the fleet.

    Signing in was broken by exactly this: app.js's `/me` check went cross-origin
    to authenticate.opteryx.app, CORS refused it, and Studio bounced back to the
    sign-in page -- which looks precisely like a wrong password.
    """

    def test_app_js_has_no_hardcoded_fleet_endpoints(self, anonymous_client):
        import re

        body = anonymous_client.get("/js/app.js").text
        # Log strings are allowed to name the fleet's hosts; calls are not.
        calls = re.findall(
            r'(?:fetch\(|baseURL:\s*|href\s*=\s*|url\s*=\s*)["\'`]https://[a-z0-9-]+\.opteryx\.app',
            body,
        )
        assert calls == [], f"app.js still calls the fleet directly: {calls}"

    def test_the_fonts_the_stylesheet_asks_for_are_served(self, anonymous_client):
        for font in ("space-grotesk-400", "space-grotesk-600", "ibm-plex-sans-400"):
            response = anonymous_client.get(f"/fonts/{font}.woff2")
            assert response.status_code == 200, f"/fonts/{font}.woff2 is missing"


def test_assets_are_served_with_revalidation(anonymous_client):
    """Studio's `?v=` stamp comes from upstream and a box rebuild does not change
    it, so a browser must never reuse an asset without asking."""
    response = anonymous_client.get("/js/app.js")
    assert response.headers.get("cache-control") == "no-cache"


class TestReadOnlyAndFleetOnlyFeaturesAreGone:
    """Removed features must leave no control behind.

    A rail button whose drawer has no script opens onto nothing, which reads as a
    feature that broke rather than one this build never had.
    """

    def test_upload_is_not_offered(self, anonymous_client):
        """The box is read-only: opteryx-iceberg is Tier 1."""
        html = anonymous_client.get("/studio/index.html").text
        for control in ('id="rail-upload"', 'id="drawer-upload"', 'id="empty-results-upload-btn"'):
            assert control not in html, f"{control} survived the trim"

    def test_the_assistant_is_not_offered(self, anonymous_client):
        """It talks to agent.opteryx, which the box does not run."""
        html = anonymous_client.get("/studio/index.html").text
        for control in ('id="rail-assistant"', 'id="drawer-assistant"'):
            assert control not in html, f"{control} survived the trim"

    def test_variables_are_not_offered(self, anonymous_client):
        """The fleet saves these per-identity behind /api/v1/variables, which the
        box does not implement -- the panel could only show an error."""
        html = anonymous_client.get("/studio/index.html").text
        for control in ('id="rail-variables"', 'id="pane-variables"'):
            assert control not in html, f"{control} survived the trim"

    def test_the_plan_and_trace_tabs_are_not_offered(self, anonymous_client):
        """The plan tab draws from `edges`/`sensor_data` and the trace tab from
        `has_trace`; the box supplies neither, so both render empty or never
        appear."""
        html = anonymous_client.get("/studio/index.html").text
        for control in (
            'id="tab-graph"',
            'id="execution-graph-panel"',
            'id="tab-trace"',
            'id="trace-panel"',
        ):
            assert control not in html, f"{control} survived the trim"

    def test_the_tabs_that_do_work_are_still_there(self, anonymous_client):
        """The trim must not take the working UI with it."""
        html = anonymous_client.get("/studio/index.html").text
        for control in ('id="tab-results"', 'id="tab-job-info"', 'id="tab-chart"',
                        'id="rail-datasets"', 'id="rail-recent"'):
            assert control in html, f"{control} was lost"


class TestSettings:
    """The settings page is written, not trimmed -- see build_ui.py for why."""

    def test_it_offers_nothing_the_box_does_not_have(self, anonymous_client):
        html = anonymous_client.get("/studio/settings.html").text
        for absent in (
            "Access Tokens",
            "AI Providers",
            "Billing",
            "danger-zone",
            "Delete your account",
        ):
            assert absent not in html, f"settings still offers {absent!r}"

    def test_it_shows_the_identity_and_the_deployment(self, anonymous_client):
        html = anonymous_client.get("/studio/settings.html").text
        assert 'id="identity"' in html
        assert 'id="workspaces"' in html
        assert 'id="signout"' in html

    def test_health_tells_it_what_this_deployment_serves(self, anonymous_client):
        body = anonymous_client.get("/health").json()
        assert body["workspaces"] == ["main"]
        assert body["version"]


def test_odata_base_url_carries_the_api_path(anonymous_client):
    """app.js appends `/{ws}/{schema}/{table}/$metadata` to ODATA_BASE_URL.

    Its own default is `https://odata.opteryx.app/api/v4`, path included. A bare
    origin here would make the catalog panel fetch the Studio page.
    """
    body = anonymous_client.get("/config.js").text
    assert 'ODATA_BASE_URL: origin + "/odata/api/v4"' in body


class TestCopyMatchesTheUI:
    """Prose that describes a panel the user cannot see is its own kind of broken.

    The markup for Upload, Variables and the plan tab is stripped from the HTML,
    but Studio's own copy lives in sql_ide.js -- so without rewriting it, the empty
    state tells you to look at an "Explain" tab that is not there and the
    Learn panel offers a tour of features this build removed.
    """

    def test_the_empty_states_do_not_advertise_the_plan_tab(self, anonymous_client):
        script = anonymous_client.get("/js/sql_ide.js").text
        # Code comments may still mention it; user-facing markup may not.
        for label in ("<strong>Execution plan</strong>", "<strong>Explain</strong>"):
            assert label not in script, f"{label} is advertised but the tab is removed"

    def test_the_learn_panel_does_not_tour_removed_features(self, anonymous_client):
        script = anonymous_client.get("/js/sql_ide.js").text
        for row in ('guideRow("variables"', 'guideRow("upload"', 'guideRow("status"'):
            assert row not in script, f"the Learn panel still offers {row}"

    def test_studio_does_not_reach_for_the_deleted_uploader(self, anonymous_client):
        """index.html lazy-loads it on demand; the file is gone."""
        html = anonymous_client.get("/studio/index.html").text
        assert "upload-drawer-v2.js" not in html


class TestStudioOffersOnlyWhatTheBoxHas:
    """Studio upstream is written for opteryx.app. What it names and offers on a
    box must exist on a box, or a visitor's first click fails."""

    def test_examples_come_from_config(self, anonymous_client):
        script = anonymous_client.get("/js/sql_ide.js").text
        assert "window.OPTERYX_DEFAULT_QUERY ||" in script
        assert "window.OPTERYX_SAMPLE_QUERIES ||" in script

    def test_config_examples_use_only_the_built_in_dataset(self, anonymous_client):
        config = anonymous_client.get("/config.js").text
        assert "OPTERYX_DEFAULT_QUERY" in config and "OPTERYX_SAMPLE_QUERIES" in config
        # The comment above them may name public.*; the SQL may not.
        assert "\\n  public." not in config

    def test_examples_run(self, run_query):
        import re

        from app.main import _CONFIG_JS

        queries = re.findall(r'(?:sql: |OPTERYX_DEFAULT_QUERY = )"((?:[^"\\]|\\.)*)"', _CONFIG_JS)
        assert len(queries) == 5
        for sql in queries:
            _, status = run_query(sql.encode().decode("unicode_escape"))
            assert status["status"] == "COMPLETED", (sql, status)

    def test_home_has_no_your_data_or_grow_tab(self, anonymous_client):
        script = anonymous_client.get("/js/sql_ide.js").text
        assert 'key: "data", label: "Your data"' not in script
        assert 'key: "grow"' not in script

    def test_no_personal_workspace_is_synthesised(self, anonymous_client):
        script = anonymous_client.get("/js/app.js").text
        assert 'new Set(["personal"])' not in script
        assert 'tree["personal"] = {}' not in script

    def test_sample_loading_is_gone(self, anonymous_client):
        assert anonymous_client.get("/js/load-sample.js").status_code == 404
        html = anonymous_client.get("/studio/index.html").text
        assert "load-sample.js" not in html

    def test_help_does_not_mention_upload_or_explain(self, anonymous_client):
        html = anonymous_client.get("/studio/index.html").text
        assert "Upload prepares files first" not in html
        assert "Use the Results, Explain, and" not in html
