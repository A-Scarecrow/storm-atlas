import {
  BillboardCollection,
  Cartesian2,
  Cartesian3,
  Color,
  ColorGeometryInstanceAttribute,
  EllipsoidalOccluder,
  GeometryInstance,
  Material,
  PerInstanceColorAppearance,
  PointPrimitiveCollection,
  PolylineCollection,
  Primitive,
  Rectangle,
  RectangleGeometry,
  SceneMode,
  SceneTransforms,
  ScreenSpaceEventHandler,
  ScreenSpaceEventType,
  type Billboard,
  type PointPrimitive,
  type Polyline,
  type Viewer,
} from 'cesium'
import {
  CATEGORY_COLORS, MAX_TRACK_GAP_MS, categoryForWind, genesisCells, interpolateStorm,
  splitAtDateline, stormPointIndex,
  type GeographicPoint, type StormCategory, type StormSummary, type StormTrack,
} from './data'
import { screenSegmentDistanceSquared, stormKeyNodes, type StormKeyKind, type StormKeyNode } from './geometry'

export type TrackDisplayMode = 'all' | 'focus' | 'selected'

interface TrackPickId {
  type: 'storm-atlas-track'
  sid: string
}

interface NodePickId {
  type: 'storm-atlas-node'
  sid: string
  node: StormKeyNode
}

export interface StormHit {
  sid: string
  time?: number
}

export type StormMapPick =
  | { kind: 'tracks'; candidates: StormHit[]; x: number; y: number }
  | { kind: 'node'; sid: string; node: StormKeyNode; x: number; y: number }

interface ColoredPath {
  category: StormCategory
  positions: Cartesian3[]
}

interface TimedPoint extends GeographicPoint {
  time: number
}

interface ProjectionRequest {
  points: (GeographicPoint & { height?: number })[]
  pixels?: ({ x: number; y: number } | null)[]
}

const HISTORY_HEIGHT = 1_300
const SELECTED_HEIGHT = 2_100
const NODE_HEIGHT = 2_500
const SEAM_OFFSET = 1e-6
const POINT_SPACING_DEG = 0.8
const NORMAL_TRACK_WIDTH = 2.1
const FOCUSED_CONTEXT_WIDTH = 1.1
const SELECTED_TRACK_WIDTH = 8
const NORMAL_POINT_SIZE = 4
const SELECTED_COLOR = Color.fromCssColorString('#ffd17a')
const OUTLINE_COLOR = Color.fromCssColorString('#111926')
const CONTEXT_COLOR = Color.fromCssColorString('#8fa7bd')
const UPCOMING_COLOR = Color.fromCssColorString('#bac9d6').withAlpha(0.61)

function tessellate(start: GeographicPoint, stop: GeographicPoint, height: number): Cartesian3[] {
  const lon0 = Math.max(-180 + SEAM_OFFSET, Math.min(180 - SEAM_OFFSET, start.lon))
  const lon1 = Math.max(-180 + SEAM_OFFSET, Math.min(180 - SEAM_OFFSET, stop.lon))
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(lon1 - lon0), Math.abs(stop.lat - start.lat)) / POINT_SPACING_DEG))
  return Array.from({ length: steps + 1 }, (_, index) => {
    const weight = index / steps
    return Cartesian3.fromDegrees(lon0 + (lon1 - lon0) * weight, start.lat + (stop.lat - start.lat) * weight, height)
  })
}

function pathSegments<T extends TimedPoint>(
  points: readonly T[],
  height: number,
  getCategory: (point: T) => StormCategory,
): ColoredPath[] {
  const result: ColoredPath[] = []
  let current: ColoredPath | undefined
  for (let index = 1; index < points.length; index++) {
    const left = points[index - 1]
    const right = points[index]
    if (right.time - left.time > MAX_TRACK_GAP_MS) {
      current = undefined
      continue
    }
    const category = getCategory(left)
    if (current?.category !== category) current = undefined
    const parts = splitAtDateline(left, right)
    for (const [from, to] of parts) {
      const positions = tessellate(from, to, height)
      if (current) current.positions.push(...positions.slice(1))
      else {
        current = { category, positions }
        result.push(current)
      }
      if (parts.length > 1 && to !== right) current = undefined
    }
  }
  return result
}

