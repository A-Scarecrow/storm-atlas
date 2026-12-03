import type { Viewer } from 'cesium'
import { closestSlice, WindFrameStore, type DatasetKey, type ScalarField } from './frames'
import { bracketTime } from './math'
import { WindParticles } from './particles'
import { ScalarOverlay } from './scalar'

export { SCALAR_LEGENDS, WIND_LEGEND } from './colors'
export type { ScalarField } from './frames'

export type WindLayerId = '10m' | '850' | '500' | '200'
type Availability = 'ready' | 'unavailable' | 'error'

export interface WindSettings {
  mode: 'global' | 'regional'
  time: number
  layers: { id: WindLayerId; opacity: number }[]
  count: number
  speed: number
  trail: number
  exaggeration: number
  scalar?: ScalarField | null
}

export interface WindStatus {
  layers: Partial<Record<WindLayerId, Availability>>
  scalar: 'off' | Availability
  scalarTime?: number
}

export function recommendedParticleCount(): number {
  const cores = navigator.hardwareConcurrency || 4
  const pixelLoad = window.innerWidth * window.innerHeight * Math.min(2, window.devicePixelRatio || 1) ** 2
  return Math.round(Math.min(980, Math.max(240, (cores >= 8 ? 950 : 380) / Math.sqrt(Math.max(1, pixelLoad / 2_400_000)))) / 10) * 10
}

function selectDataset(mode: WindSettings['mode'], id: WindLayerId): DatasetKey | null {
  if (id === '10m') return mode === 'global' ? 'global' : 'regional'
  return mode === 'global' ? null : id
}

const STEP_INTERVAL_MS = 42

export class WindLayerController {
  private readonly store = new WindFrameStore()
  private readonly layers = new Map<WindLayerId, WindParticles>()
  private readonly overlay: ScalarOverlay
  private readonly removeUpdateListener: () => void
  private readonly removeMorphListener: () => void
  private revision = 0
  private lastUpdate = 0
  private mode?: WindSettings['mode']
  private destroyed = false

  constructor(private readonly viewer: Viewer) {
    this.overlay = new ScalarOverlay(viewer)
    this.removeUpdateListener = viewer.scene.postUpdate.addEventListener(this.animate)
    this.removeMorphListener = viewer.scene.morphStart.addEventListener(() => {
      for (const layer of this.layers.values()) layer.releasePackedGeometry()
    })
  }

  private readonly animate = () => {
    if (!this.layers.size || document.hidden) {
      this.lastUpdate = 0
      return
    }
    const now = performance.now()
    const elapsed = this.lastUpdate ? now - this.lastUpdate : STEP_INTERVAL_MS
    if (elapsed < STEP_INTERVAL_MS - 1) return
    this.lastUpdate = now
    for (const layer of this.layers.values()) layer.tick(Math.min(0.09, elapsed / 1000))
    this.viewer.scene.requestRender()
  }

  private remove(id: WindLayerId): void {
    const layer = this.layers.get(id)
    if (!layer) return
    layer.destroy()
    this.layers.delete(id)
    if (!this.viewer.isDestroyed()) this.viewer.scene.requestRender()
  }

  async update(settings: WindSettings): Promise<WindStatus> {
    const ownRevision = ++this.revision
    const status: WindStatus = { layers: {}, scalar: settings.scalar ? 'unavailable' : 'off' }
    if (this.destroyed || this.viewer.isDestroyed()) return status

    const modeChanged = this.mode !== settings.mode
    for (const id of this.layers.keys()) {
      const preference = settings.layers.find((layer) => layer.id === id)
      const key = selectDataset(settings.mode, id)
      const existingIndex = key ? this.store.index?.[key] : undefined
      const outside = existingIndex && bracketTime(existingIndex.times, settings.time) === null
      if (modeChanged || !preference || preference.opacity <= 0 || !key || outside) this.remove(id)
    }
    this.mode = settings.mode

    const regionalScalar = settings.mode === 'regional' && settings.scalar
    const regionalTimes = this.store.index?.regional.times
    if (!regionalScalar || (regionalTimes && bracketTime(regionalTimes, settings.time) === null)) {
      this.overlay.clear()
      this.viewer.scene.requestRender()
    }

    const requested = settings.layers.map((layer) => ({ ...layer, key: selectDataset(settings.mode, layer.id) }))
    for (const layer of requested) status.layers[layer.id] = 'unavailable'
    if (!requested.some((layer) => layer.key) && !regionalScalar) return status

    const isCurrent = () => !this.destroyed && !this.viewer.isDestroyed() && ownRevision === this.revision
    try {
      const catalog = await this.store.loadIndex()
      if (!isCurrent()) return status
      const available = requested.flatMap((layer) => {
        if (!layer.key) return []
        const dataset = catalog[layer.key]
        const bracket = bracketTime(dataset.times, settings.time)
        if (!bracket) return []
        if (layer.opacity <= 0) {
          status.layers[layer.id] = 'ready'
          return []
        }
        return [{ layer, dataset, bracket }]
      })
      const particleBudget = Math.max(0, Math.round(settings.count / Math.max(1, available.length)))

      const windUpdates = available.map(async ({ layer, dataset, bracket }) => {
        try {
          const frame = await this.store.frame(dataset, settings.time, bracket)
          if (!isCurrent()) return
          const options = {
            count: particleBudget,
            speed: Math.max(0.01, settings.speed),
            trail: settings.trail,
            exaggeration: Math.max(1, settings.exaggeration),
            opacity: Math.min(1, layer.opacity),
          }
          const current = this.layers.get(layer.id)
          if (current) current.update(frame, options)
          else this.layers.set(layer.id, new WindParticles(this.viewer, frame, options))
          status.layers[layer.id] = 'ready'
        } catch (error) {
          if (!isCurrent()) return
          this.remove(layer.id)
          status.layers[layer.id] = 'error'
          console.error('ERA5 wind slice unavailable', error)
        }
      })

      const scalarUpdate = async () => {
        if (!regionalScalar) return
        const dataset = catalog.regional
        const index = closestSlice(dataset.times, settings.time)
        if (index === null) return
        try {
          const fields = await this.store.slice(dataset, index)
          if (!isCurrent()) return
          if (!fields[regionalScalar]) throw new Error('Missing ERA5 scalar field: ' + regionalScalar)
          this.overlay.set(regionalScalar, dataset.times[index], dataset.grid, fields[regionalScalar])
          status.scalar = 'ready'
          status.scalarTime = dataset.times[index]
        } catch (error) {
          if (!isCurrent()) return
          this.overlay.clear()
          status.scalar = 'error'
          console.error('ERA5 scalar slice unavailable', error)
        }
      }

      await Promise.all([...windUpdates, scalarUpdate()])
      if (isCurrent()) this.viewer.scene.requestRender()
    } catch (error) {
      if (isCurrent()) {
        for (const layer of requested) {
          if (!layer.key || layer.opacity <= 0) continue
          status.layers[layer.id] = 'error'
          this.remove(layer.id)
        }
        if (regionalScalar) status.scalar = 'error'
        console.error('ERA5 data index unavailable', error)
      }
    }
    return status
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.revision++
    this.removeUpdateListener()
    this.removeMorphListener()
    this.store.destroy()
    this.overlay.clear()
    for (const id of this.layers.keys()) this.remove(id)
  }
}
