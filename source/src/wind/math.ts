export interface WindGrid {
  lon0: number
  lat0: number
  dx: number
  dy: number
  nx: number
  ny: number
  wrap: boolean
}

export interface GeoPoint {
  lon: number
  lat: number
}

export interface Vector {
  u: number
  v: number
}

export const EARTH_RADIUS_M = 6_371_008.8
export const DEG_TO_RAD = Math.PI / 180
export const RAD_TO_DEG = 180 / Math.PI
export const KNOT_TO_M_PER_S = 1852 / 3600

export function windSpeed(u: number, v: number): number {
  return Math.hypot(u, v)
}

/** Meteorological bearing in degrees clockwise from north, reporting where wind comes from. */
export function windFromDegrees(u: number, v: number): number {
  return u === 0 && v === 0 ? Number.NaN : (Math.atan2(-u, -v) * RAD_TO_DEG + 360) % 360
}

export function knotsToMetresPerSecond(knots: number): number {
  return knots * KNOT_TO_M_PER_S
}

export function geopotentialHeight(geopotential: number): number {
  return geopotential / 9.80665
}

export function normalizeLongitude(lon: number): number {
  return ((lon + 180) % 360 + 360) % 360 - 180
}

export interface Cell {
  x0: number
  x1: number
  y0: number
  y1: number
  tx: number
  ty: number
}

/** Populate a reusable cell, using cyclic indices only for global grids. */
export function locateCell(grid: WindGrid, lon: number, lat: number, cell: Cell): boolean {
  const epsilon = 1e-8
  let x = (normalizeLongitude(lon) - grid.lon0) / grid.dx
  const y = (lat - grid.lat0) / grid.dy
  if (!Number.isFinite(x) || !Number.isFinite(y) || y < -epsilon || y > grid.ny - 1 + epsilon) {
    return false
  }
  if (grid.wrap) {
    x = ((x % grid.nx) + grid.nx) % grid.nx
  } else {
    if (x < -epsilon || x > grid.nx - 1 + epsilon) return false
    x = Math.max(0, Math.min(x, grid.nx - 1))
  }
  const boundedY = Math.max(0, Math.min(y, grid.ny - 1))
  cell.x0 = Math.floor(x)
  cell.y0 = Math.floor(boundedY)
  cell.x1 = grid.wrap ? (cell.x0 + 1) % grid.nx : Math.min(cell.x0 + 1, grid.nx - 1)
  cell.y1 = Math.min(cell.y0 + 1, grid.ny - 1)
  cell.tx = x - cell.x0
  cell.ty = boundedY - cell.y0
  return true
}

export function newCell(): Cell {
  return { x0: 0, x1: 0, y0: 0, y1: 0, tx: 0, ty: 0 }
}

function mixValid(a: number, b: number, fraction: number): number {
  if (fraction <= 1e-10) return a
  if (fraction >= 1 - 1e-10) return b
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.NaN
  return a + (b - a) * fraction
}

export function interpolateCell(values: Float32Array, width: number, cell: Cell): number {
  const north = cell.y0 * width
  const south = cell.y1 * width
  const upper = mixValid(values[north + cell.x0], values[north + cell.x1], cell.tx)
  const lower = mixValid(values[south + cell.x0], values[south + cell.x1], cell.tx)
  return mixValid(upper, lower, cell.ty)
}

export function bilinearSample(grid: WindGrid, values: Float32Array, lon: number, lat: number): number {
  const cell = newCell()
  return locateCell(grid, lon, lat, cell) ? interpolateCell(values, grid.nx, cell) : Number.NaN
}

export interface TimeBracket {
  first: number
  second: number
  fraction: number
}

export function bracketTime(times: readonly number[], time: number): TimeBracket | null {
  if (!times.length || !Number.isFinite(time) || time < times[0] || time > times[times.length - 1]) return null
  let lo = 0
  let hi = times.length - 1
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2)
    if (times[middle] < time) lo = middle + 1
    else hi = middle
  }
  if (times[lo] === time) return { first: lo, second: lo, fraction: 0 }
  return {
    first: lo - 1,
    second: lo,
    fraction: (time - times[lo - 1]) / (times[lo] - times[lo - 1]),
  }
}

export function temporalInterpolate(a: number, b: number, fraction: number): number {
  return mixValid(a, b, fraction)
}

interface UnitPoint {
  x: number
  y: number
  z: number
}

export function toUnitCartesian({ lon, lat }: GeoPoint): UnitPoint {
  const lambda = lon * DEG_TO_RAD
  const phi = lat * DEG_TO_RAD
  const horizontal = Math.cos(phi)
  return { x: horizontal * Math.cos(lambda), y: horizontal * Math.sin(lambda), z: Math.sin(phi) }
}

export function fromUnitCartesian({ x, y, z }: UnitPoint, poleLongitude = 0): GeoPoint {
  const horizontal = Math.hypot(x, y)
  return {
    lon: horizontal < 1e-12 ? normalizeLongitude(poleLongitude) : Math.atan2(y, x) * RAD_TO_DEG,
    lat: Math.atan2(z, horizontal) * RAD_TO_DEG,
  }
}

/** Wind projected onto the local east/north tangent basis on a sphere. */
function tangent(lon: number, lat: number, u: number, v: number): UnitPoint {
  const lambda = lon * DEG_TO_RAD
  const phi = lat * DEG_TO_RAD
  return {
    x: -u * Math.sin(lambda) - v * Math.sin(phi) * Math.cos(lambda),
    y: u * Math.cos(lambda) - v * Math.sin(phi) * Math.sin(lambda),
    z: v * Math.cos(phi),
  }
}

function offset(point: UnitPoint, derivative: UnitPoint, arcScale: number): UnitPoint {
  return {
    x: point.x + arcScale * derivative.x,
    y: point.y + arcScale * derivative.y,
    z: point.z + arcScale * derivative.z,
  }
}

/**
 * Explicit midpoint integration in the embedded sphere followed by radial projection.
 * Geographic coordinates are only used to look up fields and define tangent bases.
 */
export function advanceWindRK2(
  origin: GeoPoint,
  velocity: Vector,
  seconds: number,
  sampleMidpoint: (lon: number, lat: number) => Vector | null,
): GeoPoint | null {
  const step = seconds / EARTH_RADIUS_M
  const base = toUnitCartesian(origin)
  const initial = tangent(origin.lon, origin.lat, velocity.u, velocity.v)
  const midpoint = fromUnitCartesian(offset(base, initial, step / 2), origin.lon)
  const midVelocity = sampleMidpoint(midpoint.lon, midpoint.lat)
  if (!midVelocity) return null
  const midTangent = tangent(midpoint.lon, midpoint.lat, midVelocity.u, midVelocity.v)
  const endpoint = fromUnitCartesian(offset(base, midTangent, step), midpoint.lon)
  endpoint.lon = normalizeLongitude(endpoint.lon)
  return endpoint
}
