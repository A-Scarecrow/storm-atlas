"""Download bounded supplemental datasets for the 2023 Doksuri landfall in Fujian."""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
from datetime import datetime, timezone
from hashlib import sha256 as hash_bytes
import io
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import quote, urlencode

import h5netcdf
import numpy as np
import rasterio
from rasterio.windows import Window, from_bounds
from requests import Session

from public_data import fetch_partial, install_missing, read_json, sha256, shanghai_day, write_json


ROOT = Path(__file__).resolve().parents[2]
BOUNDS = (117, 23, 121, 28)
LAND_BOUNDS = (118.4, 24.5, 118.9, 25.0)
EVENT_DATE = "2023-07-28"
EVENT_TITLE = "Manual inventory of landslides in China, 2023-07-28"
COOLR = "https://gis.earthdata.nasa.gov/portal/rest/services/Landslides/COOLR_Events_Points/FeatureServer/0"
DEM_TILE = "Copernicus_DSM_COG_10_N24_00_E118_00_DEM"
DEM_URL = f"https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com/{DEM_TILE}/{DEM_TILE}.tif"
WORLD_URL = "https://esa-worldcover.s3.eu-central-1.amazonaws.com/v200/2021/map/ESA_WorldCover_10m_2021_v200_N24E117_Map.tif"
IMERG = "https://gpm1.gesdisc.eosdis.nasa.gov/opendap/GPM_L3/GPM_3IMERGHH.07/2023/209/3B-HHR.MS.MRG.3IMERG.20230728-S020000-E022959.0120.V07B.HDF5"
NOAA_IMERG = "https://erddap.aoml.noaa.gov/hdb/erddap/griddap/precipitation_2023"
WORLD_CLASSES = {0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 100}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def cached_download(destination, url, cache, verify):
    if not destination.exists():
        part = cache / (destination.name + ".part")
        receipt = fetch_partial(url, part, attempts=2)
        verify(part)
        install_missing(part, destination)
        receipt.unlink(missing_ok=True)
    return verify(destination)


def record(path, project):
    return {"path": path.relative_to(project).as_posix(), "bytes": path.stat().st_size, "sha256": sha256(path)}


class WorldCoverRangeReader(io.RawIOBase):
    """Seekable AWS COG reader backed by verified 256 KiB HTTP range blocks.

    Rasterio's Windows GDAL has trouble locating a CA bundle under non-ASCII
    project paths. Python's HTTPS transport retains certificate verification.
    """

    block_size = 256 * 1024
    byte_limit = 32 * 1024 * 1024

    def __init__(self, session, url, cache, source_size, tag):
        super().__init__()
        self.session = session
        self.url = url
        self.cache = cache
        self.size = source_size
        self.tag = tag
        self.offset = 0
        self.blocks = set()
        self.downloaded_bytes = 0

    def readable(self):
        return True

    def seekable(self):
        return True

    def seek(self, offset, whence=io.SEEK_SET):
        self.offset = {io.SEEK_SET: 0, io.SEEK_CUR: self.offset, io.SEEK_END: self.size}[whence] + offset
        if self.offset < 0:
            raise OSError("Negative COG byte offset")
        return self.offset

    def tell(self):
        return self.offset

    def block(self, num):
        self.blocks.add(num)
        require(len(self.blocks) * self.block_size <= self.byte_limit, "WorldCover transfer exceeded the case window byte budget")
        start = num * self.block_size
        end = min(start + self.block_size, self.size) - 1
        path = self.cache / f"{num}.bin"
        if path.is_file() and path.stat().st_size == end - start + 1:
            return path.read_bytes()
        with self.session.get(self.url, headers={"Range": f"bytes={start}-{end}", "If-Range": self.tag,
                                                 "Accept-Encoding": "identity"}, stream=True, timeout=20) as response:
            require(response.status_code == 206 and response.headers.get("ETag") == self.tag,
                    "Public WorldCover source did not honor the bounded HTTP Range request")
            require(response.headers.get("Content-Range") == f"bytes {start}-{end}/{self.size}", "Unexpected WorldCover range response")
            block = response.content
        require(len(block) == end - start + 1, "Incomplete WorldCover range response")
        self.downloaded_bytes += len(block)
        part = path.with_suffix(".part")
        part.write_bytes(block)
        part.replace(path)
        return block

    def read(self, size=-1):
        remaining = max(0, self.size - self.offset)
        if size < 0:
            size = remaining
        size = min(size, remaining)
        require(size <= self.byte_limit, "Full WorldCover tile transfer is disabled")
        result = bytearray()
        while size:
            num, offset = divmod(self.offset, self.block_size)
            block = self.block(num)
            chunk_size = min(size, len(block) - offset)
            result.extend(block[offset:offset + chunk_size])
            self.offset += chunk_size
            size -= chunk_size
        return bytes(result)


