import type { ReactNode } from 'react'
import { Activity, BarChart3, Focus, Layers3, Search, Waves, Wind } from 'lucide-react'
import { TrackChart } from '../analytics/Charts'
import { Gradient, Range, Select, Toggle } from './Controls'
import type { StormSummary, StormTrack } from '../storms/data'
import { basinNames, categories, categoryColors, categoryNames, formatUtc, windValue, type WindUnit } from '../stores/presentation'
import { WIND_LEGEND, type ScalarField, type WindLayerId, type WindStatus } from '../wind/controller'

export const windIds: WindLayerId[] = ['10m', '850', '500', '200']
export const displayName = (storm: StormSummary) => storm.name && storm.name !== 'NOT_NAMED' ? storm.name : '未命名气旋'
const layerLabel = (id: WindLayerId) => id === '10m' ? '近地面 10 m' : `${id} hPa`
const years = Array.from({ length: 46 }, (_, index) => 2025 - index)
const directions = ['北', '东北', '东', '东南', '南', '西南', '西', '西北']
export const emptyFilter = { basin: '', month: 0, category: '', direction: -1, query: '' }
export type StormFilter = typeof emptyFilter

export function Filters({ filters, setFilter, year, changeYear, stats, singleStorm, showTrack, setShowTrack,
  density, setDensity, opacity, setOpacity, visible, sid, select, loaded, clear, trackModes }: {
  filters: StormFilter; setFilter: (filter: StormFilter) => void; year: number; changeYear: (year: number) => void;
  stats: boolean; singleStorm: boolean; showTrack: boolean; setShowTrack: (value: boolean) => void; density: boolean; setDensity: (value: boolean) => void;
  opacity: number; setOpacity: (value: number) => void; visible: StormSummary[]; sid: string | null; select: (sid: string) => void;
  loaded: boolean; clear: () => void; trackModes?: ReactNode
}) {
  const set = <K extends keyof StormFilter>(key: K, value: StormFilter[K]) => setFilter({ ...filters, [key]: value })
  return <>
    <div className="panel-section filter-panel">
      <label className="searchbox"><Search size={16} /><input type="search" placeholder="输入风暴名或 SID" aria-label="搜索风暴"
        value={filters.query} onChange={(event) => set('query', event.target.value)} /></label>
      <div className="select-pair"><Select label="年份" value={year} onChange={(value) => changeYear(Number(value))}>
        {stats && <option value={0}>全部年份</option>}
        {years.map((item) => <option key={item} value={item}>{item} 年</option>)}
      </Select><Select label="生成月份" value={filters.month} onChange={(value) => set('month', Number(value))}>
        <option value={0}>全部月份</option>{Array.from({ length: 12 }, (_, index) => <option key={index} value={index + 1}>{index + 1} 月</option>)}
      </Select></div>
      <Select label="生成海域" value={filters.basin} onChange={(value) => set('basin', value)}>
        {Object.entries(basinNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </Select>
      {stats && <div className="select-pair">
        <Select label="强度" value={filters.category} onChange={(value) => set('category', value)}><option value="">全部等级</option>
          {categories.map((item) => <option key={item} value={item}>{item === 'NA' ? '缺测' : item}</option>)}</Select>
        <Select label="移动方向" value={filters.direction} onChange={(value) => set('direction', Number(value))}>
          <option value={-1}>全部方向</option>{directions.map((item, index) => <option key={item} value={index}>{item}</option>)}
        </Select>
      </div>}
      {(stats || Object.keys(filters).some((key) => filters[key as keyof StormFilter] !== emptyFilter[key as keyof StormFilter])) &&
        <button className="text-button" onClick={clear}>清除筛选</button>}
    </div>
    <div className="panel-section display-options">
      {trackModes}
      <Toggle label={singleStorm ? '显示选中轨迹' : '历史轨迹'} checked={showTrack} onChange={setShowTrack} />
      {!singleStorm && <>
        <Toggle label="等积密度分析" checked={density} onChange={setDensity} />
        <Range label="轨迹透明度" min={0.1} max={1} step={0.05} value={opacity} formatted={`${Math.round(opacity * 100)}%`} onChange={setOpacity} />
      </>}
    </div>
    <div className="storm-list">
      <div className="list-header"><span>{filters.query ? '搜索结果' : '风暴列表'}</span><strong>{visible.length}</strong></div>
      <div className="list-scroll" data-testid="storm-list">
        {visible.slice(0, filters.query ? 150 : 90).map((storm) => <button key={storm.sid}
          className={storm.sid === sid ? 'active-storm' : ''} aria-pressed={storm.sid === sid} data-sid={storm.sid} onClick={() => select(storm.sid)}>
          <i style={{ background: categoryColors[storm.category] }} />
          <span><b>{displayName(storm)}</b><small>{storm.year} · {basinNames[storm.basin] ?? storm.basin}</small></span>
          <em>{storm.category === 'NA' ? '缺测' : storm.category}</em>
        </button>)}
        {!visible.length && <p className="muted compact">{loaded ? '没有符合条件的风暴。' : '正在读取历史档案…'}</p>}
      </div>
    </div>
  </>
}

export type WindControl = {
  layers: WindLayerId[]; opacity: Record<WindLayerId, number>; count: number; speed: number; trail: number;
  exaggeration: number; scalar: ScalarField | null
}

export function WindControls({ global, control, set, status, showTrack, setShowTrack, follow, setFollow, tilt }: {
  global: boolean; control: WindControl; set: (control: WindControl) => void; status?: WindStatus;
  showTrack: boolean; setShowTrack: (value: boolean) => void; follow: boolean; setFollow: (value: boolean) => void; tilt: () => void
}) {
  const { layers, opacity, count, speed, trail, exaggeration, scalar } = control
  return <>
    <div className="panel-section">
      <div className="section-title"><Layers3 size={15} />气象图层</div>
      {(global ? ['10m' as const] : windIds).map((id) => <div key={id} className="layer-row">
        {global ? <div className="layer-name"><i />{layerLabel(id)}</div> : <Toggle label={layerLabel(id)} checked={layers.includes(id)}
          onChange={(enabled) => set({ ...control, layers: enabled ? windIds.filter((candidate) => candidate === id || layers.includes(candidate)) : layers.filter((candidate) => candidate !== id) })} />}
        {(global || layers.includes(id)) && <>
          <Range label={`${id} 透明度`} value={opacity[id]} min={0.1} max={1} step={0.01} formatted={`${Math.round(opacity[id] * 100)}%`}
            onChange={(value) => set({ ...control, opacity: { ...opacity, [id]: value } })} />
          {status?.layers[id] === 'unavailable' && <span className="layer-status" role="status">{layerLabel(id)} 当前时次无数据</span>}
          {status?.layers[id] === 'error' && <span className="layer-status" role="status">{layerLabel(id)} 读取失败</span>}
        </>}
      </div>)}
      {!global && <>
        <Select label="背景场" value={scalar ?? ''} onChange={(value) => set({ ...control, scalar: (value as ScalarField) || null })}>
          <option value="">关闭</option><option value="mslp">海平面气压</option>
          <option value="precip">逐小时降水</option><option value="cloud">ERA5 再分析总云量</option>
        </Select>
        {scalar && status?.scalarTime !== undefined && <p className="muted compact">实际背景场时次 {formatUtc(status.scalarTime, true)}</p>}
        {scalar && (status?.scalar === 'unavailable' || status?.scalar === 'error') && <p className="layer-status">背景场当前时次无数据或读取失败</p>}
      </>}
    </div>
    <div className="panel-section">
      <div className="section-title"><Wind size={15} />粒子动画</div>
      <Range label="粒子数量" min={200} max={3000} step={50} value={count} onChange={(value) => set({ ...control, count: value })} />
      <Range label="动画速度" min={0.25} max={2.5} step={0.05} value={speed} formatted={`${speed.toFixed(2)}×`} onChange={(value) => set({ ...control, speed: value })} />
      <Range label="尾迹长度" min={2} max={12} value={trail} onChange={(value) => set({ ...control, trail: value })} />
      {!global && <Range label="垂直夸张" min={1} max={28} value={exaggeration} formatted={`${exaggeration}×`} onChange={(value) => set({ ...control, exaggeration: value })} />}
    </div>
    {!global && <div className="panel-section">
      <Toggle label="杜苏芮路径" checked={showTrack} onChange={setShowTrack} />
      <Toggle label="镜头跟随风暴" checked={follow} onChange={setFollow} />
      <button className="secondary-button full" onClick={tilt}><Focus size={15} />倾斜查看多层风场</button>
    </div>}
  </>
}

export function ScopeSummary({ cohort }: { cohort: StormSummary[] }) {
  return <div className="panel-section">
    <div className="section-title"><BarChart3 size={15} />当前统计样本</div>
    <div className="stat-big">{cohort.length.toLocaleString('zh-CN')}<small>个气旋</small></div>
    <p className="muted compact">按 SID 计数，以首个热带或副热带记录确定生成海域和 UTC 年月。</p>
    <div className="stats-chips"><span>{cohort.filter((storm) => storm.provisional).length} 个临时轨迹</span>
      <span>{cohort.filter((storm) => storm.maxWind === null).length} 个风速缺测</span></div>
  </div>
}

export function StormDetails({ track, unit, time, archive, replay, onReplay, onCase, follow, setFollow, picked, nodeActions }: {
  track: StormTrack; unit: WindUnit; time?: number; archive: boolean; replay: boolean; onReplay: () => void;
  onCase: () => void; follow: boolean; setFollow: (value: boolean) => void; picked?: number; nodeActions?: ReactNode
}) {
  const { summary, points } = track
  const point = picked === undefined ? undefined : points.find((item) => item.time === picked)
  return <div className="detail-wrap">
    <div className="panel-section detail-summary">
      <span className="info-tag" style={{ color: categoryColors[summary.category] }}><i />{categoryNames[summary.category]}</span>
      <h3 className="detail-name">{displayName(summary)}{summary.name === 'DOKSURI' && <small>杜苏芮</small>}</h3>
      <div className="storm-id">{summary.sid} · {basinNames[summary.basin] ?? summary.basin}</div>
      <div className="reading-pair">
        <div><span>峰值持续风速</span><b>{windValue(summary.maxWind, unit) ?? '—'}<small>{unit}</small></b></div>
        <div><span>最低中心气压</span><b>{summary.minPressure ?? '—'}<small>hPa</small></b></div>
      </div>
      <dl className="data-list"><div><dt>首个档案位置</dt><dd>{formatUtc(summary.start, true)}</dd></div>
        <div><dt>生成月份 · UTC</dt><dd>{summary.year} 年 {summary.month} 月</dd></div>
        <div><dt>轨迹历时</dt><dd>{(summary.durationHours / 24).toFixed(1)} 天</dd></div>
        <div><dt>档案赛季</dt><dd>{summary.season || '缺测'}</dd></div>
        {summary.provisional && <div><dt>轨迹状态</dt><dd>临时</dd></div>}
      </dl>
      {nodeActions}
      {point && <div className="picked-point"><b>{formatUtc(point.time, true)}</b>
        <span>{point.lat.toFixed(2)}°, {point.lon.toFixed(2)}° · {windValue(point.wind, unit) ?? '—'} {unit} · {point.pressure ?? '—'} hPa</span>
        {point.wmoAgency && <span>WMO {point.wmoAgency} · {point.wmoWind ?? '—'} kt · {point.wmoPressure ?? '—'} hPa</span>}
      </div>}
      {archive && <div className="detail-actions">
        <button className="secondary-button" onClick={onReplay}>{replay ? '退出轨迹回放' : '轨迹回放'}</button>
        {summary.name === 'DOKSURI' && <button className="text-button" onClick={onCase}>进入专题</button>}
      </div>}
      {archive && replay && <Toggle label="镜头跟随风暴" checked={follow} onChange={setFollow} />}
    </div>
    <div className="panel-section detail-charts">
      <div className="section-title"><Activity size={15} />生命周期曲线 <small>IBTrACS · USA</small></div>
      <TrackChart track={track} field="wind" unit={unit} time={time} />
      <TrackChart track={track} field="pressure" unit={unit} time={time} />
      <p className="muted compact">档案持续风为 1 分钟平均。峰值与最低气压统计使用热带或副热带阶段。</p>
    </div>
  </div>
}

export function WindGuide({ global, control }: { global: boolean; control: WindControl }) {
  const { exaggeration } = control
  return <>
    {global && <div className="panel-section">
      <span className="info-tag"><Wind size={14} />ERA5 再分析</span>
      <h3 className="detail-name">全球近地面风</h3>
      <p className="muted compact">源时次为 2023 年 7 月 27 日 00、06、12、18 UTC。播放在相邻时次间线性插值。</p>
      <dl className="data-list"><div><dt>覆盖</dt><dd>全球</dd></div><div><dt>显示网格</dt><dd>0.5°</dd></div>
        <div><dt>变量</dt><dd>10 m U / V</dd></div></dl>
    </div>}
    <div className="panel-section">
      {global && <Gradient title="格点风速" {...WIND_LEGEND} />}
      {!global && <p className="muted compact">气压层按位势高度近似绘制，当前垂直夸张 {exaggeration}×。近地面 10 m 风场贴椭球表面示意。</p>}
    </div>
  </>
}

export function ArchiveLegend({ interactive = false }: { interactive?: boolean }) {
  return <div className="panel-section">
    <div className="section-title"><Waves size={15} />轨迹强度</div>
    <div className="category-legend" aria-label="统一风速强度图例">{categories.map((item) =>
      <div key={item} title={categoryNames[item]}><i style={{ background: categoryColors[item] }} /><span>{item === 'NA' ? '缺测' : item}</span></div>)}</div>
    <p className="muted compact">IBTrACS v04r01 · USA_WIND 1 分钟 · kt。TD &lt;34，TS 34–63，C1 64–82，C2 83–95，C3 96–112，C4 113–136，C5 ≥137。</p>
    {interactive && <p className="muted compact track-legend-note">金色描边表示当前风暴。聚焦时，其他轨迹以灰蓝细线显示。</p>}
    <div className="position-key"><span><i />档案记录时次</span><span><i className="interpolated-symbol" />动画插值时次</span></div>
  </div>
}
