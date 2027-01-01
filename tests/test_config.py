"""Catalog configuration, including the names an env var cannot spell."""

import json

import pytest


def _properties(monkeypatch, environment):
    for key in list(__import__("os").environ):
        if key.startswith("OPTERYX_CATALOG_OPT_") or key == "OPTERYX_CATALOG_PROPERTIES":
            monkeypatch.delenv(key, raising=False)
    for key, value in environment.items():
        monkeypatch.setenv(key, value)
    from app.config import _iceberg_properties

    return _iceberg_properties()


def test_prefixed_variables_are_forwarded_verbatim(monkeypatch):
    properties = _properties(
        monkeypatch, {"OPTERYX_CATALOG_OPT_credential": "id:secret", "OPTERYX_CATALOG_OPT_scope": "ALL"}
    )
    assert properties == {"credential": "id:secret", "scope": "ALL"}


def test_json_supplies_names_an_env_var_cannot_spell(monkeypatch):
    """pyiceberg wants dotted and hyphenated keys; shells will not export them.

    `header.X-Iceberg-Access-Delegation` is not an optional nicety -- Polaris
    rejects the vended-credentials default pyiceberg sends without it.
    """
    properties = _properties(
        monkeypatch,
        {
            "OPTERYX_CATALOG_PROPERTIES": json.dumps(
                {
                    "header.X-Iceberg-Access-Delegation": "",
                    "gcs.oauth2.token-expires-at": 1787000000000,
                }
            )
        },
    )
    assert properties["header.X-Iceberg-Access-Delegation"] == ""
    assert properties["gcs.oauth2.token-expires-at"] == 1787000000000


def test_json_wins_over_a_prefixed_variable(monkeypatch):
    properties = _properties(
        monkeypatch,
        {
            "OPTERYX_CATALOG_OPT_scope": "from-env",
            "OPTERYX_CATALOG_PROPERTIES": json.dumps({"scope": "from-json"}),
        },
    )
    assert properties["scope"] == "from-json"


@pytest.mark.parametrize("raw", ["not json", "[1,2]", '"a string"'])
def test_bad_json_fails_loudly(monkeypatch, raw):
    with pytest.raises(RuntimeError):
        _properties(monkeypatch, {"OPTERYX_CATALOG_PROPERTIES": raw})


class TestMultipleCatalogs:
    """More than one catalog, so a local demo and a remote REST catalog can sit in
    the same dataset tree."""

    def _catalogs(self, monkeypatch, environment):
        import os
        from pathlib import Path

        for key in list(os.environ):
            if key.startswith("OPTERYX_CATALOG") or key == "OPTERYX_WORKSPACE":
                monkeypatch.delenv(key, raising=False)
        for key, value in environment.items():
            monkeypatch.setenv(key, value)
        from app.config import _catalogs

        return _catalogs(Path("/tmp/box-config-test"))

    def test_one_catalog_by_default(self, monkeypatch):
        catalogs = self._catalogs(monkeypatch, {})
        assert len(catalogs) == 1
        assert catalogs[0].workspace == "main"
        # Starts with no external anything.
        assert catalogs[0].uri.startswith("sqlite:///")

    def test_a_second_catalog_is_mounted_alongside_the_first(self, monkeypatch):
        catalogs = self._catalogs(
            monkeypatch,
            {
                "OPTERYX_WORKSPACE": "main",
                "OPTERYX_CATALOG_2_WORKSPACE": "polaris",
                "OPTERYX_CATALOG_2_TYPE": "rest",
                "OPTERYX_CATALOG_2_URI": "https://polaris/api/catalog",
                "OPTERYX_CATALOG_2_WAREHOUSE": "opteryx_fixture",
                "OPTERYX_CATALOG_2_OPT_credential": "id:secret",
            },
        )
        assert [c.workspace for c in catalogs] == ["main", "polaris"]
        assert catalogs[1].catalog_type == "rest"
        assert catalogs[1].properties["credential"] == "id:secret"

    def test_numbering_stops_at_the_first_gap(self, monkeypatch):
        """2 and 4 but no 3 is a typo. Mounting 2 and silently dropping 4 would be
        a puzzle; stopping makes the gap visible as a missing workspace."""
        catalogs = self._catalogs(
            monkeypatch,
            {
                "OPTERYX_CATALOG_2_WORKSPACE": "two",
                "OPTERYX_CATALOG_2_URI": "https://two",
                "OPTERYX_CATALOG_4_WORKSPACE": "four",
                "OPTERYX_CATALOG_4_URI": "https://four",
            },
        )
        assert [c.workspace for c in catalogs] == ["main", "two"]

    def test_a_catalog_without_a_uri_is_refused(self, monkeypatch):
        with pytest.raises(RuntimeError, match="URI is not"):
            self._catalogs(monkeypatch, {"OPTERYX_CATALOG_2_WORKSPACE": "two"})

    def test_a_glue_catalog_needs_no_uri(self, monkeypatch):
        catalogs = self._catalogs(
            monkeypatch,
            {"OPTERYX_CATALOG_2_WORKSPACE": "aws", "OPTERYX_CATALOG_2_TYPE": "glue"},
        )
        assert catalogs[1].catalog_type == "glue"

    def test_two_catalogs_on_one_prefix_are_refused(self, monkeypatch):
        """One of them would be unreachable, and which one depends on registration
        order. Refuse rather than pick."""
        with pytest.raises(RuntimeError, match="more than one catalog"):
            self._catalogs(
                monkeypatch,
                {
                    "OPTERYX_WORKSPACE": "main",
                    "OPTERYX_CATALOG_2_WORKSPACE": "main",
                    "OPTERYX_CATALOG_2_URI": "https://elsewhere",
                },
            )

    def test_each_catalog_keeps_its_own_properties(self, monkeypatch):
        catalogs = self._catalogs(
            monkeypatch,
            {
                "OPTERYX_CATALOG_OPT_scope": "first",
                "OPTERYX_CATALOG_2_WORKSPACE": "two",
                "OPTERYX_CATALOG_2_URI": "https://two",
                "OPTERYX_CATALOG_2_PROPERTIES": '{"header.X-Iceberg-Access-Delegation": ""}',
            },
        )
        assert catalogs[0].properties == {"scope": "first"}
        assert catalogs[1].properties == {"header.X-Iceberg-Access-Delegation": ""}
