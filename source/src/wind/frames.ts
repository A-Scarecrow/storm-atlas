import {
  bracketTime,
  interpolateCell,
  locateCell,
  newCell,
  temporalInterpolate,
  type Cell,
  type TimeBracket,
  type WindGrid,
} from './math'

export type DatasetKey = 'global' | 'regional' | '850' | '500' | '200'
export type ScalarField = 'mslp' | 'precip' | 'cloud'

interface DatasetRecord {
  grid: WindGrid
  times: string[]
  fields: string[]
  filePattern: string
  units?: Record<string, string>
}

export type Dataset = Omit<DatasetRecord, 'times'> & { times: number[]; key: DatasetKey }
type FieldArrays = Record<string, Float32Array>
type DatasetIndex = Record<DatasetKey, Dataset>

export interface WindFrame {
  grid: WindGrid
  time: number
  interval: number
  first: FieldArrays
  second: FieldArrays
  fraction: number
}

const DATASETS: DatasetKey[] = ['global', 'regional', '850', '500', '200']
const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

function parseIndex(source: { datasets: Record<DatasetKey, DatasetRecord> }): DatasetIndex {
  return Object.fromEntries(
    DATASETS.map((key) => {
      const record = source.datasets?.[key]
      const times = record?.times?.map((time) => Date.parse(time)) ?? []
      const grid = record?.grid
      if (
        !record ||
        !grid ||
        ![grid.lon0, grid.lat0, grid.dx, grid.dy].every(Number.isFinite) ||
        !Number.isInteger(grid.nx) || !Number.isInteger(grid.ny) ||
        grid.dx <= 0 || grid.dy >= 0 || grid.nx < 2 || grid.ny < 2 ||
        !times.length ||
        times.some((time, index) => !Number.isFinite(time) || (index > 0 && time <= times[index - 1])) ||
        !record.fields.includes('u') || !record.fields.includes('v') ||
        (key !== 'global' && key !== 'regional' && !record.fields.includes('height')) ||
        !record.filePattern.includes('{index}')
      ) {
        throw new Error('Invalid ERA5 grid, time, or field metadata for ' + key)
      }
      return [key, { ...record, times, key }]
    }),
  ) as DatasetIndex
}

export function decodePlanarFields(
  buffer: ArrayBuffer,
  size: number,
  fieldNames: readonly string[],
): FieldArrays {
  if (buffer.byteLength !== size * fieldNames.length * Float32Array.BYTES_PER_ELEMENT) {
    throw new Error('ERA5 frame does not match the advertised dimensions')
  }
  const source = new DataView(buffer)
  return Object.fromEntries(
    fieldNames.map((name, index) => {
      const offset = index * size * Float32Array.BYTES_PER_ELEMENT
      if (HOST_LITTLE_ENDIAN) return [name, new Float32Array(buffer, offset, size)]
      const values = new Float32Array(size)
      for (let i = 0; i < size; i++) values[i] = source.getFloat32(offset + i * 4, true)
      return [name, values]
    }),
  )
}

function fetchLocal(url: URL, signal: AbortSignal): Promise<Response> {
  return fetch(url, { signal }).then((response) => {
    if (!response.ok) throw new Error('ERA5 resource ' + url.pathname + ' returned HTTP ' + response.status)
    return response
  })
}

/** Small LRU of requested slices, including in-flight requests for shared fields. */
export class WindFrameStore {
  private readonly pending = new AbortController()
  private readonly cache = new Map<string, Promise<FieldArrays>>()
  private readonly baseUrl: URL
  private catalog?: Promise<DatasetIndex>
  index?: DatasetIndex

  constructor() {
    const appRoot = new URL(import.meta.env.BASE_URL || './', document.baseURI)
    this.baseUrl = new URL('data/era5/', appRoot)
  }

  loadIndex(): Promise<DatasetIndex> {
    if (!this.catalog) {
      this.catalog = fetchLocal(new URL('index.json', this.baseUrl), this.pending.signal)
        .then((result) => result.json())
        .then(parseIndex)
        .then((index) => {
          this.index = index
          return index
        })
        .catch((error: unknown) => {
          this.catalog = undefined
          throw error
        })
    }
    return this.catalog
  }

  slice(dataset: Dataset, index: number): Promise<FieldArrays> {
    const key = dataset.key + '/' + index
    const cached = this.cache.get(key)
    if (cached) {
      this.cache.delete(key)
      this.cache.set(key, cached)
      return cached
    }
    const path = dataset.filePattern.replace('{index}', String(index))
    const pending = fetchLocal(new URL(path, this.baseUrl), this.pending.signal)
      .then((result) => result.arrayBuffer())
      .then((bytes) => decodePlanarFields(bytes, dataset.grid.nx * dataset.grid.ny, dataset.fields))
      .catch((error: unknown) => {
        if (this.cache.get(key) === pending) this.cache.delete(key)
        throw error
      })
    this.cache.set(key, pending)
    if (this.cache.size > 16) {
      const oldest = this.cache.keys().next().value
      if (oldest) this.cache.delete(oldest)
    }
    return pending
  }

  async frame(dataset: Dataset, time: number, bracket: TimeBracket): Promise<WindFrame> {
    const [first, second] = await Promise.all([
      this.slice(dataset, bracket.first),
      this.slice(dataset, bracket.second),
    ])
    const step = dataset.times.length > 1 ? dataset.times[1] - dataset.times[0] : 0
    return { grid: dataset.grid, time, interval: step, first, second, fraction: bracket.fraction }
  }

  destroy(): void {
    this.pending.abort()
    this.cache.clear()
  }
}

export interface WindSample {
  u: number
  v: number
  height: number
}

export class WindSampler {
  private readonly cell: Cell = newCell()
  private readonly point: WindSample = { u: 0, v: 0, height: 0 }

  constructor(public frame: WindFrame) {}

  private field(name: string): number {
    const { grid, first, second, fraction } = this.frame
    const a = interpolateCell(first[name], grid.nx, this.cell)
    if (first === second) return a
    const b = interpolateCell(second[name], grid.nx, this.cell)
    return temporalInterpolate(a, b, fraction)
  }

  /** The result is reused by the next call on the same sampler. */
  sample(lon: number, lat: number): WindSample | null {
    if (!locateCell(this.frame.grid, lon, lat, this.cell)) return null
    const u = this.field('u')
    const v = this.field('v')
    const height = this.frame.first.height ? this.field('height') : 0
    if (!Number.isFinite(u) || !Number.isFinite(v) || !Number.isFinite(height)) return null
    this.point.u = u
    this.point.v = v
    this.point.height = height
    return this.point
  }
}

export function closestSlice(times: number[], time: number): number | null {
  const bracket = bracketTime(times, time)
  return bracket === null ? null : bracket.fraction < 0.5 ? bracket.first : bracket.second
}