function makeMaterial(color: Color): Material {
  return Material.fromType(Material.ColorType, { color })
}

function nodeImage(kind: StormKeyKind): HTMLCanvasElement {
  const image = document.createElement('canvas')
  image.width = image.height = 48
  const paint = image.getContext('2d')!
  const vertices = {
    start: [[24, 5], [42, 39], [6, 39]],
    peak: [[24, 4], [44, 24], [24, 44], [4, 24]],
    end: [[9, 9], [39, 9], [39, 39], [9, 39]],
  }[kind]
  paint.beginPath()
  paint.moveTo(vertices[0][0], vertices[0][1])
  for (const [x, y] of vertices.slice(1)) paint.lineTo(x, y)
  paint.closePath()
  paint.lineJoin = 'round'
  paint.lineWidth = 6
  paint.strokeStyle = '#111926'
  paint.fillStyle = { start: '#68dce8', peak: '#ffd17a', end: '#faf6e8' }[kind]
  paint.fill()
  paint.stroke()
  return image
}

function paintTrack(
  collection: PolylineCollection,
  lines: Polyline[],
  points: TimedPoint[],
  color: Color,
  id: TrackPickId,
): void {
  const segments = pathSegments(points, SELECTED_HEIGHT, () => 'NA')
  for (let index = 0; index < segments.length; index++) {
    const { positions } = segments[index]
    const line = lines[index]
    if (line) {
      line.show = true
      line.positions = positions
      line.id = id
    } else {
      lines.push(collection.add({
        positions, width: SELECTED_TRACK_WIDTH, id,
        material: Material.fromType(Material.PolylineOutlineType, {
          color, outlineColor: OUTLINE_COLOR, outlineWidth: 4.5,
        }),
      }))
    }
  }
  for (let index = segments.length; index < lines.length; index++) lines[index].show = false
}

export class StormLayerController {
  private readonly history: PolylineCollection
  private readonly historyPoints: PointPrimitiveCollection
  private readonly selectedFuture: PolylineCollection
  private readonly selectedReplay: PolylineCollection
  private readonly markers: PointPrimitiveCollection
  private readonly nodeLayer: BillboardCollection
  private readonly nodes: Record<StormKeyKind, Billboard>
  private readonly center: PointPrimitive
  private readonly halo: PointPrimitive
  private readonly handler?: ScreenSpaceEventHandler
  private readonly removeDiagnostics?: () => void
  private readonly removePointerTracker?: () => void
  private readonly occluder: EllipsoidalOccluder
  private historyTracks?: StormTrack[]
  private readonly historyBySid = new Map<string, StormTrack>()
  private historyOpacity = 1
  private historyMode: TrackDisplayMode = 'all'
  private historySelectedSid: string | null = null
  private readonly historyColors: { sid: string; category: StormCategory; line: Polyline }[] = []
  private readonly historyPointColors: { sid: string; category: StormCategory; point: PointPrimitive }[] = []
  private historyLineCount = 0
  private historyPointCount = 0
  private readonly futureLines: Polyline[] = []
  private readonly replayLines: Polyline[] = []
  private selectedTrack: StormTrack | null = null
  private selectedTime: number | undefined
  private keyNodes = false
  private density?: Primitive
  private densityStorms?: StormSummary[]
  private disposed = false
  private lastInput = 'mouse'
  private readonly diagnostics = new URLSearchParams(location.search).has('diagnostics')

