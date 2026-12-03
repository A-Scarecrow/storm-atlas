"""Validate and publish time-sliced StormAtlas ERA5 assets without editing raw data."""

from __future__ import annotations

import argparse
from contextlib import ExitStack
from dataclasses import dataclass, field
import json
from pathlib import Path
from tempfile import NamedTemporaryFile

import numpy as np
import xarray as xr


ROOT = Path(__file__).resolve().parents[2]
TIME = "valid_time"
LAT = "latitude"
LON = "longitude"
LEVEL = "pressure_level"
G0 = 9.80665
SURFACE_FIELDS = {"u": "u10", "v": "v10", "mslp": "msl", "precip": "tp", "cloud": "tcc", "sst": "sst", "sp": "sp"}
PRESSURE_FIELDS = {"u": "u", "v": "v", "height": "z"}
PRESSURE_LEVELS = (850, 500, 200)
FIELD_UNITS = {"u": "m/s", "v": "m/s", "mslp": "Pa", "precip": "mm", "cloud": "1", "sst": "K", "sp": "Pa", "height": "m"}
WIND_UNITS = ("m s-1", "m s**-1", "m/s")
ERA5_DOC = "https://confluence.ecmwf.int/pages/viewpage.action?pageId=216494709"


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def open_era5(path: Path) -> xr.Dataset:
    with path.open("rb") as stream:
        signature = stream.read(8)
    require(signature == b"\x89HDF\r\n\x1a\n", f"{path.name}: expected a NetCDF-4 file")
    return xr.open_dataset(path, engine="h5netcdf", cache=False)


def hours(start: str, stop: str, step: int = 1) -> np.ndarray:
    return np.arange(np.datetime64(start, "h"), np.datetime64(stop, "h"), np.timedelta64(step, "h"))


def timestamps(dataset: xr.Dataset) -> np.ndarray:
    times = dataset[TIME].values
    require(np.issubdtype(times.dtype, np.datetime64) and not np.isnat(times).any(), "ERA5 UTC time coordinate is not valid")
    require(times.ndim == 1 and np.all(np.diff(times) > np.timedelta64(0, "s")), "ERA5 times must be strictly ascending")
    return times


def check_fields(dataset: xr.Dataset, definitions: dict[str, tuple[str, ...]], dims: tuple[str, ...]) -> None:
    for name, units in definitions.items():
        require(name in dataset, f"Missing ERA5 variable {name}")
        variable = dataset[name]
        require(variable.dims == dims, f"{name}: unexpected dimensions {variable.dims}")
        require(variable.attrs.get("units") in units, f"{name}: unexpected units {variable.attrs.get('units')!r}")


@dataclass
class Grid:
    lat: np.ndarray
    lon: np.ndarray
    lat_indices: np.ndarray
    lon_indices: np.ndarray
    wrap: bool

    @classmethod
    def from_dataset(cls, dataset: xr.Dataset, *, global_grid: bool = False) -> Grid:
        raw_lat = dataset[LAT]
        raw_lon = dataset[LON]
        require(raw_lat.dims == (LAT,) and raw_lat.attrs.get("units") == "degrees_north", "Invalid ERA5 latitude axis")
        require(raw_lon.dims == (LON,) and raw_lon.attrs.get("units") == "degrees_east", "Invalid ERA5 longitude axis")
        wrapped_lon = (raw_lon.values + 180) % 360 - 180
        lat_indices = np.argsort(-raw_lat.values, kind="stable")
        lon_indices = np.argsort(wrapped_lon, kind="stable")
        lat = raw_lat.values[lat_indices]
        lon = wrapped_lon[lon_indices]
        expected_lat = np.arange(90, -90.125, -0.25) if global_grid else np.arange(45, 4.875, -0.25)
        expected_lon = np.arange(-180, 180, 0.25) if global_grid else np.arange(100, 145.125, 0.25)
        require(np.array_equal(lat, expected_lat) and np.array_equal(lon, expected_lon), "ERA5 grid differs from requested coverage and 0.25° intervals")
        stride = slice(None, None, 2) if global_grid else slice(None)
        return cls(lat[stride], lon[stride], lat_indices[stride], lon_indices[stride], global_grid)

    @property
    def spec(self) -> dict[str, int | float | bool]:
        return {
            "lon0": float(self.lon[0]), "lat0": float(self.lat[0]),
            "dx": float(self.lon[1] - self.lon[0]), "dy": float(self.lat[1] - self.lat[0]),
            "nx": int(self.lon.size), "ny": int(self.lat.size), "wrap": self.wrap,
        }

    def extract(self, frame: xr.Dataset, field: str) -> np.ndarray:
        return frame[field].values[np.ix_(self.lat_indices, self.lon_indices)]


