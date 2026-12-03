import { CATEGORY_COLORS } from '../storms/data'

export type Mode = 'archive' | 'storm' | 'global' | 'case' | 'vertical' | 'stats' | 'story' | 'about'
export type WindUnit = 'kt' | 'm/s' | 'km/h'

export const basinNames: Record<string, string> = {
  '': '所有海域', WP: '西北太平洋', EP: '东北太平洋', NA: '北大西洋',
  NI: '北印度洋', SI: '南印度洋', SP: '南太平洋', SA: '南大西洋',
}

export const categories = ['TD', 'TS', 'C1', 'C2', 'C3', 'C4', 'C5', 'NA'] as const
export const categoryColors: Record<string, string> = CATEGORY_COLORS
export const categoryNames: Record<string, string> = {
  TD: '热带低压', TS: '热带风暴', C1: '一级', C2: '二级', C3: '三级', C4: '四级', C5: '五级', NA: '风速缺测',
}
export const hour = 3_600_000
export const caseStart = Date.UTC(2023, 6, 20, 0)
export const caseEnd = Date.UTC(2023, 6, 30, 23)
export const globalStart = Date.UTC(2023, 6, 27, 0)
export const globalEnd = Date.UTC(2023, 6, 27, 18)

export function windValue(knots: number | null, unit: WindUnit) {
  if (knots === null) return null
  if (unit === 'kt') return knots
  return Math.round(knots * (unit === 'm/s' ? 1852 / 3600 : 1.852) * 10) / 10
}

export function formatUtc(value: number, compact = false) {
  const time = new Date(value).toISOString()
  return `${time.slice(compact ? 5 : 0, 10)} ${time.slice(11, 16)} UTC`
}

export function coordinate(lon: number, lat: number) {
  return `${Math.abs(lat).toFixed(1)}°${lat < 0 ? 'S' : 'N'} · ${Math.abs(lon).toFixed(1)}°${lon < 0 ? 'W' : 'E'}`
}

