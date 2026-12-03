"""Build auditable 6-hour accumulated cyclone energy from local IBTrACS v04r01."""

import argparse
import csv
from collections import Counter, defaultdict
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path

if __package__:
    from .ibtracs import POINT_FIELDS, PROJECT, TROPICAL, normalize_longitude, nullable_number, save_json, timestamp
else:
    from ibtracs import POINT_FIELDS, PROJECT, TROPICAL, normalize_longitude, nullable_number, save_json, timestamp


SOURCE = PROJECT / "data/raw/ibtracs/ibtracs.since1980.list.v04r01.csv"
ARCHIVE = PROJECT / "public/data/ibtracs"
AUDIT = PROJECT / "data/processed/ace_quality.json"
SYNOPTIC_HOURS = ("00:00:00", "06:00:00", "12:00:00", "18:00:00")
STEP_MS = 6 * 60 * 60 * 1_000
MIN_WIND_KT = 34
SCALE = 10_000
WIND_FLAGS = {"O", "V"}
DECIDED_NON_TROPICAL = {"DS", "ET"}
COUNTS = (
    "evaluatedSlots", "scoringSlots", "missingWindSlots", "unverifiedWindSlots",
    "uncertainPhaseSlots", "missingSynopticSlots",
)
GAPS = COUNTS[2:]
METHOD = {
    "formula": "sum(USA_WIND^2) / 10000 at exact 00, 06, 12, 18 UTC; threshold >=34 kt",
    "wind": "IBTrACS USA_WIND alone (1-minute maximum sustained surface wind, kt). "
            "Only original intensity flags O or V in the first IFLAG character; no project interpolation or substitution.",
    "phase": "IBTrACS combined NATURE TS (tropical) and SS (subtropical) are eligible. "
             "The 34-kt threshold also applies to TS/SS and unnamed systems. DS and ET do not contribute.",
    "observedYear": "Each accepted synoptic observation is attributed to its UTC calendar year. "
                    "December–January tracks contribute to each calendar year as appropriate.",
    "pointBasin": "The audit uses raw IBTrACS BASIN at the synoptic time; absent slots have no known basin (UNK). "
                  "The frontend basin filter selects a storm's genesis cohort, not a synoptic-position basin.",
    "archiveSeason": "The input track's declared IBTrACS SEASON is kept separate from both UTC genesis and observation years. "
                     "Audit season groups sum only within the archive's 1980–2025 observation window.",
    "trackSelection": "Uses the existing canonical SID and track observations, with priority "
                      "main > US-PROVISIONAL > PROVISIONAL. The same SID and time contribute at most once; spur tracks are excluded.",
    "coverage": "A numeric partial value is the sum of known accepted terms and a lower bound for omitted eligible terms, "
                "conditional on the archived tracks, source values and phase rule. Zero requires at least one evaluated eligible wind. "
                "Null means no such wind is available, including short tracks without an eligible synoptic observation. "
                "Known subthreshold winds count as covered; undocumented synoptic times inside the selected track span, "
                "missing USA wind, non-original USA intensity, and undetermined storm phase are distinct.",
    "phaseUncertainty": "An unclassified or mixed phase is counted as unresolved when an original USA wind below 34 kt "
                        "cannot rule out an ACE contribution. Such rows are never scored.",
    "scope": "1980–2025 UTC observations on displayed IBTrACS SIDs only. Provisional tracks are counted separately. "
             "Coverage describes the retained tracks, not omissions or uncertainty outside their archived spans. "
             "This derived series is distinct from agency season statistics and omits missing or unresolved terms.",
    "sources": {
        "definition": "https://www.cpc.ncep.noaa.gov/products/outlooks/Background.html",
        "subtropical_definition": "https://www.aoml.noaa.gov/hrd/tcfaq/F2.html",
        "columns": "https://www.ncei.noaa.gov/sites/default/files/2025-09/IBTrACS_v04r01_column_documentation.pdf",
        "technical": "https://www.ncei.noaa.gov/sites/default/files/2025-04/IBTrACS_version4r01_Technical_Details.pdf",
        "ibtracs_doi": "https://doi.org/10.25921/82ty-9e16",
    },
}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def read_archive(archive):
    """Validate each SID, point layout and retained chronological series."""
    index = read_json(archive / "index.json")
    if index["fields"] != POINT_FIELDS or index["years"] != list(range(1980, 2026)):
        raise ValueError("Unexpected IBTrACS fields or calendar years; rebuild IBTrACS first.")
    summaries = {storm["sid"]: storm for storm in index["storms"]}
    if len(summaries) != len(index["storms"]):
        raise ValueError("Duplicate archive SID")
    tracks = {}
    for year in index["years"]:
        payload = read_json(archive / f"{year}.json")
        if payload["year"] != year:
            raise ValueError(f"Year archive mismatch: {year}")
        for track in payload["tracks"]:
            sid = track["sid"]
            points = track["points"]
            summary = summaries[sid]
            if (sid in tracks or summary["year"] != year or len(points) != summary["pointCount"]
                    or not points or any(left[0] >= right[0] for left, right in zip(points, points[1:]))
                    or len({point[9] for point in points}) != 1 or "spur" in points[0][9].lower()):
                raise ValueError(f"Unexpected selected track for {sid}")
            tracks[sid] = points
    if set(tracks) != set(summaries):
        raise ValueError("Archive summaries and tracks do not contain the same SIDs")
    return index, summaries, tracks


