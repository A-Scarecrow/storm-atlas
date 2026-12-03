"""Rebuild and audit the static data consumed by Storm Atlas."""

import argparse
from datetime import datetime, timedelta, timezone
import os
from pathlib import Path
import subprocess
import sys

from download.public_data import manifest_files, matches, read_json, record_restoration, write_json
from validate.project_data import MANIFEST, OPTIONAL_DIR, ROOT, coolr_payload, verify_optional_inputs, verify_raw


def accept_restored_global(manifest):
    import h5netcdf
    from download.era5_global import validate

    name = "raw/era5/era5_global_10m_wind_20230727.nc"
    dataset, file = next((dataset, record) for dataset, record in manifest_files(manifest) if record["path"] == name)
    raw = ROOT / "data" / name
    if not raw.is_file() or matches(raw, file):
        return False
    validate(raw)
    with h5netcdf.File(raw, "r") as netcdf:
        attrs = netcdf.attrs
        dataset["source_stable_coverage_utc"] = [attrs["source_valid_time_start"], attrs["source_valid_time_stop"]]
        dataset["source_last_updated_utc"] = attrs["source_last_updated"]
        record_restoration(file, raw, restored_via=attrs["source_dataset"])
        file["download_date_local"] = attrs["source_download_date"]
    return True


def run_step(relative_path, log, *arguments):
    title = str(Path(relative_path))
    for output in (sys.stdout, log):
        print(f"\n[{title}]", file=output, flush=True)
    environment = {**os.environ, "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1"}
    command = [sys.executable, str(ROOT / relative_path), *arguments]
    with subprocess.Popen(
        command, cwd=ROOT, env=environment, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        encoding="utf-8", errors="replace", bufsize=1,
    ) as process:
        assert process.stdout is not None
        for line in process.stdout:
            print(line, end="", flush=True)
            print(line, end="", file=log, flush=True)
        if process.wait():
            raise subprocess.CalledProcessError(process.returncode, title)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--accept-restored-global", action="store_true",
        help="validate and record a replacement made by scripts/download/era5_global.py",
    )
    args = parser.parse_args()
    manifest = read_json(MANIFEST)
    modified = args.accept_restored_global and accept_restored_global(manifest)
    verify_raw(manifest)
    optional = verify_optional_inputs(manifest)
    has = {name for name, dataset in optional.items() if dataset["status"] == "available"}
    logs = ROOT / "logs"
    logs.mkdir(exist_ok=True)
    local_time = datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")

    with (logs / "data_prepare.log").open("a", encoding="utf-8", newline="\n") as log:
        print(f"\n=== Storm Atlas 数据准备 {local_time} ===", file=log, flush=True)
        try:
            run_step("scripts/preprocess/ibtracs.py", log)
            run_step("scripts/preprocess/ace.py", log)
            run_step("scripts/preprocess/density.py", log)
            run_step("scripts/preprocess/era5.py", log)
            run_step("scripts/preprocess/basemap.py", log)
            if "coolr" in has:
                write_json(OPTIONAL_DIR / "doksuri-landslides.json", coolr_payload(optional["coolr"]))
                print("\n[Offline COOLR inventory copied from the checked raw records]", file=log, flush=True)
            if {"worldcover", "imerg"}.issubset(has):
                run_step("scripts/preprocess/coastal_imagery.py", log)
            if "dem" in has and (ROOT / "data/intermediate/terrain/egm2008_jinjiang.tif").is_file():
                run_step("scripts/preprocess/terrain.py", log)
            if modified:
                write_json(MANIFEST, manifest)
            run_step("scripts/validate/project_data.py", log, "--update-manifest")
        except subprocess.CalledProcessError as error:
            print(f"Failed ({error.returncode}): {error.cmd}", file=log, flush=True)
            raise SystemExit(error.returncode) from None
        print("完成", file=log, flush=True)


if __name__ == "__main__":
    main()

