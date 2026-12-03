"""Build the Storm Atlas tropical cyclone archive from the local IBTrACS v04r01 CSV."""

import argparse
from collections import Counter, defaultdict
import csv
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
import random
from tempfile import NamedTemporaryFile


PROJECT = Path(__file__).resolve().parents[2]
REQUIRED = {
    "SID", "SEASON", "BASIN", "NAME", "ISO_TIME", "LAT", "LON", "NATURE",
    "WMO_WIND", "WMO_PRES", "WMO_AGENCY", "USA_WIND", "USA_PRES",
    "TRACK_TYPE", "STORM_SPEED", "STORM_DIR",
}
POINT_FIELDS = [
    "time", "lat", "lon", "wind", "pressure", "wmoWind", "wmoPressure",
    "wmoAgency", "nature", "trackType", "speed", "direction",
]
PRIORITY = {"main": 0, "US-PROVISIONAL": 1, "PROVISIONAL": 2}
TROPICAL = {"TS", "SS"}
MISSING_NAMES = {"", "UNNAMED", "NOT_NAMED", "NONAME"}


def timestamp(text):
    """IBTrACS ISO_TIME has an implicit UTC timezone."""
    return int(datetime.fromisoformat(text).replace(tzinfo=timezone.utc).timestamp() * 1000)


def normalize_longitude(lon):
    return round((lon + 180) % 360 - 180, 8)


def nullable_number(text):
    if not text.strip():
        return None
    value = float(text)
    if not math.isfinite(value):
        raise ValueError(f"Invalid numeric IBTrACS value {text!r}")
    return int(value) if value.is_integer() else value


def category(wind):
    if wind is None:
        return "NA"
    for threshold, label in [(137, "C5"), (113, "C4"), (96, "C3"), (83, "C2"), (64, "C1"), (34, "TS")]:
        if wind >= threshold:
            return label
    return "TD"


