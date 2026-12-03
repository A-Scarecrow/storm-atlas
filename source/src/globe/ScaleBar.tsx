import { useEffect, useState } from 'react'
import { Cartesian2, EllipsoidGeodesic, type Viewer } from 'cesium'

export function ScaleBar({ viewer, active }: { viewer: Viewer | null; active: boolean }) {
  const [scale, setScale] = useState<{ meters: number; pixels: number }>()
  useEffect(() => {
    if (!viewer || !active) return
    const camera = viewer.camera
    const ellipsoid = viewer.scene.globe.ellipsoid
    const update = () => {
      if (viewer.isDestroyed()) return
      const { clientWidth: width, clientHeight: height } = viewer.canvas
      const half = Math.min(55, Math.floor(width / 5))
      const a = camera.pickEllipsoid(new Cartesian2(width / 2 - half, height / 2), ellipsoid)
      const b = camera.pickEllipsoid(new Cartesian2(width / 2 + half, height / 2), ellipsoid)
      if (!a || !b || half <= 0) { setScale(undefined); return }
      const start = ellipsoid.cartesianToCartographic(a)
      const end = ellipsoid.cartesianToCartographic(b)
      if (!start || !end) { setScale(undefined); return }
      let distance = 0
      try { distance = new EllipsoidGeodesic(start, end, ellipsoid).surfaceDistance } catch { setScale(undefined); return }
      if (!Number.isFinite(distance) || distance <= 0) { setScale(undefined); return }
      const order = 10 ** Math.floor(Math.log10(distance))
      const value = [5, 2, 1].find((item) => item * order <= distance)!
      const meters = value * order
      setScale({ meters, pixels: Math.round(2 * half * meters / distance) })
    }
    update()
    const stop = camera.moveEnd.addEventListener(update)
    const resize = new ResizeObserver(update)
    resize.observe(viewer.canvas)
    return () => { stop(); resize.disconnect() }
  }, [viewer, active])
  if (!active || !scale) return null
  const label = scale.meters >= 1000 ? `${scale.meters / 1000} km` : `${scale.meters} m`
  return <span className="scale-bar" aria-label={`视图中心参考比例尺 ${label}`} data-testid="map-scale">
    {label}<i style={{ width: scale.pixels }} />
  </span>
}
