import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { StatsChart, TrackChart } from '../analytics/Charts'
import { formatUtc } from '../stores/presentation'
import { BASIN_LABELS, type GeographicPoint, type StormPoint, type StormSummary, type StormTrack } from '../storms/data'
import { WindFrameStore, type Dataset, type DatasetKey } from '../wind/frames'
import './story.css'

export type StoryChapter = 'distribution' | 'genesis' | 'evolution' | 'wind' | 'vertical' | 'statistics'
type StoryLayer = '10m' | '850' | '500' | '200'

export interface StoryScene {
  id: StoryChapter
  view: 'global' | 'region' | 'tilt' | 'overview'
  time: number | null
  focus: GeographicPoint | null
  layers: StoryLayer[]
  scalar: 'mslp' | null
  track: boolean
  density: boolean
  reducedMotion: boolean
}

const ERA5_TIME = Date.UTC(2023, 6, 27, 12)
const PRESSURE_LEVELS = ['850', '500', '200'] as const
const MOTION = '(prefers-reduced-motion: reduce)'
const NOAA = 'https://www.ncei.noaa.gov/products/international-best-track-archive'
const ERA5_SURFACE = 'https://cds.climate.copernicus.eu/datasets/reanalysis-era5-single-levels'
const ERA5_PRESSURE = 'https://cds.climate.copernicus.eu/datasets/reanalysis-era5-pressure-levels'
const chapters: ReadonlyArray<{ id: StoryChapter; label: string; title: string }> = [
  { id: 'distribution', label: '全球分布', title: '热带气旋在哪里生成' },
  { id: 'genesis', label: '台风生成', title: '杜苏芮的档案起点' },
  { id: 'evolution', label: '路径演化', title: '从西北太平洋移向福建近岸' },
  { id: 'wind', label: '近地面风', title: '同一时次的近地面风与海平面气压' },
  { id: 'vertical', label: '垂直结构', title: '三个气压面如何比较' },
  { id: 'statistics', label: '统计总结', title: '把一个事件放回全球样本' },
]

function phasePoint(point: StormPoint) {
  return point.nature === 'TS' || point.nature === 'SS'
}

export function storyObservations(track: StormTrack | null) {
  const points = track?.points ?? []
  const genesis = points.find(phasePoint)
  const windPeak = track?.summary.maxWind
  const lowPressure = track?.summary.minPressure
  const peak = windPeak == null ? undefined : points.find((point) => phasePoint(point) && point.wind === windPeak)
  const minimum = lowPressure == null ? undefined : points.find((point) => phasePoint(point) && point.pressure === lowPressure)
  const sample = points.find(({ time }) => time === ERA5_TIME)
  return { genesis, peak, minimum, sample, last: points.at(-1) }
}

function locationOf(point?: GeographicPoint): GeographicPoint | null {
  return point ? { lon: point.lon, lat: point.lat } : null
}

export function buildStoryScenes(track: StormTrack | null, reducedMotion: boolean): StoryScene[] {
  const { genesis, peak, minimum, sample, last } = storyObservations(track)
  const evolution = peak ?? minimum ?? last
  const atlas = { time: null, focus: null, layers: [], scalar: null, track: false, density: true, reducedMotion }
  const caseScene = { view: 'region' as const, layers: [], scalar: null, track: true, density: false, reducedMotion }
  return [
    { ...atlas, id: 'distribution', view: 'global' },
    { ...caseScene, id: 'genesis', time: genesis?.time ?? null, focus: locationOf(genesis) },
    { ...caseScene, id: 'evolution', time: evolution?.time ?? null, focus: locationOf(evolution) },
    { ...caseScene, id: 'wind', time: ERA5_TIME, focus: locationOf(sample), layers: ['10m'], scalar: 'mslp' },
    { ...caseScene, id: 'vertical', view: 'tilt', time: ERA5_TIME, focus: locationOf(sample), layers: [...PRESSURE_LEVELS] },
    { ...atlas, id: 'statistics', view: 'overview' },
  ]
}

/** Follow the chapter at a stable reading line near the top of the scroll panel. */
export function storyChapterAt(tops: readonly number[], scrollTop: number, viewportHeight: number) {
  const line = scrollTop + Math.min(viewportHeight * 0.42, 104)
  let active = 0
  for (let index = 0; index < tops.length; index += 1) {
    if (tops[index] > line) break
    active = index
  }
  return active
}

