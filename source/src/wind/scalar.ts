import { Rectangle, SingleTileImageryProvider, type ImageryLayer, type Viewer } from 'cesium'
import { colorAt, parseStops, SCALAR_LEGENDS } from './colors'
import type { ScalarField } from './frames'
import type { WindGrid } from './math'

const SCALAR_CONVERSIONS: Record<ScalarField, number> = { mslp: 0.01, precip: 1, cloud: 100 }

export class ScalarOverlay {
  private layer?: ImageryLayer
  private key?: string

  constructor(private readonly viewer: Viewer) {}

  set(field: ScalarField, time: number, grid: WindGrid, values: Float32Array): void {
    const key = field + ':' + time
    if (key === this.key) return
    this.clear()
    const canvas = document.createElement('canvas')
    canvas.width = grid.nx
    canvas.height = grid.ny
    const context = canvas.getContext('2d')
    if (!context) throw new Error('2D canvas unavailable for the ERA5 scalar overlay')
    const image = context.createImageData(grid.nx, grid.ny)
    const stops = parseStops(SCALAR_LEGENDS[field].stops)
    const conversion = SCALAR_CONVERSIONS[field]
    for (let i = 0; i < values.length; i++) {
      const value = values[i] * conversion
      if (!Number.isFinite(value)) continue
      const [r, g, b] = colorAt(stops, value)
      const offset = i * 4
      image.data[offset] = r
      image.data[offset + 1] = g
      image.data[offset + 2] = b
      // Dry cells remain clear. Total-cloud-cover opacity follows covered fraction.
      image.data[offset + 3] =
        field === 'precip' ? Math.min(174, Math.round(value * 35)) :
        field === 'cloud' ? Math.round(value * 1.55) : 102
    }
    context.putImageData(image, 0, 0)
    const longitudeEast = grid.lon0 + (grid.nx - 1) * grid.dx
    const latitudeSouth = grid.lat0 + (grid.ny - 1) * grid.dy
    const bounds = Rectangle.fromDegrees(
      grid.lon0 - grid.dx / 2,
      latitudeSouth + grid.dy / 2,
      longitudeEast + grid.dx / 2,
      grid.lat0 - grid.dy / 2,
    )
    const provider = new SingleTileImageryProvider({
      url: canvas.toDataURL('image/png'),
      rectangle: bounds,
      tileWidth: grid.nx,
      tileHeight: grid.ny,
    })
    this.layer = this.viewer.imageryLayers.addImageryProvider(provider)
    this.key = key
  }

  clear(): void {
    if (this.layer && !this.viewer.isDestroyed()) this.viewer.imageryLayers.remove(this.layer, true)
    this.layer = undefined
    this.key = undefined
  }
}
