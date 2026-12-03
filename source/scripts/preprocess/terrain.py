"""Create the offline Jinjiang DSM heightmap and a georeferenced local hillshade."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image
import rasterio
from rasterio.crs import CRS
from rasterio.transform import Affine
from rasterio.warp import Resampling, reproject
from rasterio.windows import Window, from_bounds

ROOT = Path(__file__).resolve().parents[2]
DSM_TILE = 'Copernicus_DSM_COG_10_N24_00_E118_00_DEM'
DSM_URL = f'https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com/{DSM_TILE}/{DSM_TILE}.tif'
DSM_HANDBOOK = 'https://dataspace.copernicus.eu/sites/default/files/media/files/2024-06/geo1988-copernicusdem-spe-002_producthandbook_i5.0.pdf'
GEOID_URL = 'https://cdn.proj.org/us_nga_egm08_25.tif'
GEOID_DOCS = 'https://github.com/OSGeo/PROJ-data/blob/master/us_nga/us_nga_README.txt'
GEOID_HALO = (117.90, 23.90, 119.10, 25.10)
GEOGRAPHIC = CRS.from_epsg(4326)
BLOCK_MEAN = 3
FEATHER_DEGREES = 0.018
CREDIT = ('© DLR e.V. 2010–2014 and © Airbus Defence and Space GmbH 2014–2018 '
          'provided under COPERNICUS by the European Union and ESA; all rights reserved')


def file_info(path: Path, project: Path):
    with path.open('rb') as file:
        digest = hashlib.file_digest(file, 'sha256').hexdigest()
    return {'path': path.relative_to(project).as_posix(), 'bytes': path.stat().st_size, 'sha256': digest}


def fetch_geoid(destination: Path):
    # The same bounded, TLS-verified reader already used for the WorldCover COG
    # also avoids GDAL's Windows CA path issue for the PROJ CDN.
    from requests import Session

    sys.path.insert(0, str(ROOT / 'scripts' / 'download'))
    from optional_coast import WorldCoverRangeReader

    with Session() as session, rasterio.Env(GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR'):
        response = session.head(GEOID_URL, timeout=20)
        response.raise_for_status()
        length = int(response.headers['Content-Length'])
        tag = response.headers['ETag']
        if response.headers.get('Accept-Ranges', '').lower() != 'bytes' or not tag.startswith('"'):
            raise ValueError('The PROJ CDN does not advertise a strongly identified range response')
        cache = destination.parent / 'geoid-range' / hashlib.sha256(tag.encode('ascii')).hexdigest()[:12]
        cache.mkdir(parents=True, exist_ok=True)
        readings = []

        def open_cog(path, mode='rb'):
            if not path.endswith('.tif') or 'r' not in mode:
                raise FileNotFoundError(path)
            reader = WorldCoverRangeReader(session, GEOID_URL, cache, length, tag)
            readings.append(reader)
            return reader

        with rasterio.open(GEOID_URL, opener=open_cog) as source:
            if source.crs.to_epsg() != 4979 or source.tags().get('target_crs_epsg_code') != '3855':
                raise ValueError('Unexpected NGA EGM2008 grid identity')
            window = from_bounds(*GEOID_HALO, transform=source.transform)
            left, top = int(np.floor(window.col_off)), int(np.floor(window.row_off))
            right = int(np.ceil(window.col_off + window.width))
            bottom = int(np.ceil(window.row_off + window.height))
            window = Window(left, top, right - left, bottom - top)
            if not 2 < window.width < 80 or not 2 < window.height < 80:
                raise ValueError('Geoid read must stay within the Jinjiang halo')
            values = source.read(1, window=window, masked=True)
            if np.ma.getmaskarray(values).any() or not np.isfinite(values).all():
                raise ValueError('Missing EGM2008 values in the Jinjiang halo')
            profile = dict(driver='GTiff', count=1, dtype='float32', width=window.width, height=window.height,
                           crs=source.crs, transform=source.window_transform(window), compress='deflate')
            block_count = len(set().union(*(reader.blocks for reader in readings)))
            with TemporaryDirectory(prefix='geoid-', dir=destination.parent) as staging:
                target = Path(staging) / destination.name
                with rasterio.open(target, 'w', **profile) as dataset:
                    dataset.write(values.data.astype(np.float32), 1)
                    dataset.update_tags(**source.tags(), source=GEOID_URL, source_etag=tag,
                                        remote_bytes=str(length), range_blocks=str(block_count),
                                        bytes_fetched=str(sum(reader.downloaded_bytes for reader in readings)))
                target.replace(destination)


def smooth_edge(values, transform):
    rows, cols = values.shape
    # Distances to raster edges are evaluated at pixel centers, in degrees.
    dx = np.minimum(np.arange(cols) + 0.5, cols - 0.5 - np.arange(cols)) * transform.a
    dy = np.minimum(np.arange(rows) + 0.5, rows - 0.5 - np.arange(rows)) * abs(transform.e)
    ratio = np.clip(np.minimum(dx[None, :], dy[:, None]) / FEATHER_DEGREES, 0, 1)
    return ratio * ratio * (3 - 2 * ratio)


def make_hillshade(orthometric, transform):
    north_center = transform.f + transform.e * orthometric.shape[0] / 2
    dx = transform.a * 111_195 * np.cos(np.deg2rad(north_center))
    dy = abs(transform.e) * 111_195
    d_south, d_east = np.gradient(orthometric, dy, dx)
    altitude = np.deg2rad(45)
    azimuth = np.deg2rad(315)
    flat_luminance = np.sin(altitude)
    sun_e = np.cos(altitude) * np.sin(azimuth)
    sun_n = np.cos(altitude) * np.cos(azimuth)
    normal = np.sqrt(1 + d_east**2 + d_south**2)
    shade = np.maximum(0, (-d_east * sun_e + d_south * sun_n + flat_luminance) / normal)
    contrast = shade - flat_luminance
    tinted = np.where(contrast >= 0, 248, 5).astype(np.uint8)
    opacity = np.clip(np.abs(contrast) * 490, 0, 192) * smooth_edge(orthometric, transform)
    rgba = np.stack((tinted, tinted, tinted, np.rint(opacity).astype(np.uint8)), axis=-1)
    return Image.fromarray(rgba)


def load_dsm(path: Path):
    with rasterio.open(path) as dataset:
        if (dataset.crs.to_epsg() != 4326 or dataset.width != 3600 or dataset.height != 3600
                or dataset.count != 1 or dataset.transform.b != 0 or dataset.transform.d != 0
                or not np.allclose(dataset.res, (1 / 3600, 1 / 3600), rtol=0, atol=1e-10)
                or not np.allclose(tuple(dataset.bounds), (118, 24, 119, 25), rtol=0, atol=1 / 3600)):
            raise ValueError('Unexpected Copernicus GLO-30 tile shape, coordinates or CRS')
        source = dataset.read(1, masked=True)
        if np.ma.getmaskarray(source).any() or not np.isfinite(source).all():
            raise ValueError('This display heightmap requires complete coverage within the verified DSM tile')
        rows = dataset.height // BLOCK_MEAN
        cols = dataset.width // BLOCK_MEAN
        target_transform = dataset.transform * Affine.scale(BLOCK_MEAN, BLOCK_MEAN)
        reduced = source.data.reshape(rows, BLOCK_MEAN, cols, BLOCK_MEAN).mean(axis=(1, 3), dtype=np.float64)
        return reduced.astype(np.float32), target_transform, tuple(dataset.bounds), values_range(source)


def get_geoid_shift(path, shape, transform):
    correction = np.full(shape, np.nan, dtype=np.float32)
    with rasterio.open(path) as dataset:
        tag = dataset.tags()
        if (dataset.crs.to_epsg() != 4979 or tag.get('target_crs_epsg_code') != '3855'
                or tag.get('source') != GEOID_URL or dataset.count != 1
                or max(dataset.width, dataset.height) > 80
                or not np.allclose(dataset.res, (1 / 24, 1 / 24), rtol=0, atol=1e-10)):
            raise ValueError('The cached geoid is not the verified native-pixel EGM2008 window')
        # Reproject the scalar grid horizontally only. The conversion H + N
        # below applies the vertical datum shift explicitly.
        reproject(source=dataset.read(1), destination=correction, src_transform=dataset.transform,
                  src_crs=GEOGRAPHIC, dst_transform=transform, dst_crs=GEOGRAPHIC,
                  dst_nodata=np.nan, resampling=Resampling.bilinear)
        metadata = {'sourceUrl': GEOID_URL, 'documentationUrl': GEOID_DOCS, 'license': 'Public Domain',
                    'sha256': file_info(path, path.parent)['sha256'], 'sourceETag': tag['source_etag'],
                    'nativeArcMinutes': 2.5, 'bounds': list(dataset.bounds),
                    'rangeBlocks': int(tag['range_blocks']), 'transferredBytes': int(tag['bytes_fetched']),
                    'remoteBytes': int(tag['remote_bytes'])}
    if not np.isfinite(correction).all() or not np.all((-120 <= correction) & (correction <= 120)):
        raise ValueError('Missing or implausible EGM2008 correction within the DSM extent')
    return correction, metadata


def values_range(values):
    return {'min': float(np.min(values)), 'max': float(np.max(values))}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', type=Path, default=ROOT)
    parser.add_argument('--fetch-geoid', action='store_true', help='retrieve the bounded geoid window if absent')
    args = parser.parse_args()
    project = args.project.resolve()
    original = project / 'data' / 'raw' / 'optional' / (DSM_TILE + '.tif')
    geoid_path = project / 'data' / 'intermediate' / 'terrain' / 'egm2008_jinjiang.tif'
    if not geoid_path.exists():
        if not args.fetch_geoid:
            raise FileNotFoundError('The local EGM2008 window is missing. Run terrain.py --fetch-geoid once.')
        geoid_path.parent.mkdir(parents=True, exist_ok=True)
        fetch_geoid(geoid_path)

    orthometric, transform, bounds, source_range = load_dsm(original)
    geoid, geoid_metadata = get_geoid_shift(geoid_path, orthometric.shape, transform)
    ellipsoidal = np.add(orthometric, geoid, dtype=np.float32)
    rows, cols = ellipsoidal.shape
    extent = dict(zip(('west', 'south', 'east', 'north'), bounds))
    output = project / 'public' / 'data' / 'optional' / 'terrain'
    output.mkdir(parents=True, exist_ok=True)
    info = {
        'schema': 'storm-atlas-terrain-1',
        'source': 'Copernicus DEM GLO-30',
        'sourceUrl': DSM_URL,
        'sourceDocumentationUrl': DSM_HANDBOOK,
        'citationDoi': '10.5270/ESA-c5d3d65',
        'verticalDatum': 'EGM2008 (EPSG:3855) 源正高',
        'ellipsoidReference': 'WGS84 椭球高（h = H + N）',
        'bounds': extent,
        'columns': cols, 'rows': rows,
        'sourceArcSeconds': 1, 'displayArcSeconds': BLOCK_MEAN,
        'displayGroundResolutionMeters': round(transform.a * 111_195),
        'minHeightMeters': float(np.min(ellipsoidal)), 'maxHeightMeters': float(np.max(ellipsoidal)),
        'transitionDegrees': FEATHER_DEGREES,
        'heightFile': 'height.f32', 'hillshadeFile': 'hillshade.png',
        'encoding': 'float32-le-row-major-north-first', 'credit': CREDIT,
        'sampleType': 'digital surface model',
        'sourceOrthometricMeters': source_range,
        'geoidCorrectionMeters': values_range(geoid),
        'geoid': geoid_metadata,
    }
    with TemporaryDirectory(prefix='terrain-', dir=output.parent) as staging:
        stage = Path(staging)
        height_path = stage / info['heightFile']
        ellipsoidal.astype('<f4', copy=False).tofile(height_path)
        make_hillshade(orthometric, transform).save(stage / info['hillshadeFile'], format='PNG', optimize=True)
        (stage / 'terrain.json').write_text(json.dumps(info, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        for file in [info['heightFile'], info['hillshadeFile'], 'terrain.json']:
            (stage / file).replace(output / file)
    quality = {
        'status': 'passed',
        'terrain': info,
        'sourceAsset': file_info(original, project),
        'geoidAsset': file_info(geoid_path, project),
        'frontendAssets': [file_info(output / file, project) for file in ['terrain.json', 'height.f32', 'hillshade.png']],
        'referenceOperation': 'Exact block mean over 3 × 3 source pixels; ellipsoidal h = orthometric H + bilinear NGA EGM2008 undulation N',
        'coveragePolicy': 'Inside the source tile only. Display height tapers to zero across 0.018 degrees on the inner edge. Ellipsoid elsewhere.',
        'outputCells': cols * rows,
        'finiteOutputCells': int(np.count_nonzero(np.isfinite(ellipsoidal))),
    }
    report_path = project / 'data' / 'processed' / 'terrain_quality.json'
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(quality, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(f"Jinjiang terrain {cols}×{rows}, {info['minHeightMeters']:.2f} to {info['maxHeightMeters']:.2f} m ellipsoidal; "
          f"geoid N {geoid.min():.2f} to {geoid.max():.2f} m")


if __name__ == '__main__':
    main()
