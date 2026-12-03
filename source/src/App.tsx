import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Viewer } from 'cesium'
import { Activity, BarChart3, BookOpen, Crosshair, Earth, Grid2X2, Info, Layers3, Minus, PanelLeftClose, PanelLeftOpen,
  PanelRightClose, PanelRightOpen, Plus, RotateCcw, Settings2, Wind } from 'lucide-react'
import { EqualEarthAnalysis, type DensitySelection } from './analytics/EqualEarth'
import { Storytelling, type StoryScene } from './story/Storytelling'
import { AboutData } from './components/AboutData'
import { projectAuthor } from './stores/project'
import { ScaleBar } from './globe/ScaleBar'
import { useMobileMap } from './components/useMobileMap'
import { NodeButtons, SelectedStormBadge, StormMapPopup, TrackModeButtons } from './components/ArchiveSelection'
import { AceAnalysis } from './analytics/Ace'
import { directionBin, metrics, StatsChart, type Metric } from './analytics/Charts'
import { CoastalControls } from './components/CoastalControls'
import { Gradient, Select, Timeline, Toggle } from './components/Controls'
import { ArchiveLegend, displayName, emptyFilter, Filters, ScopeSummary, StormDetails, WindControls, WindGuide,
  type StormFilter, type WindControl } from './components/Panels'
import { Globe, flyMap, focusStorm, followMap, mapCoordinate, type MapTheme, type MapView } from './globe/Globe'
import { LandslideLayer } from './layers/LandslideLayer'
import { imergTime } from './layers/CoastalImagery'
import { useCoastalLayers } from './layers/useCoastalLayers'
import { StormLayerController, type StormMapPick, type TrackDisplayMode } from './storms/controller'
import { focusStormTrack, stormKeyNodes, type StormKeyNode } from './storms/geometry'
import { interpolateStorm, loadArchiveIndex, loadDoksuri, loadStorm, loadStormYear, type StormSummary, type StormTrack } from './storms/data'
import { caseEnd, caseStart, coordinate, formatUtc, globalEnd, globalStart, hour, type Mode, type WindUnit } from './stores/presentation'
import { asset } from './utils/assets'
import { SCALAR_LEGENDS, WIND_LEGEND, WindLayerController, recommendedParticleCount, type WindStatus } from './wind/controller'

const navigation = [
  { id: 'archive', label: '历史档案', icon: Earth },
  { id: 'storm', label: '风暴档案', icon: BookOpen },
  { id: 'global', label: '全球风场', icon: Wind },
  { id: 'case', label: '杜苏芮回放', icon: Activity },
  { id: 'vertical', label: '垂直大气', icon: Layers3 },
  { id: 'stats', label: '统计分析', icon: BarChart3 },
  { id: 'story', label: '滚动叙事', icon: BookOpen },
  { id: 'about', label: '关于与数据', icon: Info },
] as const

const modeLabels = {
  archive: ['NOAA · IBTrACS v04r01', '全球热带气旋', '1980–2025 · 按生成时间统计', '风暴筛选', '风暴详情'],
  storm: ['NOAA · IBTrACS v04r01', '单次风暴档案', '全球热带气旋档案 · 1980–2025', '检索风暴', '风暴生命史'],
  vertical: ['ERA5 气压层 · 西北太平洋', '垂直大气', '杜苏芮 · 2023.07.24–28 · 0.25°', '层次控制', '气压层与时间'],
  story: ['杜苏芮 · 2023 · IBTrACS / ERA5', '滚动地图叙事', '从全球格局到气压面环流', '阅读章节', '档案与图例'],
  global: ['ERA5 · 全球再分析', '全球 10 米风场', '2023.07.27 · 6 小时源时次 · 0.5°', '全球风场', '风场说明'],
  case: ['ERA5 × IBTrACS · 西北太平洋', '杜苏芮台风', '2023.07.20–30 · 0.25° · 协调世界时', '图层控制', '风暴详情'],
  about: ['', '', '', '', ''],
  stats: ['IBTrACS · 地图与统计', '风暴空间分布', '1980–2025 · 按生成时间统计', '风暴筛选', '统计概览'],
}

const defaultTimes = { global: Date.UTC(2023, 6, 27, 12), case: Date.UTC(2023, 6, 26, 12) }
const getMode = (): Mode => navigation.find(({ id }) => id === location.hash.slice(1))?.id ?? 'archive'