  constructor(private readonly viewer: Viewer, onPick?: (selection: StormMapPick) => void) {
    const scene = viewer.scene
    this.occluder = new EllipsoidalOccluder(scene.globe.ellipsoid)
    this.history = scene.primitives.add(new PolylineCollection())
    this.historyPoints = scene.primitives.add(new PointPrimitiveCollection())
    this.selectedFuture = scene.primitives.add(new PolylineCollection())
    this.selectedReplay = scene.primitives.add(new PolylineCollection())
    this.markers = scene.primitives.add(new PointPrimitiveCollection())
    this.nodeLayer = scene.primitives.add(new BillboardCollection())
    const newNode = (kind: StormKeyKind) => this.nodeLayer.add({
      position: Cartesian3.ZERO, show: false, image: nodeImage(kind), width: 22, height: 22,
    })
    this.nodes = { start: newNode('start'), peak: newNode('peak'), end: newNode('end') }
    this.halo = this.markers.add({
      show: false, color: SELECTED_COLOR.withAlpha(0.22), pixelSize: 28,
    })
    this.center = this.markers.add({
      show: false, color: SELECTED_COLOR, pixelSize: 11,
      outlineColor: Color.fromCssColorString('#fff1c9'), outlineWidth: 2,
    })
    if (onPick) {
      const rememberPointer = ({ pointerType }: PointerEvent) => { this.lastInput = pointerType }
      scene.canvas.addEventListener('pointerdown', rememberPointer)
      this.removePointerTracker = () => scene.canvas.removeEventListener('pointerdown', rememberPointer)
      this.handler = new ScreenSpaceEventHandler(scene.canvas)
      this.handler.setInputAction(({ position }: { position: Cartesian2 }) => {
        onPick(this.pick(position))
      }, ScreenSpaceEventType.LEFT_CLICK)
    }
    if (this.diagnostics) {
      const project = (event: Event) => {
        const detail = (event as CustomEvent<ProjectionRequest>).detail
        this.occluder.cameraPosition = scene.camera.positionWC
        detail.pixels = detail.points.map(({ lon, lat, height = HISTORY_HEIGHT }) => {
          const pixel = this.project(Cartesian3.fromDegrees(lon, lat, height), new Cartesian2())
          return pixel ? { x: pixel.x, y: pixel.y } : null
        })
      }
      window.addEventListener('storm-atlas-project', project)
      this.removeDiagnostics = () => window.removeEventListener('storm-atlas-project', project)
      this.publishDiagnostics(0)
    }
  }

  private publishDiagnostics(contextCount?: number): void {
    const container = this.viewer.container
    if (!this.diagnostics || !(container instanceof HTMLElement)) return
    const status = container.dataset
    status.trackMode = this.historyMode
    status.trackSid = this.selectedTrack?.summary.sid ?? ''
    status.trackNodeCount = String(Object.values(this.nodes).filter((node) => node.show).length)
    if (contextCount !== undefined) status.trackContextCount = String(contextCount)
  }

  private project(world: Cartesian3, buffer: Cartesian2): Cartesian2 | undefined {
    const scene = this.viewer.scene
    if (scene.mode === SceneMode.SCENE3D && !this.occluder.isPointVisible(world)) return undefined
    return SceneTransforms.worldToWindowCoordinates(scene, world, buffer)
  }

  private pick(position: Cartesian2): StormMapPick {
    const scene = this.viewer.scene
    const { x, y } = position
    const tolerance = this.lastInput === 'touch' ? 11 : 6
    const hits = scene.drillPick(position, 24, 2 * tolerance + 1, 2 * tolerance + 1) as { id?: TrackPickId | NodePickId }[]
    const node = hits.find((entry) => entry.id?.type === 'storm-atlas-node')?.id
    if (node?.type === 'storm-atlas-node') return { kind: 'node', sid: node.sid, node: node.node, x, y }

    this.occluder.cameraPosition = scene.camera.positionWC
    const distances = new Map<string, number>()
    for (const hit of hits) {
      if (hit.id?.type === 'storm-atlas-track') distances.set(hit.id.sid, Number.POSITIVE_INFINITY)
    }
    this.addNearbyTracks(position, tolerance, distances)
    const candidates = [...distances.entries()]
      .sort(([leftId, leftDistance], [rightId, rightDistance]) => leftDistance - rightDistance || leftId.localeCompare(rightId))
      .map(([sid]): StormHit => {
        const track = this.selectedTrack?.summary.sid === sid ? this.selectedTrack : this.historyBySid.get(sid)
        return { sid, time: this.nearestObservation(track, position) }
      })
    return { kind: 'tracks', candidates, x, y }
  }

