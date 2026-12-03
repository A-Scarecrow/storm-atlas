import { projectAuthor } from '../stores/project'
import { geoEqualEarth, geoGraticule, geoPath, geoTransform, type GeoPermissibleObjects } from 'd3-geo'
import type { GeometryCollection, Polygon } from 'geojson'
import { useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent } from 'react'
import type { StormSummary } from '../storms/data'
import { readJson } from '../utils/assets'
import './EqualEarth.css'

export type DensityMode = 'genesis' | 'track'

export type DensitySelection = {
  mode: DensityMode
  id: number
  sids: string[]
}

type Grid = {
  columns: number
  rows: number
  cellAreaKm2: number
  latitudeEdgesDeg: number[]
}

export type DensityIndex = {
  schemaVersion: number
  years: number[]
  ibtracsVersion: string
  grid: Grid
  bySid: Record<string, [genesis: number, trajectory: number[]]>
}

type Props = {
  storms: readonly StormSummary[]
  yearCount: number
  timeLabel: string
  initialMode?: DensityMode
  selection: DensitySelection | null
  onCellSelect: (selection: DensitySelection | null) => void
}

const f = 1 / 298.257223563
const eccentricity = Math.sqrt(f * (2 - f))
const radians = Math.PI / 180

function authalicQ(sinLatitude: number) {
  const t = eccentricity * sinLatitude
  return (1 - eccentricity ** 2) * (sinLatitude / (1 - t ** 2) - Math.log((1 - t) / (1 + t)) / (2 * eccentricity))
}

const qPole = authalicQ(1)

export function authalicSin(latitude: number) {
  return Math.min(1, Math.max(-1, authalicQ(Math.sin(latitude * radians)) / qPole))
}

function authalicLatitude(latitude: number) {
  return Math.asin(authalicSin(latitude)) / radians
}

const width = 850
const height = 421
const sphere = { type: 'Sphere' } as const
const projection = geoEqualEarth().fitExtent([[8, 8], [width - 8, height - 8]], sphere)
const transform = geoTransform({
  point(lon, lat) {
    this.stream.point(lon, authalicLatitude(lat))
  },
})
const authalicPath = geoPath({ stream: (stream) => transform.stream(projection.stream(stream)) })
const worldD = authalicPath(sphere) ?? ''
const gridD = authalicPath(geoGraticule().step([30, 30])()) ?? ''

export const densityBreaks = [0.25, 1, 4, 16] as const
const colors = ['#440154', '#3b528b', '#21918c', '#5ec962', '#fde725']
const labels = ['>0–<0.25', '0.25–<1', '1–<4', '4–<16', '≥16']

export function densityClass(value: number) {
  return value > 0 ? densityBreaks.filter((limit) => value >= limit).length : -1
}

function cellForAuthalic(lon: number, latitude: number, grid: Grid) {
  const longitude = ((lon % 360 + 540) % 360) - 180
  const column = Math.floor((longitude + 180) / 360 * grid.columns)
  const rawRow = Math.floor((Math.sin(latitude * radians) + 1) / 2 * grid.rows + 1e-12)
  return Math.min(grid.rows - 1, Math.max(0, rawRow)) * grid.columns + column
}

export function equalEarthCellAt(lon: number, latitude: number, grid: Grid) {
  return cellForAuthalic(lon, authalicLatitude(latitude), grid)
}

export function countCells(index: DensityIndex, storms: readonly Pick<StormSummary, 'sid'>[], mode: DensityMode) {
  const counts = new Uint16Array(index.grid.columns * index.grid.rows)
  const seen = new Set<string>()
  for (const { sid } of storms) {
    if (seen.has(sid)) continue
    seen.add(sid)
    const row = index.bySid[sid]
    if (!row) continue
    for (const id of mode === 'track' ? row[1] : [row[0]]) counts[id] += 1
  }
  return counts
}

export function membersOfCell(index: DensityIndex, mode: DensityMode, id: number) {
  return Object.entries(index.bySid).filter(([, record]) =>
    mode === 'genesis' ? record[0] === id : record[1].includes(id)).map(([sid]) => sid)
}

export function annualCellDensity(storms: number, grid: Grid, yearCount: number) {
  return storms * 1_000_000 / grid.cellAreaKm2 / yearCount
}

function cellGeographicBounds(id: number, grid: Grid) {
  const column = id % grid.columns
  const row = Math.floor(id / grid.columns)
  const step = 360 / grid.columns
  return [column * step - 180, grid.latitudeEdgesDeg[row], (column + 1) * step - 180,
    grid.latitudeEdgesDeg[row + 1]]
}

