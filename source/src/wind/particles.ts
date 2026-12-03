import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  Ellipsoid,
  Material,
  PolylineCollection,
  SceneMode,
  type Polyline,
  type Rectangle,
  type Viewer,
} from 'cesium'
import { colorAt, parseStops, WIND_LEGEND } from './colors'
import { WindSampler, type WindFrame } from './frames'
import {
  advanceWindRK2,
  DEG_TO_RAD,
  normalizeLongitude,
  RAD_TO_DEG,
  windSpeed,
  type GeoPoint,
  type WindGrid,
} from './math'
import { PackedWindTrails } from './packed'

interface Particle {
  point: GeoPoint
  age: number
  lifetime: number
  vertices: Cartesian3[]
}

interface Band {
  collection: PolylineCollection
  lines: Polyline[]
  color: Color
  used: number
}

interface Options {
  count: number
  speed: number
  trail: number
  opacity: number
  exaggeration: number
}

const NEAR_ELLIPSOID_RENDER_HEIGHT_M = 160
const WIND_SPEED_BANDS = [1, 3, 5, 7, 9, 12, 15, 18, 22, 28, 34, 45, 60]
const COLOR_STOPS = parseStops(WIND_LEGEND.stops)
const PALETTE = WIND_SPEED_BANDS.map((speed) => {
  const [r, g, b] = colorAt(COLOR_STOPS, speed)
  return new Color(r / 255, g / 255, b / 255)
})
const TAIL_MATERIAL = [
  'czm_material czm_getMaterial(czm_materialInput materialInput) {',
  '  czm_material material = czm_getDefaultMaterial(materialInput);',
  '  float tail = pow(clamp(materialInput.st.s, 0.0, 1.0), 1.4);',
  '  float edge = 1.0 - abs(2.0 * materialInput.st.t - 1.0);',
  '  material.diffuse = color.rgb;',
  '  material.alpha = color.a * (0.18 + 0.82 * tail) * smoothstep(0.0, 0.64, edge);',
  '  return material;',
  '}',
].join('\n')

function makeTailMaterial(color: Color): Material {
  return new Material({
    translucent: true,
    fabric: {
      type: 'StormAtlasTail',
      uniforms: { color },
      source: TAIL_MATERIAL,
    },
  })
}

function cap(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value))
}

function bandFor(speed: number): number {
  const firstUpper = WIND_SPEED_BANDS.findIndex((upper) => speed < upper)
  return firstUpper < 0 ? WIND_SPEED_BANDS.length - 1 : firstUpper
}

function uniformAreaLatitude(south: number, north: number): number {
  const low = Math.sin(south * DEG_TO_RAD)
  const high = Math.sin(north * DEG_TO_RAD)
  return Math.asin(low + (high - low) * Math.random()) * RAD_TO_DEG
}

function spawnPoint(grid: WindGrid, cameraBounds?: Rectangle): GeoPoint {
  const south = grid.lat0 + (grid.ny - 1) * grid.dy
  const north = grid.lat0
  if (cameraBounds) {
    const west = cameraBounds.west * RAD_TO_DEG
    return {
      lon: normalizeLongitude(west + Math.random() * cameraBounds.width * RAD_TO_DEG),
      lat: uniformAreaLatitude(cameraBounds.south * RAD_TO_DEG, cameraBounds.north * RAD_TO_DEG),
    }
  }
  const longitudeWidth = (grid.wrap ? grid.nx : grid.nx - 1) * grid.dx
  return {
    lon: normalizeLongitude(grid.lon0 + Math.random() * longitudeWidth),
    lat: uniformAreaLatitude(south, north),
  }
}

export class WindParticles {
  private readonly sampler: WindSampler
  private readonly bands = new Map<number, Band>()
  private readonly particles: Particle[] = []
  private readonly ellipsoid: Ellipsoid
  private readonly isElevated: boolean
  private readonly isGlobal: boolean
  private options: Options
  private cameraBounds?: Rectangle
  private cameraSampleTick = -1
  private packed?: PackedWindTrails
  private readonly windowPoint = new Cartesian2()
  private readonly surfacePoint = new Cartesian3()
  private readonly surfaceCoord = new Cartographic()

  constructor(private readonly viewer: Viewer, frame: WindFrame, options: Options) {
    this.sampler = new WindSampler(frame)
    this.isElevated = Boolean(frame.first.height)
    this.isGlobal = frame.grid.wrap
    this.ellipsoid = viewer.scene.globe.ellipsoid
    this.options = options
  }

  update(frame: WindFrame, options: Options): void {
    const previous = this.sampler.frame
    if (
      Math.abs(previous.time - frame.time) > frame.interval ||
      (this.isElevated && this.options.exaggeration !== options.exaggeration)
    ) {
      this.particles.length = 0
    }
    if (this.options.opacity !== options.opacity) {
      for (const band of this.bands.values()) {
        band.color.alpha = options.opacity
        for (const line of band.lines) line.material.uniforms.color = band.color
      }
    }
    this.sampler.frame = frame
    this.options = options
  }

  private readonly sampleWind = (lon: number, lat: number) => this.sampler.sample(lon, lat)

  private worldPoint(point: GeoPoint, height: number, result?: Cartesian3): Cartesian3 {
    const altitude = this.isElevated ? height * this.options.exaggeration : NEAR_ELLIPSOID_RENDER_HEIGHT_M
    return Cartesian3.fromDegrees(point.lon, point.lat, altitude, this.ellipsoid, result)
  }

