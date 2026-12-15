"""The OData discovery surface, against the same real Iceberg catalog the rest use.

Only what Studio's catalog panel calls: the service document and `$metadata`. There
is no entity-set read to test — see `app/odata_svc/routes.py` for why it was removed
rather than left switched off.
"""


class TestServiceDocument:
    def test_it_lists_the_datasets_in_the_shape_studio_parses(self, client):
        body = client.get("/odata/api/v4/").json()
        assert "value" in body
        names = [item["name"] for item in body["value"]]
        assert "main.ns.people" in names, names

        entry = next(item for item in body["value"] if item["name"] == "main.ns.people")
        # Studio splits `name` on "." into workspace/schema/table and needs at
        # least three parts, and reads `source` to pick the row's icon.
        assert entry["name"].count(".") >= 2
        assert entry["source"] == "Table"
        assert entry["role"] == "owner"

    def test_it_needs_a_token(self, anonymous_client):
        assert anonymous_client.get("/odata/api/v4/").status_code == 401


class TestMetadata:
    def test_it_describes_the_columns_and_their_edm_types(self, client):
        response = client.get("/odata/api/v4/main/ns/people/$metadata")
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("application/xml")

        document = response.text
        assert 'Name="id"' in document
        assert 'Name="name"' in document
        assert 'Name="score"' in document
        # BIGINT/VARCHAR/DOUBLE, mapped by the module copied from odata.opteryx.
        assert "Edm.Int64" in document
        assert "Edm.String" in document
        assert "Edm.Double" in document
        assert "<edmx:Edmx" in document and "EntityContainer" in document

    def test_it_carries_the_snapshot_figures_the_details_pane_shows(self, client):
        """Rows, size and last updated, from the Iceberg snapshot summary, under
        the Custom.* terms Studio's details pane reads."""
        import re

        document = client.get("/odata/api/v4/main/ns/people/$metadata").text
        entity_set = document[document.index("<EntitySet"):document.index("</EntitySet>")]
        assert 'Term="Custom.Snapshot.TotalRecords" Int="5"' in entity_set
        size = re.search(r'Term="Custom.Snapshot.TotalDataSize" Int="(\d+)"', entity_set)
        assert size and int(size.group(1)) > 0
        updated = re.search(r'Term="Custom.LastModified" String="([^"]+)"', entity_set)
        assert updated and updated.group(1).startswith("20")
        assert 'Term="Custom.Snapshot.Id"' in entity_set

    def test_an_unchanged_schema_costs_a_304(self, client):
        first = client.get("/odata/api/v4/main/ns/people/$metadata")
        etag = first.headers["etag"]
        again = client.get(
            "/odata/api/v4/main/ns/people/$metadata", headers={"If-None-Match": etag}
        )
        assert again.status_code == 304

    def test_an_unknown_dataset_is_404(self, client):
        assert client.get("/odata/api/v4/main/ns/nope/$metadata").status_code == 404

    def test_an_unknown_workspace_says_which_one_this_box_serves(self, client):
        response = client.get("/odata/api/v4/elsewhere/ns/people/$metadata")
        assert response.status_code == 404
        assert "main" in response.json()["detail"]

    def test_it_needs_a_token(self, anonymous_client):
        assert anonymous_client.get("/odata/api/v4/main/ns/people/$metadata").status_code == 401


class TestNoDatasetReads:
    def test_the_entity_set_is_not_served(self, client):
        """Removed deliberately: nothing uses it, and it parsed attacker-controlled
        $filter text into SQL to serve a client that does not exist."""
        assert client.get("/odata/api/v4/main/ns/people").status_code == 404
