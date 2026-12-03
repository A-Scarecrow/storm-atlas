import { useEffect, useRef } from 'react'
import {
  Viewer, BoundingSphere, Cartesian2, Cartesian3, Color, HeadingPitchRange, ImageryLayer, JulianDate, Matrix4,
  Math as CesiumMath, PolylineCollection, Rectangle, SceneMode, SingleTileImageryProvider,
  EllipsoidTerrainProvider,
} from 'cesium'
import { asset } from '../utils/assets'

export type MapTheme = 'dark' | 'natural'
export type MapView = 'global' | 'region' | 'reset' | 'tilt' | 'overview' | 'coast' | 'jinjiang' | 'terrain'

export interface GlobeOptions {
  theme: MapTheme
  grid: boolean
  spin: boolean
  lighting: boolean
  flat: boolean
  coastalDetail: boolean
  time: number
}

const DEFAULT_MINIMUM_ZOOM_METERS = 5_000
const COASTAL_MINIMUM_ZOOM_METERS = 1_200

const home = { lon: 145, lat: 17, altitude: 13_800_000 }

export function flyMap(viewer: Viewer | null, view: MapView, duration = 1.25) {
  if (!viewer || viewer.isDestroyed()) return
  const { camera, scene } = viewer
  if (scene.mode === SceneMode.MORPHING) scene.completeMorph()
  if (scene.mode === SceneMode.SCENE2D || view === 'region' || view === 'coast' || view === 'jinjiang') {
    camera.flyTo({
      destination: view === 'region' ? Rectangle.fromDegrees(108, 11, 139, 37)
        : view === 'coast' ? Rectangle.fromDegrees(117, 23, 121, 28)
          : view === 'jinjiang' || view === 'terrain' ? Rectangle.fromDegrees(118.3, 24.40, 119.05, 25.14)
            : Rectangle.fromDegrees(-180, -80, 180, 80),
      duration,
    })
    return
  }
  if (view === 'terrain') {
    camera.flyToBoundingSphere(new BoundingSphere(Cartesian3.fromDegrees(118.49, 24.68), 16_000), {
      offset: new HeadingPitchRange(CesiumMath.toRadians(345), CesiumMath.toRadians(-45), 68_000), duration,
    })
    return
  }
  if (view === 'tilt') {
    camera.flyTo({
      destination: Cartesian3.fromDegrees(123, 12, 2_200_000),
      orientation: { heading: CesiumMath.toRadians(4), pitch: CesiumMath.toRadians(-49), roll: 0 },
      duration,
    })
    return
  }
  camera.flyTo({
    destination: Cartesian3.fromDegrees(home.lon, home.lat, view === 'overview'
      ? home.altitude * Math.max(1, viewer.canvas.clientWidth / Math.max(1, viewer.canvas.clientHeight) / 1.42)
      : home.altitude),
    orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 }, duration,
  })
}

export function followMap(viewer: Viewer | null, center: { lon: number; lat: number }) {
  if (!viewer || viewer.isDestroyed()) return
  const { camera, scene } = viewer
  if (scene.mode === SceneMode.MORPHING) return
  camera.cancelFlight()
  const height = Math.max(450_000, Math.min(3_000_000, camera.positionCartographic.height))
  const target = Cartesian3.fromDegrees(center.lon, center.lat)
  if (scene.mode === SceneMode.SCENE2D) {
    camera.setView({ destination: Cartesian3.fromDegrees(center.lon, center.lat, height) })
    return
  }
  camera.lookAt(target, new HeadingPitchRange(camera.heading, Math.min(camera.pitch, -0.26), height))
  camera.lookAtTransform(Matrix4.IDENTITY)
}

function addGraticule(viewer: Viewer) {
  const collection = viewer.scene.primitives.add(new PolylineCollection()) as PolylineCollection
  const shade = Color.fromCssColorString('#92b8cd').withAlpha(0.22)
  const line = (points: number[]) => {
    collection.add({
      positions: Cartesian3.fromDegreesArrayHeights(points),
      width: 1,
      id: 'graticule',
    }).material!.uniforms.color = shade
  }
  for (let latitude = -60; latitude <= 60; latitude += 30) {
    const points: number[] = []
    for (let longitude = -180; longitude <= 180; longitude += 3) points.push(longitude, latitude, 4500)
    line(points)
  }
  for (let longitude = -180; longitude < 180; longitude += 30) {
    const points: number[] = []
    for (let latitude = -89; latitude <= 89; latitude += 2) points.push(longitude, latitude, 4500)
    line(points)
  }
  return collection
}