def dem(project, raw, cache):
    destination = raw / f"{DEM_TILE}.tif"

    def verify(path):
        with rasterio.open(path, driver="GTiff") as src:
            require(src.crs.to_epsg() == 4326 and src.shape == (3600, 3600), "Unexpected Copernicus DEM CRS or grid")
            require(np.allclose(src.res, [1 / 3600] * 2), "Unexpected Copernicus DEM resolution")
            require(np.allclose(src.bounds, [118, 24, 119, 25], atol=1 / 3600, rtol=0), "Unexpected Copernicus DEM geographic bounds")
            values = src.read(1, masked=True)
            require(values.count() and values.min() > -100 and values.max() < 5000, "Invalid DEM elevation values")
            return {"shape": list(src.shape), "bounds": list(src.bounds), "crs": src.crs.to_string(),
                    "pixel_degrees": list(src.res), "min_m": float(values.min()), "max_m": float(values.max())}

    grid = cached_download(destination, DEM_URL, cache, verify)
    return {
        "status": "available", "name": "Copernicus DEM GLO-30", "version": "AWS Copernicus DEM 2021 release",
        "source_url": DEM_URL, "documentation_url": "https://registry.opendata.aws/copernicus-dem/",
        "citation_doi": "10.5270/ESA-c5d3d65", "units": "m; digital surface model",
        "license_url": "https://dataspace.copernicus.eu/explore-data/data-collections/copernicus-contributing-missions/collections-description/COP-DEM",
        "credit": "© DLR e.V. 2010–2014 and © Airbus Defence and Space GmbH 2014–2018 provided under COPERNICUS by the European Union and ESA; all rights reserved",
        "use": "Landfall-area topographic reference. Heights describe a digital surface model, not a measurement during the storm.",
        "grid": grid, "asset": record(destination, project),
    }


def landslides(project, raw, cache):
    where = ("event_date >= TIMESTAMP '2023-07-27 00:00:00' AND event_date < TIMESTAMP '2023-07-31 00:00:00' "
             f"AND event_title = '{EVENT_TITLE}'")
    query = urlencode({
        "f": "geojson", "geometry": ",".join(map(str, BOUNDS)), "geometryType": "esriGeometryEnvelope",
        "inSR": 4326, "outSR": 4326, "spatialRel": "esriSpatialRelIntersects", "where": where,
        "outFields": "event_title,event_date,event_time,landslide_category,source_name,source_link,citation",
        "returnGeometry": "true",
    })
    url = f"{COOLR}/query?{query}"
    destination = raw / "NASA_COOLR_20230728_fujian_landslides.geojson"

    def verify(path):
        collection = read_json(path)
        require(collection.get("type") == "FeatureCollection" and not collection.get("exceededTransferLimit"), "Invalid or incomplete COOLR feature collection")
        points, sources, citations = [], set(), set()
        for feature in collection["features"]:
            geom = feature["geometry"]
            props = feature["properties"]
            require(geom["type"] == "Point" and props["event_title"] == EVENT_TITLE, "Unexpected COOLR geometry or inventory")
            lon, lat = geom["coordinates"][:2]
            require(math.isfinite(lon) and math.isfinite(lat) and BOUNDS[0] <= lon <= BOUNDS[2] and BOUNDS[1] <= lat <= BOUNDS[3], "COOLR point lies outside the case extent")
            stamp = props.get("event_date")
            event = datetime.fromtimestamp(stamp / 1000, tz=timezone.utc).date().isoformat() if isinstance(stamp, (int, float)) else str(stamp)[:10]
            require(event == EVENT_DATE, f"Unexpected COOLR inventory date: {event}")
            points.append({"lon": lon, "lat": lat})
            sources.add(props["source_name"])
            citations.add(props["citation"])
        require(bool(points), "COOLR query returned a valid collection with zero case points")
        return points, sorted(sources), sorted(citations)

    points, sources, citations = cached_download(destination, url, cache, verify)
    public = project / "public/data/optional/doksuri-landslides.json"
    write_json(public, {"source": "NASA COOLR · 人工解译滑坡清单", "sourceUrl": COOLR, "eventDate": EVENT_DATE, "points": points})
    return {
        "status": "available", "name": "NASA COOLR event-based landslide inventory", "inventory": EVENT_TITLE,
        "source_url": url, "documentation_url": "https://gpm.nasa.gov/applications/landslides/coolr",
        "citation_doi": "10.1371/journal.pone.0218657", "inventory_citations": citations, "inventory_source_names": sources,
        "crs": "EPSG:4326", "query_envelope_wsen": list(BOUNDS), "query_date_start_inclusive": "2023-07-27",
        "query_date_end_exclusive": "2023-07-31", "inventory_date": EVENT_DATE, "features": len(points),
        "use": "Locations manually mapped in the inventory. Source coverage is incomplete, and points do not establish occurrence time, unique causes, a vulnerability rate or absence elsewhere.",
        "asset": record(destination, project), "frontend_asset": record(public, project),
    }


