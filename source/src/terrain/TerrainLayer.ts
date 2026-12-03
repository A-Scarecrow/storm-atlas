import {
  Rectangle, SingleTileImageryProvider, type ImageryLayer, type TerrainProvider, type Viewer,
} from 'cesium'
import { asset } from '../utils/assets'
import { createTerrainProvider, parseTerrainMetadata, TerrainGrid, type TerrainDetails } from './grid'

export type { TerrainDetails } from './grid'
export type TerrainStatus = 'off' | 'ready' | 'unavailable' | 'error'

const FOLDER = 'data/optional/terrain/'
interface LocalTerrain {
  readonly grid: TerrainGrid
  readonly terrain: TerrainProvider
  readonly hillshade: SingleTileImageryProvider
}

/** Lazily install the local heightmap and hillshade on an existing Viewer. */
export class TerrainLayer {
  private readonly abort = new AbortController()
  private readonly fallback: TerrainProvider
  private cached?: Promise<LocalTerrain | null>
  private active?: LocalTerrain
  private shade?: ImageryLayer
  private revision = 0
  private disposed = false

  constructor(private readonly viewer: Viewer) {
    this.fallback = viewer.terrainProvider
  }

  get details(): TerrainDetails | undefined {
    return this.active?.grid.metadata
  }

  /** Terrain height in metres for already-enabled, in-coverage local overlays. */
  sampleHeight(lon: number, lat: number): number | null {
    return this.active?.grid.sample(lon, lat) ?? null
  }

  private async download(): Promise<LocalTerrain | null> {
    const { signal } = this.abort
    const response = await fetch(asset(FOLDER + 'terrain.json'), { signal })
    if (response.status === 404 || response.status === 410) return null
    if (!response.ok) throw new Error('Local terrain index HTTP ' + response.status)
    const metadata = parseTerrainMetadata(await response.json())
    const heights = await fetch(asset(FOLDER + metadata.heightFile), { signal })
    if (heights.status === 404 || heights.status === 410) return null
    if (!heights.ok) throw new Error('Local terrain heights HTTP ' + heights.status)
    const grid = new TerrainGrid(metadata, await heights.arrayBuffer())
    if (signal.aborted || this.viewer.isDestroyed()) return null
    const { west, south, east, north } = metadata.bounds
    const ellipsoid = this.viewer.scene.globe.ellipsoid
    const hillshade = await SingleTileImageryProvider.fromUrl(asset(FOLDER + metadata.hillshadeFile), {
      rectangle: Rectangle.fromDegrees(west, south, east, north), ellipsoid,
    })
    if (signal.aborted || this.viewer.isDestroyed()) return null
    return { grid, terrain: createTerrainProvider(grid, ellipsoid), hillshade }
  }

  private load(): Promise<LocalTerrain | null> {
    this.cached ??= this.download().then((data) => {
      if (!data) this.cached = undefined
      return data
    }, (error: unknown) => {
      this.cached = undefined
      throw error
    })
    return this.cached
  }

  private remove(): void {
    if (this.viewer.isDestroyed()) return
    if (this.shade) this.viewer.imageryLayers.remove(this.shade)
    if (this.active && this.viewer.terrainProvider === this.active.terrain) this.viewer.terrainProvider = this.fallback
    this.viewer.scene.requestRender()
  }

  async show(visible: boolean): Promise<TerrainStatus> {
    const revision = ++this.revision
    if (this.disposed || this.viewer.isDestroyed()) return 'off'
    if (!visible) {
      if (this.active) this.remove()
      this.active = undefined
      this.shade = undefined
      return 'off'
    }
    if (this.active) return 'ready'
    let local: LocalTerrain | null
    try {
      local = await this.load()
    } catch {
      return this.disposed || this.viewer.isDestroyed() || revision !== this.revision ? 'off' : 'error'
    }
    if (this.disposed || this.viewer.isDestroyed() || revision !== this.revision) return 'off'
    if (!local) return 'unavailable'
    // Place relief above the basemap but below analytical imagery overlays.
    const layers = this.viewer.imageryLayers
    this.shade = layers.addImageryProvider(local.hillshade, Math.min(1, layers.length))
    this.active = local
    this.viewer.terrainProvider = local.terrain
    this.viewer.scene.requestRender()
    return 'ready'
  }

  destroy(): void {
    if (this.disposed) return
    this.disposed = true
    this.revision++
    this.abort.abort()
    if (this.active) this.remove()
    this.active = undefined
    this.shade = undefined
    this.cached = undefined
  }
}