def selected_source_metadata(source, tracks, years):
    """Recover BASIN and the USA IFLAG only for each exact selected archive row."""
    expected = {
        (sid, point[0]): point for sid, points in tracks.items()
        for point in points if point[0] % STEP_MS == 0
    }
    metadata = {}
    needed = {
        "SID", "ISO_TIME", "LAT", "LON", "USA_WIND", "USA_PRES", "WMO_WIND", "WMO_PRES", "WMO_AGENCY",
        "NATURE", "TRACK_TYPE", "STORM_SPEED", "STORM_DIR", "BASIN", "IFLAG",
    }
    year_strings = {str(year) for year in years}
    with source.open(newline="", encoding="utf-8-sig") as input_file:
        records = csv.DictReader(input_file)
        if not needed.issubset(records.fieldnames or []):
            raise ValueError("Missing columns in raw IBTrACS or an invalid CSV")
        if next(records)["USA_WIND"].strip() != "kts":
            raise ValueError("USA_WIND unit is not 'kts'")
        for row in records:
            sid = row["SID"].strip()
            date = row["ISO_TIME"]
            if sid not in tracks or date[:4] not in year_strings or date[11:] not in SYNOPTIC_HOURS:
                continue
            key = (sid, timestamp(date))
            retained = expected.get(key)
            lon = nullable_number(row["LON"])
            if retained is None or lon is None or row["TRACK_TYPE"].strip() != retained[9]:
                continue
            values = [
                nullable_number(row["LAT"]), normalize_longitude(lon),
                nullable_number(row["USA_WIND"]), nullable_number(row["USA_PRES"]),
                nullable_number(row["WMO_WIND"]), nullable_number(row["WMO_PRES"]),
                row["WMO_AGENCY"].strip() or None, row["NATURE"].strip() or None, row["TRACK_TYPE"].strip(),
                nullable_number(row["STORM_SPEED"]), nullable_number(row["STORM_DIR"]),
            ]
            if values != retained[1:]:
                continue
            if retained[3] is not None and not 0 <= retained[3] <= 300:
                raise ValueError(f"USA_WIND outside published range at {sid} {date}")
            value = (row["BASIN"].strip() or "UNK", row["IFLAG"].strip()[:1])
            if key in metadata and metadata[key] != value:
                raise ValueError(f"Conflicting basin or USA intensity flags for selected row {sid} {date}")
            metadata[key] = value
    if len(metadata) != len(expected):
        unmatched = next(iter(expected.keys() - metadata.keys()))
        raise ValueError(f"Raw and frontend data disagree for {len(expected) - len(metadata)} synoptic records; example: {unmatched}")
    return metadata


def attribute(sym_time):
    return datetime.fromtimestamp(sym_time / 1000, timezone.utc).year