  // Screen-space recovery for intersecting or nearly parallel strokes that share the WebGL pick buffer.
  private addNearbyTracks(position: Cartesian2, tolerance: number, distances: Map<string, number>): void {
    const cutoff = tolerance * tolerance
    const wrap = this.viewer.scene.mode === SceneMode.SCENE2D
    const wrapLimit = this.viewer.canvas.clientWidth * 0.82
    const first = new Cartesian2()
    const second = new Cartesian2()
    const add = (sid: string, distance: number) => {
      if (distance <= cutoff && distance < (distances.get(sid) ?? Number.POSITIVE_INFINITY)) distances.set(sid, distance)
    }

    const checkLine = (sid: string, line: Polyline) => {
      let before: Cartesian2 | undefined
      for (const vertex of line.positions) {
        const after = this.project(vertex, before === first ? second : first)
        if (before && after &&
            (!wrap || Math.abs(after.x - before.x) < wrapLimit) &&
            position.x >= Math.min(before.x, after.x) - tolerance &&
            position.x <= Math.max(before.x, after.x) + tolerance &&
            position.y >= Math.min(before.y, after.y) - tolerance &&
            position.y <= Math.max(before.y, after.y) + tolerance) {
          add(sid, screenSegmentDistanceSquared(position, before, after))
        }
        before = after
      }
    }

    if (this.history.show) {
      for (let index = 0; index < this.historyLineCount; index++) {
        const { sid, line } = this.historyColors[index]
        if (line.show) checkLine(sid, line)
      }
    }
    if (this.historyPoints.show) {
      for (let index = 0; index < this.historyPointCount; index++) {
        const { sid, point } = this.historyPointColors[index]
        const pixel = point.show ? this.project(point.position, first) : undefined
        if (pixel) add(sid, Cartesian2.distanceSquared(position, pixel))
      }
    }
    const selected = this.selectedTrack?.summary.sid
    if (selected && this.selectedReplay.show) {
      for (const line of this.replayLines) if (line.show) checkLine(selected, line)
      for (const line of this.futureLines) if (line.show) checkLine(selected, line)
    }
  }

  private nearestObservation(track: StormTrack | undefined, position: Cartesian2): number | undefined {
    const buffer = new Cartesian2()
    const world = new Cartesian3()
    let time: number | undefined
    let nearest = Number.POSITIVE_INFINITY
    for (const point of track?.points ?? []) {
      const pixel = this.project(Cartesian3.fromDegrees(point.lon, point.lat, HISTORY_HEIGHT, undefined, world), buffer)
      if (!pixel) continue
      const distance = Cartesian2.distanceSquared(position, pixel)
      if (distance < nearest) {
        time = point.time
        nearest = distance
      }
    }
    return time
  }

  setHistory(tracks: StormTrack[], opacity: number, mode: TrackDisplayMode = 'all', selectedSid: string | null = null): void {
    if (this.disposed || this.viewer.isDestroyed()) return
    if (this.disposed) return
    const alpha = Math.max(0, Math.min(1, opacity))
    const visibleMode = selectedSid ? mode : 'all'
    const previous = this.historyTracks
    const geometryChanged = tracks.length > 0 && tracks !== previous && (!previous || previous.length !== tracks.length ||
      tracks.some((track, index) => track !== previous[index]))
    if (geometryChanged) {
      this.historyTracks = tracks
      this.replaceHistory(tracks)
    }
    const styleChanged = alpha !== this.historyOpacity ||
      visibleMode !== this.historyMode || selectedSid !== this.historySelectedSid
    this.historyOpacity = alpha
    this.historyMode = visibleMode
    this.historySelectedSid = selectedSid
    this.history.show = this.historyPoints.show = tracks.length > 0 && alpha > 0 && visibleMode !== 'selected'
    if (geometryChanged || styleChanged) this.styleHistory()
    const contextCount = this.history.show
      ? this.historyBySid.size - Number(Boolean(selectedSid && this.historyBySid.has(selectedSid)))
      : 0
    this.publishDiagnostics(contextCount)
    this.viewer.scene.requestRender()
  }

