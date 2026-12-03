import type { CSSProperties, ReactNode } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Pause, Play } from 'lucide-react'
import { formatUtc, hour } from '../stores/presentation'

export function Toggle({ label, checked, onChange }: {
  label: string; checked: boolean; onChange: (checked: boolean) => void
}) {
  return <label className="switch-row">
    <span>{label}</span>
    <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
    <i aria-hidden="true" />
  </label>
}

export function Range({ label, value, min, max, step = 1, formatted, onChange }: {
  label: string; value: number; min: number; max: number; step?: number; formatted?: string; onChange: (value: number) => void
}) {
  return <label className="range-control">
    <span>{label}<span className="range-value" aria-hidden="true">{formatted ?? value}</span></span>
    <input type="range" aria-label={label} min={min} max={max} step={step} value={value}
      onChange={(event) => onChange(Number(event.target.value))} />
  </label>
}

export function Select({ label, value, onChange, children }: {
  label: string; value: string | number; onChange: (value: string) => void; children: ReactNode
}) {
  return <label className="select-control">
    <span>{label}</span>
    <span className="select-input">
      <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>{children}</select>
      <ChevronDown size={15} aria-hidden="true" />
    </span>
  </label>
}

export function Gradient({ title, unit, stops }: {
  title: string; unit: string; stops: readonly { value: number; color: string }[]
}) {
  if (!stops.length) return null
  const start = stops[0].value
  const span = stops.at(-1)!.value - start
  const gradient = stops.map(({ value, color }) => `${color} ${span ? (value - start) / span * 100 : 0}%`)
  return <div className="gradient-legend">
    <div><span>{title}</span><span className="muted">{unit}</span></div>
    <i style={{ background: `linear-gradient(90deg, ${gradient.join(',')})` }} />
    <div className="legend-ticks">{stops.map(({ value }) =>
      <span key={value} style={{ left: `${span ? (value - start) / span * 100 : 0}%` }}>{value}</span>)}</div>
  </div>
}

export function Timeline({ bounds, time, setTime, playing, setPlaying, speed, setSpeed, step, label, year, setYear }: {
  bounds: [number, number] | null; time: number; setTime: (value: number) => void;
  playing: boolean; setPlaying: (value: boolean) => void; speed: number; setSpeed: (value: number) => void;
  step: number; label: string; year: number; setYear: (value: number) => void
}) {
  const min = bounds?.[0] ?? 1980
  const max = bounds?.[1] ?? 2025
  const value = Math.min(max, Math.max(min, bounds ? time : year || 1980))
  const percent = (value - min) / Math.max(1, max - min) * 100
  const sourceTicks = Boolean(bounds && max - min <= 24 * hour && step === 6 * hour)
  const ticks = bounds ? Array.from({ length: sourceTicks ? 4 : 5 }, (_, index) => {
    const utc = new Date(min + (sourceTicks ? step * index : (max - min) * index / 4)).toISOString()
    return max - min <= 24 * hour ? utc.slice(11, 16) : utc.slice(5, 10)
  }) : ['1980', '1991', '2003', '2014', '2025']
  const move = (delta: number) => {
    setPlaying(false)
    const currentIndex = (value - min) / step
    const snapped = min + (delta > 0 ? Math.floor(currentIndex) + 1 : Math.ceil(currentIndex) - 1) * step
    const next = Math.min(max, Math.max(min, sourceTicks ? snapped : value + delta * (bounds ? step : 1)))
    if (bounds) setTime(next)
    else setYear(next)
  }
  return <footer className="timeline">
    <div className="timeline-left"><div className="timeline-title">{label}</div>
      <div className="time-readout" data-testid="time-readout">{bounds ? formatUtc(value) : year || '1980–2025'}</div></div>
    <div className="timeline-main">
      <input type="range" className="time-slider" aria-label={bounds ? '回放时间' : '年份时间轴'}
        style={{ '--progress': `${percent}%` } as CSSProperties}
        min={min} max={max} step={bounds ? 60_000 : 1} value={value}
        onChange={(event) => { setPlaying(false); (bounds ? setTime : setYear)(Number(event.target.value)) }} />
      <div className="timeline-ticks" aria-hidden="true">{ticks.map((tick, index) => <span key={index}>{tick}</span>)}</div>
    </div>
    <div className="playback">
      {bounds && <button className="icon-button" aria-label="跳到开始" title="跳到开始"
        onClick={() => { setPlaying(false); setTime(min) }}><ChevronsLeft size={16} /></button>}
      <button className="icon-button" aria-label={bounds ? '上一时次' : '上一年'} onClick={() => move(-1)}><ChevronLeft size={18} /></button>
      {bounds && <button className="play-button" aria-label={playing ? '暂停' : '播放'} title={playing ? '暂停' : '播放'}
        onClick={() => { if (value >= max) setTime(min); setPlaying(!playing) }}>
        {playing ? <Pause size={17} /> : <Play size={17} />}
      </button>}
      <button className="icon-button" aria-label={bounds ? '下一时次' : '下一年'} onClick={() => move(1)}><ChevronRight size={18} /></button>
      {bounds && <button className="icon-button" aria-label="跳到结束" title="跳到结束"
        onClick={() => { setPlaying(false); setTime(max) }}><ChevronsRight size={16} /></button>}
      {bounds && <select className="speed-select" aria-label="回放倍速" value={speed} onChange={(event) => setSpeed(Number(event.target.value))}>
        {[0.5, 1, 2, 4].map((factor) => <option key={factor} value={factor}>{factor}×</option>)}
      </select>}
    </div>
  </footer>
}