export function App() {
  const [mode, setMode] = useState(getMode)
  const [viewer, setViewer] = useState<Viewer | null>(null)
  const [error, setError] = useState('')
  const [dataError, setDataError] = useState('')
  const [storms, setStorms] = useState<StormSummary[]>([])
  const [doksuri, setDoksuri] = useState<StormTrack | null>(null)
  const [year, setYear] = useState(2023)
  const [statsYear, setStatsYear] = useState(0)
  const [filters, setFilters] = useState<StormFilter>(emptyFilter)
  const [selectedStormId, setSelectedStormId] = useState<string | null>(null)
  const [focusTarget, setFocusTarget] = useState<string | null>(null)
  const [trackMode, setTrackMode] = useState<TrackDisplayMode>('focus')
  const [mapPopup, setMapPopup] = useState<StormMapPick | null>(null)
  const [picked, setPicked] = useState<number>()
  const [loadedSelected, setLoadedSelected] = useState<StormTrack | null>(null)
  const selected = loadedSelected?.summary.sid === selectedStormId ? loadedSelected : null
  const [history, setHistory] = useState<StormTrack[]>([])
  const [historyOpacity, setHistoryOpacity] = useState(0.75)
  const [equalMap, setEqualMap] = useState(false)
  const [densitySelection, setDensitySelection] = useState<DensitySelection | null>(null)
  const [storyScene, setStoryScene] = useState<StoryScene>()
  const mobile = useMobileMap()
  const [mobilePanel, setMobilePanel] = useState<'left' | 'right' | null>(null)
  const [showTrack, setShowTrack] = useState(true)
  const [theme, setTheme] = useState<MapTheme>('dark')
  const [grid, setGrid] = useState(false)
  const [spin, setSpin] = useState(true)
  const [lighting, setLighting] = useState(false)
  const [flat, setFlat] = useState(false)
  const [settings, setSettings] = useState(false)
  const [leftOpen, setLeftOpen] = useState(true)
  const [rightOpen, setRightOpen] = useState(true)
  const [unit, setUnit] = useState<WindUnit>('kt')
  const [time, setTime] = useState(defaultTimes.case)
  const [replay, setReplay] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [playbackSpeed, setPlaybackSpeed] = useState(1)
  const [wind, setWind] = useState<WindControl>(() => ({
    layers: ['10m'], opacity: { '10m': 0.88, '850': 0.88, '500': 0.82, '200': 0.78 },
    count: Math.max(200, Math.min(3000, Math.round(recommendedParticleCount() / 50) * 50)),
    speed: 1.1, trail: 9, exaggeration: 12, scalar: null,
  }))
  const [windStatus, setWindStatus] = useState<WindStatus>()
  const [coast, setCoast] = useState(false)
  const [coastalStatus, setCoastalStatus] = useState<Awaited<ReturnType<LandslideLayer['show']>>>('off')
  const [follow, setFollow] = useState(false)
  const [metric, setMetric] = useState<Metric>('year')
  const [camera, setCamera] = useState<{ lon: number; lat: number } | null>(null)
  const stormController = useRef<StormLayerController | null>(null)
  const coastPanel = useRef<HTMLDivElement>(null)
  const coastLayer = useRef<LandslideLayer | null>(null)
  const windController = useRef<WindLayerController | null>(null)
  const mapPick = useRef<(value: StormMapPick) => void>(() => {})
  const statPick = useRef<(type: Metric, value: string | number) => void>(() => {})
  const chartPick = useCallback((type: Metric, value: string | number) => statPick.current(type, value), [])
  const onViewer = useCallback(setViewer, [])
  const onError = useCallback(setError, [])
  const dismissMapPopup = useCallback(() => setMapPopup(null), [])
  const about = mode === 'about'
  const snapshot = mode === 'global'
  const vertical = mode === 'vertical'
  const storyMode = mode === 'story'
  const stormMode = mode === 'storm'
  const archivePage = mode === 'archive' || stormMode
  const caseMode = mode === 'case' || vertical
  const stats = mode === 'stats'
  const windMode = snapshot || caseMode || Boolean(storyMode && storyScene?.layers.length)
  const equalActive = (stats && equalMap) || (storyMode && storyScene?.density === true)
  const leftVisible = mobile ? mobilePanel === 'left' : leftOpen
  const rightVisible = mobile ? mobilePanel === 'right' : rightOpen
  const coastal = useCoastalLayers(viewer, mode === 'case', flat, time)
  const coastalDetail = mode === 'case' && coastal.showWorldCover && coastal.worldcoverStatus === 'ready'
  const [mapSource, mapTitle, mapSubtitle, leftTitle, rightTitle] = modeLabels[mode]

  const go = (next: Mode) => {
    if (mode !== next) { location.hash = next; setMode(next) }
  }
  useEffect(() => {
    const update = () => setMode(getMode())
    addEventListener('hashchange', update)
    return () => removeEventListener('hashchange', update)
  }, [])
  useEffect(() => {
    let active = true
    loadArchiveIndex().then((index) => {
      if (active) setStorms(index.storms)
    }).catch(() => { if (active) setDataError('历史轨迹索引加载失败') })
    loadDoksuri().then((track) => { if (active) setDoksuri(track) })
      .catch(() => { if (active) setDataError('杜苏芮档案加载失败') })
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (!viewer) return
    const tracks = new StormLayerController(viewer, (value) => mapPick.current(value))
    const windLayers = new WindLayerController(viewer)
    const landslides = new LandslideLayer(viewer)
    coastLayer.current = landslides
    stormController.current = tracks
    windController.current = windLayers
    const update = () => { if (!viewer.isDestroyed()) setCamera(mapCoordinate(viewer)) }
    update()
    viewer.camera.percentageChanged = 0.006
    let lastReadout = 0
    const removeChange = viewer.camera.changed.addEventListener(() => {
      const now = performance.now()
      if (now - lastReadout > 170) { lastReadout = now; update() }
    })
    const remove = viewer.camera.moveEnd.addEventListener(update)
    return () => {
      remove()
      removeChange()
      tracks.destroy()
      windLayers.destroy()
      landslides.destroy()
      coastLayer.current = null
      stormController.current = null
      windController.current = null
    }
  }, [viewer])
  useEffect(() => {
    setPlaying(false)
    setFollow(false)
    setPicked(undefined)
    setMapPopup(null)
    setReplay(mode === 'storm')
    setMobilePanel(null)
    setWindStatus(undefined)
    if (mode === 'story') setLeftOpen(true)
    if (mode === 'global' || mode === 'case') setTime(defaultTimes[mode])
    if (mode === 'case' || mode === 'vertical' || mode === 'storm') setShowTrack(true)
    if (mode === 'vertical') {
      setFlat(false)
      setTime(defaultTimes.case)
      setWind((previous) => ({ ...previous, layers: ['10m', '850', '500', '200'], scalar: null }))
    }
  }, [mode])
  useEffect(() => { if (viewer && !storyMode && !about) flyMap(viewer, vertical ? 'tilt' : caseMode ? 'region' : stats ? 'overview' : 'global', 1.1) }, [viewer, mode, caseMode, stats, storyMode, vertical, about])
  useEffect(() => {
    if (!viewer || !storyMode || !storyScene || equalActive) return
    if (storyScene.time !== null) setTime(storyScene.time)
    const duration = storyScene.reducedMotion ? 0 : 1.15
    if (storyScene.focus && storyScene.view !== 'tilt') focusStorm(viewer, storyScene.focus, duration)
    else flyMap(viewer, storyScene.view, duration)
  }, [viewer, storyMode, storyScene, equalActive])
  useEffect(() => {
    if (!viewer || viewer.isDestroyed() || about) return
    viewer.useDefaultRenderLoop = !equalActive
    return () => { if (!viewer.isDestroyed()) viewer.useDefaultRenderLoop = true }
  }, [viewer, equalActive, about])

  const { basin, month, category, direction, query } = filters
  const matches = useCallback((item: StormSummary) =>
    (!basin || item.basin === basin) && (!month || item.month === month) &&
    (!category || item.category === category) &&
    (direction < 0 || (item.meanDirection !== null && directionBin(item.meanDirection) === direction)),
  [basin, month, category, direction])
  const yearFilter = stats ? statsYear : year
  const cohort = useMemo(() => storms.filter((item) => matches(item) && (!yearFilter || item.year === yearFilter)), [storms, matches, yearFilter])
  const selectedSids = useMemo(() => densitySelection && new Set(densitySelection.sids), [densitySelection])
  const chartCohort = useMemo(() => stats && equalMap && selectedSids ? cohort.filter((storm) => selectedSids.has(storm.sid)) : cohort, [stats, equalMap, cohort, selectedSids])
  const visible = useMemo(() => {
    const term = query.trim().toLowerCase()
    const result = term ? storms.filter((item) => item.sid.toLowerCase().includes(term) ||
      displayName(item).toLowerCase().includes(term) || (item.name === 'DOKSURI' && '杜苏芮'.includes(term))) : chartCohort
    return [...result].sort((a, b) => Number(b.sid === selectedStormId) - Number(a.sid === selectedStormId) || (b.maxWind ?? -1) - (a.maxWind ?? -1))
  }, [storms, chartCohort, query, selectedStormId])
  const bySid = useMemo(() => new Map(storms.map((item) => [item.sid, item])), [storms])
  const selectedSummary = selectedStormId ? bySid.get(selectedStormId) : undefined
  const activeTrackMode = archivePage && selectedSummary ? trackMode : 'all'
  const pick = (id: string, pointTime?: number) => {
    const summary = bySid.get(id)
    if (!summary) return
    setMapPopup(null)
    setPicked(pointTime)
    setRightOpen(true)
    if (mobile) setMobilePanel('right')
    if (caseMode || storyMode) {
      if (pointTime !== undefined) setTime(Math.min(caseEnd, Math.max(caseStart, pointTime)))
      return
    }
    setSelectedStormId(id)
    setDataError((current) => current === '风暴轨迹加载失败' ? '' : current)
    if (archivePage) {
      setFocusTarget(id)
      setFollow(false)
      setShowTrack(true)
    }
    setReplay(stormMode)
    setPlaying(false)
    if (stats) { if (statsYear) setStatsYear(summary.year) }
    else setYear(summary.year)
    if (!matches(summary)) setFilters({ ...emptyFilter, query })
  }
  const clearSelection = useCallback(() => {
    setSelectedStormId(null)
    setLoadedSelected(null)
    setFocusTarget(null)
    setPicked(undefined)
    setPlaying(false)
    setReplay(false)
    setFollow(false)
    setMapPopup(null)
    setTrackMode('focus')
    setDataError((current) => current === '风暴轨迹加载失败' ? '' : current)
  }, [])
  const inspectNode = (value: Extract<StormMapPick, { kind: 'node' }>) => {
    setPicked(value.node.point.time)
    setMapPopup(value)
    if (replay) { setPlaying(false); setTime(value.node.point.time) }
  }
  mapPick.current = (value) => {
    if (value.kind === 'node') {
      if (archivePage && value.sid === selectedStormId) inspectNode(value)
      return
    }
    const [first] = value.candidates
    if (!first) { dismissMapPopup(); return }
    if (value.candidates.length === 1) { pick(first.sid, first.time); return }
    setMapPopup(value)
  }
  const lastArchiveRoute = useRef<Mode | undefined>(undefined)
  useEffect(() => {
    if (!storms.length || lastArchiveRoute.current === mode) return
    lastArchiveRoute.current = mode
    if (mode !== 'storm') return
    if (selectedSummary) {
      setFocusTarget(selectedSummary.sid)
      return
    }
    if (!doksuri) { lastArchiveRoute.current = undefined; return }
    setSelectedStormId(doksuri.summary.sid)
    setFocusTarget(doksuri.summary.sid)
    setYear(doksuri.summary.year)
  }, [mode, storms.length, selectedSummary, doksuri])
  useEffect(() => {
    if (!selectedSummary) return
    let active = true
    loadStorm(selectedSummary).then((track) => {
      if (!active) return
      if (!track) { setDataError('风暴轨迹加载失败'); return }
      setLoadedSelected(track)
    }).catch(() => { if (active) setDataError('风暴轨迹加载失败') })
    return () => { active = false }
  }, [selectedSummary])
  useEffect(() => {
    if (!selectedSummary || (!archivePage && !stats)) return
    if (!matches(selectedSummary) || (mode === 'archive' && selectedSummary.year !== year)
      || (stats && statsYear !== 0 && selectedSummary.year !== statsYear)) clearSelection()
  }, [archivePage, clearSelection, matches, mode, selectedSummary, stats, statsYear, year])
  useEffect(() => {
    if (stormMode && selected) setTime(selected.summary.start)
  }, [stormMode, selected])
  useEffect(() => {
    if (!viewer || !archivePage || !selected || selected.summary.sid !== focusTarget) return
    focusStormTrack(viewer, selected, window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 1.5)
    setFocusTarget(null)
  }, [viewer, archivePage, focusTarget, selected])
  const mapYear = storyMode ? 2023 : stats ? statsYear || selected?.summary.year || year : year
  useEffect(() => {
    if (windMode || stormMode || about) return
    let active = true
    loadStormYear(mapYear).then((tracks) => { if (active) setHistory(tracks) })
      .catch(() => { if (active) setDataError('年份轨迹加载失败') })
    return () => { active = false }
  }, [windMode, stormMode, mapYear, about])
  const mapTracks = useMemo(() => windMode || stormMode || about || (!storyMode && !showTrack) || (storyMode && storyScene?.id !== 'distribution') ? []
    : history.filter(({ summary }) => summary.year === mapYear && (storyMode || matches(summary))),
  [windMode, stormMode, about, showTrack, history, mapYear, matches, storyMode, storyScene?.id])
  useEffect(() => {
    if (about || viewer?.isDestroyed()) return
    stormController.current?.setHistory(mapTracks, historyOpacity, activeTrackMode, (archivePage || stats) ? selectedStormId : null)
  }, [viewer, mapTracks, historyOpacity, activeTrackMode, archivePage, stats, selectedStormId, about])

  const detailTrack = caseMode || storyMode ? doksuri : selected
  const bounds: [number, number] | null = snapshot ? [globalStart, globalEnd] : caseMode ? [caseStart, caseEnd]
    : archivePage && replay && selected ? [selected.summary.start, selected.summary.end] : null
  const activeScalar = storyMode ? storyScene?.scalar : caseMode ? wind.scalar : null
  const end = bounds?.[1]
  useEffect(() => {
    if (!playing || end === undefined) return
    const minutes = snapshot ? 38 : caseMode ? 95 : 45
    const timer = setInterval(() => setTime((previous) => Math.min(end, previous + minutes * 60_000 * playbackSpeed)), 150)
    return () => clearInterval(timer)
  }, [playing, end, snapshot, caseMode, playbackSpeed])
  useEffect(() => { if (playing && end !== undefined && time >= end) setPlaying(false) }, [time, playing, end])
  const replayTime = caseMode || (storyMode && storyScene?.time != null) || (archivePage && replay) ? time : undefined
  useEffect(() => {
    if (about || viewer?.isDestroyed()) return
    const track = snapshot || (!storyMode && !showTrack) || (storyMode && !storyScene?.track) || (!caseMode && !storyMode && !stormMode && detailTrack &&
      (!matches(detailTrack.summary) || detailTrack.summary.year !== mapYear)) ? null : detailTrack
    stormController.current?.setSelected(track, replayTime, archivePage)
    if (follow && track && replayTime !== undefined) {
      const position = interpolateStorm(track, replayTime)
      if (position) followMap(viewer, position)
    }
  }, [viewer, snapshot, caseMode, storyMode, stormMode, storyScene?.track, archivePage, detailTrack, mapYear, matches, showTrack, replayTime, follow, about])

  const keyNodes = useMemo(() => archivePage && selected ? stormKeyNodes(selected) : [], [archivePage, selected])

  const activeLayers = useMemo(() => snapshot ? [{ id: '10m' as const, opacity: wind.opacity['10m'] }]
    : (storyMode ? storyScene?.layers ?? [] : caseMode ? wind.layers : []).map((id) => ({ id, opacity: wind.opacity[id] })),
    [snapshot, caseMode, storyMode, storyScene?.layers, wind.layers, wind.opacity])
  useEffect(() => {
    const controller = windController.current
    if (!controller) return
    let active = true
    void controller.update({
      mode: snapshot ? 'global' : 'regional', time, layers: activeLayers, count: wind.count, speed: wind.speed,
      trail: wind.trail, exaggeration: wind.exaggeration, scalar: storyMode ? storyScene?.scalar : caseMode ? wind.scalar : null,
    }).then((status) => { if (active) setWindStatus(status) }, () => {
      if (active) setDataError('ERA5 图层读取失败')
    })
    return () => { active = false }
  }, [viewer, snapshot, caseMode, storyMode, storyScene?.scalar, time, activeLayers, wind])
  useEffect(() => {
    const layer = coastLayer.current
    if (!layer) return
    let active = true
    void layer.show(mode === 'case' && coast).then((result) => { if (active) setCoastalStatus(result) })
    return () => { active = false }
  }, [viewer, mode, coast])
  useEffect(() => {
    coastLayer.current?.setSurfaceSampler(coastal.terrainStatus === 'ready' ? coastal.sampleTerrainHeight : undefined)
  }, [viewer, coastal.terrainStatus, coastal.sampleTerrainHeight])
  const changeStat = (type: Metric, value: string | number) => {
    if (type === 'year') { setStatsYear(statsYear === value ? 0 : Number(value)); return }
    if (type === 'lifetime') { pick(String(value)); return }
    if (type === 'month') setFilters({ ...filters, month: month === value ? 0 : Number(value) })
    if (type === 'basin') setFilters({ ...filters, basin: basin === value ? '' : String(value) })
    if (type === 'category') setFilters({ ...filters, category: category === value ? '' : String(value) })
    if (type === 'direction') setFilters({ ...filters, direction: direction === value ? -1 : Number(value) })
  }
  statPick.current = changeStat
  const changeFollow = (enabled: boolean) => { setFollow(enabled); if (enabled) setSpin(false) }
  const toggleReplay = () => {
    if (!detailTrack) return
    setReplay(!replay)
    setTime(picked ?? detailTrack.summary.start)
    setPlaying(false)
  }
  const changeYear = (value: number) => {
    if (stats) setStatsYear(value)
    else { setYear(value); setReplay(false); setPlaying(false) }
  }
  const scene = (view: MapView) => { if (view === 'tilt') setSpin(false); flyMap(viewer, stats && view === 'reset' ? 'overview' : view) }
  const setCoastalTerrain = (enabled: boolean) => {
    coastal.setShowTerrain(enabled)
    if (enabled && !flat) { changeFollow(false); scene('terrain') }
  }
  const setWorldCover = (enabled: boolean) => {
    coastal.setShowWorldCover(enabled)
    if (enabled) { changeFollow(false); scene('jinjiang') }
  }
  const setImerg = (enabled: boolean) => {
    coastal.setShowImerg(enabled)
    if (enabled) setWind((current) => ({ ...current, scalar: null }))
  }
  const selectWeather = (control: WindControl) => {
    setWind(control)
    if (control.scalar) coastal.setShowImerg(false)
  }
  const jumpImerg = () => {
    setPlaying(false)
    changeFollow(false)
    setTime(imergTime)
    scene('coast')
  }
  const zoom = (direction: 1 | -1) => {
    if (!viewer) return
    const { camera, scene } = viewer
    const height = camera.positionCartographic.height
    const distance = coastalDetail ? height * 0.2 : Math.max(15_000, height * 0.2)
    if (direction === 1) {
      const remaining = Math.max(0, height - scene.screenSpaceCameraController.minimumZoomDistance)
      if (remaining > 0) camera.zoomIn(Math.min(distance, remaining))
    } else camera.zoomOut(distance)
  }
  const emptyWind = windMode && activeLayers.length > 0 && activeLayers.every(({ id }) =>
    windStatus?.layers[id] === 'error' || windStatus?.layers[id] === 'unavailable')
  const displayedPressureLayers = activeLayers.filter(({ id }) => id !== '10m' && windStatus?.layers[id] === 'ready').map(({ id }) => id)
  const timestamp = snapshot ? Math.max(globalStart, Math.min(globalEnd, time)) : caseMode ? Math.max(caseStart, Math.min(caseEnd, time)) : time

  const showDensity = () => { setEqualMap(true); setDensitySelection(null); go('stats') }
  return <div className={about ? 'atlas atlas-about' : 'atlas'}>
    <header className="topbar">
      <button className="brand" aria-label="返回历史档案" onClick={() => go('archive')}>
        <img src={asset('assets/storm-atlas.svg')} alt="" />
        <div><strong>风暴纪元</strong><span>STORM ATLAS</span></div>
      </button>
      <nav className="main-nav" aria-label="地图模块">{navigation.map(({ id, label, icon: Icon }) =>
        <button key={id} aria-current={mode === id ? 'page' : undefined} onClick={() => go(id)}><Icon size={17} /><span>{label}</span></button>
      )}</nav>
      <div className="header-actions">
        <span className="system-status"><i />{dataError ? '数据异常' : '本地数据'}</span>
        <button className="icon-button settings-button" aria-label="全局设置" aria-expanded={settings}
          title="全局设置" onClick={() => setSettings(!settings)}><Settings2 size={19} /></button>
      </div>
      {settings && <section className="settings-popover" aria-label="全局设置">
        <h2>全局设置</h2>
        <Select label="底图" value={theme} onChange={(value) => setTheme(value as MapTheme)}>
          <option value="dark">深色科技</option><option value="natural">自然晕渲</option>
        </Select>
        <Select label="档案风速单位" value={unit} onChange={(value) => setUnit(value as WindUnit)}>
          <option value="kt">节 · kt</option><option value="m/s">米/秒 · m/s</option><option value="km/h">千米/小时 · km/h</option>
        </Select>
        <Toggle label="经纬网" checked={grid} onChange={setGrid} />
        <Toggle label="地球缓慢自转" checked={spin} onChange={setSpin} />
        <Toggle label="太阳光照" checked={lighting} onChange={setLighting} />
      </section>}
    </header>
    {about ? <AboutData /> : <>
    <main className={`workspace ${leftVisible ? '' : 'no-left'} ${rightVisible ? '' : 'no-right'}`}>
      {(leftVisible || storyMode) && <aside className={`side-panel left-panel ${!leftVisible ? 'dormant-sheet' : ''}`} data-mobile-drawer={mobile ? 'filters' : undefined} hidden={!leftVisible}>
        <div className="panel-top"><h1>{leftTitle}</h1>
          {mode === 'case' && <button className="text-button coastal-jump" onClick={() => coastPanel.current?.scrollIntoView({ block: 'start' })}>沿海资料</button>}
          <button className="icon-button" aria-label="收起左侧面板" onClick={() => mobile ? setMobilePanel(null) : setLeftOpen(false)}><PanelLeftClose size={17} /></button></div>
        {storyMode ? <Storytelling storms={storms} track={doksuri} onChapter={setStoryScene} /> : windMode ? <WindControls global={snapshot} control={wind} set={selectWeather} status={windStatus}
          showTrack={showTrack} setShowTrack={setShowTrack} follow={follow} setFollow={changeFollow} tilt={() => scene('tilt')} />
          : <Filters filters={filters} setFilter={setFilters} year={yearFilter} changeYear={changeYear} stats={stats} singleStorm={stormMode}
            showTrack={showTrack} setShowTrack={setShowTrack} density={Boolean(stats && equalMap)} setDensity={(enabled) => { if (enabled) showDensity(); else { setEqualMap(false); setDensitySelection(null) } }}
            opacity={historyOpacity} setOpacity={setHistoryOpacity} visible={visible} sid={selectedStormId} select={pick}
            trackModes={mode === 'archive' ? <TrackModeButtons mode={activeTrackMode} onChange={setTrackMode} hasSelection={Boolean(selectedSummary)} /> : undefined}
            loaded={storms.length > 0} clear={() => { setFilters(emptyFilter); setStatsYear(0); setDensitySelection(null) }} />}
        {mode === 'case' && <div className="panel-section" ref={coastPanel}>
          <CoastalControls layers={coastal} flat={flat} onTerrain={setCoastalTerrain}
            onWorldCover={setWorldCover} onImerg={setImerg} jumpImerg={jumpImerg}
            locate={() => { changeFollow(false); scene('jinjiang') }}
            incline={() => { changeFollow(false); scene('terrain') }} />
          <Toggle label="NASA COOLR 滑坡编目" checked={coast} onChange={setCoast} />
          {coast && coastalStatus === 'ready' && <p className="muted compact" data-testid="coastal-status">
            {coastLayer.current?.details?.eventDate} · {coastLayer.current?.details?.count} 个编目点 · 静态事件
          </p>}
          {coast && coastalStatus === 'unavailable' && <p className="layer-status">本地可选编目暂不可用</p>}
          {coast && coastalStatus === 'error' && <p className="layer-status">滑坡编目读取失败</p>}
          {coast && coastalStatus === 'ready' && <button className="secondary-button full" onClick={() => { changeFollow(false); scene('coast') }}>定位编目区域</button>}
        </div>}
      </aside>}
      <section className={`map-stack ${stats ? 'stats-stack' : ''}`} aria-label="地图与分析">
        <div className={theme === 'natural' ? 'map-stage natural-map' : 'map-stage'} data-storm-display={archivePage ? (stormMode ? 'selected' : activeTrackMode) : undefined} data-wind-ready={windMode ? activeLayers.filter(({ id }) => windStatus?.layers[id] === 'ready').map(({ id }) => id).join(',') : ''}>
          <div className={equalActive ? 'globe-stage hidden-globe' : 'globe-stage'}><Globe onViewer={onViewer} onError={onError} options={{
            theme, grid, spin: spin && !mapPopup && !storyMode && !(archivePage && selectedSummary), lighting, flat, coastalDetail, time: windMode || replayTime !== undefined ? timestamp : Date.UTC(year, 6, 27, 12),
          }} /></div>
          {equalActive && <EqualEarthAnalysis key={storyMode ? storyScene?.id : 'analysis'} initialMode={storyMode && storyScene?.id === 'distribution' ? 'genesis' : 'track'} storms={storyMode ? storms : cohort} yearCount={storyMode || !statsYear ? 46 : 1}
            timeLabel={storyMode || !statsYear ? '1980–2025' : String(statsYear)} selection={densitySelection} onCellSelect={setDensitySelection} />}
          {!equalActive && <div className="map-head">
            {!mobile && !leftOpen && <button className="map-button" aria-label="展开左侧面板" onClick={() => setLeftOpen(true)}><PanelLeftOpen size={17} /></button>}
            <div className="map-caption">
              <div><i className="signal" />{mapSource}</div><h2>{mapTitle}</h2><p>{mapSubtitle}</p>
              {archivePage && selectedSummary && <SelectedStormBadge storm={selectedSummary} loading={!selected && dataError !== '风暴轨迹加载失败'} onClear={clearSelection} />}
            </div>
          </div>}
          {mapPopup && !equalActive && <StormMapPopup value={mapPopup} storms={bySid} unit={unit} onSelect={pick} onClose={dismissMapPopup} />}
          {equalActive && !mobile && (!leftOpen || !rightOpen) && <div className="equal-panel-reopen">
            {!leftOpen && <button className="map-button" aria-label="展开左侧面板" onClick={() => setLeftOpen(true)}><PanelLeftOpen size={17} /></button>}
            {!rightOpen && <button className="map-button" aria-label="展开右侧面板" onClick={() => setRightOpen(true)}><PanelRightOpen size={17} /></button>}
          </div>}
          {(error || dataError) && <div className="map-error" role="alert">{error || dataError}</div>}
          {!error && emptyWind && <div className="map-error wind-unavailable" role="status">当前时次所选风场无数据</div>}
          {!equalActive && <div className="map-actions" aria-label="地图导航">
            {!mobile && !rightOpen && <button className="map-button" aria-label="展开右侧面板" onClick={() => setRightOpen(true)}><PanelRightOpen size={17} /></button>}
            <button className="map-button mode-button" aria-label={flat ? '切换为三维' : '切换为二维'}
              title={flat ? '切换为三维' : '切换为二维'} onClick={() => setFlat(!flat)}>{flat ? '3D' : '2D'}</button>
            <button className="map-button" aria-label="切换经纬网" aria-pressed={grid} title="经纬网" onClick={() => setGrid(!grid)}><Grid2X2 size={17} /></button>
            <button className="map-button" aria-label="西北太平洋区域视图" title="西北太平洋区域视图" onClick={() => scene('region')}><Crosshair size={18} /></button>
            <button className="map-button" aria-label="恢复全球视图" title="恢复全球视图" onClick={() => scene('reset')}><RotateCcw size={17} /></button>
            <div className="map-zoom">
              <button className="map-button" aria-label="放大地图" title="放大" onClick={() => zoom(1)}><Plus size={19} /></button>
              <button className="map-button" aria-label="缩小地图" title="缩小" onClick={() => zoom(-1)}><Minus size={19} /></button>
            </div>
          </div>}
          {(caseMode || snapshot || (storyMode && windMode)) && !equalActive && <div className="map-wind-legend" aria-label="ERA5 地图图例">
            <Gradient {...WIND_LEGEND} title="ERA5 格点风速 · Cividis" />
            {displayedPressureLayers.length > 0 && <div className="pressure-key">
              {displayedPressureLayers.join(' / ')} hPa · 位势高度 {wind.exaggeration}×
            </div>}
            {activeScalar && windStatus?.scalar === 'ready' && <Gradient title={SCALAR_LEGENDS[activeScalar].label} {...SCALAR_LEGENDS[activeScalar]} />}
            {coastal.showImerg && coastal.imergInTime && coastal.imergStatus === 'ready' && coastal.catalog &&
              <Gradient title="IMERG 降水率 · 02:00 UTC" unit={coastal.catalog.imerg.unit} stops={coastal.catalog.imerg.stops} />}
            {coastal.showTerrain && coastal.terrainStatus === 'ready' && <div className="pressure-key">Copernicus GLO-30 · 局部 DSM</div>}
            {coast && coastalStatus === 'ready' && <div className="coastal-key"><i /> NASA COOLR 人工解译滑坡点</div>}
          </div>}
          {!equalActive && <div className="map-foot"><span className="coordinate" data-testid="map-coordinate">{camera ? coordinate(camera.lon, camera.lat) : 'WGS 84'}</span>
            <ScaleBar viewer={viewer} active={!equalActive} /><div className="map-sources"><span>{flat ? '2D' : '3D'} · WGS 84</span><span>Natural Earth</span><span className="map-author">作者 {projectAuthor.name}</span></div></div>}
        </div>
        {stats && <section className="analytics-section">
          <div className="analytics-header"><h2>风暴统计</h2><button className="text-button projection-control" aria-pressed={equalMap} onClick={() => { setEqualMap(!equalMap); setDensitySelection(null) }}>{equalMap ? '返回三维' : 'Equal Earth 等积分析'}</button><span>{metric === 'ace' ? '筛选按生成时间 · 横轴为观测 UTC 年' : equalMap ? `${chartCohort.length.toLocaleString('zh-CN')} 个 SID · ${densitySelection ? '已选格网' : '等积分析'}` : `${cohort.length.toLocaleString('zh-CN')} 个 SID · 地图轨迹 ${mapYear}`}</span></div>
          <div className="metric-tabs" aria-label="统计指标">{metrics.map(({ id, title }) =>
            <button key={id} aria-pressed={metric === id} onClick={() => setMetric(id)}>{title}</button>)}</div>
          <div className="analytics-chart">{metric === 'ace'
            ? <AceAnalysis storms={chartCohort} />
            : <StatsChart storms={chartCohort} metric={metric} onSelect={chartPick} />}</div>
        </section>}
      </section>
      {rightVisible && <aside className="side-panel right-panel" data-mobile-drawer={mobile ? 'details' : undefined}>
        <div className="panel-top"><h2>{rightTitle}</h2>
          <button className="icon-button" aria-label="收起右侧面板" onClick={() => mobile ? setMobilePanel(null) : setRightOpen(false)}><PanelRightClose size={17} /></button></div>
        {snapshot ? <WindGuide global control={wind} /> : <>
          {stats && <ScopeSummary cohort={chartCohort} />}
          {mode === 'archive' && selected && <div className="panel-section"><button className="text-button" onClick={() => go('storm')}>查看风暴档案</button></div>}
          {detailTrack ? <StormDetails key={detailTrack.summary.sid} track={detailTrack} unit={unit} time={replayTime} archive={archivePage} replay={replay}
            onReplay={toggleReplay} onCase={() => go('case')} follow={follow} setFollow={changeFollow} picked={picked} nodeActions={keyNodes.length > 0 ? <NodeButtons nodes={keyNodes} onPick={(node: StormKeyNode) => {
              if (mobile) setMobilePanel(null)
              inspectNode({ kind: 'node', sid: detailTrack.summary.sid, node, x: 16, y: 126 })
            }} /> : undefined} />
            : <p className="panel-section muted" role="status">{selectedSummary ? '正在读取所选风暴档案…' : '从地图或风暴列表选择一个风暴。'}</p>}
          {caseMode || (storyMode && windMode) ? <WindGuide global={false} control={wind} /> : <ArchiveLegend interactive={archivePage} />}
        </>}
      </aside>}
    </main>
    {mobile && <div className="mobile-tools" aria-label="移动地图面板">
      <button type="button" aria-expanded={mobilePanel === 'left'} onClick={() => setMobilePanel(mobilePanel === 'left' ? null : 'left')}>{storyMode ? '阅读故事' : '筛选与图层'}</button>
      <button type="button" aria-expanded={mobilePanel === 'right'} onClick={() => setMobilePanel(mobilePanel === 'right' ? null : 'right')}>详情与图例</button>
    </div>}
    {storyMode ? <footer className="timeline story-timeline">
      <div><div className="timeline-title">章节锚点</div><div className="time-readout" data-testid="time-readout">
        {storyScene?.time != null ? formatUtc(storyScene.time) : '1980–2025'}</div></div>
      <span className="muted">随章节更新</span><button className="secondary-button" onClick={() => go('case')}>打开杜苏芮回放</button>
    </footer> : <Timeline time={time} bounds={bounds} setTime={setTime} playing={playing} setPlaying={setPlaying}
      speed={playbackSpeed} setSpeed={setPlaybackSpeed} label={snapshot ? 'ERA5 快照时间' : vertical ? '气压层时间' : caseMode ? '杜苏芮回放' : replay ? '风暴轨迹时间' : '历史档案年份'}
      step={snapshot ? 6 * hour : caseMode ? hour : 3 * hour} year={yearFilter} setYear={changeYear} />}
    </>}
  </div>
}
