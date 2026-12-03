import { memo, useEffect, useMemo, useState } from 'react'
import type { StormSummary } from '../storms/data'
import { readJson } from '../utils/assets'
import { Chart } from './Charts'

export type AceSlice = {
  year: number
  ace: number | null
  evaluatedSlots: number
  scoringSlots: number
  missingWindSlots: number
  unverifiedWindSlots: number
  uncertainPhaseSlots: number
  missingSynopticSlots: number
}
type AceArchive = { schemaVersion: number; unit: string; years: number[]; bySid: Record<string, AceSlice[]> }
type AnnualAce = AceSlice & { sidCount: number; withGaps: number; provisional: number }
type TooltipEvent = { dataIndex: number }

const file = 'data/ibtracs/ace.json'
let archivePromise: Promise<AceArchive> | undefined

function loadAce() {
  archivePromise ??= readJson<AceArchive>(file).then((data) => {
    if (data.schemaVersion !== 1 || !data.years.length || !data.bySid) throw new Error('Unknown ACE data format')
    return data
  }).catch((error: unknown) => {
    archivePromise = undefined
    throw error
  })
  return archivePromise
}

export const gapSlots = (row: AceSlice) =>
  row.missingWindSlots + row.unverifiedWindSlots + row.uncertainPhaseSlots + row.missingSynopticSlots

export function aggregateAce(years: number[], grouped: Record<string, AceSlice[]>, storms: Pick<StormSummary, 'sid' | 'provisional'>[]): AnnualAce[] {
  const byYear = new Map<number, AnnualAce>(years.map((year) => [year, {
    year, ace: null, evaluatedSlots: 0, scoringSlots: 0,
    missingWindSlots: 0, unverifiedWindSlots: 0, uncertainPhaseSlots: 0, missingSynopticSlots: 0,
    sidCount: 0, withGaps: 0, provisional: 0,
  }]))
  const found = new Set<string>()
  for (const storm of storms) {
    if (found.has(storm.sid)) continue
    found.add(storm.sid)
    for (const row of grouped[storm.sid] ?? []) {
      const year = byYear.get(row.year)
      if (!year) continue
      if (row.ace !== null) year.ace = (year.ace ?? 0) + row.ace
      year.evaluatedSlots += row.evaluatedSlots
      year.scoringSlots += row.scoringSlots
      year.missingWindSlots += row.missingWindSlots
      year.unverifiedWindSlots += row.unverifiedWindSlots
      year.uncertainPhaseSlots += row.uncertainPhaseSlots
      year.missingSynopticSlots += row.missingSynopticSlots
      year.sidCount++
      year.withGaps += Number(gapSlots(row) > 0 || row.ace === null)
      year.provisional += Number(storm.provisional)
    }
  }
  return [...byYear.values()]
}

const number = (value: number) => value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
const displayedValue = (row: AnnualAce) =>
  row.ace === null ? '无可计算值' : gapSlots(row) ? '≥ ' + number(Math.floor(Math.round(row.ace * 10_000) / 100) / 100) : number(row.ace)

function AceAnalysisBody({ storms }: { storms: StormSummary[] }) {
  const [data, setData] = useState<AceArchive>()
  const [error, setError] = useState(false)
  const [selectedYear, setSelectedYear] = useState<number>()
  useEffect(() => {
    let active = true
    loadAce().then((catalog) => { if (active) setData(catalog) }, () => { if (active) setError(true) })
    return () => { active = false }
  }, [])
  const rows = useMemo(() => data ? aggregateAce(data.years, data.bySid, storms) : [], [data, storms])
  if (error) return <p className="ace-notice" role="status">本地 ACE 数据读取失败。</p>
  if (!data) return <p className="ace-notice" role="status">正在读取 ACE 档案…</p>
  const row = rows.find((item) => item.year === selectedYear) ?? rows.filter((item) => item.ace !== null).at(-1)
  return <div className="ace-view" data-testid="ace-analysis">
    <Chart label="累积气旋能量 ACE" option={{
      animation: false,
      textStyle: { color: '#a8bdcf', fontFamily: 'Inter, system-ui, sans-serif' },
      grid: { left: 60, right: 20, top: 24, bottom: 27 },
      tooltip: {
        trigger: 'axis', confine: true,
        formatter: (items: TooltipEvent[]) => {
          const item = rows[items[0]?.dataIndex]
          if (!item) return ''
          const gaps = gapSlots(item)
          return [
            `${item.year} 年 · 观测 UTC 年`,
            `ACE ${displayedValue(item)}${item.ace === null ? '' : ' ×10⁴ kt²'}`,
            `${item.sidCount} 个风暴 · ${item.provisional} 个临时轨迹 · ${item.withGaps} 个风暴覆盖不足`,
            `${item.scoringSlots} 个有效计分时次 · ${gaps} 个覆盖缺口`,
          ].join('<br>')
        },
      },
      xAxis: { type: 'category', data: rows.map((item) => item.year), axisLabel: { hideOverlap: true, color: '#a8bdcf' },
        axisTick: { show: false }, axisLine: { lineStyle: { color: '#34485e' } } },
      yAxis: { type: 'value', name: '10⁴ kt²', nameTextStyle: { color: '#a8bdcf' },
        axisLabel: { color: '#a8bdcf' }, splitLine: { lineStyle: { color: '#263747' } } },
      series: [
        {
          type: 'line', symbol: 'circle', symbolSize: 5, connectNulls: false, itemStyle: { color: '#57d5dd' },
          areaStyle: { color: '#39c9d6', opacity: 0.09 },
          data: rows.map((item) => item.ace),
        },
        {
          type: 'scatter', symbolSize: 7, itemStyle: { color: '#f6bd60' },
          data: rows.map((item) => gapSlots(item) ? item.ace : null),
        },
      ],
    }} onClick={(_value, index) => setSelectedYear(rows[index]?.year)} />
    <div className="ace-summary" data-testid="ace-coverage">
      {row ? <>
        <strong>{row.year} · ACE {displayedValue(row)}{row.ace !== null ? ' ×10⁴ kt²' : ''}</strong>
        <span>{row.scoringSlots} 个计分时次 · {gapSlots(row)} 个覆盖缺口 · {row.provisional} 个临时轨迹</span>
      </> : <strong>当前筛选无可计算值</strong>}
      <span className="ace-key"><i />金色为覆盖不全的已知值下限</span>
      <span>IBTrACS USA_WIND · 1 分钟</span>
    </div>
  </div>
}

export const AceAnalysis = memo(AceAnalysisBody)
