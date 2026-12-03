"""Check archived Doksuri ERA5 inputs and optionally restore missing files from CDS."""

import argparse
from contextlib import ExitStack
from pathlib import Path
import shutil
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile, is_zipfile

from public_data import ROOT, install_missing, manifest_files, matches, read_json, record_restoration, write_json


SINGLE_DATASET = "reanalysis-era5-single-levels"
PRESSURE_DATASET = "reanalysis-era5-pressure-levels"
INSTANT = "era5_doksuri_single_levels_instant_20230720_20230730.nc"
ACCUMULATION = "era5_doksuri_single_levels_accum_20230720_20230730.nc"
SINGLE_ARCHIVE = "era5_doksuri_single_levels_20230720_20230730.zip"
PRESSURE = "era5_doksuri_pressure_levels_20230724_20230728.nc"
SINGLE_VARIABLES = (
    "10m_u_component_of_wind", "10m_v_component_of_wind", "mean_sea_level_pressure",
    "total_cloud_cover", "total_precipitation", "sea_surface_temperature", "surface_pressure",
)
PRESSURE_VARIABLES = ("u_component_of_wind", "v_component_of_wind", "geopotential")
SINGLE_FIELDS = {
    "u10": ("m s-1", "m s**-1", "m/s"), "v10": ("m s-1", "m s**-1", "m/s"),
    "msl": ("Pa",), "sp": ("Pa",), "sst": ("K",), "tcc": ("(0 - 1)", "1"),
}
REGIONAL_FILES = (SINGLE_ARCHIVE, INSTANT, ACCUMULATION, PRESSURE)


def request_payload(dataset, *, probe=False):
    single = dataset == SINGLE_DATASET
    days = range(20, 31) if single else range(24, 29)
    hours = range(24) if single else range(0, 24, 3)
    payload = {
        "product_type": ["reanalysis"], "variable": list(SINGLE_VARIABLES if single else PRESSURE_VARIABLES),
        "year": ["2023"], "month": ["07"], "day": [f"{day:02d}" for day in (days[:1] if probe else days)],
        "time": [f"{hour:02d}:00" for hour in (hours[:1] if probe else hours)],
        "area": [45, 100, 5, 145], "data_format": "netcdf",
        "download_format": "zip" if single else "unarchived",
    }
    if not single:
        payload["pressure_level"] = ["850", "500", "200"]
    return payload


def request_missing(dataset, target, *, probe=False):
    if target.is_file():
        return target
    # Only this explicit path instantiates the client. API configuration is never printed.
    import cdsapi

    part = target.with_suffix(target.suffix + ".part")
    try:
        client = cdsapi.Client(quiet=True, debug=False, retry_max=4, timeout=60)
        client.retrieve(dataset, request_payload(dataset, probe=probe), str(part))
    except Exception:
        raise RuntimeError(
            "CDS 请求失败。请确认已登录 CDS、接受数据集条款并配置个人 API 令牌。"
        ) from None
    part.replace(target)
    return target


def stage_members(archive_path, staging):
    """Use member basenames only and never unpack executable or unrelated files."""
    with ZipFile(archive_path) as archive:
        if bad := archive.testzip():
            raise ValueError(f"Invalid ERA5 ZIP member: {bad}")
        candidates = [
            member for member in archive.infolist()
            if not member.is_dir() and member.filename.lower().endswith(".nc")
        ]
        if not candidates:
            raise ValueError("ERA5 archive does not contain NetCDF files.")
        paths = []
        for i, member in enumerate(candidates):
            path = staging / f"member-{i}.nc"
            with archive.open(member) as source, path.open("wb") as target:
                shutil.copyfileobj(source, target)
            paths.append((member.filename, path))
        return paths


def find_pinned_members(archive_path, staging, records):
    members = stage_members(archive_path, staging)
    matched = {}
    for name in (INSTANT, ACCUMULATION):
        match = next((path for _, path in members if matches(path, records[name][1])), None)
        if match:
            matched[name] = match
    return matched