def save_json(path, contents):
    """Write complete, deterministic JSON with no special IEEE-754 values."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(
        dir=path.parent, prefix=f".{path.name}.", suffix=".tmp", delete=False,
        mode="w", encoding="utf-8", newline="\n",
    ) as temporary:
        temporary_path = Path(temporary.name)
        try:
            json.dump(contents, temporary, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            temporary.write("\n")
        except Exception:
            temporary.close()
            temporary_path.unlink(missing_ok=True)
            raise
    try:
        temporary_path.replace(path)
    finally:
        temporary_path.unlink(missing_ok=True)


def load_observations(source, first_year, last_year, quality):
    """Read positions without changing the original archive or mixing track types."""
    observations = defaultdict(lambda: defaultdict(list))
    with source.open(newline="", encoding="utf-8-sig") as source_file:
        if source_file.read(1) == "<":
            raise ValueError("IBTrACS source is HTML")
        source_file.seek(0)
        rows = csv.DictReader(source_file)
        if not REQUIRED.issubset(rows.fieldnames or []):
            raise ValueError(f"IBTrACS required columns missing: {REQUIRED - set(rows.fieldnames or [])}")
        units = next(rows)
        expected_units = {
            "LAT": "degrees_north", "LON": "degrees_east", "USA_WIND": "kts", "WMO_WIND": "kts",
            "USA_PRES": "mb", "WMO_PRES": "mb", "STORM_SPEED": "kts", "STORM_DIR": "degrees",
        }
        for field, expected in expected_units.items():
            if units[field].strip() != expected:
                raise ValueError(f"Unexpected IBTrACS unit in {field}: {units[field]!r}")
        for row in rows:
            quality["raw_rows"] += 1
            date = row["ISO_TIME"]
            year = int(date[:4])
            if year < first_year or year > last_year:
                quality["out_of_calendar_range"] += 1
                continue
            track_type = row["TRACK_TYPE"].strip()
            if "spur" in track_type.lower():
                quality["spur_points_excluded"] += 1
                continue
            if track_type not in PRIORITY:
                raise ValueError(f"Unexpected IBTrACS track type {track_type!r}")
            sid = row["SID"].strip()
            if not sid:
                raise ValueError(f"Missing IBTrACS SID on row {rows.line_num}")
            lat = nullable_number(row["LAT"])
            source_lon = nullable_number(row["LON"])
            if lat is None or source_lon is None:
                quality["missing_position_rows"] += 1
                continue
            if not -90 <= lat <= 90 or not -360 <= source_lon <= 360:
                raise ValueError(f"Coordinate outside valid range at {sid} {date}: {lat}, {source_lon}")
            if not -180 <= source_lon < 180:
                quality["normalized_longitude_rows"] += 1
            point = [
                timestamp(date), lat, normalize_longitude(source_lon),
                nullable_number(row["USA_WIND"]), nullable_number(row["USA_PRES"]),
                nullable_number(row["WMO_WIND"]), nullable_number(row["WMO_PRES"]),
                row["WMO_AGENCY"].strip() or None, row["NATURE"].strip() or None, track_type,
                nullable_number(row["STORM_SPEED"]), nullable_number(row["STORM_DIR"]),
            ]
            observations[sid][track_type].append((
                point, row["NAME"].strip(), row["BASIN"].strip(), int(row["SEASON"]), source_lon,
            ))
    return observations


def deduplicate(records, quality):
    """Prefer duplicate timestamps with usable US winds, US pressure and WMO values."""
    unique = {}
    for record in records:
        point = record[0]
        earlier = unique.get(point[0])
        if earlier is None:
            unique[point[0]] = record
            continue
        quality["duplicate_times_excluded"] += 1
        fields = (3, 4, 5, 6)
        if tuple(point[i] is not None for i in fields) > tuple(earlier[0][i] is not None for i in fields):
            unique[point[0]] = record
    return sorted(unique.values(), key=lambda record: record[0][0])


def circular_mean(bearings):
    if not bearings:
        return None
    x = math.fsum(math.sin(math.radians(value)) for value in bearings)
    y = math.fsum(math.cos(math.radians(value)) for value in bearings)
    if math.hypot(x, y) < len(bearings) * 1e-8:
        return None
    return round(math.degrees(math.atan2(x, y)) % 360, 2) % 360


def create_tracks(observations, quality):
    sample_candidates = defaultdict(list)
    seam_candidates = []
    missing_candidates = []
    sample_random = random.Random(20230727)
    results = defaultdict(list)
    summaries = []
    for sid, by_type in observations.items():
        track_type = min(by_type, key=PRIORITY.__getitem__)
        quality["lower_priority_points_excluded"] += sum(
            len(records) for label, records in by_type.items() if label != track_type
        )
        records = deduplicate(by_type[track_type], quality)
        points = [record[0] for record in records]
        eligible = [record for record in records if record[0][8] in TROPICAL]
        if not eligible:
            quality["no_tropical_or_subtropical_phase_sids_excluded"] += 1
            continue
        genesis, _, basin, season, _ = eligible[0]
        date = datetime.fromtimestamp(genesis[0] / 1000, timezone.utc)
        # Counter ordering breaks tied name counts in favor of the first archived record.
        names = Counter(record[1] for record in records if record[1].upper() not in MISSING_NAMES)
        name = names.most_common(1)[0][0] if names else "UNNAMED"
        winds = [record[0][3] for record in eligible if record[0][3] is not None]
        pressures = [record[0][4] for record in eligible if record[0][4] is not None]
        directions = [
            record[0][11] for record in eligible
            if record[0][10] is not None and record[0][10] > 0 and record[0][11] is not None
        ]
        max_wind = max(winds, default=None)
        summary = {
            "sid": sid, "name": name, "year": date.year, "season": season, "month": date.month,
            "basin": basin or "UNK", "category": category(max_wind), "maxWind": max_wind,
            "minPressure": min(pressures, default=None),
            "durationHours": round((points[-1][0] - points[0][0]) / 3_600_000, 4),
            "meanDirection": circular_mean(directions),
            "genesisLon": genesis[2], "genesisLat": genesis[1],
            "start": points[0][0], "end": points[-1][0], "pointCount": len(points),
            "provisional": track_type != "main",
        }
        summaries.append(summary)
        results[date.year].append({"sid": sid, "points": points})
        quality["retained_points"] += len(points)
        quality["missing_usa_wind_points"] += sum(point[3] is None for point in points)
        quality["missing_usa_pressure_points"] += sum(point[4] is None for point in points)
        quality["winds_missing_for_intensity_sids"] += max_wind is None
        quality["provisional_sids"] += summary["provisional"]
        quality["season_year_disagreements"] += summary["season"] != summary["year"]
        quality["antimeridian_segments"] += sum(
            abs(right[2] - left[2]) > 180 for left, right in zip(points, points[1:])
        )
        if (date.year - 1980) % 5 == 0:
            sample_candidates[date.year].append((summary, sample_random.choice(records)))
        if source_seam := next((record for record in records if abs(record[4]) >= 180), None):
            seam_candidates.append((summary, source_seam))
        if missing := next((record for record in eligible if record[0][3] is None), None):
            missing_candidates.append((summary, missing))
    chosen = []
    for candidates in sample_candidates.values():
        chosen.extend(sample_random.sample(candidates, min(10, len(candidates))))
    for candidates in [seam_candidates, missing_candidates]:
        chosen.extend(sample_random.sample(candidates, min(6, len(candidates))))
    samples = []
    sample_keys = set()
    for summary, sample in chosen:
        point, _, _, _, source_lon = sample
        key = (summary["sid"], point[0])
        if key in sample_keys:
            continue
        sample_keys.add(key)
        samples.append({
            "sid": summary["sid"], "genesis_year": summary["year"],
            "utc": datetime.fromtimestamp(point[0] / 1000, timezone.utc).isoformat(),
            "source_lat": point[1], "source_lon": source_lon, "output_lon": point[2],
            "usa_wind_kt": point[3], "usa_pressure_hpa": point[4],
        })
    return summaries, results, samples


def validate_output(source, output, audit):
    """Read serialized data back and compare representative raw positions and intensities."""
    with (output / "index.json").open(encoding="utf-8") as stream:
        index = json.load(stream)
    indexed = {storm["sid"]: storm for storm in index["storms"]}
    if len(indexed) != len(index["storms"]):
        raise ValueError("Duplicate SID in frontend archive index")
    years = set(index["years"])
    if any(storm["year"] not in years for storm in indexed.values()):
        raise ValueError("Invalid genesis year in archive index")
    seen = set()
    frontend_points = 0
    sample_keys = {
        (sample["sid"], timestamp(sample["utc"].replace("+00:00", ""))): sample
        for sample in audit["samples"]
    }
    found = {}
    for year in index["years"]:
        with (output / f"{year}.json").open(encoding="utf-8") as stream:
            tracks = json.load(stream)["tracks"]
        for track in tracks:
            sid = track["sid"]
            if sid in seen or indexed[sid]["year"] != year:
                raise ValueError(f"Invalid SID/year assignment in frontend data: {sid} / {year}")
            seen.add(sid)
            points = track["points"]
            if len(points) != indexed[sid]["pointCount"]:
                raise ValueError(f"Invalid track length for {sid}")
            for point in points:
                if not -90 <= point[1] <= 90 or not -180 <= point[2] < 180:
                    raise ValueError(f"Invalid normalized coordinate for {sid}")
                key = (sid, point[0])
                if key in sample_keys:
                    found[key] = point
            if any(left[0] >= right[0] for left, right in zip(points, points[1:])):
                raise ValueError(f"Out-of-order or duplicate track times for {sid}")
            frontend_points += len(points)
    if seen != set(indexed) or frontend_points != audit["retained_points"]:
        raise ValueError("Archive count or membership mismatch")
    with source.open(newline="", encoding="utf-8-sig") as source_file:
        rows = csv.DictReader(source_file)
        next(rows)
        sampled_sids = {key[0] for key in sample_keys}
        compared = set()
        for row in rows:
            if row["SID"] not in sampled_sids:
                continue
            key = (row["SID"], timestamp(row["ISO_TIME"]))
            if key not in found:
                continue
            point = found[key]
            if point[9] != row["TRACK_TYPE"].strip():
                continue
            expected = (
                nullable_number(row["LAT"]), normalize_longitude(float(row["LON"])),
                nullable_number(row["USA_WIND"]), nullable_number(row["USA_PRES"]),
            )
            if tuple(point[1:5]) == expected:
                compared.add(key)
    if compared != set(sample_keys):
        raise ValueError(f"Source cross-check failed for {len(set(sample_keys) - compared)} points")
    audit["samples_verified"] = len(compared)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=PROJECT / "data/raw/ibtracs/ibtracs.since1980.list.v04r01.csv")
    parser.add_argument("--output", type=Path, default=PROJECT / "public/data/ibtracs")
    parser.add_argument("--audit", type=Path, default=PROJECT / "data/processed/ibtracs_quality.json")
    args = parser.parse_args()
    first_year, last_year = 1980, 2025
    quality = Counter()
    observations = load_observations(args.source, first_year, last_year, quality)
    summaries, tracks, samples = create_tracks(observations, quality)
    summaries.sort(key=lambda storm: (storm["year"], storm["start"], storm["sid"]))
    doksuri = [storm for storm in summaries if storm["name"] == "DOKSURI" and storm["year"] == 2023]
    if len(doksuri) != 1:
        raise ValueError("Expected exactly one DOKSURI with 2023 UTC genesis")
    years = list(range(first_year, last_year + 1))
    for year in years:
        save_json(args.output / f"{year}.json", {
            "year": year, "tracks": sorted(tracks[year], key=lambda track: track["sid"]),
        })
    save_json(args.output / "index.json", {
        "version": "v04r01", "years": years, "doksuriSid": doksuri[0]["sid"],
        "fields": POINT_FIELDS, "storms": summaries,
    })
    with args.source.open("rb") as stream:
        source_sha = hashlib.file_digest(stream, "sha256").hexdigest()
    for key in (
        "raw_rows", "out_of_calendar_range", "spur_points_excluded", "missing_position_rows",
        "normalized_longitude_rows", "lower_priority_points_excluded", "duplicate_times_excluded",
        "no_tropical_or_subtropical_phase_sids_excluded", "retained_points", "missing_usa_wind_points",
        "missing_usa_pressure_points", "winds_missing_for_intensity_sids", "provisional_sids",
        "season_year_disagreements", "antimeridian_segments",
    ):
        quality[key] = quality[key]
    audit = {
        "source_file": args.source.name, "source_sha256": source_sha,
        "source_url": "https://www.ncei.noaa.gov/products/international-best-track-archive",
        "citation_doi": "10.25921/82ty-9e16", "version": "v04r01",
        "time_basis": "UTC; observations outside 1980–2025 removed; archive lifecycle may be clipped at the boundary",
        "storm_definition": "One SID with at least one tropical (TS) or subtropical (SS) observation. Select main, then US-PROVISIONAL then PROVISIONAL; exclude all spur variants.",
        "genesis_definition": "First tropical or subtropical observation; assign its UTC calendar year, UTC month, position and basin. Preserve source SEASON separately.",
        "intensity_definition": "Maximum USA_WIND (one minute; kt) and minimum USA_PRES (hPa) during tropical or subtropical phase. WMO quantities stored separately, no imputation.",
        "duration_definition": "Elapsed time between earliest and latest archived observations retained for the SID.",
        "direction_definition": "Per-storm circular mean of the reported heading during moving tropical or subtropical observations.",
        **quality, "retained_sids": len(summaries),
        "by_year": dict(sorted(Counter(storm["year"] for storm in summaries).items())),
        "by_basin": dict(sorted(Counter(storm["basin"] for storm in summaries).items())),
        "provisional_by_year": dict(sorted(Counter(storm["year"] for storm in summaries if storm["provisional"]).items())),
        "doksuri": doksuri[0], "samples": samples,
    }
    validate_output(args.source, args.output, audit)
    save_json(args.audit, audit)
    print(f"IBTrACS: {len(summaries)} SIDs, {quality['retained_points']} positions, "
          f"{audit['samples_verified']} source samples checked; DOKSURI {doksuri[0]['sid']}.")


if __name__ == "__main__":
    main()

