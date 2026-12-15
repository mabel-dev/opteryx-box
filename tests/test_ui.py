"""The built UI (ui/site): that it is there, trimmed, and pointed at the API.

The backend does not serve these files -- the ui image does -- so they are read
from disk. They are committed, so these always run.
"""

import re
import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "ui" / "site"
sys.path.insert(0, str(ROOT / "scripts"))


def read(path: str) -> str:
    return (SITE / path.lstrip("/")).read_text(encoding="utf-8")


def exists(path: str) -> bool:
    return (SITE / path.lstrip("/")).is_file()


class TestConfig:
    def test_config_points_every_service_at_the_api(self):
        body = read("/config.js")
        assert "window.OPTERYX_CONFIG" in body
        # Filled in by the ui image at start; unset, it is the page's origin.
        assert '"__OPTERYX_API_URL__"' in body
        assert "window.location.origin" in body
        for key in ("AUTH_BASE_URL", "JOBS_BASE_URL", "ODATA_BASE_URL"):
            assigned = body.split(key + ":")[1].split(",")[0]
            assert "opteryx.app" not in assigned, f"{key} points at the fleet: {assigned}"

    def test_the_entrypoint_fills_the_placeholder_the_config_uses(self):
        script = (ROOT / "ui" / "40-opteryx-config.sh").read_text()
        assert "__OPTERYX_API_URL__" in script

    def test_odata_base_url_carries_the_api_path(self):
        """app.js appends `/{ws}/{schema}/{table}/$metadata` to ODATA_BASE_URL."""
        assert 'ODATA_BASE_URL: api + "/odata/api/v4"' in read("/config.js")


class TestDeployers:
    """Both one-click deployers put Studio and the API on one origin."""

    def test_render_forwards_the_api_through_the_ui_service(self):
        import yaml

        services = {s["name"]: s for s in yaml.safe_load((ROOT / "render.yaml").read_text())["services"]}
        ui = services["opteryx-box"]
        assert ui["dockerfilePath"] == "./ui/Dockerfile"
        assert ui["healthCheckPath"] == "/healthz"
        upstream = next(e for e in ui["envVars"] if e["key"] == "OPTERYX_API_UPSTREAM")
        assert upstream["fromService"] == {
            "type": "web", "name": "opteryx-box-api", "property": "hostport"
        }
        assert services["opteryx-box-api"]["healthCheckPath"] == "/health"

    def test_digitalocean_routes_every_api_prefix_to_the_api(self):
        import yaml

        spec = yaml.safe_load((ROOT / ".do" / "deploy.template.yaml").read_text())["spec"]
        to_api = {
            rule["match"]["path"]["prefix"]
            for rule in spec["ingress"]["rules"]
            if rule["component"]["name"] == "api"
        }
        assert to_api == {"/api/", "/odata/", "/token", "/me", "/.well-known/", "/health"}

    def test_the_ui_forwards_the_same_prefixes(self):
        script = (ROOT / "ui" / "40-opteryx-config.sh").read_text()
        assert r"^/(api/|odata/|token\$|me\$|\.well-known/|health\$)" in script
        assert "include /tmp/opteryx-routes.conf;" in (ROOT / "ui" / "nginx.conf").read_text()


class TestAdapter:
    def test_it_is_shipped_and_loaded_before_anything_that_fetches(self):
        assert exists("/js/box-adapter.js")
        html = read("/studio/index.html")
        adapter = html.index('src="/js/box-adapter.js"')
        assert html.index('src="/config.js') < adapter
        assert adapter < html.index("api_adapter.js")
        assert adapter < html.index('loadScript("/js/app.js"')

    def test_it_runs_statements_through_the_synchronous_endpoint(self):
        script = read("/js/box-adapter.js")
        assert '"/api/v1/query"' in script


class TestEndpoints:
    """Studio must call nothing that nothing answers -- checked at build time."""

    def test_the_committed_build_calls_only_what_is_answered(self):
        from build_ui import check_endpoints

        assert check_endpoints(SITE) == []

    def test_the_manifest_names_only_routes_the_api_has(self):
        from ui_manifest import SERVED_BY_API

        from app.main import identity_router, odata_router, query_router, service

        # Routers are read directly: FastAPI wraps an included router in an
        # object with no `path`, but each router's own routes carry its prefix.
        found = [
            route
            for router in (service, identity_router, query_router, odata_router)
            for route in router.routes
        ]
        routes = {
            re.sub(r"\{[^}]+\}", "{}", route.path) for route in found if hasattr(route, "path")
        }
        missing = [path for path in SERVED_BY_API if path not in routes]
        assert missing == [], f"SERVED_BY_API claims routes the API does not have: {missing}"

    def test_an_unanswered_call_fails_the_check(self, tmp_path):
        from build_ui import check_endpoints

        (tmp_path / "js").mkdir()
        (tmp_path / "index.html").write_text('<script src="/js/a.js"></script>')
        (tmp_path / "js" / "a.js").write_text(
            "jobsApi.get(`/api/v1/jobs/${id}/explain`);\n"
            "fetch(`${odataBaseURL}/${ws}/thing`);\n"
            'fetch("https://odata.opteryx.app/api/v4/x/y/z/$metadata");\n'
        )
        problems = "\n".join(check_endpoints(tmp_path))
        assert "js/a.js:1: /api/v1/jobs/{}/explain" in problems
        assert "js/a.js:2: /odata/api/v4/{}/thing" in problems
        assert "calls the fleet at https://odata.opteryx.app" in problems


