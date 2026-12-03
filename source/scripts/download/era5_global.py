"""Download the four global 10 m wind time slices from the public ARCO-ERA5 store."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from hashlib import file_digest
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory
from time import sleep
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import h5netcdf
from numcodecs import get_codec
import numpy as np


ROOT = Path(__file__).resolve().parents[2]
STORE = "gcp-public-data-arco-era5/ar/full_37-1h-0p25deg-chunk-1.zarr-v3"
BASE = f"https://storage.googleapis.com/{STORE}/"
SOURCE = f"gs://{STORE}"
FIELDS = (
    ("u10", "10m_u_component_of_wind", "eastward_wind"),
    ("v10", "10m_v_component_of_wind", "northward_wind"),
)
TIMES = tuple(datetime(2023, 7, 27, hour, tzinfo=timezone.utc) for hour in (0, 6, 12, 18))
TIME_ORIGIN = datetime(1900, 1, 1, tzinfo=timezone.utc)
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
TIME_SECONDS = [int((time - EPOCH).total_seconds()) for time in TIMES]
COORDINATES = (
    ("latitude", np.arange(90, -90.125, -0.25), "degrees_north", "Y"),
    ("longitude", np.arange(0, 360, 0.25), "degrees_east", "X"),
)
GRID = (721, 1440)
RANGE_HEADER = re.compile(r"bytes (\d+)-(\d+)/(\d+)")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def fetch_object(cache: Path, key: str) -> bytes:
    """Stream one object to a local cache and resume a partial response using its ETag."""
    target = cache.joinpath(*key.split("/"))
    if target.is_file():
        return target.read_bytes()
    target.parent.mkdir(parents=True, exist_ok=True)
    pending = target.with_name(target.name + ".partial")
    etag_file = target.with_name(target.name + ".partial.etag")
    for attempt in range(4):
        resume_size = pending.stat().st_size if pending.is_file() and etag_file.is_file() else 0
        resume_tag = etag_file.read_text("ascii") if resume_size else ""
        headers = {"Range": f"bytes={resume_size}-", "If-Range": resume_tag} if resume_tag else {}
        try:
            request = Request(BASE + key, headers=headers)
            with urlopen(request, timeout=30) as response:
                if response.headers.get_content_type() == "text/html":
                    raise OSError(f"Unexpected HTML response for {key}")
                status = response.getcode()
                if status == 206:
                    content_range = RANGE_HEADER.fullmatch(response.headers.get("Content-Range", ""))
                    if content_range is None or not resume_tag or response.headers.get("ETag") != resume_tag:
                        raise OSError(f"Invalid resumed range for {key}")
                    start, end, total = map(int, content_range.groups())
                    if start != resume_size or end + 1 != total:
                        raise OSError(f"Invalid range bounds for {key}")
                    mode = "ab"
                elif status == 200:
                    content_length = response.headers.get("Content-Length")
                    total = int(content_length) if content_length is not None else None
                    etag_file.write_text(response.headers.get("ETag", ""), encoding="ascii")
                    mode = "wb"
                else:
                    raise OSError(f"Unexpected HTTP {status} for {key}")
                with pending.open(mode) as output:
                    shutil.copyfileobj(response, output, length=128 * 1024)
            if total is not None and pending.stat().st_size != total:
                raise OSError(f"Incomplete response for {key}")
            pending.replace(target)
            etag_file.unlink(missing_ok=True)
            print(f"Downloaded {key} ({target.stat().st_size:,} bytes)", flush=True)
            return target.read_bytes()
        except (OSError, URLError, HTTPException) as exc:
            if isinstance(exc, HTTPError) and exc.code == 416:
                pending.unlink(missing_ok=True)
                etag_file.unlink(missing_ok=True)
            if attempt == 3:
                raise
            print(f"Retrying {key}: {exc}", flush=True)
            sleep(2 ** attempt)
    raise RuntimeError(f"Could not retrieve {key}")


class ArcoStore:
    def __init__(self, cache):
        self.cache = cache
        self.metadata = json.loads(fetch_object(cache, ".zmetadata"))["metadata"]
        self.attrs = self.metadata[".zattrs"]

    def chunk(self, variable, indices):
        spec = self.metadata[variable + "/.zarray"]
        require(spec["zarr_format"] == 2 and not spec["filters"], f"Unsupported storage layout for {variable}")
        dimension_separator = spec.get("dimension_separator", ".")
        key = variable + "/" + dimension_separator.join(map(str, indices))
        content = fetch_object(self.cache, key)
        data = get_codec(spec["compressor"]).decode(content) if spec["compressor"] else content
        return np.frombuffer(data, dtype=spec["dtype"]).reshape(spec["chunks"], order=spec["order"])

    def target_indices(self):
        start, stop = (datetime.fromisoformat(self.attrs[key]).date() for key in ("valid_time_start", "valid_time_stop"))
        require(start <= TIMES[0].date() <= TIMES[-1].date() <= stop, "Target hours lie outside finalized ARCO-ERA5 coverage")
        require(self.metadata["time/.zattrs"]["units"] == "hours since 1900-01-01 00:00:00", "Unexpected ARCO-ERA5 reference time")
        indices = [int((time - TIME_ORIGIN).total_seconds() // 3600) for time in TIMES]
        length = self.metadata["time/.zarray"]["chunks"][0]
        chunk_numbers = {index // length for index in indices}
        chunks = {number: self.chunk("time", (number,)) for number in chunk_numbers}
        for index in indices:
            require(chunks[index // length][index % length] == index, "Time axis differs from expected target hours")
        return indices

    def wind(self, variable, index):
        require(self.metadata[variable + "/.zarray"]["chunks"] == [1, *GRID], f"Unexpected wind chunk shape for {variable}")
        require(self.metadata[variable + "/.zattrs"]["units"] == "m s**-1", f"Unexpected wind units for {variable}")
        values = self.chunk(variable, (index, 0, 0))[0]
        require(np.isfinite(values).all() and np.max(np.abs(values)) < 150, f"Invalid wind values for {variable} at {index}")
        return values


def write_raw(path, store):
    indices = store.target_indices()
    coordinates = {}
    for name, expected, units, _ in COORDINATES:
        vector = store.chunk(name, (0,))
        require(np.array_equal(vector, expected), f"Unexpected ARCO-ERA5 {name} grid")
        require(store.metadata[name + "/.zattrs"]["units"] == units, f"Unexpected ARCO-ERA5 {name} units")
        coordinates[name] = vector

    with h5netcdf.File(path, "w") as output, ThreadPoolExecutor(max_workers=2) as pool:
        output.attrs.update({
            "Conventions": "CF-1.8",
            "title": "ERA5 global 10 m wind snapshots, 2023-07-27 UTC",
            "institution": "ECMWF / Copernicus Climate Change Service; Google Research ARCO-ERA5 mirror",
            "source_dataset": SOURCE,
            "source_metadata": BASE + ".zmetadata",
            "source_valid_time_start": store.attrs["valid_time_start"],
            "source_valid_time_stop": store.attrs["valid_time_stop"],
            "source_last_updated": store.attrs["last_updated"],
            "source_download_date": datetime.now(timezone(timedelta(hours=8))).date().isoformat(),
            "references": "https://doi.org/10.24381/cds.adbb2d47 https://doi.org/10.1002/qj.3803 https://github.com/google-research/arco-era5",
            "license": "CC BY 4.0 (Copernicus ERA5 data); https://creativecommons.org/licenses/by/4.0/",
            "acknowledgement": "Contains modified Copernicus Climate Change Service information 2023. Neither the European Commission nor ECMWF is responsible for any use that may be made of the Copernicus information or data it contains.",
            "history": "Selected target times from a regular 0.25° ARCO-ERA5 grid and encoded the unmodified values in NetCDF-4.",
        })
        output.dimensions = {"valid_time": len(TIMES), "latitude": GRID[0], "longitude": GRID[1]}
        time = output.create_variable("valid_time", ("valid_time",), dtype="i8")
        time[:] = TIME_SECONDS
        time.attrs.update({"standard_name": "time", "units": "seconds since 1970-01-01 00:00:00", "calendar": "proleptic_gregorian", "axis": "T"})
        for name, _, units, axis in COORDINATES:
            coordinate = output.create_variable(name, (name,), dtype="f4")
            coordinate[:] = coordinates[name]
            coordinate.attrs.update({"standard_name": name, "units": units, "axis": axis})
        height = output.create_variable("height", (), dtype="f4")
        height[()] = 10.0
        height.attrs.update({"standard_name": "height", "units": "m", "positive": "up"})
        variables = {}
        for short, source, standard in FIELDS:
            variable = output.create_variable(short, ("valid_time", "latitude", "longitude"), dtype="f4",
                                                chunks=(1, *GRID), compression="gzip", compression_opts=4,
                                                shuffle=True, fillvalue=np.float32(np.nan))
            variable.attrs.update({"standard_name": standard, "units": "m s-1", "coordinates": "height", "source_variable": source})
            variables[short] = variable
        for index, source_index in enumerate(indices):
            futures = [(short, pool.submit(store.wind, source, source_index)) for short, source, _ in FIELDS]
            for short, future in futures:
                values = future.result()
                variables[short][index, :, :] = values
                require(np.array_equal(variables[short][index, :, :], values), f"NetCDF encoding changed {short} values")
            print(f"Verified {TIMES[index].isoformat()} before requesting any later hours", flush=True)


def validate(path):
    with h5netcdf.File(path, "r") as data:
        require(data.attrs.get("source_dataset") == SOURCE, "Unexpected source metadata")
        require(np.array_equal(data["valid_time"][:], TIME_SECONDS), "Unexpected NetCDF time axis")
        require(data["height"][()] == 10, "Unexpected NetCDF measurement height")
        for name, expected, units, _ in COORDINATES:
            require(data[name].attrs.get("units") == units and np.array_equal(expected, data[name][:]), f"Unexpected NetCDF {name} coordinate")
        for short, _, _ in FIELDS:
            wind = data[short]
            require(wind.shape == (4, *GRID) and wind.attrs.get("units") == "m s-1", f"Invalid NetCDF variable {short}")
            for index in range(len(TIMES)):
                values = wind[index]
                require(np.isfinite(values).all() and np.max(np.abs(values)) < 150, f"Invalid NetCDF values for {short}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, default=ROOT)
    args = parser.parse_args()
    output = args.project / "data/raw/era5/era5_global_10m_wind_20230727.nc"
    cache = args.project / "data/intermediate/era5_arco"
    if output.exists():
        validate(output)
        print("Reusing the existing validated raw file")
    else:
        output.parent.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=output.parent) as temporary:
            assembled = Path(temporary) / output.name
            write_raw(assembled, ArcoStore(cache))
            validate(assembled)
            os.link(assembled, output)
    with output.open("rb") as file:
        checksum = file_digest(file, "sha256").hexdigest()
    print(f"{output.name}: {output.stat().st_size:,} bytes, SHA-256 {checksum}")


if __name__ == "__main__":
    main()
