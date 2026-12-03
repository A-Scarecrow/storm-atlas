import { Image as ImageIcon, MapPinned } from 'lucide-react'
import type { CoastalLayers } from '../layers/useCoastalLayers'
import type { CoastalImageStatus } from '../layers/CoastalImagery'
import { Toggle } from './Controls'

function availability(status: CoastalImageStatus) {
  if (status === 'loading') return '正在读取本地数据'
  if (status === 'error') return '数据读取失败'
  if (status === 'unavailable') return '本地数据不可用'
  return ''
}

export function CoastalControls({ layers, flat, onTerrain, onWorldCover, onImerg, jumpImerg, locate, incline }: {
  layers: CoastalLayers
  flat: boolean
  onTerrain: (enabled: boolean) => void
  onWorldCover: (enabled: boolean) => void
  onImerg: (enabled: boolean) => void
  jumpImerg: () => void
  locate: () => void
  incline: () => void
}) {
  const { terrainDetails, catalog } = layers
  return <>
    <div className="section-title"><MapPinned size={15} />沿海专题</div>
    <Toggle label="福建沿海三维地形" checked={layers.showTerrain} onChange={onTerrain} />
    {layers.showTerrain && <div className="coast-control-note" data-testid="terrain-status" data-state={flat ? 'disabled' : layers.terrainStatus}>
      {flat ? '切换至三维可显示地形。' : layers.terrainStatus === 'ready' && terrainDetails ? <>
        <p>Copernicus GLO-30 · 晋江及附近，显示网格 3″</p>
        <p>原始 EGM2008 高程，转换为 WGS84 椭球高；覆盖外使用参考椭球。近地风的椭球示意线在高地可能被遮挡。</p>
        <button className="text-button" onClick={incline}>倾斜查看地形</button>
      </> : availability(layers.terrainStatus)}
    </div>}
    <Toggle label="WorldCover 2021 地表覆盖" checked={layers.showWorldCover} onChange={onWorldCover} />
    {layers.showWorldCover && <div className="coast-control-note" data-testid="worldcover-status" data-state={layers.worldcoverStatus}>
      {layers.worldcoverStatus === 'ready' && catalog ? <>
        <p>ESA WorldCover 2021 v200 · 原始 10 m，显示约 {catalog.worldcover.displayNominalMeters} m</p>
        <details className="worldcover-classes">
          <summary>土地覆盖图例</summary>
          <ul>{catalog.worldcover.classes.map(({ code, label, color }) =>
            <li key={code}><i style={{ background: color }} />{label}</li>)}</ul>
        </details>
        <button className="text-button" onClick={locate}>定位土地覆盖区域</button>
      </> : availability(layers.worldcoverStatus)}
    </div>}
    <Toggle label="IMERG 降水率" checked={layers.showImerg} onChange={onImerg} />
    {layers.showImerg && <div className="coast-control-note" data-testid="imerg-status" data-state={layers.imergInTime ? layers.imergStatus : 'timed-unavailable'}>
      <p><ImageIcon size={13} />Early Run V06E · NOAA AOML · 0.1°</p>
      {layers.imergInTime && layers.imergStatus === 'ready' && catalog ? <>
        <p>2023-07-28 02:00 UTC · {catalog.imerg.finiteCells} 个有效格点，{catalog.imerg.missingCells} 个掩膜</p>
        <p>透明格按镜像标记缺测，无法在这些格区分无雨与缺测。</p>
      </> : <>
        <p>{layers.imergInTime ? availability(layers.imergStatus) : '当前时次无数据，仅覆盖 2023-07-28 02:00 UTC。'}</p>
        {!layers.imergInTime && <button className="text-button" onClick={jumpImerg}>跳转到 IMERG 时次</button>}
      </>}
    </div>}
  </>
}
