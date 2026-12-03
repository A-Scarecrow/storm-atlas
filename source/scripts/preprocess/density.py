"""Build the all-years Equal Earth density membership index and its physical land basemap."""

import argparse
from bisect import bisect_right
from collections import Counter
import hashlib
import json
from math import ceil, floor, log, pi, radians, sin, sqrt
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

if __package__:
    from .ibtracs import PROJECT, save_json
else:
    from ibtracs import PROJECT, save_json


ARCHIVE = PROJECT / "public/data/ibtracs"
LAND_SOURCE = PROJECT / "data/raw/natural_earth/ne_110m_land.zip"
OUTPUT = PROJECT / "public/data/analytics"
AUDIT = PROJECT / "data/processed/analytics_density_quality.json"
COLUMNS = 72
ROWS = 24
A = 6_378_137.0
F = 1 / 298.257223563
E = sqrt(F * (2 - F))
LON_STEP = 360 / COLUMNS
MAX_GAP_MS = 12 * 60 * 60 * 1000
IBTRACS_SOURCE = "https://www.ncei.noaa.gov/products/international-best-track-archive"
NATURAL_EARTH_SOURCE = "https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-land/"


def authalic_q(latitude_sine):
    e_sine = E * latitude_sine
    return (1 - E * E) * (
        latitude_sine / (1 - e_sine * e_sine) - log((1 - e_sine) / (1 + e_sine)) / (2 * E)
    )


Q_POLE = authalic_q(1.0)
AUTHALIC_RADIUS = A * sqrt(Q_POLE / 2)
EARTH_AREA_KM2 = 4 * pi * (AUTHALIC_RADIUS / 1000) ** 2
CELL_AREA_KM2 = EARTH_AREA_KM2 / (ROWS * COLUMNS)


def geographic_latitude(authalic_sine):
    if abs(authalic_sine) == 1:
        return 90 * authalic_sine
    low, high = -90, 90
    for _ in range(48):
        center = (low + high) / 2
        if authalic_q(sin(radians(center))) < authalic_sine * Q_POLE:
            low = center
        else:
            high = center
    return (low + high) / 2


LAT_EDGES = tuple(geographic_latitude(-1 + 2 * row / ROWS) for row in range(ROWS + 1))


def cell_for(lon, lat):
    col = floor((lon + 180) / LON_STEP) % COLUMNS
    row = max(0, min(ROWS - 1, bisect_right(LAT_EDGES, lat) - 1))
    return row * COLUMNS + col


def crossed_cells(left, right):
    """Trace the same short-arc lon/lat segment as the replay, through exact cell edges."""
    lon0, lat0 = left
    raw_lon, lat1 = right
    delta_lon = (raw_lon - lon0 + 180) % 360 - 180
    lon1 = lon0 + delta_lon
    delta_lat = lat1 - lat0
    cuts = [0.0, 1.0]

    if delta_lon:
        low, high = sorted((lon0, lon1))
        for col_edge in range(floor((low + 180) / LON_STEP) + 1, ceil((high + 180) / LON_STEP)):
            longitude = -180 + col_edge * LON_STEP
            cuts.append((longitude - lon0) / delta_lon)
    if delta_lat:
        low, high = sorted((lat0, lat1))
        for latitude in LAT_EDGES[bisect_right(LAT_EDGES, low):bisect_right(LAT_EDGES, high)]:
            crossing = (latitude - lat0) / delta_lat
            if 0 < crossing < 1:
                cuts.append(crossing)

    cells = {cell_for(lon0, lat0), cell_for(lon1, lat1)}
    cuts.sort()
    for left_t, right_t in zip(cuts, cuts[1:]):
        if right_t - left_t > 1e-12:
            distance = (left_t + right_t) / 2
            cells.add(cell_for(lon0 + distance * delta_lon, lat0 + distance * delta_lat))
    return cells