def worldcover(project, raw, cache):
    destination = raw / "ESA_WorldCover_10m_2021_v200_jinjiang_subset.tif"
    if not destination.exists():
        with TemporaryDirectory(dir=raw) as staging, Session() as session, rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR"):
            target = Path(staging) / destination.name
            with session.head(WORLD_URL, timeout=20) as response:
                response.raise_for_status()
                tag = response.headers["ETag"]
                remote_size = int(response.headers["Content-Length"])
                require(response.headers.get("Accept-Ranges") == "bytes", "WorldCover host does not allow HTTP Range")
            tile_cache = cache / ("worldcover-" + hash_bytes(tag.encode("ascii")).hexdigest()[:16])
            tile_cache.mkdir(exist_ok=True)
            readers = []

            def open_remote(path, mode="rb"):
                if not path.endswith(".tif") or "r" not in mode:
                    raise FileNotFoundError(path)
                reader = WorldCoverRangeReader(session, WORLD_URL, tile_cache, remote_size, tag)
                readers.append(reader)
                return reader

            with rasterio.open(WORLD_URL, opener=open_remote) as src:
                require(src.crs.to_epsg() == 4326 and src.dtypes[0] == "uint8", "Unexpected WorldCover CRS or data type")
                floating_window = from_bounds(*LAND_BOUNDS, src.transform)
                window = Window(*(round(value) for value in floating_window.flatten()))
                require(window.width < src.width and window.height < src.height, "WorldCover request must be a strict subwindow")
                profile = dict(src.profile)
                profile.update(driver="GTiff", count=1, width=window.width, height=window.height,
                               transform=src.window_transform(window), compress="deflate", tiled=True,
                               blockxsize=256, blockysize=256)
                with rasterio.open(target, "w", **profile) as out:
                    out.write(src.read(1, window=window), 1)
                    out.update_tags(source=WORLD_URL, dataset="ESA WorldCover 2021 v200",
                                    method="native-pixel subset, no resampling or recoding",
                                    remote_tile_bytes=str(remote_size),
                                    range_cache_blocks=str(len(set().union(*(reader.blocks for reader in readers)))),
                                    transfer_bytes=str(sum(reader.downloaded_bytes for reader in readers)))
            verify_worldcover(target)
            install_missing(target, destination)
    study = verify_worldcover(destination)
    return {
        "status": "available", "name": "ESA WorldCover 10 m", "version": "2021 v200", "source_url": WORLD_URL,
        "license_url": "https://creativecommons.org/licenses/by/4.0/", "documentation_url": "https://esa-worldcover.org/en/data-access",
        "citation_doi": "10.5281/zenodo.7254221",
        "credit": "© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium",
        "use": "2021 land-cover context. No resampling or class recoding, and no whole 3° tile download.",
        "grid": study, "asset": record(destination, project),
    }