def validate_response(dataset, downloaded, staging, *, probe=False):
    sys.path.insert(0, str(ROOT / "scripts"))
    from preprocess.era5 import (
        Grid, LAT, LEVEL, LON, PRESSURE_LEVELS, TIME, WIND_UNITS,
        check_fields, hours, open_era5, timestamps,
    )
    import numpy as np

    standard_dims = (TIME, LAT, LON)
    if dataset == SINGLE_DATASET:
        if not is_zipfile(downloaded):
            raise ValueError("CDS single-level response is not a NetCDF ZIP.")
        members = [path for _, path in stage_members(downloaded, staging)]
        expected = hours("2023-07-20", "2023-07-31")
        if probe:
            expected = expected[:1]
        with ExitStack() as open_files:
            sources = [(path, open_files.enter_context(open_era5(path))) for path in members]
            resolved = {}
            for filename, fields in ((INSTANT, SINGLE_FIELDS), (ACCUMULATION, {"tp": ("m",)})):
                matches_fields = [(path, table) for path, table in sources if set(fields).issubset(table.data_vars)]
                if len(matches_fields) != 1:
                    raise ValueError(f"Cannot identify one CDS NetCDF member for {filename}.")
                path, table = matches_fields[0]
                check_fields(table, fields, standard_dims)
                if "tp" in fields and table["tp"].attrs.get("GRIB_stepType") != "accum":
                    raise ValueError("CDS precipitation response is missing its accumulation marker.")
                if not np.array_equal(timestamps(table), expected):
                    raise ValueError("Unexpected CDS single-level UTC coordinates.")
                Grid.from_dataset(table)
                resolved[filename] = path
        return resolved
    if is_zipfile(downloaded):
        members = stage_members(downloaded, staging)
        if len(members) != 1:
            raise ValueError("Expected exactly one pressure-level NetCDF.")
        pressure_source = members[0][1]
    else:
        pressure_source = downloaded
    expected = hours("2023-07-24", "2023-07-29", 3)
    if probe:
        expected = expected[:1]
    with open_era5(pressure_source) as table:
        check_fields(table, {"u": WIND_UNITS, "v": WIND_UNITS, "z": ("m**2 s**-2", "m2 s-2")},
                     (TIME, LEVEL, LAT, LON))
        if not np.array_equal(timestamps(table), expected) or set(table[LEVEL].values) != set(PRESSURE_LEVELS):
            raise ValueError("Unexpected CDS pressure-level UTC coordinates or pressure levels.")
        Grid.from_dataset(table)
    return {PRESSURE: pressure_source}


def publish_sources(sources, raw, records, manifest, manifest_path, staging):
    for name, source in sources.items():
        destination = raw / name
        if destination.exists():
            continue
        copy = staging / f"restore-{name}"
        shutil.copyfile(source, copy)
        install_missing(copy, destination)
        dataset, record = records[name]
        record_restoration(record, destination, restored_via="Copernicus CDS" if not matches(destination, record)
                           else "verified archived bytes")
        if name == PRESSURE and record.get("previous_source_file"):
            dataset.update(time_count=40, time_step_hours=3, time_coverage_utc=["2023-07-24T00:00:00Z", "2023-07-28T21:00:00Z"])
            dataset["fields"] = {"u": "m s-1", "v": "m s-1", "z": "m2 s-2"}
            dataset["quality_notes"] = "恢复版 CDS 文件包含 40 个三小时时次的 3 个原始气压层变量。"
        write_json(manifest_path, manifest)
        print(f"Restored {destination.name}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--retrieve-missing", action="store_true", help="use the CDS API if the verified local archives are missing")
    args = parser.parse_args()
    manifest_path = ROOT / "data/data_manifest.json"
    manifest = read_json(manifest_path)
    raw = ROOT / "data/raw/era5"
    records = {
        Path(record["path"]).name: (dataset, record) for dataset, record in manifest_files(manifest)
        if Path(record["path"]).name in REGIONAL_FILES
    }
    for name, (_, record) in records.items():
        path = raw / name
        if path.exists() and not matches(path, record):
            raise ValueError(f"Existing raw file has different bytes and was preserved: {name}")
    missing = {name for name in REGIONAL_FILES if not (raw / name).exists()}
    if not missing:
        print("Verified cached ERA5 regional single-level archive and three NetCDF files.")
        return
    cache = ROOT / "data/intermediate/cds"
    cache.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=cache) as directory:
        staging = Path(directory)
        if (raw / SINGLE_ARCHIVE).exists():
            pinned = find_pinned_members(raw / SINGLE_ARCHIVE, staging, records)
            if pinned:
                publish_sources(pinned, raw, records, manifest, manifest_path, staging)
        missing = {name for name in REGIONAL_FILES if not (raw / name).exists()}
        if not missing:
            return
        if not args.retrieve_missing:
            raise SystemExit("Missing ERA5 cache entries: " + ", ".join(sorted(missing))
                             + ". Use --retrieve-missing to request them from CDS.")
        for dataset, names, extension in [
            (SINGLE_DATASET, {SINGLE_ARCHIVE, INSTANT, ACCUMULATION}, ".zip"),
            (PRESSURE_DATASET, {PRESSURE}, ".nc"),
        ]:
            if not names.intersection(missing):
                continue
            probe = request_missing(dataset, cache / (dataset + "-one-time" + extension), probe=True)
            try:
                validate_response(dataset, probe, staging, probe=True)
            except Exception:
                probe.unlink(missing_ok=True)
                raise
            downloaded = request_missing(dataset, cache / (dataset + "-july-2023" + extension))
            try:
                sources = validate_response(dataset, downloaded, staging)
            except Exception:
                downloaded.unlink(missing_ok=True)
                raise
            if dataset == SINGLE_DATASET:
                sources[SINGLE_ARCHIVE] = downloaded
            publish_sources(sources, raw, records, manifest, manifest_path, staging)


if __name__ == "__main__":
    main()