def track_membership(points):
    visited = {cell_for(lon, lat) for _, lat, lon, *_ in points}
    for left, right in zip(points, points[1:]):
        if 0 < right[0] - left[0] <= MAX_GAP_MS:
            visited.update(crossed_cells((left[2], left[1]), (right[2], right[1])))
    return sorted(visited)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def digest(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def build_index(archive):
    directory = read_json(archive / "index.json")
    summaries = {item["sid"]: item for item in directory["storms"]}
    if len(summaries) != len(directory["storms"]):
        raise ValueError("Archive index has repeated SID")
    if directory["version"] != "v04r01" or directory["fields"][:3] != ["time", "lat", "lon"]:
        raise ValueError("Unexpected IBTrACS archive format")
    coverage = Counter()
    genesis = Counter()
    by_sid = {}
    source_hashes = {"index.json": digest(archive / "index.json")}
    for year in directory["years"]:
        source_path = archive / f"{year}.json"
        source_hashes[source_path.name] = digest(source_path)
        tracks = read_json(source_path)
        if tracks["year"] != year:
            raise ValueError(f"Archive year mismatch: {year}")
        for track in tracks["tracks"]:
            sid = track["sid"]
            points = track["points"]
            summary = summaries[sid]
            if sid in by_sid or summary["year"] != year or len(points) != summary["pointCount"] or not points:
                raise ValueError(f"Track and summary mismatch for {sid}")
            if any(not -180 <= lon < 180 or not -90 <= lat <= 90 for _, lat, lon, *_ in points):
                raise ValueError(f"Invalid WGS84 coordinate for {sid}")
            if any(a[0] >= b[0] for a, b in zip(points, points[1:])):
                raise ValueError(f"Invalid time order for {sid}")
            origin = cell_for(summary["genesisLon"], summary["genesisLat"])
            visits = track_membership(points)
            if origin not in visits:
                raise ValueError(f"Genesis is outside the track's visited cells: {sid}")
            by_sid[sid] = [origin, visits]
            coverage.update(visits)
            genesis[origin] += 1
    if set(by_sid) != set(summaries):
        raise ValueError("Density asset and archive SID membership differ")
    if sum(genesis.values()) != len(summaries) or sum(coverage.values()) < len(summaries):
        raise ValueError("Inconsistent density totals")

    metadata = {
        "schemaVersion": 1,
        "ibtracsVersion": directory["version"],
        "years": directory["years"],
        "grid": {
            "columns": COLUMNS, "rows": ROWS, "cellAreaKm2": CELL_AREA_KM2,
            "authalicRadiusM": AUTHALIC_RADIUS, "earthAreaKm2": EARTH_AREA_KM2,
            "latitudeEdgesDeg": LAT_EDGES,
        },
        "source": IBTRACS_SOURCE,
        "method": {
            "cellIndex": "South-to-north row times 72 plus west-to-east column; columns begin at longitude -180 degrees.",
            "cellArea": "Uniform longitude x uniform sine(authalic latitude) on the WGS84 authalic sphere.",
            "perSid": "[genesis cell ID, sorted unique visited cell IDs].",
            "trajectory": "All archived track points and connected segments across intervals of up to 12 hours. "
                          "Interpolate linearly in latitude and along the shortest longitude difference. "
                          "Split at grid edges and wrap at 180 degrees. Count each SID at most once per cell.",
            "exposure": "Divide counts by cell area in million km² and the number of selected genesis calendar years.",
        },
        "bySid": by_sid,
    }
    quality = {
        "ibtracs_years": directory["years"],
        "sid_count": len(summaries),
        "density_grid_cells": ROWS * COLUMNS,
        "equal_cell_area_km2": CELL_AREA_KM2,
        "authalic_radius_m": AUTHALIC_RADIUS,
        "earth_area_km2": EARTH_AREA_KM2,
        "genesis_occupied_cells": len(genesis),
        "trajectory_occupied_cells": len(coverage),
        "unique_sid_cell_trajectory_pairs": sum(coverage.values()),
        "archive_input_sha256": source_hashes,
    }
    return metadata, quality


def polygon_parts(shape):
    if shape.geom_type == "Polygon" and not shape.is_empty:
        yield shape
    elif shape.geom_type in {"MultiPolygon", "GeometryCollection"}:
        for part in shape.geoms:
            yield from polygon_parts(part)


def build_land(source):
    """Read an explicit vetted local shapefile and keep only source land geometry."""
    import geopandas as gpd
    from shapely import make_valid, orient_polygons
    from shapely.geometry import Polygon, mapping

    members = tuple(f"{source.stem}.{ext}" for ext in ("shp", "shx", "dbf", "prj"))
    with TemporaryDirectory(prefix="storm-atlas-physical-") as temporary:
        directory = Path(temporary)
        with ZipFile(source) as shapefile:
            if shapefile.testzip() is not None:
                raise ValueError("Invalid CRC in Natural Earth land archive")
            for member in members:
                (directory / member).write_bytes(shapefile.read(member))
        frame = gpd.read_file(directory / members[0], engine="pyogrio", columns=[])
    if frame.crs is None or frame.crs.to_epsg() != 4326 or frame.geometry.isna().any():
        raise ValueError("Natural Earth land must contain EPSG:4326 geometries")
    invalid = int((~frame.geometry.is_valid).sum())
    shapes = []
    for shape in frame.geometry:
        for polygon in polygon_parts(shape if shape.is_valid else make_valid(shape)):
            exterior = [(round(x, 5), round(y, 5)) for x, y in polygon.exterior.coords]
            holes = [[(round(x, 5), round(y, 5)) for x, y in ring.coords] for ring in polygon.interiors]
            rounded = Polygon(exterior, holes)
            for part in polygon_parts(rounded if rounded.is_valid else make_valid(rounded)):
                if not part.is_valid:
                    raise ValueError("Invalid Natural Earth output polygon")
                shapes.append(mapping(orient_polygons(part)))
    if not shapes:
        raise ValueError("No physical land polygons generated")
    description = {
        "type": "GeometryCollection",
        "geometries": shapes,
        "source": NATURAL_EARTH_SOURCE,
        "license": "Public domain",
    }
    quality = {
        "source": NATURAL_EARTH_SOURCE,
        "source_sha256": digest(source),
        "crs": "EPSG:4326, written longitude then latitude",
        "input_features": len(frame),
        "input_invalid_geometries": invalid,
        "output_polygons": len(shapes),
        "coordinate_precision": 5,
        "attributes": "All source attributes stripped. Physical land only, no administrative boundaries.",
    }
    # JSON lists replace Shapely tuples so verify-only checks can compare directly.
    return json.loads(json.dumps(description)), quality


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, default=ARCHIVE)
    parser.add_argument("--land", type=Path, default=LAND_SOURCE)
    parser.add_argument("--output", type=Path, default=OUTPUT)
    parser.add_argument("--audit", type=Path, default=AUDIT)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    catalog, quality = build_index(args.archive)
    # Persist lists so read-back validation uses the same representation.
    catalog["grid"]["latitudeEdgesDeg"] = list(LAT_EDGES)
    land, quality["physical_land"] = build_land(args.land)
    for path, value in ((args.output / "density-index.json", catalog),
                        (args.output / "natural-earth-land.json", land), (args.audit, quality)):
        if args.verify_only:
            if read_json(path) != value:
                raise ValueError(f"Saved density artifact does not match regeneration: {path}")
        else:
            save_json(path, value)
            if read_json(path) != value:
                raise ValueError(f"Density artifact does not match after writing: {path}")
    print(f"Equal Earth density: {quality['sid_count']} SID, "
          f"{quality['unique_sid_cell_trajectory_pairs']} unique SID-cell pairs, "
          f"{CELL_AREA_KM2:.2f} km² per cell; {quality['physical_land']['output_polygons']} physical land polygons.")


if __name__ == "__main__":
    main()
