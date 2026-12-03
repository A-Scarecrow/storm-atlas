import { Math as CesiumMath, CustomHeightmapTerrainProvider, Ellipsoid, GeographicTilingScheme } from 'cesium'

export interface TerrainBounds {
  readonly west: number
  readonly south: number
  readonly east: number
  readonly north: number
}

export interface TerrainDetails {
  readonly source: string
  readonly sourceUrl: string
  readonly bounds: TerrainBounds
  readonly verticalDatum: string
  readonly ellipsoidReference: string
  readonly displayGroundResolutionMeters: number
  readonly minHeightMeters: number
  readonly maxHeightMeters: number
  readonly credit: string
}

export interface TerrainMetadata extends TerrainDetails {
  readonly schema: 'storm-atlas-terrain-1'
  readonly columns: number
  readonly rows: number
  readonly transitionDegrees: number
  readonly heightFile: 'height.f32'
  readonly hillshadeFile: 'hillshade.png'
  readonly encoding: 'float32-le-row-major-north-first'
}

const TILE_WIDTH = 33
// The worker reads this flat buffer without transferring ownership.
const FLAT_TILE = new Float32Array(TILE_WIDTH ** 2)

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function validDimension(value: unknown): value is number {
  return finite(value) && Number.isInteger(value) && value >= 2 && value <= 2048
}

function meaningful(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function validBounds(value: unknown): value is TerrainBounds {
  return isObject(value) && finite(value.west) && finite(value.south) && finite(value.east) && finite(value.north)
    && value.west >= -180 && value.east <= 180 && value.west < value.east
    && value.south >= -90 && value.north <= 90 && value.south < value.north
}

export function parseTerrainMetadata(value: unknown): TerrainMetadata {
  if (!isObject(value) || value.schema !== 'storm-atlas-terrain-1' || !validBounds(value.bounds)
    || !validDimension(value.columns) || !validDimension(value.rows)
    || !finite(value.transitionDegrees) || value.transitionDegrees <= 0
    || value.transitionDegrees * 2 >= Math.min(value.bounds.east - value.bounds.west, value.bounds.north - value.bounds.south)
    || value.heightFile !== 'height.f32' || value.hillshadeFile !== 'hillshade.png'
    || value.encoding !== 'float32-le-row-major-north-first'
    || !meaningful(value.source) || !meaningful(value.sourceUrl) || !/^https:\/\//.test(value.sourceUrl)
    || !meaningful(value.verticalDatum) || !meaningful(value.ellipsoidReference) || !meaningful(value.credit)
    || !finite(value.displayGroundResolutionMeters) || value.displayGroundResolutionMeters <= 0
    || !finite(value.minHeightMeters) || !finite(value.maxHeightMeters) || value.minHeightMeters > value.maxHeightMeters) {
    throw new Error('Invalid local terrain metadata')
  }
  return value as unknown as TerrainMetadata
}

function localFloat32(buffer: ArrayBuffer, size: number): Float32Array {
  if (buffer.byteLength !== size * 4) throw new Error('Unexpected local terrain byte length')
  const nativeLittleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1
  if (nativeLittleEndian) return new Float32Array(buffer)
  const source = new DataView(buffer)
  return Float32Array.from({ length: size }, (_, index) => source.getFloat32(index * 4, true))
}

/** Every value is measured against the WGS84 ellipsoid before the display edge taper. */
export class TerrainGrid {
  private readonly heights: Float32Array

  constructor(readonly metadata: TerrainMetadata, buffer: ArrayBuffer) {
    this.heights = localFloat32(buffer, metadata.columns * metadata.rows)
    let min = Infinity
    let max = -Infinity
    for (const metres of this.heights) {
      if (!Number.isFinite(metres) || Math.abs(metres) > 15_000) throw new Error('Invalid local terrain elevation')
      min = Math.min(min, metres)
      max = Math.max(max, metres)
    }
    if (Math.abs(min - metadata.minHeightMeters) > 0.01 || Math.abs(max - metadata.maxHeightMeters) > 0.01) {
      throw new Error('Local terrain height range does not match its metadata')
    }
  }

  sample(lon: number, lat: number): number | null {
    const { west, south, east, north } = this.metadata.bounds
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < west || lon > east || lat < south || lat > north) return null
    const { columns, rows, transitionDegrees } = this.metadata
    const x = Math.min(columns - 1, Math.max(0, (lon - west) / (east - west) * columns - 0.5))
    const y = Math.min(rows - 1, Math.max(0, (north - lat) / (north - south) * rows - 0.5))
    const column = Math.floor(x)
    const row = Math.floor(y)
    const afterColumn = Math.min(column + 1, columns - 1)
    const afterRow = Math.min(row + 1, rows - 1)
    const westTop = this.heights[row * columns + column]
    const westBottom = this.heights[afterRow * columns + column]
    const top = westTop + (this.heights[row * columns + afterColumn] - westTop) * (x - column)
    const bottom = westBottom + (this.heights[afterRow * columns + afterColumn] - westBottom) * (x - column)
    const ratio = Math.min(1, Math.min(lon - west, east - lon, lat - south, north - lat) / transitionDegrees)
    const weight = ratio * ratio * (3 - 2 * ratio)
    return (top + (bottom - top) * (y - row)) * weight
  }
}

export function createTerrainProvider(grid: TerrainGrid, ellipsoid = Ellipsoid.WGS84): CustomHeightmapTerrainProvider {
  const tilingScheme = new GeographicTilingScheme({ ellipsoid })
  const extent = grid.metadata.bounds
  return new CustomHeightmapTerrainProvider({
    tilingScheme,
    width: TILE_WIDTH,
    height: TILE_WIDTH,
    credit: 'Copernicus DEM GLO-30 (EU/ESA, DLR, Airbus)',
    callback(x, y, level) {
      const tile = tilingScheme.tileXYToRectangle(x, y, level)
      const west = CesiumMath.toDegrees(tile.west)
      const east = CesiumMath.toDegrees(tile.east)
      const south = CesiumMath.toDegrees(tile.south)
      const north = CesiumMath.toDegrees(tile.north)
      if (west >= extent.east || east <= extent.west || south >= extent.north || north <= extent.south) return FLAT_TILE

      const result = new Float32Array(TILE_WIDTH ** 2)
      const dx = (east - west) / (TILE_WIDTH - 1)
      const dy = (north - south) / (TILE_WIDTH - 1)
      for (let row = 0; row < TILE_WIDTH; row += 1) {
        const lat = row === TILE_WIDTH - 1 ? south : north - row * dy
        if (lat < extent.south || lat > extent.north) continue
        for (let col = 0; col < TILE_WIDTH; col += 1) {
          const lon = col === TILE_WIDTH - 1 ? east : west + col * dx
          // Synthetic zero is the ellipsoid base, confined to the display mesh.
          result[row * TILE_WIDTH + col] = grid.sample(lon, lat) ?? 0
        }
      }
      return result
    },
  })
}