class TestServed:
    def test_the_pages_are_built(self):
        assert "Opteryx Studio" in read("/studio/index.html")
        assert "Sign in" in read("/login.html")

    def test_sign_in_goes_to_the_configured_api(self):
        html = read("/login.html")
        assert 'fetch(authBase + "/token"' in html
        assert "OPTERYX_SANDBOX" not in html

    def test_sign_out_stays_on_the_frontend(self):
        script = read("/js/app.js")
        assert "${authBaseURL}/logout" not in script


class TestTrim:
    def test_removed_features_have_no_pages(self):
        for path in (
            "/studio/billing.html",
            "/studio/service-accounts.html",
            "/studio/permissions.html",
            "/studio/manage-dataset.html",
        ):
            assert not exists(path), f"{path} is still shipped"

    def test_removed_scripts_are_not_shipped(self):
        for path in ("/js/billing-client.js", "/js/service-accounts.js", "/js/dev-mock.js"):
            assert not exists(path), f"{path} is still shipped"

    def test_studio_does_not_reference_what_was_removed(self):
        html = read("/studio/index.html")
        # Script TAGS, not prose: the page keeps comments mentioning these files.
        for needle in ("billing-client.js", "dev-mock.js", "system-status.js"):
            assert f'src="/js/{needle}' not in html
        for element_id in ('id="billing-btn"', 'id="service-accounts-btn"'):
            assert element_id not in html, f"{element_id} survived the trim"

    def test_what_studio_needs_is_still_there(self):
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
            assert exists(path), f"{path} was lost"


class TestNoProductionCalls:
    """The box must never quietly reach the fleet.

    Signing in was broken by exactly this: app.js's `/me` check went cross-origin
    to authenticate.opteryx.app, CORS refused it, and Studio bounced back to the
    sign-in page -- which looks precisely like a wrong password.
    """

    def test_app_js_has_no_hardcoded_fleet_endpoints(self):
        import re

        body = read("/js/app.js")
        # Log strings are allowed to name the fleet's hosts; calls are not.
        calls = re.findall(
            r'(?:fetch\(|baseURL:\s*|href\s*=\s*|url\s*=\s*)["\'`]https://[a-z0-9-]+\.opteryx\.app',
            body,
        )
        assert calls == [], f"app.js still calls the fleet directly: {calls}"

    def test_the_fonts_the_stylesheet_asks_for_are_served(self):
        for font in ("space-grotesk-400", "space-grotesk-600", "ibm-plex-sans-400"):
            assert exists(f"/fonts/{font}.woff2"), f"/fonts/{font}.woff2 is missing"


def test_assets_are_served_with_revalidation():
    """Studio's `?v=` stamp comes from upstream and a box rebuild does not change
    it, so a browser must never reuse an asset without asking."""
    assert 'add_header Cache-Control "no-cache" always;' in (ROOT / "ui" / "nginx.conf").read_text()


class TestReadOnlyAndFleetOnlyFeaturesAreGone:
    """Removed features must leave no control behind.

    A rail button whose drawer has no script opens onto nothing, which reads as a
    feature that broke rather than one this build never had.
    """

    def test_upload_is_not_offered(self):
        """The box is read-only: opteryx-iceberg is Tier 1."""
        html = read("/studio/index.html")
        for control in ('id="rail-upload"', 'id="drawer-upload"', 'id="empty-results-upload-btn"'):
            assert control not in html, f"{control} survived the trim"

    def test_the_assistant_is_not_offered(self):
        """It talks to agent.opteryx, which the box does not run."""
        html = read("/studio/index.html")
        for control in ('id="rail-assistant"', 'id="drawer-assistant"'):
            assert control not in html, f"{control} survived the trim"

    def test_variables_are_not_offered(self):
        """The fleet saves these per-identity behind /api/v1/variables, which the
        box does not implement -- the panel could only show an error."""
        html = read("/studio/index.html")
        for control in ('id="rail-variables"', 'id="pane-variables"'):
            assert control not in html, f"{control} survived the trim"

    def test_the_plan_and_trace_tabs_are_not_offered(self):
        """The plan tab draws from `edges`/`sensor_data` and the trace tab from
        `has_trace`; the box supplies neither, so both render empty or never
        appear."""
        html = read("/studio/index.html")
        for control in (
            'id="tab-graph"',
            'id="execution-graph-panel"',
            'id="tab-trace"',
            'id="trace-panel"',
        ):
            assert control not in html, f"{control} survived the trim"

    def test_writes_and_feeds_are_not_offered(self):
        """Save as dataset/view and the OData feed write or need routes a
        read-only box does not have; save-as-dataset also hard-codes the fleet."""
        html = read("/studio/index.html")
        for control in ('id="save-as-dataset-btn"', 'id="save-as-view-btn"',
                        'id="connect-tool-btn"', 'id="rail-bucket"', 'id="drawer-bucket"'):
            assert control not in html, f"{control} survived the trim"
        for script in ("connect-bucket.js", "spreadsheet-connect.js"):
            assert not exists(f"/js/{script}")
            assert f'src="/js/{script}' not in html

    def test_the_notifications_bell_is_gone(self):
        """It polled control.opteryx.app with the box's token."""
        html = read("/studio/index.html")
        assert 'class="notif-host"' not in html
        assert 'src="/js/notifications.js' not in html
        assert not exists("/js/notifications.js")

    def test_the_tabs_that_do_work_are_still_there(self):
        """The trim must not take the working UI with it."""
        html = read("/studio/index.html")
        for control in ('id="tab-results"', 'id="tab-job-info"', 'id="tab-chart"',
                        'id="rail-datasets"', 'id="rail-recent"'):
            assert control in html, f"{control} was lost"


