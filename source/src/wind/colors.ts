import { interpolateCividis } from 'd3-scale-chromatic'
import type { ScalarField } from './frames'

export interface ColorStop {
  value: number
  color: string
}

export interface Legend {
  label: string
  unit: string
  stops: readonly ColorStop[]
}

export const WIND_LEGEND: Legend = {
  label: 'ERA5 格点水平风速',
  unit: 'm/s',
  stops: [0, 4, 8, 14, 20, 30, 45, 60].map((value) => {
    const rgb = interpolateCividis(0.32 + 0.68 * value / 60).match(/\d+/g)!
    return { value, color: '#' + rgb.map((channel) => Number(channel).toString(16).padStart(2, '0')).join('') }
  }),
}

export const SCALAR_LEGENDS: Record<ScalarField, Legend> = {
  mslp: {
    label: 'ERA5 平均海平面气压',
    unit: 'hPa',
    stops: [
      { value: 940, color: '#b01d54' },
      { value: 970, color: '#ce7049' },
      { value: 990, color: '#ba9a57' },
      { value: 1005, color: '#417782' },
      { value: 1015, color: '#24729a' },
      { value: 1030, color: '#253769' },
    ],
  },
  precip: {
    label: 'ERA5 截止所示时次的前 1 小时降水量',
    unit: 'mm',
    stops: [
      { value: 0, color: '#283951' },
      { value: 1, color: '#279eb6' },
      { value: 5, color: '#62dfbc' },
      { value: 15, color: '#f6bd60' },
      { value: 30, color: '#f05252' },
      { value: 50, color: '#f68cb3' },
    ],
  },
  cloud: {
    label: 'ERA5 再分析总云量',
    unit: '%',
    stops: [
      { value: 0, color: '#1a2636' },
      { value: 25, color: '#537380' },
      { value: 50, color: '#8aa2ad' },
      { value: 75, color: '#bdd5e0' },
      { value: 100, color: '#eef6ff' },
    ],
  },
}

type Rgb = readonly [number, number, number]
type ParsedStop = ColorStop & { rgb: Rgb }

export function parseStops(stops: readonly ColorStop[]): ParsedStop[] {
  return stops.map((stop) => {
    const packed = Number.parseInt(stop.color.slice(1), 16)
    return { ...stop, rgb: [(packed >> 16) & 255, (packed >> 8) & 255, packed & 255] }
  })
}

export function colorAt(stops: ParsedStop[], value: number): Rgb {
  if (value <= stops[0].value) return stops[0].rgb
  const upper = stops.findIndex((stop) => stop.value >= value)
  if (upper < 0) return stops[stops.length - 1].rgb
  const a = stops[upper - 1]
  const b = stops[upper]
  const fraction = (value - a.value) / (b.value - a.value)
  return [
    a.rgb[0] + (b.rgb[0] - a.rgb[0]) * fraction,
    a.rgb[1] + (b.rgb[1] - a.rgb[1]) * fraction,
    a.rgb[2] + (b.rgb[2] - a.rgb[2]) * fraction,
  ]
}
