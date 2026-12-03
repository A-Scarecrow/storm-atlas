"""Verify and restore the public NOAA and Natural Earth source archives."""

import argparse
import csv
from datetime import datetime, timedelta, timezone
from hashlib import file_digest
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from time import sleep
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from zipfile import BadZipFile, ZipFile


ROOT = Path(__file__).resolve().parents[2]
RANGE = re.compile(r"bytes (\d+)-(\d+)/(\d+)")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, contents):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(
        mode="w", encoding="utf-8", newline="\n", dir=path.parent, suffix=".tmp", delete=False,
    ) as temporary:
        staging = Path(temporary.name)
        try:
            json.dump(contents, temporary, indent=2, ensure_ascii=False, allow_nan=False)
            temporary.write("\n")
        except Exception:
            temporary.close()
            staging.unlink(missing_ok=True)
            raise
    try:
        staging.replace(path)
    finally:
        staging.unlink(missing_ok=True)


def manifest_files(manifest):
    for dataset in manifest["datasets"]:
        for record in dataset.get("files", []):
            yield dataset, record
        for layer in dataset.get("vector_layers", []):
            yield layer, layer["file"]
        if "raster" in dataset:
            yield dataset["raster"], dataset["raster"]["file"]


def sha256(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def matches(path, record):
    return (
        path.is_file() and path.stat().st_size == record["bytes"]
        and sha256(path) == record["sha256"]
    )


def shanghai_day():
    return datetime.now(timezone(timedelta(hours=8))).date().isoformat()


def record_restoration(record, path, **provenance):
    digest = sha256(path)
    if record["sha256"] != digest:
        record["previous_source_file"] = {
            key: record[key] for key in ("bytes", "sha256", "download_date_local", "original_local_name")
            if key in record
        }
        record["original_local_name"] = None
        record["download_date_local"] = shanghai_day()
    record.update(bytes=path.stat().st_size, sha256=digest, verified_date_local=shanghai_day(),
                  restored_date_local=shanghai_day(), **provenance)


def install_missing(part, destination):
    """Install a complete file without overwriting an existing source."""
    destination.parent.mkdir(parents=True, exist_ok=True)
    os.link(part, destination)
    part.unlink()


def check_archive(path, filename, record):
    if filename.lower().endswith(".csv"):
        with path.open(encoding="utf-8-sig", newline="") as stream:
            reader = csv.DictReader(stream)
            if not set(record["fields"]).issubset(reader.fieldnames or []):
                raise ValueError("NOAA endpoint returned an unexpected CSV or HTML page.")
            units = next(reader, {})
            if units.get("USA_WIND", "").strip() != "kts":
                raise ValueError("NOAA archive has an invalid units line.")
            years = set()
            count = 0
            low, high = None, None
            for row in reader:
                timestamp = datetime.fromisoformat(row["ISO_TIME"])
                years.add(timestamp.year)
                count += 1
                low = timestamp if low is None else min(low, timestamp)
                high = timestamp if high is None else max(high, timestamp)
            if not set(range(1980, 2026)).issubset(years):
                raise ValueError("NOAA archive is missing one or more target years.")
        return {"raw_observation_count": count, "raw_time_coverage_utc": [low.isoformat() + "Z", high.isoformat() + "Z"]}
    with ZipFile(path) as archive:
        if corrupt := archive.testzip():
            raise ValueError(f"ZIP CRC failed for {corrupt}")
        names = set(archive.namelist())
        stem = Path(filename).stem
        if stem == "NE2_50M_SR_W":
            if not {f"{stem}/{stem}.tif", f"{stem}/{stem}.tfw"}.issubset(names):
                raise ValueError("Natural Earth raster has no corresponding TIFF and TFW.")
            return {}
        extensions = (".shp", ".shx", ".dbf", ".prj", ".VERSION.txt")
        if not {stem + extension for extension in extensions}.issubset(names):
            raise ValueError(f"Natural Earth vector archive {filename} has missing components.")
        return {"version": archive.read(f"{stem}.VERSION.txt").decode("ascii").strip()}


def response_validator(headers):
    etag = headers.get("ETag")
    return etag if etag and not etag.startswith("W/") else headers.get("Last-Modified")


def fetch_partial(url, part, *, attempts=4):
    """Resume only when the server identifies the partial as the same entity."""
    metadata_path = part.with_suffix(part.suffix + ".json")
    part.parent.mkdir(parents=True, exist_ok=True)
    for attempt in range(attempts):
        metadata = read_json(metadata_path) if metadata_path.is_file() else {}
        offset = part.stat().st_size if part.is_file() else 0
        if metadata.get("url") != url or not metadata.get("validator"):
            offset = 0
        if part.exists() and metadata.get("url") == url and offset and offset == metadata.get("bytes"):
            return metadata_path
        headers = {"Accept-Encoding": "identity", "User-Agent": "StormAtlas-data-preparation/1"}
        if offset:
            headers.update({"Range": f"bytes={offset}-", "If-Range": metadata["validator"]})
        try:
            with urlopen(Request(url, headers=headers), timeout=30) as response:
                if response.headers.get_content_type() == "text/html":
                    raise ValueError("Provider returned an HTML page rather than data.")
                validator = response_validator(response.headers)
                if response.status == 206:
                    interval = RANGE.fullmatch(response.headers.get("Content-Range", ""))
                    if not offset or not interval or int(interval[1]) != offset or validator != metadata["validator"]:
                        part.unlink(missing_ok=True)
                        metadata_path.unlink(missing_ok=True)
                        raise OSError("Invalid partial download response; restarting.")
                    expected = int(interval[3])
                else:
                    offset = 0
                    expected = response.headers.get("Content-Length")
                    expected = int(expected) if expected is not None else None
                # Truncate a superseded partial before storing metadata for a new entity.
                with part.open("ab" if offset else "wb") as stream:
                    write_json(metadata_path, {"url": url, "bytes": expected, "validator": validator})
                    while chunk := response.read(1024 * 1024):
                        stream.write(chunk)
                if expected is not None and part.stat().st_size != expected:
                    raise OSError(f"Incomplete response: {part.stat().st_size:,} of {expected:,} bytes")
                return metadata_path
        except HTTPError as error:
            if error.code == 416:
                part.unlink(missing_ok=True)
                metadata_path.unlink(missing_ok=True)
            elif error.code not in (408, 429, 500, 502, 503, 504):
                raise
            if attempt == attempts - 1:
                raise
        except (OSError, HTTPException):
            if attempt == attempts - 1:
                raise
        sleep(2 ** attempt)
    raise RuntimeError("Download retries exhausted.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--allow-updated", action="store_true", help="accept a verified newer upstream snapshot for a missing file")
    args = parser.parse_args()
    manifest_path = ROOT / "data/data_manifest.json"
    manifest = read_json(manifest_path)
    for dataset, record in manifest_files(manifest):
        url = record.get("download_url")
        if not url or Path(record["path"]).parts[1] not in {"ibtracs", "natural_earth"}:
            continue
        destination = ROOT / "data" / record["path"]
        if destination.exists():
            if not matches(destination, record):
                raise ValueError(f"Existing raw file has different bytes and was preserved: {record['path']}")
            print(f"Verified cached {record['path']}", flush=True)
            continue
        part = ROOT / "data/intermediate/download_cache" / (destination.name + ".part")
        for archive_attempt in range(2):
            metadata = fetch_partial(url, part)
            try:
                observed = check_archive(part, destination.name, dataset)
                break
            except (BadZipFile, OSError, ValueError):
                part.unlink(missing_ok=True)
                metadata.unlink(missing_ok=True)
                if archive_attempt == 1:
                    raise
        same_snapshot = matches(part, record)
        if not same_snapshot and not args.allow_updated:
            raise ValueError(
                f"Upstream {destination.name} differs from the recorded snapshot. "
                "The validated download is cached. Use --allow-updated to install the newer snapshot."
            )
        install_missing(part, destination)
        metadata.unlink(missing_ok=True)
        record_restoration(record, destination)
        if not same_snapshot and destination.stem == "NE2_50M_SR_W":
            dataset["previous_version"] = dataset["version"]
            dataset["version"] = "新快照，包内未标注版本"
        dataset.update(observed)
        write_json(manifest_path, manifest)
        print(f"Restored {record['path']}", flush=True)


if __name__ == "__main__":
    main()