interface PointValue extends GeographicPoint {
  speed: number | null
  height: number | null
  mslp: number | null
}

export function storyGridIndex(dataset: Pick<Dataset, 'grid'>, point: GeographicPoint): { index: number; lon: number; lat: number } | null {
  const { lon0, lat0, dx, dy, nx, ny } = dataset.grid
  const x = (point.lon - lon0) / dx
  const y = (point.lat - lat0) / dy
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > nx - 1 || y < 0 || y > ny - 1) return null
  const col = Math.round(x)
  const row = Math.round(y)
  return { index: row * nx + col, lon: lon0 + col * dx, lat: lat0 + row * dy }
}

async function weatherAt(store: WindFrameStore, keys: readonly DatasetKey[], time: number, point: GeographicPoint) {
  const datasets = await store.loadIndex()
  return Promise.all(keys.map(async (key): Promise<PointValue | null> => {
    const dataset = datasets[key]
    const timeIndex = dataset.times.indexOf(time)
    const cell = storyGridIndex(dataset, point)
    if (timeIndex < 0 || !cell) return null
    const fields = await store.slice(dataset, timeIndex)
    const u = fields.u[cell.index]
    const v = fields.v[cell.index]
    const height = fields.height?.[cell.index]
    const pressure = fields.mslp?.[cell.index]
    return {
      lon: cell.lon, lat: cell.lat,
      speed: Number.isFinite(u) && Number.isFinite(v) ? Math.hypot(u, v) : null,
      height: Number.isFinite(height) ? height : null,
      mslp: Number.isFinite(pressure) ? pressure / 100 : null,
    }
  }))
}

function SourceLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noreferrer">{children}</a>
}

function StormSource() {
  return <p className="story-source">数据 <SourceLink href={NOAA}>NOAA IBTrACS v04r01</SourceLink></p>
}

function Metrics({ children }: { children: ReactNode }) {
  return <dl className="story-metrics">{children}</dl>
}

function Metric({ label, value }: { label: string; value: string }) {
  return <div><dt>{label}</dt><dd>{value}</dd></div>
}

function textLocation(point: GeographicPoint) {
  return `${Math.abs(point.lat).toFixed(2)}° ${point.lat < 0 ? 'S' : 'N'} · ${Math.abs(point.lon).toFixed(2)}° ${point.lon < 0 ? 'W' : 'E'}`
}

