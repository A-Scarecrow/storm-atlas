"""Audit Storm Atlas raw inputs and public outputs, and refresh reproducible provenance."""

import argparse
from collections import Counter, defaultdict
from datetime import datetime
from math import isclose, isfinite
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
from download.public_data import manifest_files, matches, read_json, sha256, write_json


MANIFEST = ROOT / "data/data_manifest.json"
ERA_DIR = ROOT / "public/data/era5"
IB_DIR = ROOT / "public/data/ibtracs"
QUALITY_DIR = ROOT / "data/processed"
OPTIONAL_DIR = ROOT / "public/data/optional"
ACE_PATH = IB_DIR / "ace.json"
ACE_AUDIT = QUALITY_DIR / "ace_quality.json"
OPTIONAL_AUDIT = QUALITY_DIR / "optional_quality.json"
TERRAIN_AUDIT = QUALITY_DIR / "terrain_quality.json"
COAST_AUDIT = QUALITY_DIR / "coastal_imagery_quality.json"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_raw(manifest):
    files = list(manifest_files(manifest))
    require(len({record["path"] for _, record in files}) == len(files), "Duplicate paths in source manifest.")
    for _, record in files:
        pathname = ROOT / "data" / record["path"]
        require(pathname.is_file(), f"Raw input is missing: {record['path']}. See the README recovery commands.")
        require(matches(pathname, record), f"Raw checksum or byte size changed: {record['path']}. File preserved.")
    return len(files)


def inspection(path):
    require(path.is_file(), f"Public asset is missing: {path.relative_to(ROOT)}")
    return {"path": path.relative_to(ROOT).as_posix(), "bytes": path.stat().st_size, "sha256": sha256(path)}


def checked_record(record, directory):
    root_path = ROOT / record["path"]
    require(root_path.resolve().is_relative_to(directory.resolve()), f"Invalid asset path: {record['path']}.")
    actual = inspection(root_path)
    require(actual == record, f"Asset does not match its checksum record: {root_path.relative_to(ROOT)}.")
    return actual


def verify_optional_inputs(manifest):
    if not OPTIONAL_AUDIT.is_file():
        return {}
    report = read_json(OPTIONAL_AUDIT)
    datasets = report["datasets"]
    require(set(datasets).issubset({"coolr", "dem", "worldcover", "imerg"}), "Unexpected optional source.")
    recorded = next((dataset.get("optional_assets", {}) for dataset in manifest["datasets"]
                     if dataset["section"] == "4.5"), {})
    for key, dataset in datasets.items():
        if dataset["status"] != "available":
            continue
        if "asset" in recorded.get(key, {}):
            require(dataset["asset"] == recorded[key]["asset"],
                    f"Optional source {key} differs from the recorded input.")
        checked_record(dataset["asset"], ROOT / "data/raw/optional")
    return datasets


def audit_era(quality):
    path = ERA_DIR / "index.json"
    inventory = read_json(path)
    require(set(inventory["datasets"]) == {"global", "regional", "850", "500", "200"}, "Unexpected ERA5 datasets.")
    assets = [inspection(path)]
    files = set()
    for key, table in inventory["datasets"].items():
        report = quality["datasets"][key]
        grid = table["grid"]
        require(grid == report["browser_grid"] and grid["dx"] > 0 and grid["dy"] < 0,
                f"Unexpected browser grid for {key}.")
        require(len(table["times"]) == report["frames"] and table["fields"] == list(report["fields"]),
                f"ERA5 {key} dimensions disagree with preprocessing audit.")
        dates = [datetime.fromisoformat(moment) for moment in table["times"]]
        require(all(moment.endswith("Z") for moment in table["times"]) and
                all((later - earlier).total_seconds() == report["step_hours"] * 3600
                    for earlier, later in zip(dates, dates[1:])),
                f"ERA5 {key} UTC times are not correctly spaced.")
        cells_per_field = len(dates) * grid["nx"] * grid["ny"]
        for field, values in report["fields"].items():
            require(table["units"][field] == values["units"] and values["finite"] + values["missing"] == cells_per_field,
                    f"ERA5 {key} {field} units or mask count disagree with its report.")
        bytes_per_frame = grid["nx"] * grid["ny"] * len(table["fields"]) * 4
        require(bytes_per_frame == report["bytes_per_frame"] and report["max_sample_abs_difference"] == 0,
                f"ERA5 {key} binary layout or sample comparison failed.")
        for index in range(len(dates)):
            frame = ERA_DIR / table["filePattern"].replace("{index}", str(index))
            asset = inspection(frame)
            require(asset["bytes"] == bytes_per_frame and frame not in files, f"Bad or duplicate ERA5 frame {frame.name}.")
            files.add(frame)
            assets.append(asset)
    require(files == set(ERA_DIR.glob("*/*.f32")), "There are ERA5 frames outside the published timeline.")
    return assets, len(files)