export function Globe({ options, onViewer, onError }: {
  options: GlobeOptions
  onViewer: (viewer: Viewer | null) => void
  onError: (message: string) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<Viewer | null>(null)
  const gridRef = useRef<PolylineCollection | null>(null)
  const layerRef = useRef<ImageryLayer | null>(null)
  const spinRef = useRef(options.spin)
  spinRef.current = options.spin

  useEffect(() => {
    const container = host.current!
    let viewer: Viewer
    try {
      viewer = new Viewer(container, {
        baseLayer: false,
        terrainProvider: new EllipsoidTerrainProvider(),
        baseLayerPicker: false, animation: false, timeline: false, fullscreenButton: false,
        navigationHelpButton: false, sceneModePicker: false, geocoder: false, homeButton: false,
        infoBox: false, selectionIndicator: false, skyBox: false,
        contextOptions: { webgl: { alpha: true, antialias: true, preserveDrawingBuffer: false } },
      })
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error))
      return
    }
    viewerRef.current = viewer
    viewer.resolutionScale = Math.min(1, 1.3 / Math.max(1, devicePixelRatio))
    viewer.scene.backgroundColor = Color.TRANSPARENT
    viewer.scene.globe.baseColor = Color.fromCssColorString('#102639')
    viewer.scene.globe.depthTestAgainstTerrain = true
    viewer.scene.globe.showGroundAtmosphere = true
    viewer.scene.fog.enabled = false
    if (viewer.scene.sun) viewer.scene.sun.show = false
    if (viewer.scene.moon) viewer.scene.moon.show = false
    viewer.scene.screenSpaceCameraController.minimumZoomDistance = DEFAULT_MINIMUM_ZOOM_METERS
    viewer.scene.screenSpaceCameraController.maximumZoomDistance = 32_000_000
    flyMap(viewer, 'reset', 0)
    gridRef.current = addGraticule(viewer)
    gridRef.current.show = false
    let lastInteraction = 0
    let previousFrame = performance.now()
    const mark = () => { lastInteraction = performance.now() }
    const rotate = () => {
      const now = performance.now()
      const elapsed = Math.min(now - previousFrame, 35)
      previousFrame = now
      if (
        spinRef.current && now - lastInteraction > 2100 && viewer.scene.mode === SceneMode.SCENE3D &&
        viewer.camera.positionCartographic.height > 4_000_000
      ) viewer.camera.rotateRight(elapsed * 0.000005)
    }
    container.addEventListener('pointerdown', mark)
    container.addEventListener('wheel', mark, { passive: true })
    const stopRotate = viewer.scene.preRender.addEventListener(rotate)
    const diagnostics = new URLSearchParams(location.search).has('diagnostics')
    const stopDiagnostics = diagnostics ? viewer.scene.postRender.addEventListener(() => {
      window.dispatchEvent(new Event('storm-atlas-render'))
    }) : undefined
    const reportError = (_scene: unknown, error: unknown) => onError(String(error))
    const stopErrors = viewer.scene.renderError.addEventListener(reportError)
    onViewer(viewer)
    return () => {
      onViewer(null)
      stopRotate()
      stopDiagnostics?.()
      stopErrors()
      container.removeEventListener('pointerdown', mark)
      container.removeEventListener('wheel', mark)
      gridRef.current = null
      layerRef.current = null
      viewerRef.current = null
      viewer.destroy()
    }
  }, [onViewer, onError])

  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer) return
    let cancelled = false
    let stopChecking: (() => void) | undefined
    const container = host.current!
    delete container.dataset.basemapReady
    SingleTileImageryProvider.fromUrl(asset(`textures/earth-${options.theme}.webp`))
      .then((provider) => {
        if (cancelled || viewer.isDestroyed()) return
        const layer = viewer.imageryLayers.addImageryProvider(provider, 0)
        const old = layerRef.current
        layerRef.current = layer
        if (old) viewer.imageryLayers.remove(old)
        let loadedFrames = 0
        stopChecking = viewer.scene.postRender.addEventListener(() => {
          loadedFrames = viewer.scene.globe.tilesLoaded ? loadedFrames + 1 : 0
          if (loadedFrames < 2) return
          container.dataset.basemapReady = options.theme
          stopChecking?.()
        })
      }).catch((error: unknown) => { if (!cancelled) onError(String(error)) })
    return () => { cancelled = true; stopChecking?.() }
  }, [options.theme, onError])

  useEffect(() => {
    const controller = viewerRef.current?.scene.screenSpaceCameraController
    if (controller) {
      controller.minimumZoomDistance = options.coastalDetail ? COASTAL_MINIMUM_ZOOM_METERS : DEFAULT_MINIMUM_ZOOM_METERS
    }
  }, [options.coastalDetail])

  useEffect(() => {
    if (gridRef.current) gridRef.current.show = options.grid
  }, [options.grid])

  useEffect(() => {
    const viewer = viewerRef.current
    if (!viewer) return
    viewer.scene.globe.enableLighting = options.lighting
    viewer.clock.currentTime = JulianDate.fromDate(new Date(options.time))
  }, [options.lighting, options.time])

  useEffect(() => {
    const scene = viewerRef.current?.scene
    if (!scene) return
    if (options.flat && scene.mode !== SceneMode.SCENE2D) scene.morphTo2D(0.8)
    if (!options.flat && scene.mode !== SceneMode.SCENE3D) scene.morphTo3D(0.8)
  }, [options.flat])

  return <div className="globe-host" data-testid="cesium-globe" ref={host} />
}

export function mapCoordinate(viewer: Viewer) {
  const canvas = viewer.canvas
  const point = viewer.camera.pickEllipsoid(new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2))
  if (!point) return null
  const value = viewer.scene.globe.ellipsoid.cartesianToCartographic(point)!
  return { lon: CesiumMath.toDegrees(value.longitude), lat: CesiumMath.toDegrees(value.latitude) }
}


export function focusStorm(viewer: Viewer | null, center: { lon: number; lat: number }, duration = 1.15) {
  if (!viewer || viewer.isDestroyed()) return
  if (viewer.scene.mode === SceneMode.MORPHING) viewer.scene.completeMorph()
  const { lon, lat } = center
  viewer.camera.flyTo({ destination: Rectangle.fromDegrees(
    Math.max(-180, lon - 13), Math.max(-89, lat - 10), Math.min(180, lon + 13), Math.min(89, lat + 10),
  ), duration })
}