export function projectedCellOutline(id: number, grid: Grid) {
  const column = id % grid.columns
  const row = Math.floor(id / grid.columns)
  const step = 360 / grid.columns
  const west = column * step - 180
  const east = west + step
  const south = Math.asin(-1 + 2 * row / grid.rows) / radians
  const north = Math.asin(-1 + 2 * (row + 1) / grid.rows) / radians
  const projected: [number, number][] = []
  const corners = [[west, south], [west, north], [east, north], [east, south]]
  for (let side = 0; side < corners.length; side++) {
    const start = corners[side]
    const end = corners[(side + 1) % corners.length]
    const subdivisions = 16
    for (let point = 0; point < subdivisions; point++) {
      const t = point / subdivisions
      const location = projection([start[0] + (end[0] - start[0]) * t, start[1] + (end[1] - start[1]) * t])
      if (!location) throw new Error('Equal Earth cell could not be projected')
      projected.push(location)
    }
  }
  return projected
}

function cellPath(id: number, grid: Grid) {
  return 'M' + projectedCellOutline(id, grid).map((point) => point.map((m) => m.toFixed(2)).join(',')).join('L') + 'Z'
}

function positionToCell(svg: SVGSVGElement, clientX: number, clientY: number, grid: Grid) {
  const matrix = svg.getScreenCTM()
  if (!matrix) return null
  const point = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse())
  const coordinate = projection.invert?.([point.x, point.y])
  if (!coordinate || Math.abs(coordinate[0]) > 180 + 1e-8 || Math.abs(coordinate[1]) > 90 + 1e-8) return null
  const projected = projection(coordinate)
  if (!projected || Math.hypot(projected[0] - point.x, projected[1] - point.y) > 1e-5) return null
  return cellForAuthalic(coordinate[0], coordinate[1], grid)
}

type DensityData = { index: DensityIndex; landD: string }
let densityPromise: Promise<DensityData> | undefined

function readDensity() {
  densityPromise ??= Promise.all([
    readJson<DensityIndex>('data/analytics/density-index.json'),
    readJson<GeometryCollection<Polygon>>('data/analytics/natural-earth-land.json'),
  ]).then(([index, land]) => {
    if (index.schemaVersion !== 1 || index.grid.rows !== 24 || index.grid.columns !== 72
        || index.grid.latitudeEdgesDeg.length !== index.grid.rows + 1 || index.grid.cellAreaKm2 <= 0
        || !index.bySid || land.type !== 'GeometryCollection' || !land.geometries.length) {
      throw new Error('Invalid Equal Earth datasets')
    }
    // D3 uses clockwise exterior rings for polygons smaller than a hemisphere.
    const clockwiseLand: GeoPermissibleObjects = {
      type: 'GeometryCollection',
      geometries: land.geometries.map((polygon) => ({
        ...polygon,
        coordinates: polygon.coordinates.map((ring) => [...ring].reverse()),
      })),
    }
    return { index, landD: authalicPath(clockwiseLand) ?? '' }
  }).catch((error: unknown) => {
    densityPromise = undefined
    throw error
  })
  return densityPromise
}

const countFormat = new Intl.NumberFormat('zh-CN')
const densityFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const geoFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