def audit_ibtracs(manifest, quality):
    index_path = IB_DIR / "index.json"
    index = read_json(index_path)
    storms = index["storms"]
    ids = {storm["sid"] for storm in storms}
    require(len(ids) == len(storms) == quality["retained_sids"], "IBTrACS unique SID count changed.")
    require(sum(storm["pointCount"] for storm in storms) == quality["retained_points"], "IBTrACS point count changed.")
    require(index["years"] == list(range(1980, 2026)), "IBTrACS years must be 1980–2025.")
    require(index["doksuriSid"] == quality["doksuri"]["sid"], "IBTrACS Doksuri SID is inconsistent.")
    raw = next(record for dataset, record in manifest_files(manifest) if dataset.get("section") == "4.1" and record["path"].endswith(".csv"))
    require(quality["source_sha256"] == raw["sha256"] and quality["samples_verified"] > 0,
            "IBTrACS quality report comes from a different source or lacks a source sample check.")
    assets = [inspection(index_path)]
    indexed = {storm["sid"]: storm for storm in storms}
    seen = set()
    for year in index["years"]:
        path = IB_DIR / f"{year}.json"
        table = read_json(path)
        require(table["year"] == year, f"Incorrect year in IBTrACS {path.name}.")
        for track in table["tracks"]:
            sid = track["sid"]
            require(sid in ids and sid not in seen and indexed[sid]["year"] == year, f"Incorrect track SID or year for {sid}.")
            pts = track["points"]
            times = [point[0] for point in pts]
            require(len(pts) == indexed[sid]["pointCount"] and all(first < later for first, later in zip(times, times[1:])),
                    f"Invalid field time dimension for {sid}.")
            require(all(len(point) == len(index["fields"]) and -90 <= point[1] <= 90 and -180 <= point[2] < 180 for point in pts),
                    f"Invalid normalized coordinates in IBTrACS track {sid}.")
            seen.add(sid)
        assets.append(inspection(path))
    require(seen == ids, "IBTrACS tracks do not account for all indexed storms.")
    require(set(IB_DIR.glob("*.json")) == {IB_DIR / f"{year}.json" for year in index["years"]} | {index_path, ACE_PATH},
            "Unexpected IBTrACS year assets.")
    return assets


ACE_SLOT_FIELDS = (
    "evaluatedSlots", "scoringSlots", "missingWindSlots", "unverifiedWindSlots",
    "uncertainPhaseSlots", "missingSynopticSlots",
)


