import { memo, useEffect, useRef } from 'react'
import { init, use, type ECharts, type EChartsCoreOption } from 'echarts/core'
import { BarChart, LineChart, ScatterChart } from 'echarts/charts'
import { GridComponent, PolarComponent, TooltipComponent, MarkLineComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import type { StormSummary, StormTrack } from '../storms/data'
import { basinNames, categories, categoryColors, formatUtc, windValue, type WindUnit } from '../stores/presentation'

use([CanvasRenderer, BarChart, LineChart, ScatterChart, GridComponent, PolarComponent, TooltipComponent, MarkLineComponent])

const cyan = '#39c9d6'
const gold = '#f6bd60'
const muted = '#9db3c7'
const axisLine = { lineStyle: { color: '#35475a' } }
const gridLine = { lineStyle: { color: 'rgba(147, 175, 200, .13)' } }
const textStyle = { fontFamily: 'Inter, system-ui, sans-serif', color: muted }
const directions = ['北', '东北', '东', '东南', '南', '西南', '西', '西北']

type StormMetric = 'year' | 'month' | 'basin' | 'category' | 'lifetime' | 'direction'
export type Metric = StormMetric | 'ace'

export const metrics: { id: Metric; title: string }[] = [
  { id: 'year', title: '历年数量' }, { id: 'month', title: '每月生成' }, { id: 'basin', title: '海域分布' },
  { id: 'category', title: '最大强度' }, { id: 'lifetime', title: '风速与历时' }, { id: 'direction', title: '移动方向' }, { id: 'ace', title: 'ACE' },
]

export function Chart({ option, label, onClick }: {
  option: EChartsCoreOption
  label: string
  onClick?: (data: unknown, index: number) => void
}) {
  const node = useRef<HTMLDivElement>(null)
  const instance = useRef<ECharts | null>(null)
  const callback = useRef(onClick)
  callback.current = onClick
  useEffect(() => {
    const current = node.current!
    const chart = init(current, undefined, { renderer: 'canvas', devicePixelRatio: Math.min(devicePixelRatio, 1.5) })
    instance.current = chart
    const observer = new ResizeObserver(() => {
      if (current.clientWidth && current.clientHeight) chart.resize()
    })
    observer.observe(current)
    chart.on('click', (event) => callback.current?.(event.data, event.dataIndex))
    return () => {
      observer.disconnect()
      chart.dispose()
      instance.current = null
    }
  }, [])
  useEffect(() => { instance.current?.setOption(option, { notMerge: true, lazyUpdate: false }) }, [option])
  return <div ref={node} className="chart-canvas" role="img" aria-label={label} />
}

function TrackChartBody({ track, field, unit, time }: {
  track: StormTrack; field: 'wind' | 'pressure'; unit: WindUnit; time?: number
}) {
  const velocity = field === 'wind'
  const label = velocity ? '最大持续风速' : '风暴中心气压'
  const shade = velocity ? gold : cyan
  const displayUnit = velocity ? unit : 'hPa'
  return <section className="track-chart">
    <div className="chart-heading"><span>{label}</span><span className="muted">{displayUnit}</span></div>
    <Chart label={label} option={{
      animation: false, textStyle,
      grid: { left: 34, right: 11, top: 11, bottom: 25 },
      tooltip: {
        trigger: 'axis', confine: true,
        formatter: (params: { value: [number, number | null] }[]) => {
          const point = params[0]?.value
          return point ? `${formatUtc(point[0])}<br>${point[1] === null ? '缺测' : `${point[1]} ${displayUnit}`}` : ''
        },
      },
      xAxis: { type: 'time', axisLine, axisTick: { show: false }, splitNumber: 3,
        axisLabel: { formatter: (value: number) => new Date(value).toISOString().slice(5, 10), hideOverlap: true, fontSize: 10, color: muted } },
      yAxis: { type: 'value', scale: true, splitNumber: 2, splitLine: gridLine, axisLabel: { fontSize: 10, color: muted } },
      series: [{
        type: 'line', symbol: 'none', connectNulls: false, lineStyle: { width: 1.8, color: shade },
        itemStyle: { color: shade }, areaStyle: { color: shade, opacity: 0.09 },
        data: track.points.map((point) => [point.time, velocity ? windValue(point.wind, unit) : point.pressure]),
        markLine: time === undefined ? undefined : {
          silent: true, symbol: 'none', label: { show: false }, lineStyle: { color: '#dcecf7', opacity: 0.65 },
          data: [{ xAxis: time }],
        },
      }],
    }} />
  </section>
}

export function directionBin(direction: number) { return Math.round(direction / 45) % 8 }

export function computeStatistics(storms: StormSummary[]) {
  const counts = { year: new Map<number, number>(), month: new Map<number, number>(),
    basin: new Map<string, number>(), category: new Map<string, number>(), direction: new Map<number, number>() }
  const seen = new Set<string>()
  const scatter: [number, number, string, string][] = []
  for (const item of storms) {
    if (seen.has(item.sid)) continue
    seen.add(item.sid)
    const { sid, name, year, month, basin, category, maxWind, durationHours, meanDirection } = item
    counts.year.set(year, (counts.year.get(year) ?? 0) + 1)
    counts.month.set(month, (counts.month.get(month) ?? 0) + 1)
    counts.basin.set(basin, (counts.basin.get(basin) ?? 0) + 1)
    counts.category.set(category, (counts.category.get(category) ?? 0) + 1)
    if (meanDirection !== null) {
      const bin = directionBin(meanDirection)
      counts.direction.set(bin, (counts.direction.get(bin) ?? 0) + 1)
    }
    if (maxWind !== null) scatter.push([Math.round(durationHours / 2.4) / 10, maxWind, sid, name])
  }
  return { counts, scatter, total: seen.size }
}

function StatsChartBody({ storms, metric, onSelect }: {
  storms: StormSummary[]
  metric: StormMetric
  onSelect: (type: StormMetric, value: string | number) => void
}) {
  const { counts, scatter } = computeStatistics(storms)
  const keys = {
    year: Array.from({ length: 46 }, (_, index) => 1980 + index),
    month: Array.from({ length: 12 }, (_, index) => index + 1),
    basin: Object.keys(basinNames).filter((item) => item !== ''),
    category: categories,
    direction: directions.map((_, index) => index),
  }
  const common = { animation: false, textStyle, tooltip: { confine: true }, color: [cyan] }
  let option: EChartsCoreOption
  if (metric === 'direction') {
    option = {
      ...common, polar: { radius: '68%' }, angleAxis: { type: 'category', data: directions, startAngle: 112.5, clockwise: true, axisLabel: { color: muted } },
      radiusAxis: { type: 'value', splitNumber: 3, splitLine: gridLine, axisLabel: { color: muted } },
      series: [{ type: 'bar', coordinateSystem: 'polar', roundCap: true,
        data: directions.map((_, index) => counts.direction.get(index) ?? 0) }],
    }
  } else if (metric === 'lifetime') {
    option = {
      ...common, grid: { left: 54, right: 39, top: 24, bottom: 32 },
      xAxis: { type: 'value', name: '天', axisLine, splitLine: gridLine },
      yAxis: { type: 'value', name: 'kt', splitLine: gridLine },
      tooltip: {
        confine: true,
        formatter: (item: { value: [number, number, string, string] }) =>
          `${item.value[3].replace(/[<>&]/g, '')}<br>${item.value[0]} 天 · ${item.value[1]} kt`,
      },
      series: [{ type: 'scatter', data: scatter, symbolSize: 5, itemStyle: { opacity: 0.63 },
        encode: { x: 0, y: 1 } }],
    }
  } else {
    const labels = keys[metric].map((key) => (metric === 'basin' ? basinNames[String(key)] : String(key)))
    const table = counts[metric] as ReadonlyMap<string | number, number>
    option = {
      ...common,
      grid: { left: 48, right: 20, top: 23, bottom: 30 },
      tooltip: { trigger: 'axis', confine: true },
      xAxis: { type: 'category', data: labels, axisLine, axisTick: { show: false }, axisLabel: { hideOverlap: true, color: muted } },
      yAxis: { type: 'value', minInterval: 1, splitNumber: 4, splitLine: gridLine, axisLabel: { color: muted } },
      series: [{
        type: metric === 'year' ? 'line' : 'bar', showSymbol: metric === 'year', symbolSize: 5, barMaxWidth: 36,
        areaStyle: metric === 'year' ? { opacity: 0.1 } : undefined,
        data: keys[metric].map((key) => ({
          value: table.get(key) ?? 0, itemStyle: metric === 'category' ? { color: categoryColors[String(key)] } : undefined,
        })),
      }],
    }
  }
  return <Chart label={metrics.find((entry) => entry.id === metric)!.title} option={option} onClick={(data, index) => {
    if (metric === 'lifetime') {
      if (Array.isArray(data) && typeof data[2] === 'string') onSelect(metric, data[2])
    } else {
      const key = keys[metric][index]
      if (key !== undefined) onSelect(metric, key)
    }
  }} />
}


export const TrackChart = memo(TrackChartBody)
export const StatsChart = memo(StatsChartBody)
