export type StormCategory = 'TD' | 'TS' | 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'NA'

export interface StormSummary {
  sid: string
  name: string
  year: number
  season: number
  month: number
  basin: string
  category: StormCategory
  maxWind: number | null
  minPressure: number | null
  durationHours: number
  meanDirection: number | null
  genesisLon: number
  genesisLat: number
  start: number
  end: number
  pointCount: number
  provisional: boolean
}

export interface GeographicPoint {
  lon: number
  lat: number
}

export interface StormPoint extends GeographicPoint {
  time: number
  wind: number | null
  pressure: number | null
  wmoWind: number | null
  wmoPressure: number | null
  wmoAgency: string | null
  nature: string | null
  trackType: string
  speed: number | null
  direction: number | null
}

export interface StormTrack {
  summary: StormSummary
  points: StormPoint[]
}

export interface ArchiveIndex {
  version: string
  years: number[]
  doksuriSid: string
  fields: string[]
  storms: StormSummary[]
}

type SerializedPoint = [
  time: number, lat: number, lon: number, wind: number | null, pressure: number | null,
  wmoWind: number | null, wmoPressure: number | null, wmoAgency: string | null,
  nature: string | null, trackType: string, speed: number | null, direction: number | null,
]

interface YearArchive {
  year: number
  tracks: { sid: string; points: SerializedPoint[] }[]
}

export const CATEGORY_COLORS: Record<StormCategory, string> = {
  TD: '#56b4e9',
  TS: '#009e73',
  C1: '#f0e442',
  C2: '#0072b2',
  C3: '#e69f00',
  C4: '#d55e00',
  C5: '#cc79a7',
  NA: '#a5adb6',
}

export const CATEGORY_LABELS: Record<StormCategory, string> = {
  TD: '热带低压', TS: '热带风暴', C1: '1 级', C2: '2 级', C3: '3 级',
  C4: '4 级', C5: '5 级', NA: '风速缺测',
}

export const BASIN_LABELS: Record<string, string> = {
  WP: '西北太平洋', EP: '东北太平洋', NA: '北大西洋', NI: '北印度洋',
  SI: '南印度洋', SP: '南太平洋', SA: '南大西洋',
}

export const MAX_TRACK_GAP_MS = 12 * 60 * 60 * 1000
const MAX_YEAR_CACHE = 6
const yearCache = new Map<number, Promise<StormTrack[]>>()
let indexPromise: Promise<ArchiveIndex> | undefined

async function readArchive<T>(file: string): Promise<T> {
  const response = await fetch(new URL(import.meta.env.BASE_URL + 'data/ibtracs/' + file, document.baseURI))
  if (!response.ok) throw new Error('IBTrACS 文件读取失败（' + response.status + '）')
  if (!response.headers.get('content-type')?.includes('json')) {
    throw new Error('IBTrACS 文件格式异常，请检查本地数据预处理结果。')
  }
  return response.json() as Promise<T>
}

export function loadArchiveIndex(): Promise<ArchiveIndex> {
  indexPromise ??= readArchive<ArchiveIndex>('index.json').catch((error: unknown) => {
    indexPromise = undefined
    throw error
  })
  return indexPromise
}

function decodePoint([
  time, lat, lon, wind, pressure, wmoWind, wmoPressure, wmoAgency, nature, trackType, speed, direction,
]: SerializedPoint): StormPoint {
  return { time, lat, lon, wind, pressure, wmoWind, wmoPressure, wmoAgency, nature, trackType, speed, direction }
}

export function loadStormYear(year: number): Promise<StormTrack[]> {
  const cached = yearCache.get(year)
  if (cached) {
    yearCache.delete(year)
    yearCache.set(year, cached)
    return cached
  }
  const pending = loadArchiveIndex().then(async (index) => {
    if (!index.years.includes(year)) return []
    const summaries = new Map(index.storms.filter((storm) => storm.year === year).map((storm) => [storm.sid, storm]))
    const archive = await readArchive<YearArchive>(year + '.json')
    return archive.tracks.map((track) => {
      const summary = summaries.get(track.sid)
      if (!summary) throw new Error('IBTrACS 路径文件和目录索引不一致。')
      return { summary, points: track.points.map(decodePoint) }
    })
  }).catch((error: unknown) => {
    if (yearCache.get(year) === pending) yearCache.delete(year)
    throw error
  })
  yearCache.set(year, pending)
  if (yearCache.size > MAX_YEAR_CACHE) {
    const oldest = yearCache.keys().next().value
    if (oldest !== undefined) yearCache.delete(oldest)
  }
  return pending
}