def audit_ace(manifest):
    index = read_json(IB_DIR / "index.json")
    catalog = read_json(ACE_PATH)
    report = read_json(ACE_AUDIT)
    source = next(record for dataset, record in manifest_files(manifest) if dataset["section"] == "4.1")
    years = index["years"]
    storms = {row["sid"]: row for row in index["storms"]}
    require(catalog["schemaVersion"] == 1 and report["status"] == "passed"
            and catalog["sourceSha256"] == report["source_sha256"] == source["sha256"]
            and catalog["sourceVersion"] == report["source_version"] == index["version"],
            "ACE data and audit must reference the verified IBTrACS source.")
    require(catalog["method"] == report["method"] and catalog["unit"] == report["unit"] == "10^4 kt^2",
            "ACE metadata and audit disagree.")
    require(catalog["years"] == years and set(catalog["byYear"]) == set(map(str, years))
            and catalog["byYear"] == report["by_observation_utc_year"],
            "ACE catalog year keys or audited year totals disagree with IBTrACS.")
    require(set(catalog["bySid"]) == set(storms) and report["sids"] == len(storms)
            and report["source_observation_matches"] > 0,
            "ACE SID keys disagree with the archive or there is no exact raw observation check.")
    require(report["doksuri"]["sid"] == index["doksuriSid"]
            and report["doksuri"]["years"] == catalog["bySid"][index["doksuriSid"]],
            "ACE Doksuri audit disagrees with the archive.")

    annual_counts = defaultdict(Counter)
    annual_sums = defaultdict(float)
    for sid, rows in catalog["bySid"].items():
        row_years = [row["year"] for row in rows]
        require(row_years and row_years == sorted(set(row_years)) and set(row_years).issubset(years),
                f"Invalid or duplicated ACE observation years for {sid}.")
        for row in rows:
            value = row["ace"]
            require(all(type(row[field]) is int and row[field] >= 0 for field in ACE_SLOT_FIELDS)
                    and row["scoringSlots"] <= row["evaluatedSlots"], f"Invalid ACE coverage counts: {sid}.")
            require((value is None and row["evaluatedSlots"] == 0)
                    or (type(value) in (int, float) and isfinite(value) and value >= 0
                        and row["evaluatedSlots"] > 0 and bool(value) == bool(row["scoringSlots"])),
                    f"Invalid ACE coverage or value: {sid}.")
            counts = annual_counts[row["year"]]
            counts.update({field: row[field] for field in ACE_SLOT_FIELDS})
            category = ("unavailable" if not row["evaluatedSlots"]
                        else "partial" if any(row[field] for field in ACE_SLOT_FIELDS[2:])
                        else "complete")
            counts[category + "SidCount"] += 1
            counts["sidCount"] += 1
            counts["provisionalSidCount"] += storms[sid]["provisional"]
            if value is not None:
                annual_sums[row["year"]] += value

    for year in years:
        counts = annual_counts[year]
        row = catalog["byYear"][str(year)]
        require(row["year"] == year and all(row[field] == counts[field] for field in (
                *ACE_SLOT_FIELDS, "sidCount", "provisionalSidCount",
                "completeSidCount", "partialSidCount", "unavailableSidCount")),
                f"ACE by-year coverage cannot be reproduced for {year}.")
        require((row["ace"] is None and counts["evaluatedSlots"] == 0)
                or (row["ace"] is not None and counts["evaluatedSlots"] > 0
                    and isclose(row["ace"], annual_sums[year], abs_tol=1e-7, rel_tol=0)),
                f"ACE by-year total cannot be reproduced for {year}.")
    require(all(report["total"][field] == sum(counter[field] for counter in annual_counts.values())
                for field in ACE_SLOT_FIELDS)
            and isclose(report["total"]["ace"], sum(annual_sums.values()), abs_tol=1e-7, rel_tol=0)
            and sum(report["sids_by_coverage"].values()) == len(storms),
            "ACE global coverage totals disagree with the verified yearly data.")
    return inspection(ACE_PATH), inspection(ACE_AUDIT), report


def coolr_payload(dataset):
    source = read_json(ROOT / dataset["asset"]["path"])
    points = [{"lon": item["geometry"]["coordinates"][0], "lat": item["geometry"]["coordinates"][1]}
              for item in source["features"]]
    west, south, east, north = dataset["query_envelope_wsen"]
    require(source["type"] == "FeatureCollection" and len(points) == dataset["features"]
            and all(west <= point["lon"] <= east and south <= point["lat"] <= north for point in points),
            "COOLR source point count or extent disagree with the report.")
    return {"source": "NASA COOLR · 人工解译滑坡清单",
            "sourceUrl": dataset["source_url"].split("/query?", 1)[0],
            "eventDate": dataset["inventory_date"], "points": points}


def audit_coolr(dataset):
    asset = checked_record(dataset["frontend_asset"], OPTIONAL_DIR)
    require(read_json(ROOT / asset["path"]) == coolr_payload(dataset),
            "COOLR frontend observations disagree with the original inventory.")
    return asset