function numberText(value: number, digits = 0) {
  return value.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

function measurement(value: number | null | undefined, digits: number, unit = '') {
  return value == null ? '缺测' : `${numberText(value, digits)}${unit ? ' ' + unit : ''}`
}

function StoryWeather({ point, time, mode }: { point: StormPoint | undefined; time: number; mode: 'wind' | 'vertical' }) {
  const [data, setData] = useState<Array<PointValue | null> | 'error' | null>(null)
  useEffect(() => {
    if (!point) return
    const store = new WindFrameStore()
    let active = true
    const keys: readonly DatasetKey[] = mode === 'wind' ? ['regional'] : PRESSURE_LEVELS
    weatherAt(store, keys, time, point).then((rows) => {
      if (active) setData(rows)
    }, () => {
      if (active) setData('error')
    })
    return () => { active = false; store.destroy() }
  }, [mode, point, time])

  if (!point) return <p className="story-note">同一时次的档案位置尚未就绪。</p>
  if (data === 'error') return <p className="story-note" role="status">ERA5 格点取样读取失败。</p>
  if (data === null) return <p className="story-note" role="status">正在读取该时次的 ERA5 格点…</p>
  const position = data.find((row) => row !== null)
  if (!position) return <p className="story-note">该时次或档案位置超出格点数据覆盖。</p>
  const station = `最邻近格点 ${textLocation(position)}`
  if (mode === 'wind') {
    return <>
      <p className="story-observation">{station}</p>
      <Metrics>
        <Metric label="10 米水平风速" value={measurement(position.speed, 1, 'm/s')} />
        <Metric label="海平面气压" value={measurement(position.mslp, 1, 'hPa')} />
      </Metrics>
    </>
  }
  return <>
    <p className="story-observation">{station}</p>
    <table className="story-levels" aria-label="同一格点的气压层比较">
      <thead><tr><th scope="col">气压面</th><th scope="col">水平风速<br />m/s</th><th scope="col">位势高度<br />gpm</th></tr></thead>
      <tbody>{PRESSURE_LEVELS.map((level, index) => <tr key={level}>
        <th scope="row">{level} hPa</th>
        <td>{measurement(data[index]?.speed, 1)}</td>
        <td>{measurement(data[index]?.height, 0)}</td>
      </tr>)}</tbody>
    </table>
  </>
}

function globalSummary(storms: StormSummary[]) {
  const ids = new Set<string>()
  const basins = new Map<string, number>()
  let fromYear = Infinity
  let throughYear = -Infinity
  for (const storm of storms) {
    if (ids.has(storm.sid)) continue
    ids.add(storm.sid)
    basins.set(storm.basin, (basins.get(storm.basin) ?? 0) + 1)
    fromYear = Math.min(fromYear, storm.year)
    throughYear = Math.max(throughYear, storm.year)
  }
  const largest = [...basins].sort((left, right) => right[1] - left[1])[0]
  return { total: ids.size, basins, largest, yearLabel: ids.size ? `${fromYear}–${throughYear}` : '1980–2025' }
}

interface Props {
  storms: StormSummary[]
  track: StormTrack | null
  onChapter: (chapter: StoryScene) => void
}

export function Storytelling({ storms, track, onChapter }: Props) {
  const [active, setActive] = useState(0)
  const [barBasin, setBarBasin] = useState<string | null>(null)
  const [reducedMotion, setReducedMotion] = useState(() => typeof matchMedia === 'function' && matchMedia(MOTION).matches)
  const viewport = useRef<HTMLDivElement | null>(null)
  const sections = useRef<Array<HTMLElement | null>>([])
  const notify = useRef(onChapter)
  const scenes = useMemo(() => buildStoryScenes(track, reducedMotion), [track, reducedMotion])
  const scene = scenes[active]
  const { genesis, peak, minimum, sample, last } = useMemo(() => storyObservations(track), [track])
  const global = useMemo(() => globalSummary(storms), [storms])
  const largest = global.largest
  const activeBasin = barBasin ? global.basins.get(barBasin) : undefined

  useEffect(() => { notify.current = onChapter }, [onChapter])
  useEffect(() => { notify.current(scene) }, [scene])
  useEffect(() => {
    if (typeof matchMedia !== 'function') return
    const media = matchMedia(MOTION)
    const apply = () => setReducedMotion(media.matches)
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [])
  useEffect(() => {
    const panel = viewport.current
    if (!panel) return
    let frame = 0
    const readPosition = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (panel.clientHeight) {
          setActive(storyChapterAt(sections.current.map((section) => section?.offsetTop ?? Infinity),
            panel.scrollTop, panel.clientHeight))
        }
      })
    }
    panel.addEventListener('scroll', readPosition, { passive: true })
    return () => {
      panel.removeEventListener('scroll', readPosition)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [])

  function go(index: number) {
    const panel = viewport.current
    const target = sections.current[index]
    if (!panel || !target) return
    panel.scrollTo({ top: target.offsetTop, behavior: 'auto' })
    setActive(index)
  }

  const content: ReactNode[] = [
    <>
      <p>把每场风暴档案中首个热带或副热带位置放在地图上，比较各海盆的生成带与空间聚集。</p>
      {global.total > 0 && <Metrics>
        <Metric label="唯一风暴 SID" value={numberText(global.total)} />
        <Metric label="生成 UTC 年" value={global.yearLabel} />
      </Metrics>}
      <p className="story-note">一场风暴只计一个生成点。轨迹采样点数量会随记录频率改变。</p>
      <StormSource />
    </>,
    <>
      {genesis && track ? <>
        <p>档案首个热带或副热带记录位于 {textLocation(genesis)}，归入{BASIN_LABELS[track.summary.basin] ?? track.summary.basin}生成样本。</p>
        <Metrics>
          <Metric label="最佳路径档案时次" value={formatUtc(genesis.time)} />
          <Metric label="档案编号" value={track.summary.sid} />
        </Metrics>
        <p className="story-note">“生成”采用档案统计口径。位置直接读取已发布的最佳路径记录。</p>
      </> : <p className="story-note">正在核对杜苏芮的起始定位。</p>}
      <StormSource />
    </>,
    <>
      <p>沿已归档的定位追踪这场气旋。曲线使用 USA 字段，风速为 1 分钟最大持续风速，气压为中心气压。</p>
      <Metrics>
        <Metric label="档案最大持续风速" value={measurement(peak?.wind, 0, 'kt')} />
        <Metric label="档案最低中心气压" value={measurement(minimum?.pressure, 0, 'hPa')} />
      </Metrics>
      {track && <div className="story-track-chart">
        {active === 2 && <>
          <TrackChart track={track} field="wind" unit="kt" time={scene.time ?? undefined} />
          <TrackChart track={track} field="pressure" unit="kt" time={scene.time ?? undefined} />
        </>}
      </div>}
      {peak && <p className="story-observation">首次达到档案峰值 {formatUtc(peak.time)}。{last && `末次档案定位为 ${formatUtc(last.time)}。`}</p>}
      <p className="story-note">图上的平滑动画可插值，档案强度和表中时刻以已收录记录为准。</p>
      <StormSource />
    </>,
    <>
      <p>{formatUtc(ERA5_TIME)} 的 ERA5 显示 10 米 U/V 风与海平面气压。本章固定取样时次，位置取同一时次的杜苏芮路径档案。</p>
      <div className="story-weather-wind">
        {active === 3 && <StoryWeather key="wind-point" point={sample} time={ERA5_TIME} mode="wind" />}
      </div>
      <p className="story-note">ERA5 为再分析格点，与风暴档案中的中心气压和最大持续风速具有不同空间尺度。</p>
      <p className="story-source">数据 <SourceLink href={ERA5_SURFACE}>Copernicus CDS ERA5 单层</SourceLink> · <SourceLink href={NOAA}>NOAA IBTrACS</SourceLink></p>
    </>,
    <>
      <p>以 {formatUtc(ERA5_TIME)} 为固定取样时次。比较 850、500 与 200 hPa 的水平风速和由位势换算的位势高度。</p>
      <div className="story-weather-vertical">
        {active === 4 && <StoryWeather key="pressure-point" point={sample} time={ERA5_TIME} mode="vertical" />}
      </div>
      <p className="story-note">气压面高度随时空变化。图示可垂直夸张，位于地表以下的格点按缺测处理。</p>
      <p className="story-source">数据 <SourceLink href={ERA5_PRESSURE}>Copernicus CDS ERA5 气压层</SourceLink></p>
    </>,
    <>
      {largest ? <p>{global.yearLabel} 年档案中，{BASIN_LABELS[largest[0]] ?? largest[0]}记录了最多的生成事件，占全部唯一风暴的 {numberText(largest[1] / global.total * 100, 1)}%。</p>
        : <p>按生成海盆汇总全球档案，比较各海盆生成数量。</p>}
      {global.total > 0 && <div className="story-stat-chart">
        {active === 5 && <StatsChart storms={storms} metric="basin" onSelect={(_, value) => setBarBasin(String(value))} />}
      </div>}
      {barBasin && activeBasin !== undefined && <p className="story-observation" aria-live="polite">
        {BASIN_LABELS[barBasin] ?? barBasin} · {numberText(activeBasin)} 场唯一风暴
      </p>}
      <p className="story-note">海盆按首个符合条件的生成位置归属。单场风暴适用于说明实例，海盆活动特征需要档案样本支持。</p>
      <StormSource />
    </>,
  ]

  return <section className="storytelling" aria-label="杜苏芮滚动叙事" data-story-chapter={scene.id}>
    <header className="story-heading">
      <div><h2>杜苏芮的时空演化</h2><span aria-label={`第 ${active + 1} 章，共 ${chapters.length} 章`}>{active + 1}/{chapters.length}</span></div>
      <p>滚动或选择章节以联动地图。</p>
      <nav className="story-navigation" aria-label="叙事章节">
        {chapters.map(({ id, label }, index) => <button key={id} type="button"
          aria-current={index === active ? 'step' : undefined} aria-controls={`story-${id}`} onClick={() => go(index)}>{label}</button>)}
      </nav>
    </header>
    <div className="story-scroll" ref={viewport} tabIndex={0} aria-label="滚动叙事正文">
      {chapters.map(({ id, title }, index) => <article className="story-chapter" id={`story-${id}`} key={id}
        ref={(element) => { sections.current[index] = element }} aria-labelledby={`story-title-${id}`}>
        <h3 id={`story-title-${id}`}>{title}</h3>
        {content[index]}
      </article>)}
    </div>
  </section>
}
