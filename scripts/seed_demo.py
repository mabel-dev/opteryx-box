"""Write a small demo Iceberg catalog, for an image that has something to query.

The box is READ-ONLY: it cannot create this itself, and would be an empty SQL prompt
without it. Run at image build time so a `docker run` with no arguments and no
volume still shows a working Studio.

Not a fixture for the tests -- those build their own -- and not required in a real
deployment, where OPTERYX_CATALOG_URI points at the user's own catalog.
"""

from __future__ import annotations

import argparse
import datetime
import random
from pathlib import Path

import pyarrow as pa
from pyiceberg.catalog.sql import SqlCatalog


def seed(data_dir: Path, workspace: str) -> None:
    warehouse = data_dir / "warehouse"
    warehouse.mkdir(parents=True, exist_ok=True)

    # The catalog NAME must equal the workspace prefix: IcebergMetastore calls
    # load_catalog(workspace, ...) and SqlCatalog stores that name in its own
    # metadata table, so a mismatch makes every table invisible.
    catalog = SqlCatalog(
        workspace,
        **{
            "uri": f"sqlite:///{data_dir / 'catalog.db'}",
            "warehouse": f"file://{warehouse}",
        },
    )
    catalog.create_namespace("demo")

    random.seed(20260821)  # a reproducible image
    countries = ["GB", "US", "DE", "FR", "JP", "BR", "IN", "AU"]
    channels = ["web", "mobile", "partner", "retail"]
    start = datetime.datetime(2026, 1, 1)

    orders = pa.table(
        {
            "order_id": pa.array(range(1, 5001), pa.int64()),
            "ordered_at": pa.array(
                [start + datetime.timedelta(minutes=7 * i) for i in range(5000)],
                pa.timestamp("us"),
            ),
            "country": pa.array([random.choice(countries) for _ in range(5000)]),
            "channel": pa.array([random.choice(channels) for _ in range(5000)]),
            "units": pa.array([random.randint(1, 12) for _ in range(5000)], pa.int64()),
            # A float column on purpose: predicates over these are exactly what
            # opteryx-core 0.9.76 got silently wrong, so the demo data exercises it.
            "amount": pa.array(
                [round(random.uniform(4.5, 950.0), 2) for _ in range(5000)], pa.float64()
            ),
        }
    )
    catalog.create_table("demo.orders", schema=orders.schema).append(orders)

    planets = pa.table(
        {
            "id": pa.array(range(1, 9), pa.int64()),
            "name": pa.array(
                ["Mercury", "Venus", "Earth", "Mars", "Jupiter", "Saturn", "Uranus", "Neptune"]
            ),
            "diameter_km": pa.array(
                [4879, 12104, 12756, 6792, 142984, 120536, 51118, 49528], pa.int64()
            ),
            "gravity_ms2": pa.array(
                [3.7, 8.9, 9.8, 3.7, 23.1, 9.0, 8.7, 11.0], pa.float64()
            ),
        }
    )
    catalog.create_table("demo.planets", schema=planets.schema).append(planets)

    print(f"seeded {workspace}.demo.orders (5000 rows) and {workspace}.demo.planets (8 rows)")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path("/data"))
    parser.add_argument("--workspace", default="main")
    arguments = parser.parse_args()
    seed(arguments.data_dir, arguments.workspace)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
