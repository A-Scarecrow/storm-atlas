import {
  Rectangle, SingleTileImageryProvider, TextureMagnificationFilter, TextureMinificationFilter,
  type ImageryLayer, type Viewer,
} from 'cesium'
import { asset } from '../utils/assets'

const path = 'data/optional/coast/'
export const imergTime = Date.UTC(2023, 6, 28, 2)

type RegionalImage = {
  bounds: [number, number, number, number]
  image: string
  source: string
  credit: string
}
export type WorldCoverImage = RegionalImage & {
  classes: { code: number; label: string; color: string }[]
  displayNominalMeters: number
}
export type ImergImage = RegionalImage & {
  time: string
  unit: string
  finiteCells: number
  missingCells: number
  stops: { value: number; color: string }[]
}
export type CoastalImageCatalog = { schemaVersion: number; worldcover: WorldCoverImage; imerg: ImergImage }
export type CoastalImageStatus = 'off' | 'loading' | 'ready' | 'unavailable' | 'error'
type CoastalImageKey = 'worldcover' | 'imerg'

class MissingFile extends Error {}

export class CoastalImagery {
  private catalog?: Promise<CoastalImageCatalog>
  private readonly entries = {
    worldcover: { revision: 0, layer: undefined as ImageryLayer | undefined },
    imerg: { revision: 0, layer: undefined as ImageryLayer | undefined },
  }
  private readonly providers: Partial<Record<CoastalImageKey, Promise<SingleTileImageryProvider>>> = {}
  private readonly abort = new AbortController()

  constructor(private readonly viewer: Viewer) {}

  private loadCatalog() {
    if (!this.catalog) {
      this.catalog = fetch(asset(path + 'index.json'), { signal: this.abort.signal }).then(async (response) => {
        if ([404, 410].includes(response.status)) throw new MissingFile()
        if (!response.ok) throw new Error('HTTP ' + response.status)
        const catalog = await response.json() as CoastalImageCatalog
        if (catalog.schemaVersion !== 1 || Date.parse(catalog.imerg.time) !== imergTime) {
          throw new Error('Unknown coastal imagery metadata')
        }
        return catalog
      }).catch((error: unknown) => {
        this.catalog = undefined
        throw error
      })
    }
    return this.catalog
  }

  private clear(key: CoastalImageKey) {
    const entry = this.entries[key]
    if (entry.layer && !this.viewer.isDestroyed()) {
      this.viewer.imageryLayers.remove(entry.layer)
      this.viewer.scene.requestRender()
    }
    entry.layer = undefined
  }

  async show(key: CoastalImageKey, visible: boolean): Promise<{ state: CoastalImageStatus; catalog?: CoastalImageCatalog }> {
    const entry = this.entries[key]
    const revision = ++entry.revision
    if (!visible) {
      this.clear(key)
      return { state: 'off' }
    }
    if (this.abort.signal.aborted || this.viewer.isDestroyed()) return { state: 'off' }
    const current = () => revision === entry.revision && !this.abort.signal.aborted && !this.viewer.isDestroyed()
    try {
      const catalog = await this.loadCatalog()
      if (!current()) return { state: 'off' }
      if (entry.layer) return { state: 'ready', catalog }
      const image = catalog[key]
      this.providers[key] ??= SingleTileImageryProvider.fromUrl(asset(path + image.image), {
        rectangle: Rectangle.fromDegrees(...image.bounds),
        credit: image.credit,
      }).catch((error: unknown) => {
        delete this.providers[key]
        throw error
      })
      const provider = await this.providers[key]
      if (!current()) return { state: 'off' }
      if (!entry.layer) {
        // WorldCover is a reference beneath weather, while IMERG takes the weather slot.
        entry.layer = this.viewer.imageryLayers.addImageryProvider(provider,
          key === 'worldcover' ? Math.min(1, this.viewer.imageryLayers.length) : undefined)
        entry.layer.alpha = key === 'worldcover' ? 0.68 : 0.73
        entry.layer.minificationFilter = TextureMinificationFilter.NEAREST
        entry.layer.magnificationFilter = TextureMagnificationFilter.NEAREST
      }
      this.viewer.scene.requestRender()
      return { state: 'ready', catalog }
    } catch (error) {
      if (!current()) return { state: 'off' }
      this.clear(key)
      return { state: error instanceof MissingFile ? 'unavailable' : 'error' }
    }
  }

  destroy() {
    this.abort.abort()
    this.clear('worldcover')
    this.clear('imerg')
    this.catalog = undefined
    for (const key of ['worldcover', 'imerg'] as const) delete this.providers[key]
  }
}
