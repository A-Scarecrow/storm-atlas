import { X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import type { StormMapPick, TrackDisplayMode } from '../storms/controller'
import type { StormSummary } from '../storms/data'
import type { StormKeyNode } from '../storms/geometry'
import { basinNames, categoryNames, windValue, type WindUnit } from '../stores/presentation'
import { displayName } from './Panels'
import './archive-selection.css'

const modes: { id: TrackDisplayMode; label: string }[] = [
  { id: 'all', label: '全部风暴' },
  { id: 'focus', label: '选中风暴聚焦' },
  { id: 'selected', label: '仅显示选中风暴' },
]
const nodeLabels = { start: '起点', peak: '最大风速', end: '终点' } as const

export function TrackModeButtons({ mode, onChange, hasSelection }: {
  mode: TrackDisplayMode; onChange: (mode: TrackDisplayMode) => void; hasSelection: boolean
}) {
  return <div className="track-mode-buttons" role="group" aria-label="轨迹显示模式">
    {modes.map(({ id, label }) => <button type="button" key={id} aria-pressed={mode === id}
      disabled={!hasSelection && id !== 'all'} onClick={() => onChange(id)}>{label}</button>)}
  </div>
}

export function SelectedStormBadge({ storm, loading, onClear }: {
  storm: StormSummary; loading: boolean; onClear: () => void
}) {
  return <div className="selected-storm" data-testid="selected-storm" data-sid={storm.sid}>
    <span role="status"><strong>{displayName(storm)}</strong><small>{storm.sid}</small>{loading && <em>读取中</em>}</span>
    <button type="button" onClick={onClear} aria-label="取消选中" title="取消选中"><X size={16} /></button>
  </div>
}

export function NodeButtons({ nodes, onPick }: { nodes: StormKeyNode[]; onPick: (node: StormKeyNode) => void }) {
  return <div className="node-buttons" role="group" aria-label="轨迹关键节点">
    {nodes.map((node) => <button type="button" key={node.kind} onClick={() => onPick(node)}>
      <i className={`node-mark ${node.kind}`} aria-hidden="true" />{nodeLabels[node.kind]}
    </button>)}
    {!nodes.some(({ kind }) => kind === 'peak') && <small className="node-missing">最大风速位置缺测</small>}
  </div>
}

export function StormMapPopup({ value, storms, unit, onSelect, onClose }: {
  value: StormMapPick; storms: ReadonlyMap<string, StormSummary>; unit: WindUnit
  onSelect: (sid: string, time?: number) => void; onClose: () => void
}) {
  const popover = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const previousFocus = document.activeElement
    popover.current?.querySelector<HTMLElement>(value.kind === 'tracks' ? '.storm-candidate' : '.close-pick')?.focus({ preventScroll: true })
    const dismiss = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose() }
    window.addEventListener('keydown', dismiss)
    return () => {
      window.removeEventListener('keydown', dismiss)
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected && document.activeElement === document.body) {
        previousFocus.focus({ preventScroll: true })
      }
    }
  }, [value, onClose])

  const candidates = value.kind === 'tracks' ? value.candidates.flatMap((item) => {
    const storm = storms.get(item.sid)
    return storm ? [{ ...item, storm }] : []
  }) : []
  const subject = value.kind === 'node' ? storms.get(value.sid) : undefined
  return <div ref={popover} className="storm-map-popup" role="dialog"
    aria-label={value.kind === 'tracks' ? '交汇轨迹候选' : '轨迹节点'}
    style={{ left: `clamp(10px, ${value.x + 12}px, calc(100% - var(--popup-width) - 12px))`,
      top: `clamp(12px, ${value.y + 10}px, calc(100% - min(290px, 52%) - 12px))` }}>
    <div className="popup-heading">
      <h3>{value.kind === 'tracks' ? `此处有 ${candidates.length} 条候选轨迹` : nodeLabels[value.node.kind]}</h3>
      <button className="close-pick" type="button" onClick={onClose} aria-label="关闭地图信息"><X size={17} /></button>
    </div>
    {value.kind === 'tracks' ? <div className="storm-candidates">
      {candidates.map(({ sid, time, storm }) => <button className="storm-candidate" type="button" key={sid}
        data-sid={sid} onClick={() => onSelect(sid, time)}>
        <strong>{displayName(storm)}</strong><span>{storm.year} · {basinNames[storm.basin] ?? storm.basin} · {categoryNames[storm.category]}</span>
        <small>{sid}</small>
      </button>)}
    </div> : <NodeRecord sid={value.sid} storm={subject} node={value.node} unit={unit} />}
  </div>
}

function NodeRecord({ sid, storm, node, unit }: {
  sid: string; storm: StormSummary | undefined; node: StormKeyNode; unit: WindUnit
}) {
  const { point } = node
  const when = new Date(point.time).toISOString().slice(0, 16).replace('T', ' ')
  const coords = `${Math.abs(point.lat).toFixed(2)}°${point.lat < 0 ? 'S' : 'N'} · ${Math.abs(point.lon).toFixed(2)}°${point.lon < 0 ? 'W' : 'E'}`
  const wind = windValue(point.wind, unit)
  return <div className="node-record">
    <strong>{storm ? displayName(storm) : sid}</strong><span className="storm-id">{sid}</span>
    <dl><div><dt>档案时次</dt><dd>{when} UTC</dd></div><div><dt>纬度与经度</dt><dd>{coords}</dd></div>
      <div><dt>持续风速 · USA 1 分钟</dt><dd>{wind === null ? '缺测' : `${wind} ${unit}`}</dd></div>
      <div><dt>中心气压 · USA</dt><dd>{point.pressure === null ? '缺测' : `${point.pressure} hPa`}</dd></div></dl>
  </div>
}