  private visibleSurfacePoint(): GeoPoint | undefined {
    const canvas = this.viewer.scene.canvas
    this.windowPoint.x = canvas.clientWidth * Math.random()
    this.windowPoint.y = canvas.clientHeight * Math.random()
    const found = this.viewer.camera.pickEllipsoid(this.windowPoint, this.ellipsoid, this.surfacePoint)
    const coordinate = found && this.ellipsoid.cartesianToCartographic(found, this.surfaceCoord)
    if (!coordinate) return undefined
    return { lon: coordinate.longitude * RAD_TO_DEG, lat: coordinate.latitude * RAD_TO_DEG }
  }

  private seed(): Particle {
    const grid = this.sampler.frame.grid
    const preferVisible = this.isGlobal && this.viewer.scene.mode === SceneMode.SCENE3D && Math.random() < 0.82
    for (let attempt = 0; attempt < 20; attempt++) {
      const useCamera = attempt < 8 && Math.random() < 0.78
      const point = preferVisible && attempt < 5
        ? this.visibleSurfacePoint()
        : spawnPoint(grid, useCamera ? this.cameraBounds : undefined)
      if (!point) continue
      const wind = this.sampleWind(point.lon, point.lat)
      if (!wind) continue
      return {
        point,
        age: 0,
        lifetime: this.options.trail + 8 + Math.floor(Math.random() * 30),
        vertices: [this.worldPoint(point, wind.height)],
      }
    }
    return { point: { lon: Number.NaN, lat: Number.NaN }, age: 0, lifetime: 0, vertices: [] }
  }

  private draw(particle: Particle, speed: number): void {
    if (particle.vertices.length < 2) return
    const index = bandFor(speed)
    let band = this.bands.get(index)
    if (!band) {
      band = {
        collection: this.viewer.scene.primitives.add(new PolylineCollection()),
        lines: [],
        color: Color.fromAlpha(PALETTE[index], this.options.opacity),
        used: 0,
      }
      this.bands.set(index, band)
    }
    const existing = band.lines[band.used]
    if (existing) {
      existing.positions = particle.vertices.slice()
      existing.show = true
    } else {
      band.lines.push(band.collection.add({
        positions: particle.vertices.slice(),
        width: this.isGlobal ? 2.4 : 2.1,
        material: makeTailMaterial(band.color),
      }))
    }
    band.used++
  }

  private move(particle: Particle, seconds: number, steps: number, trail: number): number | null {
    let wind = this.sampleWind(particle.point.lon, particle.point.lat)
    if (!wind) return null
    for (let i = 0; i < steps; i++) {
      const endpoint = advanceWindRK2(particle.point, wind, seconds, this.sampleWind)
      if (!endpoint) return null
      wind = this.sampleWind(endpoint.lon, endpoint.lat)
      if (!wind) return null
      particle.point = endpoint
      const reusable = particle.vertices.length === trail ? particle.vertices.shift() : undefined
      particle.vertices.push(this.worldPoint(endpoint, wind.height, reusable))
    }
    return windSpeed(wind.u, wind.v)
  }

  tick(realSeconds: number): void {
    const { count, speed, trail } = this.options
    const normalizedCount = Math.round(cap(count, 0, 3000))
    const normalizedTrail = Math.round(cap(trail, 2, 28))
    const mode3D = this.viewer.scene.mode === SceneMode.SCENE3D
    if (!mode3D || this.packed?.count !== normalizedCount || this.packed?.length !== normalizedTrail) {
      this.releasePackedGeometry()
    }
    if (mode3D && normalizedCount > 0 && !this.packed) {
      this.packed = new PackedWindTrails(
        this.viewer, normalizedCount, normalizedTrail, PALETTE, this.options.opacity, this.isGlobal,
      )
    }
    this.packed?.setOpacity(this.options.opacity)
    const maxStep = this.isGlobal ? 2400 : 1800
    const duration = realSeconds * speed * (this.isGlobal ? 37_000 : 12_000)
    const steps = Math.max(1, Math.ceil(duration / maxStep))
    const seconds = duration / steps
    if (++this.cameraSampleTick % 20 === 0) {
      this.cameraBounds = this.viewer.camera.computeViewRectangle(this.ellipsoid)
    }

    if (this.particles.length > normalizedCount) this.particles.length = normalizedCount
    while (this.particles.length < normalizedCount) this.particles.push(this.seed())
    for (const band of this.bands.values()) band.used = 0

    for (let i = 0; i < this.particles.length; i++) {
      const particle = this.particles[i]
      if (++particle.age >= particle.lifetime) {
        this.particles[i] = this.seed()
        this.packed?.update(i, [], 0)
        continue
      }
      while (particle.vertices.length > normalizedTrail) particle.vertices.shift()
      const speed = this.move(particle, seconds, steps, normalizedTrail)
      if (speed === null) {
        this.particles[i] = this.seed()
        this.packed?.update(i, [], 0)
        continue
      }
      if (this.packed) this.packed.update(i, particle.vertices, bandFor(speed))
      else this.draw(particle, speed)
    }

    this.packed?.submit()
    for (const band of this.bands.values()) {
      for (let i = band.used; i < band.lines.length; i++) {
        if (!band.lines[i].show) break
        band.lines[i].show = false
      }
    }
  }

  releasePackedGeometry(): void {
    this.packed?.destroy()
    this.packed = undefined
  }

  destroy(): void {
    this.releasePackedGeometry()
    if (!this.viewer.isDestroyed()) {
      for (const band of this.bands.values()) this.viewer.scene.primitives.remove(band.collection)
    }
    this.bands.clear()
    this.particles.length = 0
  }
}