@dataclass
class FieldStats:
    finite: int = 0
    missing: int = 0
    minimum: float | None = None
    maximum: float | None = None

    def add(self, values: np.ndarray) -> None:
        require(not np.isinf(values).any(), "Infinite ERA5 grid value")
        valid = values[np.isfinite(values)]
        self.finite += valid.size
        self.missing += values.size - valid.size
        if valid.size:
            local_min, local_max = float(valid.min()), float(valid.max())
            self.minimum = local_min if self.minimum is None else min(self.minimum, local_min)
            self.maximum = local_max if self.maximum is None else max(self.maximum, local_max)


def write_checked(path: Path, payload: bytes, validate_only: bool) -> None:
    if path.is_file() and path.read_bytes() == payload:
        return
    require(not validate_only, f"Generated asset missing or mismatched: {path}")
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", suffix=".tmp", delete=False) as pending:
        temporary = Path(pending.name)
        pending.write(payload)
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def json_bytes(contents: dict) -> bytes:
    return (json.dumps(contents, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")


@dataclass
class Publication:
    key: str
    grid: Grid
    fields: dict[str, str]
    utc_times: np.ndarray
    raw_step: float
    step_hours: int
    source: str
    output: Path
    validate_only: bool
    statistics: dict[str, FieldStats] = field(init=False)
    below_ground: int = 0
    missing_surface_pressure: int = 0
    sample_count: int = 0
    verification_error: float = 0

    def __post_init__(self) -> None:
        self.statistics = {name: FieldStats() for name in self.fields}

    @property
    def browser_entry(self) -> dict:
        return {
            "grid": self.grid.spec,
            "times": [str(value) + "Z" for value in self.utc_times.astype("datetime64[s]")],
            "fields": list(self.fields),
            "units": {name: FIELD_UNITS[name] for name in self.fields},
            "filePattern": f"{self.key}/{{index}}.f32",
            "timeStepHours": self.step_hours,
            "source": self.source,
        }

    @property
    def quality(self) -> dict:
        entry = self.browser_entry
        return {
            "source": self.source,
            "source_grid_spacing_degrees": self.raw_step,
            "browser_grid": self.grid.spec,
            "time_coverage_utc": [entry["times"][0], entry["times"][-1]],
            "step_hours": self.step_hours,
            "frames": len(self.utc_times),
            "bytes_per_frame": len(self.fields) * self.grid.lat.size * self.grid.lon.size * 4,
            "fields": {name: {"units": FIELD_UNITS[name], **vars(stats)} for name, stats in self.statistics.items()},
            "below_ground_cells": self.below_ground,
            "cells_missing_surface_pressure": self.missing_surface_pressure,
            "sampled_float_values": self.sample_count,
            "max_sample_abs_difference": self.verification_error,
        }

    def frame(self, index: int, values: dict[str, np.ndarray], expected: dict[str, np.ndarray], rows: np.ndarray, cols: np.ndarray) -> None:
        arrays = np.asarray([values[name] for name in self.fields], dtype="<f4", order="C")
        path = self.output / self.key / f"{index}.f32"
        write_checked(path, arrays.tobytes(), self.validate_only)
        decoded = np.fromfile(path, dtype="<f4").reshape(arrays.shape)
        for i, name in enumerate(self.fields):
            self.statistics[name].add(decoded[i])
            observed = decoded[i, rows, cols]
            reference = expected[name].astype("<f4")
            if not np.allclose(observed, reference, rtol=2e-7, atol=2e-7, equal_nan=True):
                raise ValueError(f"{path.name}: sampled {name} values differ from NetCDF values")
            finite = np.isfinite(reference)
            self.sample_count += reference.size
            if finite.any():
                self.verification_error = max(self.verification_error, float(np.max(np.abs(observed[finite] - reference[finite]))))


def sample_indices(grid: Grid, rng: np.random.Generator) -> tuple[np.ndarray, np.ndarray]:
    ny, nx = len(grid.lat), len(grid.lon)
    rows = np.concatenate(([0, ny-1, ny//2, 0, ny-1], rng.integers(ny, size=15)))
    cols = np.concatenate(([0, nx-1, nx//2, nx-1, 0], rng.integers(nx, size=15)))
    return rows, cols


def raw_samples(frame: xr.Dataset, name: str, grid: Grid, rows: np.ndarray, cols: np.ndarray) -> np.ndarray:
    return frame[name].values[grid.lat_indices[rows], grid.lon_indices[cols]]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", type=Path, default=ROOT)
    parser.add_argument("--validate-only", action="store_true", help="Compare existing browser assets against raw inputs without writing")
    args = parser.parse_args()
    project = args.project.resolve()
    raw = project / "data/raw/era5"
    output = project / "public/data/era5"
    rng = np.random.default_rng(2718)
    publications = {}

    with ExitStack() as stack:
        global_nc = stack.enter_context(open_era5(raw / "era5_global_10m_wind_20230727.nc"))
        instantaneous = stack.enter_context(open_era5(raw / "era5_doksuri_single_levels_instant_20230720_20230730.nc"))
        accumulation = stack.enter_context(open_era5(raw / "era5_doksuri_single_levels_accum_20230720_20230730.nc"))
        pressure = stack.enter_context(open_era5(raw / "era5_doksuri_pressure_levels_20230724_20230728.nc"))

        standard_dimensions = (TIME, LAT, LON)
        check_fields(global_nc, {"u10": WIND_UNITS, "v10": WIND_UNITS}, standard_dimensions)
        check_fields(instantaneous, {"u10": WIND_UNITS, "v10": WIND_UNITS, "msl": ("Pa",), "sp": ("Pa",), "sst": ("K",), "tcc": ("(0 - 1)", "1")}, standard_dimensions)
        check_fields(accumulation, {"tp": ("m",)}, standard_dimensions)
        require(accumulation["tp"].attrs.get("GRIB_stepType") == "accum", "Expected ERA5 total precipitation accumulation")
        check_fields(pressure, {"u": WIND_UNITS, "v": WIND_UNITS, "z": ("m**2 s**-2", "m2 s-2")}, (TIME, LEVEL, LAT, LON))
        require(pressure[LEVEL].attrs.get("units") == "hPa" and set(pressure[LEVEL].values) == set(PRESSURE_LEVELS), "Unexpected ERA5 pressure levels")

        global_times = hours("2023-07-27", "2023-07-28", 6)
        regional_times = hours("2023-07-20", "2023-07-31")
        pressure_times = hours("2023-07-24", "2023-07-29", 3)
        require(np.array_equal(timestamps(global_nc), global_times), "Unexpected ERA5 global UTC timestamps")
        require(np.array_equal(timestamps(instantaneous), regional_times), "Incomplete ERA5 single-level UTC coverage")
        require(np.array_equal(timestamps(accumulation), regional_times), "ERA5 precipitation times do not match other single-level fields")
        pressure_raw_times = timestamps(pressure)
        require(np.isin(pressure_times, pressure_raw_times).all(), "Incomplete ERA5 three-hour pressure UTC coverage")
        require(np.array_equal(pressure_raw_times, pressure_times) or np.array_equal(pressure_raw_times, hours("2023-07-24", "2023-07-29")), "Unexpected ERA5 pressure timestamps")

        global_grid = Grid.from_dataset(global_nc, global_grid=True)
        surface_grid = Grid.from_dataset(instantaneous)
        precip_grid = Grid.from_dataset(accumulation)
        pressure_grid = Grid.from_dataset(pressure)
        global_fields = {"u": "u10", "v": "v10"}
        global_data = Publication("global", global_grid, global_fields, global_times, 0.25, 6, "Google Research ARCO-ERA5 / Copernicus C3S", output, args.validate_only)
        regional_data = Publication("regional", surface_grid, SURFACE_FIELDS, regional_times, 0.25, 1, "ERA5 single levels / Copernicus C3S", output, args.validate_only)
        publications.update({"global": global_data, "regional": regional_data})
        for level in PRESSURE_LEVELS:
            publications[str(level)] = Publication(str(level), pressure_grid, PRESSURE_FIELDS, pressure_times, 0.25, 3, "ERA5 pressure levels / Copernicus C3S", output, args.validate_only)

        for index in range(len(global_times)):
            frame = global_nc.isel({TIME: index})
            rows, cols = sample_indices(global_grid, rng)
            fields = {name: global_grid.extract(frame, source) for name, source in global_fields.items()}
            expected = {name: raw_samples(frame, source, global_grid, rows, cols) for name, source in global_fields.items()}
            global_data.frame(index, fields, expected, rows, cols)

        for index in range(len(regional_times)):
            instant_frame = instantaneous.isel({TIME: index})
            accum_frame = accumulation.isel({TIME: index})
            rows, cols = sample_indices(surface_grid, rng)
            fields = {name: surface_grid.extract(instant_frame, source) for name, source in SURFACE_FIELDS.items() if name != "precip"}
            expected = {name: raw_samples(instant_frame, source, surface_grid, rows, cols) for name, source in SURFACE_FIELDS.items() if name != "precip"}
            fields["precip"] = precip_grid.extract(accum_frame, "tp") * 1000
            expected["precip"] = raw_samples(accum_frame, "tp", precip_grid, rows, cols).astype(np.float64) * 1000
            regional_data.frame(index, fields, expected, rows, cols)

        for index, timestamp in enumerate(pressure_times):
            time = timestamp.astype("datetime64[ns]")
            pressure_frame = pressure.sel({TIME: time})
            surface_frame = instantaneous.sel({TIME: time})
            surface_pressure = surface_grid.extract(surface_frame, "sp")
            for level in PRESSURE_LEVELS:
                publication = publications[str(level)]
                frame = pressure_frame.sel({LEVEL: level})
                fields = {name: pressure_grid.extract(frame, source) for name, source in PRESSURE_FIELDS.items()}
                fields["height"] = fields["height"].astype(np.float64) / G0
                below = surface_pressure < level * 100
                surface_missing = ~np.isfinite(surface_pressure)
                publication.below_ground += int(np.count_nonzero(below))
                publication.missing_surface_pressure += int(np.count_nonzero(surface_missing))
                for values in fields.values():
                    values[below | surface_missing] = np.nan

                rows, cols = sample_indices(pressure_grid, rng)
                expected = {name: raw_samples(frame, source, pressure_grid, rows, cols) for name, source in PRESSURE_FIELDS.items()}
                expected["height"] = expected["height"].astype(np.float64) / G0
                source_surface = raw_samples(surface_frame, "sp", surface_grid, rows, cols)
                for values in expected.values():
                    values[(source_surface < level * 100) | ~np.isfinite(source_surface)] = np.nan
                publication.frame(index, fields, expected, rows, cols)

    for name, bounds in {"mslp": (85_000, 110_000), "sp": (30_000, 110_000), "precip": (0, 500), "cloud": (0, 1), "sst": (260, 325)}.items():
        stats = regional_data.statistics[name]
        require(stats.minimum is not None and bounds[0] <= stats.minimum <= stats.maximum <= bounds[1], f"{name}: ERA5 values outside plausible bounds")
    for publication in publications.values():
        for name in ("u", "v"):
            stats = publication.statistics[name]
            require(stats.minimum is not None and -150 <= stats.minimum <= stats.maximum <= 150, f"{publication.key}/{name}: implausible wind range")

    index_document = {
        "version": 1,
        "binaryFormat": "Float32 little-endian; planar field order; rows north to south; NaN missing",
        "datasets": {item.key: item.browser_entry for item in publications.values()},
    }
    quality = {
        "status": "passed",
        "precipitation": {"source": ERA5_DOC, "method": "ERA5 total precipitation is the one-hour accumulation ending at valid_time. Multiply metres of water equivalent by 1000 for millimetres. The 00 UTC accumulation covers the preceding day’s final hour."},
        "pressure": {"gravity_m_s2": G0, "method": "Divide geopotential by standard gravity for geopotential height. Mark pressure-layer cells missing when surface pressure is lower than level pressure or missing at the same hour and grid cell."},
        "global_downsampling": "Retain source values at coincident 0.5° nodes, every second longitude and latitude. Retain both poles and one longitude sample at the seam.",
        "expected_missing": "Sea surface temperature retains its native mask. Pressure layers mask below-surface cells; no missing values are filled with zero.",
        "datasets": {item.key: item.quality for item in publications.values()},
    }
    write_checked(output / "index.json", json_bytes(index_document), args.validate_only)
    write_checked(project / "data/processed/era5_quality.json", json_bytes(quality), args.validate_only)
    action = "Verified" if args.validate_only else "Exported and verified"
    print(f"{action} {sum(len(dataset.utc_times) for dataset in publications.values())} ERA5 frames, {sum(dataset.sample_count for dataset in publications.values()):,} sampled values")


if __name__ == "__main__":
    main()