def verify_worldcover(path):
    with rasterio.open(path, driver="GTiff") as src:
        require(src.crs.to_epsg() == 4326 and src.dtypes[0] == "uint8" and src.count == 1, "Invalid WorldCover subset format")
        require(np.allclose(src.bounds, LAND_BOUNDS, rtol=0, atol=max(src.res)), "WorldCover subset uses the wrong geographic window")
        classes, counts = np.unique(src.read(1), return_counts=True)
        require(set(classes).issubset(WORLD_CLASSES), "Unknown ESA WorldCover class code")
        return {"crs": src.crs.to_string(), "shape": list(src.shape), "bounds": list(src.bounds), "pixel_degrees": list(src.res),
                "remote_tile_bytes": int(src.tags()["remote_tile_bytes"]), "range_blocks": int(src.tags()["range_cache_blocks"]),
                "network_transfer_bytes_on_export": int(src.tags()["transfer_bytes"]),
                "category_pixel_counts": {str(key): int(count) for key, count in zip(classes, counts)}}


def imerg(project, raw, cache):
    # The 0.1° centres span 117.05..120.95°E and 23.05..27.95°N. Keep one case half hour.
    constraint = "precipitation[0:1:0][2970:1:3009][1130:1:1179],lon[2970:1:3009],lat[1130:1:1179],time[0:1:0]"
    url = IMERG + ".nc4?" + quote(constraint, safe=",")
    destination = raw / "NASA_GPM_IMERG_V07B_20230728T0200Z_fujian_0p1deg.nc"
    fallback = raw / "NASA_GPM_IMERG_Early_v06E_20230728T0200Z_fujian.csv"

    def verify(path):
        with h5netcdf.File(path, "r") as payload:
            lon = payload.variables["lon"][:]
            lat = payload.variables["lat"][:]
            variable = payload.variables["precipitation"]
            values = variable[:]
            require(values.shape == (1, 40, 50) and np.allclose(lon, np.arange(117.05, 121, 0.1)) and np.allclose(lat, np.arange(23.05, 28, 0.1)), "IMERG subset does not match the bounded case grid")
            units = variable.attrs.get("units", "")
            require(units in ("mm/hr", "mm/hour", "mm h-1"), "Unexpected IMERG precipitation rate units")
            valid = values[(values >= 0) & np.isfinite(values)]
            require(valid.size, "IMERG subset did not return any valid precipitation rates")
            return {"dimensions": list(values.shape), "min_mm_per_h": float(valid.min()), "max_mm_per_h": float(valid.max()),
                    "missing_values": int(values.size - valid.size), "units": units}

    metadata = {"name": "NASA GPM IMERG Final precipitation L3 half-hourly", "version": "V07B", "source_url": url,
                "documentation_url": "https://disc.gsfc.nasa.gov/datasets/GPM_3IMERGHH_07/summary",
                "time_utc": "2023-07-28T02:00:00Z", "bounds_wsen": list(BOUNDS), "citation_doi": "10.5067/GPM/IMERG/3B-HH/07"}
    if fallback.exists() and not destination.exists():
        return noaa_imerg(project, fallback, cache, "reused existing validated NOAA Early Run subset")
    try:
        grid = cached_download(destination, url, cache, verify)
    except (OSError, ValueError, KeyError) as error:
        return noaa_imerg(project, fallback, cache, str(error))
    return {**metadata, "status": "available", "grid": grid, "asset": record(destination, project),
            "use": "One half-hour satellite-derived precipitation rate. Rate in mm/h differs from the ERA5 past-hour amount."}