  private styleHistory(): void {
    const dimmed = this.historyMode === 'focus'
    const muted = CONTEXT_COLOR.withAlpha(0.1 + this.historyOpacity * 0.1)
    const palette = new Map<StormCategory, Color>()
    const colorFor = (category: StormCategory): Color => {
      if (dimmed) return muted
      let color = palette.get(category)
      if (!color) {
        color = Color.fromCssColorString(CATEGORY_COLORS[category]).withAlpha(this.historyOpacity)
        palette.set(category, color)
      }
      return color
    }
    for (let index = 0; index < this.historyLineCount; index++) {
      const { sid, category, line } = this.historyColors[index]
      line.show = sid !== this.historySelectedSid
      line.width = dimmed ? FOCUSED_CONTEXT_WIDTH : NORMAL_TRACK_WIDTH
      line.material.uniforms.color = colorFor(category)
    }
    for (let index = 0; index < this.historyPointCount; index++) {
      const { sid, category, point } = this.historyPointColors[index]
      point.show = sid !== this.historySelectedSid
      point.pixelSize = dimmed ? 2 : NORMAL_POINT_SIZE
      point.color = colorFor(category)
    }
  }

  private replaceHistory(tracks: StormTrack[]): void {
    this.historyBySid.clear()
    let lineCount = 0
    let pointCount = 0
    for (const track of tracks) {
      const { sid } = track.summary
      this.historyBySid.set(sid, track)
      const id: TrackPickId = { type: 'storm-atlas-track', sid }
      const segments = pathSegments(track.points, HISTORY_HEIGHT, (point) => categoryForWind(point.wind))
      for (const { category, positions } of segments) {
        const entry = this.historyColors[lineCount++]
        if (entry) {
          entry.sid = sid
          entry.category = category
          entry.line.positions = positions
          entry.line.id = id
        } else {
          const line = this.history.add({ positions, width: NORMAL_TRACK_WIDTH, material: makeMaterial(Color.WHITE), id })
          this.historyColors.push({ sid, category, line })
        }
      }
      if (segments.length) continue
      for (const observation of track.points) {
        const category = categoryForWind(observation.wind)
        const position = Cartesian3.fromDegrees(observation.lon, observation.lat, HISTORY_HEIGHT)
        const entry = this.historyPointColors[pointCount++]
        if (entry) {
          entry.sid = sid
          entry.category = category
          entry.point.position = position
          entry.point.id = id
        } else {
          const point = this.historyPoints.add({ position, color: Color.WHITE, pixelSize: NORMAL_POINT_SIZE, id })
          this.historyPointColors.push({ sid, category, point })
        }
      }
    }
    for (let index = lineCount; index < this.historyLineCount; index++) {
      const { line } = this.historyColors[index]
      line.show = false
      line.positions = []
      line.id = undefined
    }
    for (let index = pointCount; index < this.historyPointCount; index++) {
      const { point } = this.historyPointColors[index]
      point.show = false
      point.position = Cartesian3.ZERO
      point.id = undefined
    }
    this.historyLineCount = lineCount
    this.historyPointCount = pointCount
  }

  setDensity(storms: StormSummary[], visible: boolean): void {
    if (this.disposed) return
    if (!visible) {
      if (this.density) this.density.show = false
      this.viewer.scene.requestRender()
      return
    }
    if (storms === this.densityStorms && this.density) {
      this.density.show = true
      this.viewer.scene.requestRender()
      return
    }
    if (this.density) this.viewer.scene.primitives.remove(this.density)
    this.densityStorms = storms
    const cells = genesisCells(storms)
    this.density = undefined
    if (cells.length) {
      const geometryInstances = cells.map(({ west, south, size, count }) => {
        const fraction = Math.min(1, Math.log2(count + 1) / 4)
        const color = Color.lerp(Color.fromCssColorString('#166699'), Color.fromCssColorString('#f6bd60'), fraction, new Color())
        color.alpha = 0.28 + fraction * 0.50
        return new GeometryInstance({
          geometry: new RectangleGeometry({
            rectangle: Rectangle.fromDegrees(west, south, west + size, south + size),
            height: 500,
            vertexFormat: PerInstanceColorAppearance.FLAT_VERTEX_FORMAT,
          }),
          attributes: { color: ColorGeometryInstanceAttribute.fromColor(color) },
        })
      })
      this.density = this.viewer.scene.primitives.add(new Primitive({
        geometryInstances,
        appearance: new PerInstanceColorAppearance({ translucent: true, flat: true }),
        asynchronous: false,
        allowPicking: false,
      }))
    }
    this.viewer.scene.requestRender()
  }

