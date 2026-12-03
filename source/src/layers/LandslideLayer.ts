import {
  BlendOption,
  Cartesian3,
  Color,
  NearFarScalar,
  PointPrimitiveCollection,
  type Viewer,
} from 'cesium'
import { asset } from '../utils/assets'

export type LandslideStatus = 'off' | 'ready' | 'unavailable' | 'error'

interface Observation {
  lon: number
  lat: number
}

export interface LandslideDetails {
  readonly source: string
  readonly sourceUrl: string
  readonly eventDate: string
  readonly count: number
}

interface Inventory extends Omit<LandslideDetails, 'count'> {
  points: Observation[]
}

const FILE = 'data/optional/doksuri-landslides.json'
const DOT = Color.fromCssColorString('#eaa4ed').withAlpha(0.85)
const OUTLINE = Color.fromCssColorString('#1b1022').withAlpha(0.85)
const SCALE_BY_DISTANCE = new NearFarScalar(50_000, 1.1, 18_000_000, 0.45)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isObservation(value: unknown): value is Observation {
  if (!isRecord(value)) return false
  const { lon, lat } = value
  return typeof lon === 'number' && Number.isFinite(lon) && Math.abs(lon) <= 180
    && typeof lat === 'number' && Number.isFinite(lat) && Math.abs(lat) <= 90
}

function parseInventory(value: unknown): Inventory {
  if (!isRecord(value)) throw new Error('Invalid landslide inventory')
  const { source, sourceUrl, eventDate, points } = value
  if (typeof source !== 'string' || !source.trim() || typeof sourceUrl !== 'string'
    || !/^https?:\/\//i.test(sourceUrl) || typeof eventDate !== 'string'
    || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || !Number.isFinite(Date.parse(eventDate))
    || new Date(eventDate).toISOString().slice(0, 10) !== eventDate
    || !Array.isArray(points) || !points.every(isObservation)) {
    throw new Error('Malformed landslide metadata or coordinates')
  }
  return { source, sourceUrl, eventDate, points }
}

/** Lazy, display-only mapped landslide observations for the Doksuri case. */
export class LandslideLayer {
  private readonly abort = new AbortController()
  private pending?: Promise<Inventory | null>
  private points?: PointPrimitiveCollection
  private metadata?: LandslideDetails
  private revision = 0
  private disposed = false
  private coordinates: Observation[] = []
  private sampleSurface?: (longitude: number, latitude: number) => number | null

  constructor(private readonly viewer: Viewer) {}

  get details(): LandslideDetails | undefined {
    return this.metadata
  }

  setSurfaceSampler(sample?: (longitude: number, latitude: number) => number | null): void {
    this.sampleSurface = sample
    const points = this.points
    if (!points || this.viewer.isDestroyed()) return
    const ellipsoid = this.viewer.scene.globe.ellipsoid
    this.coordinates.forEach(({ lon, lat }, index) => {
      points.get(index).position = Cartesian3.fromDegrees(lon, lat, this.markerAltitude(lon, lat), ellipsoid)
    })
    this.viewer.scene.requestRender()
  }

  private markerAltitude(lon: number, lat: number) {
    return (this.sampleSurface?.(lon, lat) ?? 0) + 150
  }

  private load(): Promise<Inventory | null> {
    this.pending ??= fetch(asset(FILE), { signal: this.abort.signal }).then(async (response) => {
      if (response.status === 404 || response.status === 410) return null
      if (!response.ok) throw new Error('Landslide inventory HTTP ' + response.status)
      const inventory = parseInventory(await response.json())
      return inventory.points.length ? inventory : null
    }).then((inventory) => {
      if (!inventory) this.pending = undefined
      return inventory
    }, (error: unknown) => {
      this.pending = undefined
      throw error
    })
    return this.pending
  }

  async show(visible: boolean): Promise<LandslideStatus> {
    const revision = ++this.revision
    if (this.disposed || this.viewer.isDestroyed()) return 'off'
    if (!visible) {
      if (this.points?.show) {
        this.points.show = false
        this.viewer.scene.requestRender()
      }
      return 'off'
    }
    if (this.points) {
      this.points.show = true
      this.viewer.scene.requestRender()
      return 'ready'
    }

    let inventory: Inventory | null
    try {
      inventory = await this.load()
    } catch {
      return this.disposed || this.viewer.isDestroyed() || this.revision !== revision ? 'off' : 'error'
    }
    if (this.disposed || this.viewer.isDestroyed() || this.revision !== revision) return 'off'
    if (!inventory) return 'unavailable'

    const collection = new PointPrimitiveCollection({ blendOption: BlendOption.TRANSLUCENT })
    const ellipsoid = this.viewer.scene.globe.ellipsoid
    for (const { lon, lat } of inventory.points) {
      collection.add({
        position: Cartesian3.fromDegrees(lon, lat, this.markerAltitude(lon, lat), ellipsoid),
        pixelSize: 7,
        outlineWidth: 1,
        color: DOT,
        outlineColor: OUTLINE,
        scaleByDistance: SCALE_BY_DISTANCE,
        disableDepthTestDistance: 0,
      })
    }
    this.coordinates = inventory.points
    this.points = this.viewer.scene.primitives.add(collection)
    this.metadata = {
      source: inventory.source,
      sourceUrl: inventory.sourceUrl,
      eventDate: inventory.eventDate,
      count: inventory.points.length,
    }
    this.viewer.scene.requestRender()
    return 'ready'
  }

  destroy(): void {
    if (this.disposed) return
    this.disposed = true
    this.revision++
    this.abort.abort()
    if (this.points && !this.viewer.isDestroyed()) {
      this.viewer.scene.primitives.remove(this.points)
      this.viewer.scene.requestRender()
    }
    this.points = undefined
    this.metadata = undefined
    this.coordinates = []
    this.sampleSurface = undefined
    this.pending = undefined
  }
}
