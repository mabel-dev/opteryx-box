"""The EDMX ($metadata) document for one dataset.

Studio's details pane fetches this to learn a dataset's columns and their types,
with a conditional request -- so it is generated deterministically and served with
a strong ETag, and an unchanged schema costs a 304 rather than a re-transfer.
"""

from __future__ import annotations

import hashlib
from xml.sax.saxutils import quoteattr

from app.odata_svc.edm_types import ORIGINAL_TYPE_TERM
from app.odata_svc.edm_types import column_type_to_edm
from app.odata_svc.edm_types import edm_type_facets

_NAMESPACE = "OpteryxService"


def _entity_type_name(schema: str, table: str) -> str:
    # Dots are legal in an opteryx dataset name and illegal in a CSDL identifier.
    return f"{schema}_{table}".replace(".", "_").replace("-", "_")


def _snapshot_annotations(snapshot: dict | None) -> list[str]:
    """The `Custom.*` terms Studio's details pane reads for rows, size and updated.

    Named as odata.opteryx names them, so the pane needs no box-specific code.
    A figure the catalog did not record is left out, not sent as zero: "0 rows"
    is a claim, an absent row is not.
    """
    if not snapshot:
        return []
    lines = []
    if snapshot.get("id"):
        lines.append(f'Term="Custom.Snapshot.Id" String={quoteattr(snapshot["id"])}')
    for term, key in (
        ("Custom.Snapshot.TotalRecords", "total_records"),
        ("Custom.Snapshot.TotalDataSize", "total_data_size"),
    ):
        if snapshot.get(key) is not None:
            lines.append(f'Term="{term}" Int="{int(snapshot[key])}"')
    if snapshot.get("last_modified"):
        lines.append(
            f'Term="Custom.LastModified" String={quoteattr(snapshot["last_modified"])}'
        )
    return [f"          <Annotation {line} />" for line in lines]


def build_edmx(
    workspace: str, schema: str, table: str, relation_schema, snapshot: dict | None = None
) -> bytes:
    """An OData v4 EDMX document describing one dataset.

    No key is declared. OData wants an entity key and an opteryx dataset does not
    have one -- there is no column guaranteed unique, and nominating an arbitrary
    column would be a claim the data does not support. Clients that need a key for
    updates cannot use this anyway: the box is read-only.
    """
    entity_type = _entity_type_name(schema, table)
    entity_set = f"{schema}.{table}"

    lines = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<edmx:Edmx xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx" Version="4.0">',
        "  <edmx:DataServices>",
        f'    <Schema xmlns="http://docs.oasis-open.org/odata/ns/edm" Namespace="{_NAMESPACE}">',
        f'      <EntityType Name="{entity_type}">',
    ]

    for column in relation_schema.columns:
        edm_type = column_type_to_edm(column.type)
        facets = edm_type_facets(column.type)
        attributes = [f"Name={quoteattr(column.name)}", f'Type="{edm_type}"']
        # Nullable defaults to true in CSDL; state it either way so a client does
        # not have to know the default.
        attributes.append(f'Nullable="{"true" if getattr(column, "nullable", True) else "false"}"')
        for facet, value in sorted(facets.items()):
            attributes.append(f'{facet}="{value}"')

        source_type = str(column.type)
        if edm_type == "Edm.PrimitiveType" or source_type.upper() not in edm_type.upper():
            # The engine's own type name, kept where EDM cannot express it -- an
            # unmapped type, or one that was narrowed on the way out.
            lines.append(f'        <Property {" ".join(attributes)}>')
            lines.append(
                f'          <Annotation Term="{ORIGINAL_TYPE_TERM}" String={quoteattr(source_type)} />'
            )
            lines.append("        </Property>")
        else:
            lines.append(f'        <Property {" ".join(attributes)} />')

    lines += [
        "      </EntityType>",
        '      <EntityContainer Name="Container">',
    ]
    annotations = _snapshot_annotations(snapshot)
    opening = (
        f"        <EntitySet Name={quoteattr(entity_set)} "
        f'EntityType="{_NAMESPACE}.{entity_type}"'
    )
    if annotations:
        lines += [opening + ">", *annotations, "        </EntitySet>"]
    else:
        lines.append(opening + " />")
    lines += [
        "      </EntityContainer>",
        "    </Schema>",
        "  </edmx:DataServices>",
        "</edmx:Edmx>",
    ]
    return ("\n".join(lines) + "\n").encode("utf-8")


def etag_for(document: bytes) -> str:
    return '"' + hashlib.sha256(document).hexdigest()[:32] + '"'
