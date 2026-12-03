"""Build the local WorldCover and IMERG case overlays from the pinned coastal inputs."""

import csv
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image
import rasterio
from rasterio.enums import Resampling


ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "data/raw/optional"
TARGET = ROOT / "public/data/optional/coast"
WORLDCOVER_COLORS = {
    10: ("林地", "#006400"),
    20: ("灌木", "#ffbb22"),
    30: ("草地", "#ffff4c"),
    40: ("耕地", "#f096ff"),
    50: ("建成区", "#fa0000"),
    60: ("裸地或稀疏植被", "#b4b4b4"),
    70: ("雪和冰", "#f0f0f0"),
    80: ("永久水体", "#0064c8"),
    90: ("草本湿地", "#0096a0"),
    95: ("红树林", "#00cf75"),
    100: ("苔藓和地衣", "#fae6a0"),
}
IMERG_COLORS = {
    0: "#3b5573", 1: "#629bd0", 5: "#43c8ab",
    15: "#ffe082", 30: "#f58656", 40: "#d05fb2",
}
IMERG_TIME = "2023-07-28T02:00:00Z"


def rgb(color):
    return tuple(bytes.fromhex(color[1:]))


def checksum(path):
    with path.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    return {"path": path.relative_to(ROOT).as_posix(), "bytes": path.stat().st_size, "sha256": digest}


def write_json(path, value):
    temp = path.with_suffix(".part")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temp.replace(path)


def verified_png(name, samples):
    path = TARGET / name
    temp = path.with_suffix(".part")
    Image.fromarray(samples).save(temp, format="PNG", optimize=True)
    with Image.open(temp) as image:
        saved = np.asarray(image)
        if image.mode != "RGBA" or not np.array_equal(saved, samples):
            raise ValueError(f"{name} changed on encoding")
    temp.replace(path)
    return path


def export_worldcover():
    source = SOURCE / "ESA_WorldCover_10m_2021_v200_jinjiang_subset.tif"
    size = 1500
    with rasterio.open(source, driver="GTiff") as image:
        if image.crs.to_epsg() != 4326 or image.shape != (6000, 6000) or image.nodata != 0:
            raise ValueError("Unexpected WorldCover CRS, grid or mask")
        bounds = list(image.bounds)
        if not np.allclose(bounds, (118.4, 24.5, 118.9, 25.0)):
            raise ValueError("Unexpected WorldCover bounds")
        categories = image.read(1, out_shape=(size, size), resampling=Resampling.nearest)
        native = image.read(1)
        if not np.array_equal(categories, native[2::4, 2::4]):
            raise ValueError("WorldCover image is not the expected center-sample decimation")
    classes, counts = np.unique(categories, return_counts=True)
    unique = dict(zip(map(int, classes), map(int, counts), strict=True))
    if set(unique) - {0, *WORLDCOVER_COLORS}:
        raise ValueError("Unexpected WorldCover category code")
    lookup = np.zeros((256, 4), dtype=np.uint8)
    for code, (_, color) in WORLDCOVER_COLORS.items():
        lookup[code] = (*rgb(color), 255)
    path = verified_png("worldcover-2021.png", lookup[categories])
    return {
        "bounds": bounds, "image": path.name, "size": [size, size],
        "source": "ESA WorldCover 2021 v200",
        "licenseUrl": "https://creativecommons.org/licenses/by/4.0/",
        "credit": "© ESA WorldCover project 2021. Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium.",
        "classes": [
            {"code": code, "label": label, "color": color, "displayPixels": unique[code]}
            for code, (label, color) in WORLDCOVER_COLORS.items() if code in unique
        ],
        "nativeNominalMeters": 10,
        "displayNominalMeters": 40,
        "processing": "4× native center-sample nearest neighbor in both axes, exact class codes, transparent class 0",
        "input": checksum(source), "output": checksum(path),
    }


def export_imerg():
    source = SOURCE / "NASA_GPM_IMERG_Early_v06E_20230728T0200Z_fujian.csv"
    with source.open(encoding="utf-8", newline="") as stream:
        reader = csv.reader(stream)
        if next(reader) != ["time", "latitude", "longitude", "precipitationCal"] or next(reader) != [
            "UTC", "degrees_north", "degrees_east", "MM/Hr",
        ]:
            raise ValueError("Unexpected IMERG fields or units")
        records = [(time, float(lat), float(lon), float(rate) if rate else float("nan"))
                   for time, lat, lon, rate in reader]
    latitudes = sorted({lat for _, lat, _, _ in records}, reverse=True)
    longitudes = sorted({lon for _, _, lon, _ in records})
    if (len(records) != 2000 or {time for time, _, _, _ in records} != {IMERG_TIME}
            or not np.allclose(latitudes, np.arange(27.95, 23, -0.1))
            or not np.allclose(longitudes, np.arange(117.05, 121, 0.1))):
        raise ValueError("Unexpected IMERG timestamp or grid")
    grid = {(lat, lon): rate for _, lat, lon, rate in records}
    if len(grid) != len(records):
        raise ValueError("Duplicate IMERG cells")
    rates = np.asarray([[grid[lat, lon] for lon in longitudes] for lat in latitudes])
    valid = np.isfinite(rates)
    if not valid.any() or np.isinf(rates).any() or np.any(rates[valid] < 0):
        raise ValueError("Unexpected IMERG rate values")
    colors = np.array([rgb(color) for color in IMERG_COLORS.values()])
    rgba = np.zeros((*rates.shape, 4), dtype=np.uint8)
    for channel in range(3):
        rgba[:, :, channel][valid] = np.rint(np.interp(rates[valid], list(IMERG_COLORS), colors[:, channel])).astype(np.uint8)
    rgba[:, :, 3][valid] = 255
    path = verified_png("imerg-20230728T0200Z.png", rgba)
    if np.count_nonzero(rgba[:, :, 3]) != np.count_nonzero(valid):
        raise ValueError("IMERG image mask does not match the source")
    return {
        "bounds": [117, 23, 121, 28], "image": path.name,
        "size": [len(longitudes), len(latitudes)],
        "source": "GPM IMERG Early Run V06E · NOAA AOML",
        "credit": "NASA GPM IMERG Early Run V06E, distributed by NOAA AOML",
        "time": IMERG_TIME, "unit": "mm/h", "gridDegrees": 0.1,
        "finiteCells": int(np.count_nonzero(valid)), "missingCells": int(np.count_nonzero(~valid)),
        "rateRange": [float(np.min(rates[valid])), float(np.max(rates[valid]))],
        "stops": [{"value": value, "color": color} for value, color in IMERG_COLORS.items()],
        "processing": "Original rates on original grid; north first; alpha=0 for the NOAA-designated missing cells",
        "input": checksum(source), "output": checksum(path),
    }


def main():
    TARGET.mkdir(parents=True, exist_ok=True)
    catalog = {"schemaVersion": 1, "crs": "EPSG:4326", "worldcover": export_worldcover(), "imerg": export_imerg()}
    index = TARGET / "index.json"
    write_json(index, catalog)
    quality = {
        "status": "passed", "index": checksum(index),
        "worldcover": catalog["worldcover"], "imerg": catalog["imerg"],
    }
    write_json(ROOT / "data/processed/coastal_imagery_quality.json", quality)
    print(f"WorldCover {catalog['worldcover']['size']}; IMERG {catalog['imerg']['finiteCells']} valid, "
          f"{catalog['imerg']['missingCells']} masked.")


if __name__ == "__main__":
    main()