  setSelected(track: StormTrack | null, time?: number, keyNodes = false): void {
    if (this.disposed || this.viewer.isDestroyed()) return
    if (this.disposed || (track === this.selectedTrack && time === this.selectedTime && keyNodes === this.keyNodes)) return
    const nodesChanged = track !== this.selectedTrack || keyNodes !== this.keyNodes
    this.selectedTrack = track
    this.selectedTime = time
    this.keyNodes = keyNodes
    this.selectedFuture.show = this.selectedReplay.show = this.markers.show = Boolean(track)
    if (nodesChanged) this.updateKeyNodes(keyNodes ? track : null)
    if (track) {
      const id: TrackPickId = { type: 'storm-atlas-track', sid: track.summary.sid }
      const endIndex = time === undefined ? track.points.length - 1 : stormPointIndex(track.points, time)
      const elapsed: TimedPoint[] = track.points.slice(0, endIndex + 1)
      const future: TimedPoint[] = track.points.slice(endIndex + 1)
      const position = time === undefined ? track.points.at(-1) : interpolateStorm(track, time)
      const newest = elapsed.at(-1)
      if (time !== undefined && position) {
        const atTime = { ...position, time }
        if (newest?.time !== time) elapsed.push(atTime)
        if (future.length) future.unshift(atTime)
      }
      paintTrack(this.selectedFuture, this.futureLines, future, UPCOMING_COLOR, id)
      paintTrack(this.selectedReplay, this.replayLines, elapsed, SELECTED_COLOR, id)
      this.center.id = this.halo.id = id
      this.center.show = this.halo.show = Boolean(position && (!keyNodes || time !== undefined))
      if (position && this.center.show) {
        const archiveMoment = time === undefined || newest?.time === time
        this.center.color = archiveMoment ? SELECTED_COLOR : Color.TRANSPARENT
        this.center.outlineColor = archiveMoment ? Color.fromCssColorString('#fff1c9') : Color.fromCssColorString('#a4e8ee')
        const cartesian = Cartesian3.fromDegrees(position.lon, position.lat, SELECTED_HEIGHT + 250)
        this.center.position = cartesian
        this.halo.position = cartesian
      }
    }
    this.publishDiagnostics()
    this.viewer.scene.requestRender()
  }

  private updateKeyNodes(track: StormTrack | null): void {
    for (const billboard of Object.values(this.nodes)) billboard.show = false
    if (!track) return
    const nodes = stormKeyNodes(track)
    for (const node of nodes) {
      const { lon, lat } = node.point
      const billboard = this.nodes[node.kind]
      const group = nodes.filter(({ point }) => point.lon === lon && point.lat === lat)
      billboard.pixelOffset = new Cartesian2((group.indexOf(node) - (group.length - 1) / 2) * 20, 0)
      billboard.position = Cartesian3.fromDegrees(lon, lat, NODE_HEIGHT)
      billboard.id = { type: 'storm-atlas-node', sid: track.summary.sid, node } satisfies NodePickId
      billboard.show = true
    }
  }

  destroy(): void {
    if (this.disposed) return
    this.disposed = true
    this.handler?.destroy()
    this.removeDiagnostics?.()
    this.removePointerTracker?.()
    if (this.viewer.isDestroyed()) return
    const primitives = this.viewer.scene.primitives
    primitives.remove(this.history)
    primitives.remove(this.historyPoints)
    primitives.remove(this.selectedFuture)
    primitives.remove(this.selectedReplay)
    primitives.remove(this.markers)
    primitives.remove(this.nodeLayer)
    if (this.density) primitives.remove(this.density)
  }
}
