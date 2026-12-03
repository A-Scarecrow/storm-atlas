"""Prepare two georeferenced Natural Earth II textures and audit physical vectors."""
import hashlib
import json
import shutil
from pathlib import Path
from zipfile import ZipFile

import geopandas as gpd
import numpy as np
import rasterio
from PIL import Image
from rasterio.enums import Resampling

ROOT = Path(__file__).resolve().parents[2]
RAW = ROOT / 'data/raw/natural_earth'
STAGING = ROOT / 'data/intermediate/natural_earth'
SIZE = (4096, 2048)


def stage(archive, member):
    target = STAGING / Path(member).name
    with archive.open(member) as source, target.open('wb') as file:
        shutil.copyfileobj(source, file)
    return target


def vector_audit():
    results = {}
    for source in sorted(RAW.glob('ne_110m_*.zip')):
        with ZipFile(source) as archive:
            if archive.testzip():
                raise ValueError(f'CRC failure: {source.name}')
            for suffix in ('.shp', '.shx', '.dbf', '.prj', '.cpg'):
                shape = stage(archive, source.stem + suffix)
        frame = gpd.read_file(shape.with_suffix('.shp'), engine='pyogrio')
        if frame.crs is None or frame.crs.to_epsg() != 4326:
            raise ValueError(f'Unexpected vector CRS: {source.name}')
        results[source.stem] = {
            'features': len(frame), 'crs': 'EPSG:4326',
            'bounds': frame.total_bounds.tolist(),
            'empty': int(frame.geometry.is_empty.sum()),
            'missing': int(frame.geometry.isna().sum()),
            'invalid': int((~frame.geometry.is_valid & frame.geometry.notna()).sum()),
        }
    return results


def dark_color(rgb):
    # Natural Earth II has blue sea and green/brown/white land. Preserve its shading.
    values = rgb.astype(np.float32)
    red, green, blue = np.moveaxis(values, -1, 0)
    luminance = (0.24 * red + 0.63 * green + 0.13 * blue) / 255
    ocean = np.clip((blue - red - 12) / 22, 0, 1) * np.clip((blue - green - 1) / 12, 0, 1)
    land_level = luminance ** 1.2
    land = np.stack((13 + 36 * land_level, 27 + 63 * land_level, 37 + 74 * land_level), axis=-1)
    sea_level = np.clip((luminance - 0.50) * 1.6, 0, 1)
    water = np.stack((7 + 6 * sea_level, 21 + 18 * sea_level, 38 + 26 * sea_level), axis=-1)
    return np.uint8(np.clip(land * (1 - ocean[:, :, None]) + water * ocean[:, :, None], 0, 255))


def main():
    STAGING.mkdir(parents=True, exist_ok=True)
    raster_archive = RAW / 'NE2_50M_SR_W.zip'
    with ZipFile(raster_archive) as archive:
        if archive.testzip():
            raise ValueError(f'CRC failure: {raster_archive.name}')
        tiff = stage(archive, 'NE2_50M_SR_W/NE2_50M_SR_W.tif')
    with rasterio.open(tiff, driver='GTiff') as dataset:
        if dataset.crs.to_epsg() != 4326 or not np.allclose(dataset.bounds, (-180, -90, 180, 90)):
            raise ValueError('Raster must span the world on a regular EPSG:4326 grid')
        rgb = dataset.read([1, 2, 3], out_shape=(3, SIZE[1], SIZE[0]), resampling=Resampling.average)
        dimensions = list(dataset.shape[::-1])
    rgb = np.ascontiguousarray(np.moveaxis(rgb, 0, -1))
    textures = ROOT / 'public/textures'
    textures.mkdir(parents=True, exist_ok=True)
    result = {
        'source_dimensions': dimensions, 'display_dimensions': list(SIZE), 'crs': 'EPSG:4326',
        'bounds': [-180, -90, 180, 90], 'vectors': vector_audit(), 'files': [],
    }
    for name, values in [('earth-natural.webp', rgb), ('earth-dark.webp', dark_color(rgb))]:
        target = textures / name
        temp = target.with_suffix('.part')
        Image.fromarray(values).save(temp, format='WEBP', quality=90, method=6)
        with Image.open(temp) as image:
            image.load()
            if image.size != SIZE or image.mode != 'RGB':
                raise ValueError(f'Invalid output texture: {name}')
        temp.replace(target)
        with target.open('rb') as file:
            result['files'].append({'path': target.relative_to(ROOT).as_posix(), 'bytes': target.stat().st_size,
                                    'sha256': hashlib.file_digest(file, 'sha256').hexdigest()})
    (ROOT / 'data/processed/basemap_quality.json').write_text(json.dumps(result, indent=2) + '\n', encoding='utf-8')
    print('Natural Earth: two verified 4096 × 2048 EPSG:4326 WebP textures.')


if __name__ == '__main__':
    main()

