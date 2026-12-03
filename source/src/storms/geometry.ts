import { Rectangle, SceneMode, type Viewer } from 'cesium'
import { normalizeLon, type GeographicPoint, type StormPoint, type StormTrack } from './data'

export type StormKeyKind = 'start' | 'peak' | 'end'
export interface StormKeyNode {
  kind: StormKeyKind
  point: StormPoint
}

/** Earliest archived maximum of the same USA_WIND tropical/subtropical cohort as the archive index. */
export function stormKeyNodes(track: StormTrack): StormKeyNode[] {
  const start = track.points[0]
  const end = track.points.at(-1)
  if (!start || !end) return []
  let peak: StormPoint | undefined
  let maximum = Number.NEGATIVE_INFINITY
  for (const point of track.points) {
    if ((point.nature === 'TS' || point.nature === 'SS') && point.wind !== null &&
        Number.isFinite(point.wind) && point.wind > maximum) {
      peak = point
      maximum = point.wind
    }
  }
  return [
    { kind: 'start', point: start },
    ...(peak ? [{ kind: 'peak' as const, point: peak }] : []),
    { kind: 'end', point: end },
  ]
}

export interface TrackBounds {
  west: number
  south: number
  east: number
  north: number
}

/** Exclude the largest empty longitude gap before padding the track bounds. */
export function stormTrackBounds(points: readonly GeographicPoint[], padding = 0.18): TrackBounds | null {
  if (!points.length) return null
  const longitudes = points.map(({ lon }) => normalizeLon(lon)).sort((a, b) => a - b)
  let gapIndex = 0
  let largestGap = -1
  for (let index = 0; index < longitudes.length; index++) {
    const next = longitudes[index + 1] ?? longitudes[0] + 360
    const gap = next - longitudes[index]
    if (gap > largestGap) {
      largestGap = gap
      gapIndex = index
    }
  }

  const west = longitudes[(gapIndex + 1) % longitudes.length]
  const width = 360 - largestGap
  const longitudePadding = Math.max(2.4, width * padding)
  const latitudes = points.map(({ lat }) => lat)
  const south = Math.min(...latitudes)
  const north = Math.max(...latitudes)
  const latitudePadding = Math.max(2.1, (north - south) * padding)

  return {
    west: width + longitudePadding * 2 >= 360 ? -180 : normalizeLon(west - longitudePadding),
    south: Math.max(-90, south - latitudePadding),
    east: width + longitudePadding * 2 >= 360 ? 180 : normalizeLon(west + width + longitudePadding),
    north: Math.min(90, north + latitudePadding),
  }
}

export function focusStormTrack(viewer: Viewer | null, track: StormTrack, duration = 1.5): void {
  if (!viewer || viewer.isDestroyed()) return
  const padding = viewer.canvas.clientWidth < 560 ? 0.30 : 0.18
  const bounds = stormTrackBounds(track.points, padding)
  if (!bounds) return
  if (viewer.scene.mode === SceneMode.MORPHING) viewer.scene.completeMorph()
  viewer.camera.flyTo({
    destination: Rectangle.fromDegrees(bounds.west, bounds.south, bounds.east, bounds.north),
    duration,
  })
}

interface ScreenPoint {
  x: number
  y: number
}

export function screenSegmentDistanceSquared(point: ScreenPoint, start: ScreenPoint, end: ScreenPoint): number {
  const dx = end.x - start.x
  const dy = end.y - start.y
  const lengthSquared = dx * dx + dy * dy
  const weight = lengthSquared > 0
    ? Math.min(1, Math.max(0, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared))
    : 0
  return (point.x - (start.x + weight * dx)) ** 2 + (point.y - (start.y + weight * dy)) ** 2
}