def audit_coastal_imagery(datasets):
    if not COAST_AUDIT.is_file():
        return [], None
    from PIL import Image

    report = read_json(COAST_AUDIT)
    assets = [checked_record(report["index"], OPTIONAL_DIR / "coast")]
    catalog = read_json(ROOT / assets[0]["path"])
    require(report["status"] == "passed" and catalog["schemaVersion"] == 1 and catalog["crs"] == "EPSG:4326",
            "Unexpected coastal imagery dataset or CRS.")
    for key in ("worldcover", "imerg"):
        entry = report[key]
        require(entry == catalog[key] and entry["input"] == datasets.get(key, {}).get("asset"),
                f"Coastal {key} differs from its verified source or browser index.")
        record = checked_record(entry["output"], OPTIONAL_DIR / "coast")
        path = ROOT / record["path"]
        require(path.name == entry["image"], f"Incorrect image address for {key}.")
        with Image.open(path) as image:
            require(list(image.size) == entry["size"] and image.format == "PNG" and image.mode == "RGBA",
                    f"Unexpected coastal image size or format: {path.name}.")
            cells = image.width * image.height
            valid = cells - image.getchannel("A").histogram()[0]
            if key == "worldcover":
                require(valid == sum(item["displayPixels"] for item in entry["classes"]),
                        "WorldCover category and alpha counts disagree.")
            else:
                require(valid == entry["finiteCells"] and cells - valid == entry["missingCells"],
                        "IMERG valid and transparent-cell counts disagree.")
        assets.append(record)
    return assets, report


def audit_terrain(datasets):
    if not TERRAIN_AUDIT.is_file():
        return [], None
    import numpy as np
    from PIL import Image

    report = read_json(TERRAIN_AUDIT)
    require(report["status"] == "passed" and report["sourceAsset"] == datasets.get("dem", {}).get("asset"),
            "Terrain report differs from the verified Copernicus source.")
    checked_record(report["geoidAsset"], ROOT / "data/intermediate/terrain")
    assets = [checked_record(record, OPTIONAL_DIR / "terrain") for record in report["frontendAssets"]]
    require(len(assets) == 3 and {Path(record["path"]).name for record in assets} == {
        "terrain.json", "height.f32", "hillshade.png",
    }, "Terrain must publish one index, one heightmap and one hillshade.")
    folder = OPTIONAL_DIR / "terrain"
    index = read_json(folder / "terrain.json")
    require(index == report["terrain"] and index["schema"] == "storm-atlas-terrain-1"
            and index["encoding"] == "float32-le-row-major-north-first"
            and index["geoid"]["sha256"] == report["geoidAsset"]["sha256"],
            "Terrain reference system, geoid or browser index disagree with its quality report.")
    heights = np.fromfile(folder / "height.f32", dtype="<f4")
    size = (index["columns"], index["rows"])
    require(heights.size == size[0] * size[1] == report["outputCells"] == report["finiteOutputCells"]
            and np.isfinite(heights).all()
            and isclose(float(heights.min()), index["minHeightMeters"], rel_tol=0, abs_tol=0.001)
            and isclose(float(heights.max()), index["maxHeightMeters"], rel_tol=0, abs_tol=0.001),
            "Terrain elevations disagree with its audited values or dimensions.")
    with Image.open(folder / "hillshade.png") as image:
        require(image.size == size and image.mode == "RGBA" and image.format == "PNG", "Invalid terrain hillshade.")
        image.load()
    return assets, report


def audit_basemap(quality):
    from PIL import Image

    require(quality["crs"] == "EPSG:4326" and quality["bounds"] == [-180, -90, 180, 90],
            "Basemap must be a global EPSG:4326 image.")
    require({Path(record["path"]).name for record in quality["files"]} == {"earth-natural.webp", "earth-dark.webp"},
            "Expected both WebP basemaps.")
    assets = []
    for texture in quality["files"]:
        path = ROOT / texture["path"]
        asset = inspection(path)
        require(asset == texture, f"{path.name} differs from the basemap preprocessing report.")
        with Image.open(path) as image:
            require(list(image.size) == quality["display_dimensions"] and image.format == "WEBP" and image.mode == "RGB",
                    f"Unexpected image size or format: {path.name}.")
            image.load()
        assets.append(asset)
    return assets