export async function loadStorm(summary: StormSummary): Promise<StormTrack | undefined> {
  return (await loadStormYear(summary.year)).find((track) => track.summary.sid === summary.sid)
}

export async function loadDoksuri(): Promise<StormTrack> {
  const archive = await loadArchiveIndex()
  const summary = archive.storms.find((storm) => storm.sid === archive.doksuriSid)
  const track = summary && await loadStorm(summary)
  if (!track) throw new Error('IBTrACS 目录中未找到 2023 年杜苏芮路径。')
  return track
}

export function categoryForWind(wind: number | null): StormCategory {
  if (wind === null || !Number.isFinite(wind)) return 'NA'
  if (wind >= 137) return 'C5'
  if (wind >= 113) return 'C4'
  if (wind >= 96) return 'C3'
  if (wind >= 83) return 'C2'
  if (wind >= 64) return 'C1'
  if (wind >= 34) return 'TS'
  return 'TD'
}

export function knotsToMs(knots: number): number {
  return knots * 1852 / 3600
}

export function knotsToKmh(knots: number): number {
  return knots * 1.852
}

export function normalizeLon(lon: number): number {
  return ((lon + 180) % 360 + 360) % 360 - 180
}

export function interpolateBetween(a: GeographicPoint, b: GeographicPoint, weight: number): GeographicPoint {
  return {
    lon: normalizeLon(a.lon + normalizeLon(b.lon - a.lon) * weight),
    lat: a.lat + (b.lat - a.lat) * weight,
  }
}

/** Index of the newest archived observation at or before the timestamp. */
export function stormPointIndex(points: readonly StormPoint[], time: number): number {
  let low = 0
  let high = points.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (points[mid].time <= time) low = mid + 1
    else high = mid
  }
  return low - 1
}

export function interpolateStorm(track: StormTrack, time: number): GeographicPoint | null {
  const points = track.points
  const index = stormPointIndex(points, time)
  const left = points[index]
  if (!left) return null
  if (left.time === time) return { lon: left.lon, lat: left.lat }
  const right = points[index + 1]
  if (!right || right.time - left.time > MAX_TRACK_GAP_MS) return null
  return interpolateBetween(left, right, (time - left.time) / (right.time - left.time))
}

/** Split the shortest antimeridian crossing into two drawable segments. */
export function splitAtDateline(a: GeographicPoint, b: GeographicPoint): [GeographicPoint, GeographicPoint][] {
  if (Math.abs(b.lon - a.lon) <= 180) return [[a, b]]
  const end = a.lon + normalizeLon(b.lon - a.lon)
  const seam = a.lon >= 0 ? 180 : -180
  const weight = end === a.lon ? 0 : (seam - a.lon) / (end - a.lon)
  const latitude = a.lat + (b.lat - a.lat) * weight
  return [[a, { lon: seam, lat: latitude }], [{ lon: -seam, lat: latitude }, b]]
}

export interface GenesisCell {
  west: number
  south: number
  size: number
  count: number
}

export function genesisCells(storms: readonly StormSummary[], size = 5): GenesisCell[] {
  const cells = new Map<string, GenesisCell>()
  const seen = new Set<string>()
  for (const storm of storms) {
    if (seen.has(storm.sid)) continue
    seen.add(storm.sid)
    const west = Math.floor((normalizeLon(storm.genesisLon) + 180) / size) * size - 180
    const south = Math.floor(Math.min(storm.genesisLat + 90, 180 - 1e-8) / size) * size - 90
    const key = west + ':' + south
    const cell = cells.get(key)
    if (cell) cell.count++
    else cells.set(key, { west, south, size, count: 1 })
  }
  return Array.from(cells.values())
}