def noaa_imerg(project, destination, cache, nasa_reason):
    timestamp = "2023-07-28T02:00:00Z"
    constraint = f"precipitationCal[({timestamp})][(23.05):1:(27.95)][(117.05):1:(120.95)]"
    url = NOAA_IMERG + ".csv?" + quote(constraint, safe=":()-")

    def verify(path):
        with path.open(encoding="utf-8", newline="") as file:
            reader = csv.reader(file)
            require(next(reader) == ["time", "latitude", "longitude", "precipitationCal"], "Unexpected IMERG CSV columns")
            require(next(reader) == ["UTC", "degrees_north", "degrees_east", "MM/Hr"], "Unexpected IMERG CSV units")
            lats = np.round(np.arange(23.05, 28, 0.1), 2)
            lons = np.round(np.arange(117.05, 121, 0.1), 2)
            rows = list(reader)
        require(len(rows) == len(lats) * len(lons), "IMERG CSV contains the wrong grid size")
        for lat, lon, row in zip(np.repeat(lats, len(lons)), np.tile(lons, len(lats)), rows):
            t, y, x, _ = row
            require(t == timestamp and math.isclose(float(x), lon, abs_tol=1e-5) and math.isclose(float(y), lat, abs_tol=1e-5),
                    "IMERG CSV contains the wrong time or grid centres")
        rates = np.asarray([float(row[3]) for row in rows])
        valid = rates[np.isfinite(rates)]
        require(valid.size and not np.isinf(rates).any() and valid.min() >= 0 and valid.max() < 1000, "Invalid precipitation rate")
        return {"dimensions_time_lat_lon": [1, len(lats), len(lons)], "units": "mm/h", "finite_values": valid.size,
                "missing_values": rates.size - valid.size, "min_mm_per_h": float(valid.min()), "max_mm_per_h": float(valid.max())}

    try:
        grid = cached_download(destination, url, cache, verify)
    except (OSError, ValueError, KeyError, StopIteration) as error:
        return {"status": "unavailable", "source_url": url, "nasa_v07_attempt": nasa_reason, "reason": str(error)}
    return {
        "status": "available", "name": "NASA GPM IMERG Early Run, NOAA AOML public mirror", "version": "V06E",
        "source_url": url, "source_metadata_url": NOAA_IMERG + ".das",
        "citation_doi": "10.5067/GPM/IMERG/3B-HH-E/06", "time_utc": timestamp, "bounds_wsen": list(BOUNDS),
        "grid": grid, "asset": record(destination, project), "nasa_v07_attempt": nasa_reason,
        "use": "NOAA granule metadata identifies Early Run v06E, although the collection title says Final. The mirror marks native stored zeros as missing, so its missing values cannot be distinguished from actual dry cells. Keep the provider CSV missing mask and interpret rates cautiously.",
    }


def update_optional_manifest(project, reports):
    manifest_path = project / "data/data_manifest.json"
    manifest = read_json(manifest_path)
    entry = next(item for item in manifest["datasets"] if item["section"] == "4.5")
    available = sum(item["status"] == "available" for item in reports.values())
    entry["status"] = f"核心功能验收后，东南沿海案例已获取 {available} 类可选资料"
    entry["optional_assets"] = reports
    entry["optional_asset_path_base"] = "项目根目录"
    entry["quality_report"] = "data/processed/optional_quality.json"
    entry["scope"] = "福建晋江及东南沿海案例，限定时空范围。可选条目未计入 12 个核心来源文件的完整性门槛。"
    write_json(manifest_path, manifest)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, default=ROOT)
    parser.add_argument("--skip-imerg", action="store_true", help="only rerun the three independently accessible optional sources")
    args = parser.parse_args()
    project = args.project.resolve()
    raw = project / "data/raw/optional"
    cache = project / "data/intermediate/optional"
    raw.mkdir(parents=True, exist_ok=True)
    cache.mkdir(parents=True, exist_ok=True)
    sources = {"dem": dem, "coolr": landslides, "worldcover": worldcover}
    if not args.skip_imerg:
        sources["imerg"] = imerg
    quality_path = project / "data/processed/optional_quality.json"
    previous = read_json(quality_path).get("datasets", {}) if quality_path.is_file() else {}
    reports = previous.copy()
    with ThreadPoolExecutor(max_workers=len(sources)) as pool:
        tasks = {pool.submit(fetch, project, raw, cache): name for name, fetch in sources.items()}
        for future in as_completed(tasks):
            name = tasks[future]
            try:
                dataset = future.result()
            except (OSError, ValueError, KeyError, RuntimeError) as error:
                dataset = {"status": "unavailable", "reason": str(error)}
            if dataset["status"] == "available":
                original = previous.get(name, {})
                dataset["download_date_local"] = original.get("download_date_local", shanghai_day())
                if dataset.get("nasa_v07_attempt") == "reused existing validated NOAA Early Run subset" and "nasa_v07_attempt" in original:
                    dataset["nasa_v07_attempt"] = original["nasa_v07_attempt"]
            dataset["verified_date_local"] = shanghai_day()
            reports[name] = dataset
            print(f"{name}: {dataset['status']} {dataset.get('features', '')} {dataset.get('reason', '')}".rstrip(), flush=True)
    reports = dict(sorted(reports.items()))
    write_json(quality_path, {"datasets": reports, "bounds_wsen": list(BOUNDS), "verified_date_local": shanghai_day()})
    update_optional_manifest(project, reports)


if __name__ == "__main__":
    main()