def refresh_manifest(manifest, reports, assets, ace, optional):
    ibtracs, era, basemap = reports
    for dataset in manifest["datasets"]:
        section = dataset["section"]
        if section == "4.1":
            dataset["frontend"] = {
                "index": "public/data/ibtracs/index.json", "partition": "UTC genesis year",
                "bounds_degrees": {"west": -180, "south": -90, "east": 180, "north": 90},
                "coverage_years": [1980, 2025], "spatial_sampling": "原始最佳路径观测点",
                "storm_count": ibtracs["retained_sids"], "track_point_count": ibtracs["retained_points"],
                "genesis_definition": ibtracs["genesis_definition"],
                "intensity_definition": ibtracs["intensity_definition"],
                "missing_usa_wind_points": ibtracs["missing_usa_wind_points"],
                "missing_usa_pressure_points": ibtracs["missing_usa_pressure_points"],
                "ace": ace,
            }
        if section in {"4.2", "4.3"}:
            names = ["850", "500", "200"] if section == "4.3" else ["global" if "全球" in dataset["name"] else "regional"]
            dataset["frontend"] = {
                "index": "public/data/era5/index.json",
                "format": "LE float32, field-major, north-to-south, NaN for missing",
                "datasets": {name: era["datasets"][name] for name in names},
            }
            if names == ["global"]:
                dataset["frontend"]["processing"] = era["global_downsampling"]
            elif names == ["regional"]:
                dataset["frontend"]["processing"] = era["precipitation"]
            else:
                dataset["frontend"]["processing"] = era["pressure"]
        if section == "4.4":
            dataset["frontend"] = {
                "size": basemap["display_dimensions"], "crs": basemap["crs"], "bounds": basemap["bounds"],
                "processing": "对原始全球 GeoTIFF 平均重采样，自然晕渲保留原色，深色底图应用分类调色和亮度压缩。",
                "webp_assets": basemap["files"],
            }
        if section == "4.5":
            dataset["frontend_validation"] = optional
    manifest["frontend_asset_path_base"] = "项目根目录"
    manifest["frontend_assets"] = sorted(assets, key=lambda asset: asset["path"])
    manifest["quality_reports"] = [
        "data/processed/ibtracs_quality.json", "data/processed/era5_quality.json",
        "data/processed/basemap_quality.json", "data/processed/project_quality.json",
        ace["quality_report"]["path"], *optional["quality_reports"],
    ]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--update-manifest", action="store_true", help="refresh inventory and project quality summary after rebuilding")
    parser.add_argument("--deep", action="store_true", help="repeat source verification for ERA5, IBTrACS and ACE")
    args = parser.parse_args()
    manifest = read_json(MANIFEST)
    core_raw_count = verify_raw(manifest)
    optional_sources = verify_optional_inputs(manifest)
    optional_raw = {key: dataset["asset"] for key, dataset in optional_sources.items() if dataset["status"] == "available"}
    ibtracs = read_json(QUALITY_DIR / "ibtracs_quality.json")
    era = read_json(QUALITY_DIR / "era5_quality.json")
    basemap = read_json(QUALITY_DIR / "basemap_quality.json")
    era_assets, frames = audit_era(era)
    ibtracs_assets = audit_ibtracs(manifest, ibtracs)
    ace_asset, ace_report_asset, ace_report = audit_ace(manifest)
    ace = {
        "asset": ace_asset, "quality_report": ace_report_asset, "unit": ace_report["unit"],
        "source_sha256": ace_report["source_sha256"], "method": ace_report["method"],
        "sids_by_coverage": ace_report["sids_by_coverage"], "total": ace_report["total"],
    }
    density_report = QUALITY_DIR / "analytics_density_quality.json"
    density_data = read_json(density_report)
    require(density_data["sid_count"] == ibtracs["retained_sids"], "Density SID inventory differs from IBTrACS.")
    require(density_data["density_grid_cells"] == 1728 and density_data["equal_cell_area_km2"] > 0,
            "Density grid metadata is invalid.")
    density_assets = [inspection(ROOT / "public/data/analytics" / name) for name in
                      ("density-index.json", "natural-earth-land.json")]
    core_assets = era_assets + ibtracs_assets + audit_basemap(basemap) + [ace_asset] + density_assets
    terrain_assets, terrain = audit_terrain(optional_sources)
    coast_assets, coast = audit_coastal_imagery(optional_sources)
    coolr = optional_sources.get("coolr", {})
    coolr_assets = [audit_coolr(coolr)] if coolr.get("status") == "available" else []
    optional_assets = coolr_assets + terrain_assets + coast_assets
    optional = {
        "raw_inputs_verified": optional_raw,
        "quality_reports": [path.relative_to(ROOT).as_posix()
                            for path in (OPTIONAL_AUDIT, TERRAIN_AUDIT, COAST_AUDIT) if path.is_file()],
        "frontend": {"coolr": coolr_assets},
    }
    if terrain:
        optional["frontend"]["terrain"] = {
            "assets": terrain_assets, "geoid_input": terrain["geoidAsset"],
            "reference_operation": terrain["referenceOperation"], "coverage": terrain["coveragePolicy"],
        }
    if coast:
        optional["frontend"]["coastal_imagery"] = {
            "assets": coast_assets, "worldcover_processing": coast["worldcover"]["processing"],
            "imerg_processing": coast["imerg"]["processing"],
        }
    compiled = core_assets + optional_assets
    require(len(compiled) == len({record["path"] for record in compiled}), "Duplicate browser inventory paths.")

    if args.deep:
        subprocess.run([sys.executable, str(ROOT / "scripts/preprocess/era5.py"), "--validate-only"], cwd=ROOT, check=True)
        from preprocess.ibtracs import validate_output

        validate_output(ROOT / "data/raw/ibtracs/ibtracs.since1980.list.v04r01.csv", IB_DIR, ibtracs)
        subprocess.run([sys.executable, str(ROOT / "scripts/preprocess/ace.py"), "--verify-only"], cwd=ROOT, check=True)
    if args.update_manifest:
        refresh_manifest(manifest, (ibtracs, era, basemap), compiled, ace, optional)
        manifest["course_density"] = {"projection": "Equal Earth", "cell_area_km2": density_data["equal_cell_area_km2"],
                                      "assets": density_assets, "quality_report": inspection(density_report)}
        manifest["prepared_data_root"] = "data/processed/frontend"
        manifest["quality_reports"].append(density_report.relative_to(ROOT).as_posix())
        write_json(MANIFEST, manifest)
        write_json(QUALITY_DIR / "project_quality.json", {
            "status": "passed", "raw_files_sha256_verified": core_raw_count + len(optional_raw),
            "core_raw_files_sha256_verified": core_raw_count, "optional_raw_files_sha256_verified": len(optional_raw),
            "supporting_reference_files_sha256_verified": int(terrain is not None),
            "public_assets": len(compiled), "core_public_assets": len(core_assets), "optional_public_assets": len(optional_assets),
            "public_bytes": sum(asset["bytes"] for asset in compiled),
            "era5_frames": frames, "era5_samples_checked": sum(dataset["sampled_float_values"] for dataset in era["datasets"].values()),
            "storm_count": ibtracs["retained_sids"], "storm_track_points": ibtracs["retained_points"],
            "ibtracs_samples_checked": ibtracs["samples_verified"],
            "ace_years": len(ace_report["by_observation_utc_year"]), "ace_scoring_slots": ace_report["total"]["scoringSlots"],
            "ace_synoptic_observations_matched": ace_report["source_observation_matches"],
            "coastal_terrain_cells": terrain["finiteOutputCells"] if terrain else 0,
            "coolr_points": coolr.get("features", 0) if coolr_assets else 0,
            "imerg_finite_cells": coast["imerg"]["finiteCells"] if coast else 0,
            "worldcover_display_cells": coast["worldcover"]["size"][0] * coast["worldcover"]["size"][1] if coast else 0,
            "natural_earth_vector_invalid_geometry_counts": {key: item["invalid"] for key, item in basemap["vectors"].items()},
            "basemap_textures": len(basemap["files"]),
        })
    else:
        expected = manifest["frontend_assets"]
        if not optional["quality_reports"]:
            expected = [record for record in expected if not record["path"].startswith("public/data/optional/")]
        require(sorted(compiled, key=lambda asset: asset["path"]) == expected,
                "Published assets differ from the manifest. Run scripts/prepare.py to rebuild and validate.")
        recorded_ace = next(dataset.get("frontend", {}).get("ace") for dataset in manifest["datasets"] if dataset["section"] == "4.1")
        require(recorded_ace == ace, "The saved ACE quality audit differs from the manifest.")
        if optional["quality_reports"]:
            recorded_optional = next(dataset.get("frontend_validation")
                                     for dataset in manifest["datasets"] if dataset["section"] == "4.5")
            require(recorded_optional == optional, "The saved optional inventory differs from the manifest.")
    print(f"Verified {core_raw_count} core and {len(optional_raw)} optional raw inputs, "
          f"{len(compiled)} public assets, {frames} ERA5 frames and {ibtracs['retained_sids']:,} IBTrACS/ACE SIDs.")


if __name__ == "__main__":
    main()
