import {
  BoundingSphere,
  BufferPolyline,
  BufferPolylineCollection,
  BufferPolylineMaterial,
  Cartesian3,
  Color,
  type Viewer,
} from 'cesium'

/** Fixed-capacity WebGL trails. Coloring records are updated only when a speed band changes. */
export class PackedWindTrails {
  private readonly collection: BufferPolylineCollection
  private readonly polyline = new BufferPolyline()
  private readonly material = new BufferPolylineMaterial()
  private readonly vertices: Float64Array
  private readonly oldBands: Int16Array
  private readonly colors: Color[]
  private opacity: number
  private readonly bodyWidth: number
  private readonly tipWidth: number

  constructor(
    private readonly viewer: Viewer,
    readonly count: number,
    readonly length: number,
    palette: readonly Color[],
    opacity: number,
    isGlobal: boolean,
  ) {
    this.opacity = opacity
    this.bodyWidth = isGlobal ? 2.1 : 1.75
    this.tipWidth = this.bodyWidth + 0.25
    this.colors = palette.map((color) => Color.clone(color))
    this.vertices = new Float64Array(count * (length + 2) * 3)
    this.oldBands = new Int16Array(count).fill(-1)
    this.collection = viewer.scene.primitives.add(new BufferPolylineCollection({
      primitiveCountMax: count * 2,
      vertexCountMax: count * (length + 2),
      boundingVolume: new BoundingSphere(Cartesian3.ZERO, 7_500_000),
    }))
    const body = new Float64Array(length * 3)
    const tip = new Float64Array(6)
    for (let index = 0; index < count; index++) {
      this.collection.add({ positions: body, show: false }, this.polyline)
    }
    for (let index = 0; index < count; index++) {
      this.collection.add({ positions: tip, show: false }, this.polyline)
    }
  }

  setOpacity(opacity: number): void {
    if (this.opacity === opacity) return
    this.opacity = opacity
    this.oldBands.fill(-1)
  }

  private project(
    source: readonly Cartesian3[],
    offset: number,
    count: number,
    start = 0,
  ): void {
    const span = source.length - 1
    for (let i = 0; i < count; i++) {
      const cursor = span * (start + (1 - start) * i / (count - 1))
      const before = Math.floor(cursor)
      const a = source[before]
      const b = source[Math.min(before + 1, span)]
      const fraction = cursor - before
      const at = offset + i * 3
      this.vertices[at] = a.x + (b.x - a.x) * fraction
      this.vertices[at + 1] = a.y + (b.y - a.y) * fraction
      this.vertices[at + 2] = a.z + (b.z - a.z) * fraction
    }
  }

  private setAppearance(
    index: number,
    show: boolean,
    width: number,
    alpha: number,
    band: number,
    setColor: boolean,
  ): void {
    this.collection.get(index, this.polyline)
    if (this.polyline.show !== show) this.polyline.show = show
    if (show && setColor) {
      this.material.width = width
      Color.fromAlpha(this.colors[band], this.opacity * alpha, this.material.color)
      this.polyline.setMaterial(this.material)
    }
  }

  update(index: number, positions: readonly Cartesian3[], band: number): void {
    const visible = positions.length >= 2 && !Cartesian3.equalsEpsilon(
      positions[0], positions[positions.length - 1], 0, 0.05,
    )
    const colorChanged = this.oldBands[index] !== band
    this.setAppearance(index, visible, this.bodyWidth, 0.63, band, colorChanged)
    this.setAppearance(this.count + index, visible, this.tipWidth, 0.95, band, colorChanged)
    if (!visible) return
    const tipOffset = (this.count * this.length + index * 2) * 3
    this.project(positions, index * this.length * 3, this.length)
    this.project(
      positions, tipOffset, 2,
      (positions.length - 1.55) / (positions.length - 1),
    )
    this.oldBands[index] = band
  }

  submit(): void {
    this.collection.setPositions(this.vertices, 0, this.count * 2)
  }

  destroy(): void {
    if (!this.viewer.isDestroyed()) this.viewer.scene.primitives.remove(this.collection)
  }
}