def measure(points, raw_metadata, genesis_year):
    """Return counts partitioned by synoptic UTC year, and by actual raw basin."""
    synoptic = {point[0]: point for point in points if point[0] % STEP_MS == 0}
    first_synoptic = ((points[0][0] + STEP_MS - 1) // STEP_MS) * STEP_MS
    by_year = defaultdict(Counter)
    by_basin = defaultdict(Counter)
    for date in range(first_synoptic, points[-1][0] + 1, STEP_MS):
        year = attribute(date)
        point = synoptic.get(date)
        if point is None:
            by_year[year]["missingSynopticSlots"] += 1
            by_basin[(year, "UNK")]["missingSynopticSlots"] += 1
            continue

        wind, nature = point[3], point[8]
        basin, flag = raw_metadata[date]
        authentic_wind = wind is not None and flag in WIND_FLAGS
        if nature in DECIDED_NON_TROPICAL:
            continue
        if nature not in TROPICAL:
            if not authentic_wind or wind >= MIN_WIND_KT:
                by_year[year]["uncertainPhaseSlots"] += 1
                by_basin[(year, basin)]["uncertainPhaseSlots"] += 1
            continue

        for counts in (by_year[year], by_basin[(year, basin)]):
            if wind is None:
                counts["missingWindSlots"] += 1
            elif not authentic_wind:
                counts["unverifiedWindSlots"] += 1
            else:
                counts["evaluatedSlots"] += 1
                if wind >= MIN_WIND_KT:
                    counts["scoringSlots"] += 1
                    counts["windSquared"] += wind * wind
    if not by_year:
        by_year[genesis_year] = Counter()
    return by_year, by_basin


def ace_value(counts):
    return round(counts["windSquared"] / SCALE, 6) if counts["evaluatedSlots"] else None


def status(counts):
    if not counts["evaluatedSlots"]:
        return "unavailable"
    return "partial" if any(counts[key] for key in GAPS) else "complete"


def output_counts(counts):
    return {"ace": ace_value(counts), **{field: counts[field] for field in COUNTS}}


def summarize(index, summaries, tracks, source_metadata, source_sha256):
    years = index["years"]
    annual = {year: Counter() for year in years}
    annual_sids = {year: Counter() for year in years}
    basin_rollup = defaultdict(Counter)
    season_rollup = defaultdict(Counter)
    global_rollup = Counter()
    sid_statuses = Counter()
    sid_rows = {}
    cross_year_sids = 0
    cross_basin_sids = 0

    for sid, summary in sorted(summaries.items()):
        points = tracks[sid]
        metadata = {point[0]: source_metadata[(sid, point[0])]
                    for point in points if point[0] % STEP_MS == 0}
        by_year, by_basin = measure(points, metadata, summary["year"])
        sid_rows[sid] = [{"year": year, **output_counts(counts)}
                         for year, counts in sorted(by_year.items())]
        sid_total = Counter()
        for year, counts in by_year.items():
            annual[year].update(counts)
            annual_sids[year][status(counts) + "SidCount"] += 1
            annual_sids[year]["sidCount"] += 1
            annual_sids[year]["provisionalSidCount"] += summary["provisional"]
            sid_total.update(counts)
        for key, counts in by_basin.items():
            basin_rollup[key].update(counts)
        season_rollup[summary["season"]].update(sid_total)
        global_rollup.update(sid_total)
        sid_statuses[status(sid_total)] += 1
        cross_year_sids += len(by_year) > 1
        cross_basin_sids += len({basin for (_, basin), counts in by_basin.items() if counts["scoringSlots"]}) > 1

    counts_attributed_to_basins = Counter()
    for counts in basin_rollup.values():
        counts_attributed_to_basins.update(counts)
    if counts_attributed_to_basins != global_rollup:
        raise ValueError("Observation basin partitions do not sum to the global ACE terms")
    year_totals = {
        str(year): {
            "year": year, **output_counts(annual[year]),
            **{name: annual_sids[year][name] for name in (
                "sidCount", "completeSidCount", "partialSidCount", "unavailableSidCount", "provisionalSidCount",
            )},
        } for year in years
    }
    basin_tallies = defaultdict(dict)
    for (year, basin), counts in sorted(basin_rollup.items()):
        basin_tallies[str(year)][basin] = output_counts(counts)

    catalog = {
        "schemaVersion": 1, "sourceVersion": index["version"], "sourceSha256": source_sha256,
        "unit": "10^4 kt^2", "years": years, "method": METHOD, "bySid": sid_rows, "byYear": year_totals,
    }
    audit = {
        "status": "passed", "source_version": index["version"], "source_sha256": source_sha256,
        "source_observation_matches": len(source_metadata), "unit": catalog["unit"], "method": METHOD,
        "sids": len(sid_rows), "sids_by_coverage": {key: sid_statuses[key] for key in ("complete", "partial", "unavailable")},
        "provisional_sids": sum(storm["provisional"] for storm in summaries.values()),
        "cross_year_sids": cross_year_sids, "cross_basin_scoring_sids": cross_basin_sids,
        "total": output_counts(global_rollup), "by_observation_utc_year": year_totals,
        "by_observation_year_and_basin": dict(basin_tallies),
        "by_declared_archive_season": {str(season): output_counts(counts) for season, counts in sorted(season_rollup.items())},
        "doksuri": {"sid": index["doksuriSid"], "years": sid_rows[index["doksuriSid"]]},
    }
    return catalog, audit


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", type=Path, default=ARCHIVE)
    parser.add_argument("--source", type=Path, default=SOURCE)
    parser.add_argument("--output", type=Path, default=ARCHIVE / "ace.json")
    parser.add_argument("--audit", type=Path, default=AUDIT)
    parser.add_argument("--verify-only", action="store_true", help="recompute and compare saved artifacts without writing")
    args = parser.parse_args()
    index, summaries, tracks = read_archive(args.archive)
    metadata = selected_source_metadata(args.source, tracks, index["years"])
    with args.source.open("rb") as input_file:
        sha = hashlib.file_digest(input_file, "sha256").hexdigest()
    catalog, audit = summarize(index, summaries, tracks, metadata, sha)
    for path, result in ((args.output, catalog), (args.audit, audit)):
        if args.verify_only:
            if read_json(path) != result:
                raise ValueError(f"Saved ACE data differs from verified source: {path}")
        else:
            save_json(path, result)
    print(f"ACE: {audit['sids']} SIDs, {audit['source_observation_matches']} source matches, "
          f"{audit['total']['scoringSlots']} scoring synoptic records; "
          f"DOKSURI {audit['doksuri']['years'][0]['ace']} {catalog['unit']}.")


if __name__ == "__main__":
    main()
