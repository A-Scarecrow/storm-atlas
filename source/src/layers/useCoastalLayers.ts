import { useCallback, useEffect, useRef, useState } from 'react'
import type { Viewer } from 'cesium'
import { TerrainLayer } from '../terrain/TerrainLayer'
import { CoastalImagery, imergTime, type CoastalImageCatalog, type CoastalImageStatus } from './CoastalImagery'

type TerrainStatus = Awaited<ReturnType<TerrainLayer['show']>> | 'loading'

export function useCoastalLayers(viewer: Viewer | null, inCase: boolean, isFlat: boolean, time: number) {
  const terrain = useRef<TerrainLayer | null>(null)
  const imagery = useRef<CoastalImagery | null>(null)
  const [showTerrain, setShowTerrain] = useState(false)
  const [showWorldCover, setShowWorldCover] = useState(false)
  const [showImerg, setShowImerg] = useState(false)
  const [terrainStatus, setTerrainStatus] = useState<TerrainStatus>('off')
  const [worldcoverStatus, setWorldcoverStatus] = useState<CoastalImageStatus>('off')
  const [imergStatus, setImergStatus] = useState<CoastalImageStatus>('off')
  const [catalog, setCatalog] = useState<CoastalImageCatalog>()

  useEffect(() => {
    if (!viewer) return
    const terrainLayer = new TerrainLayer(viewer)
    const imageLayers = new CoastalImagery(viewer)
    terrain.current = terrainLayer
    imagery.current = imageLayers
    return () => {
      terrainLayer.destroy()
      imageLayers.destroy()
      terrain.current = null
      imagery.current = null
    }
  }, [viewer])

  const terrainWanted = inCase && showTerrain && !isFlat
  useEffect(() => {
    const layer = terrain.current
    if (!layer) return
    let active = true
    setTerrainStatus(terrainWanted ? 'loading' : 'off')
    void layer.show(terrainWanted).then((status) => {
      if (active) setTerrainStatus(status)
    }, () => { if (active) setTerrainStatus('error') })
    return () => { active = false }
  }, [viewer, terrainWanted])

  const worldcoverWanted = inCase && showWorldCover
  useEffect(() => {
    const layer = imagery.current
    if (!layer) return
    let active = true
    setWorldcoverStatus(worldcoverWanted ? 'loading' : 'off')
    void layer.show('worldcover', worldcoverWanted).then((result) => {
      if (!active) return
      if (result.catalog) setCatalog(result.catalog)
      setWorldcoverStatus(result.state)
    })
    return () => { active = false }
  }, [viewer, worldcoverWanted])

  const imergInTime = time === imergTime
  const imergWanted = inCase && showImerg && imergInTime
  useEffect(() => {
    const layer = imagery.current
    if (!layer) return
    let active = true
    setImergStatus(imergWanted ? 'loading' : 'off')
    void layer.show('imerg', imergWanted).then((result) => {
      if (!active) return
      if (result.catalog) setCatalog(result.catalog)
      setImergStatus(result.state)
    })
    return () => { active = false }
  }, [viewer, imergWanted])

  const sampleTerrainHeight = useCallback((longitude: number, latitude: number) =>
    terrain.current?.sampleHeight(longitude, latitude) ?? null, [])
  return {
    showTerrain, setShowTerrain, terrainStatus, terrainDetails: terrain.current?.details, sampleTerrainHeight,
    showWorldCover, setShowWorldCover, worldcoverStatus,
    showImerg, setShowImerg, imergStatus, imergInTime, catalog,
  }
}

export type CoastalLayers = ReturnType<typeof useCoastalLayers>