export function EqualEarthAnalysis({ storms, yearCount, timeLabel, initialMode = 'track', selection, onCellSelect }: Props) {
  const [mode, setMode] = useState<DensityMode>(() => selection?.mode ?? initialMode)
  const [focusCell, setFocusCell] = useState<number | null>(null)
  const [data, setData] = useState<DensityData>()
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true
    readDensity().then((result) => { if (active) setData(result) }, () => { if (active) setError(true) })
    return () => { active = false }
  }, [])

  const activeCell = selection?.mode === mode ? selection.id : null
  const grid = data?.index.grid
  const counts = useMemo(() => data ? countCells(data.index, storms, mode) : undefined, [data, storms, mode])
  const cellPaths = useMemo(() => grid ? Array.from({ length: grid.columns * grid.rows }, (_, id) => cellPath(id, grid)) : [], [grid])
  const paths = useMemo(() => {
    const classes = colors.map(() => '')
    if (!grid || !counts) return classes
    for (let id = 0; id < counts.length; id++) {
      const rank = densityClass(annualCellDensity(counts[id], grid, yearCount))
      if (rank >= 0) classes[rank] += cellPaths[id]
    }
    return classes
  }, [grid, counts, yearCount, cellPaths])

  function select(id: number) {
    if (!data) return
    onCellSelect(activeCell === id ? null : { mode, id, sids: membersOfCell(data.index, mode, id) })
  }

  function click(event: MouseEvent<SVGSVGElement>) {
    if (!grid) return
    const clicked = positionToCell(event.currentTarget, event.clientX, event.clientY, grid)
    if (clicked !== null) select(clicked)
  }

  function applyKey(event: KeyboardEvent<SVGSVGElement>) {
    if (!grid || !['Enter', ' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
    event.preventDefault()
    const cursor = focusCell ?? activeCell ?? equalEarthCellAt(0, 0, grid)
    if (event.key === 'Enter' || event.key === ' ') { select(cursor); return }
    const { columns, rows } = grid
    let col = cursor % columns
    let row = Math.floor(cursor / columns)
    if (event.key === 'ArrowUp') row = Math.min(rows - 1, row + 1)
    if (event.key === 'ArrowDown') row = Math.max(0, row - 1)
    if (event.key === 'ArrowLeft') col = (col + columns - 1) % columns
    if (event.key === 'ArrowRight') col = (col + 1) % columns
    setFocusCell(row * columns + col)
  }

  function changeMode(next: DensityMode) {
    if (mode === next) return
    setMode(next)
    onCellSelect(null)
  }

  const selectedCount = activeCell === null ? undefined : counts?.[activeCell]
  const cellBounds = grid && activeCell !== null ? cellGeographicBounds(activeCell, grid) : undefined
  return <section className="equal-earth" data-testid="equal-earth-analysis" aria-label="Equal Earth 等积密度图">
    <header className="equal-earth-header">
      <div><h2>全球气旋空间密度</h2><p>Equal Earth 等积投影 · 生成范围 {timeLabel}</p></div>
      <div className="equal-earth-modes" role="group" aria-label="密度指标">
        <button type="button" aria-pressed={mode === 'track'} onClick={() => changeMode('track')}>轨迹密度</button>
        <button type="button" aria-pressed={mode === 'genesis'} onClick={() => changeMode('genesis')}>生成密度</button>
      </div>
    </header>
    {error ? <p className="equal-earth-status" role="status">等积分析数据读取失败。</p>
      : !data || !grid ? <p className="equal-earth-status" role="status">正在读取等积密度数据…</p>
        : <>
          <svg className="equal-earth-map" data-testid="equal-earth-map" viewBox={`0 0 ${width} ${height}`}
            role="group" aria-label="全球等积密度地图，点击格网查看统计，键盘用方向键和回车"
            tabIndex={0} onClick={click} onKeyDown={applyKey} onBlur={() => setFocusCell(null)}>
            <path fill="#0d1c2a" stroke="#4d6d83" strokeWidth={1} d={worldD} />
            <path fill="#344955" d={data.landD} />
            <path fill="none" stroke="#7793a3" strokeOpacity={0.25} strokeWidth={0.7} d={gridD} />
            {paths.map((d, rank) => d && <path key={colors[rank]} d={d} fill={colors[rank]}
              stroke="#172534" strokeWidth={0.4} fillOpacity={0.84} />)}
            {focusCell !== null && <path d={cellPath(focusCell, grid)} fill="none" stroke="#efefef" strokeDasharray="3 2" />}
            {activeCell !== null && <path d={cellPath(activeCell, grid)} fill="none" stroke="#ffffff" strokeWidth={1.9} />}
          </svg>
          <footer className="equal-earth-footer">
            <div><strong>风暴次 / 百万 km² / 档案年</strong><span> · 固定对数分级</span></div>
            <ul className="equal-earth-legend" aria-label="密度图例">
              <li><i style={{ background: '#0d1c2a' }} />0</li>
              {colors.map((color, i) => <li key={color}><i style={{ background: color }} />{labels[i]}</li>)}
            </ul>
            {grid && cellBounds && selectedCount !== undefined
              ? <div className="equal-earth-selection" role="status" data-testid="equal-earth-cell-summary">
                <span>{countFormat.format(selectedCount)} 个 SID · {densityFormat.format(annualCellDensity(selectedCount, grid, yearCount))} 风暴次 / 百万 km² / 档案年</span>
                <span>{geoFormat.format(cellBounds[0])}° 至 {geoFormat.format(cellBounds[2])}° 经度 · {geoFormat.format(cellBounds[1])}° 至 {geoFormat.format(cellBounds[3])}° 纬度</span>
                <button type="button" onClick={() => onCellSelect(null)}>清除格网筛选</button>
              </div>
              : <div className="equal-earth-source" data-testid="equal-earth-cell-summary">点选格网查看数量和范围</div>}
            <div className="equal-earth-source">单格约 {countFormat.format(Math.round(grid.cellAreaKm2))} km² · IBTrACS {data.index.ibtracsVersion} · Natural Earth 陆地 · 作者 {projectAuthor.name}</div>
          </footer>
        </>}
  </section>
}