class TestSettings:
    """The settings page is written, not trimmed -- see build_ui.py for why."""

    def test_it_offers_nothing_the_box_does_not_have(self):
        html = read("/studio/settings.html")
        for absent in (
            "Access Tokens",
            "AI Providers",
            "Billing",
            "danger-zone",
            "Delete your account",
        ):
            assert absent not in html, f"settings still offers {absent!r}"

    def test_it_shows_the_identity_and_the_deployment(self):
        html = read("/studio/settings.html")
        assert 'id="identity"' in html
        assert 'id="workspaces"' in html
        assert 'id="signout"' in html

    def test_it_asks_the_configured_api(self):
        html = read("/studio/settings.html")
        assert 'fetch(authBase + "/me"' in html and 'fetch(authBase + "/health")' in html

    def test_health_tells_it_what_this_deployment_serves(self, anonymous_client):
        body = anonymous_client.get("/health").json()
        assert body["workspaces"] == ["main"]
        assert body["version"]


class TestCopyMatchesTheUI:
    """Prose that describes a panel the user cannot see is its own kind of broken.

    The markup for Upload, Variables and the plan tab is stripped from the HTML,
    but Studio's own copy lives in sql_ide.js -- so without rewriting it, the empty
    state tells you to look at an "Explain" tab that is not there and the
    Learn panel offers a tour of features this build removed.
    """

    def test_the_empty_states_do_not_advertise_the_plan_tab(self):
        script = read("/js/sql_ide.js")
        # Code comments may still mention it; user-facing markup may not.
        for label in ("<strong>Execution plan</strong>", "<strong>Explain</strong>"):
            assert label not in script, f"{label} is advertised but the tab is removed"

    def test_the_learn_panel_does_not_tour_removed_features(self):
        script = read("/js/sql_ide.js")
        for row in ('guideRow("variables"', 'guideRow("upload"', 'guideRow("status"'):
            assert row not in script, f"the Learn panel still offers {row}"

    def test_studio_does_not_reach_for_the_deleted_uploader(self):
        """index.html lazy-loads it on demand; the file is gone."""
        html = read("/studio/index.html")
        assert "upload-drawer-v2.js" not in html


class TestStudioOffersOnlyWhatTheBoxHas:
    """Studio upstream is written for opteryx.app. What it names and offers on a
    box must exist on a box, or a visitor's first click fails."""

    def test_examples_come_from_config(self):
        script = read("/js/sql_ide.js")
        assert "window.OPTERYX_DEFAULT_QUERY ||" in script
        assert "window.OPTERYX_SAMPLE_QUERIES ||" in script

    def test_config_examples_use_only_the_built_in_dataset(self):
        config = read("/config.js")
        assert "OPTERYX_DEFAULT_QUERY" in config and "OPTERYX_SAMPLE_QUERIES" in config
        # The comment above them may name public.*; the SQL may not.
        assert "\\n  public." not in config

    def test_examples_run(self, run_query):
        queries = re.findall(
            r'(?:sql: |OPTERYX_DEFAULT_QUERY = )"((?:[^"\\]|\\.)*)"', read("/config.js")
        )
        assert len(queries) == 5
        for sql in queries:
            result = run_query(sql.encode().decode("unicode_escape"))
            assert result["status"] == "COMPLETED", (sql, result)

    def test_home_has_no_your_data_or_grow_tab(self):
        script = read("/js/sql_ide.js")
        assert 'key: "data", label: "Your data"' not in script
        assert 'key: "grow"' not in script

    def test_no_personal_workspace_is_synthesised(self):
        script = read("/js/app.js")
        assert 'new Set(["personal"])' not in script
        assert 'tree["personal"] = {}' not in script

    def test_sample_loading_is_gone(self):
        assert not exists("/js/load-sample.js")
        html = read("/studio/index.html")
        assert "load-sample.js" not in html

    def test_help_does_not_mention_upload_or_explain(self):
        html = read("/studio/index.html")
        assert "Upload prepares files first" not in html
        assert "Use the Results, Explain, and" not in html
