import { projectAuthor } from '../stores/project'

const sources = [
  { name: 'NOAA IBTrACS v04r01', details: '1980–2025 年全球热带及副热带气旋最佳路径。依 SID 去重，风速与气压分别保留报告口径。', link: 'https://www.ncei.noaa.gov/products/international-best-track-archive' },
  { name: 'Copernicus C3S / ECMWF ERA5 单层', details: '2023 年杜苏芮区域逐小时再分析。全球 10 m 示例使用 7 月 27 日四个源时次。', link: 'https://cds.climate.copernicus.eu/datasets/reanalysis-era5-single-levels' },
  { name: 'Copernicus C3S / ECMWF ERA5 气压层', details: '850、500、200 hPa 水平风与位势，使用 2023 年 7 月 24–28 日每 3 小时的资料。', link: 'https://cds.climate.copernicus.eu/datasets/reanalysis-era5-pressure-levels' },
  { name: 'Natural Earth 自然地理底图', details: '三维地球采用物理地理纹理，Equal Earth 使用物理陆地图形。', link: 'https://www.naturalearthdata.com/about/terms-of-use/' },
]

export function AboutData() {
  return <main className="about-data" aria-labelledby="about-data-title">
    <article>
      <header>
        <p className="about-brand">风暴纪元 STORM ATLAS</p>
        <h1 id="about-data-title">关于与数据</h1>
        <p className="about-subtitle">全球热带气旋时空演化与多层风场交互地图</p>
        <p className="about-author"><strong>{projectAuthor.name}</strong><span>{projectAuthor.institution}</span></p>
        <p className="muted">中国科学院大学《现代地图学》· 互联网地图学</p>
      </header>
      <section aria-labelledby="about-science">
        <h2 id="about-science">研究问题</h2>
        <p>热带气旋在不同海盆何处生成、如何移动，强度和季节活动有何差异？以 2023 年杜苏芮为例，沿时间轴比较近地面和不同气压面的水平环流。</p>
      </section>
      <section aria-labelledby="about-sources">
        <h2 id="about-sources">数据来源</h2>
        <ul>{sources.map((source) => <li key={source.name}>
          <a href={source.link} target="_blank" rel="noreferrer">{source.name}</a><p>{source.details}</p>
        </li>)}</ul>
      </section>
      <section aria-labelledby="about-reading">
        <h2 id="about-reading">地图方法与解读</h2>
        <p>Cesium 以 WGS 84 参考椭球显示全球与个例。Equal Earth 按等面积格网、档案年数和格内 SID 标准化生成与轨迹密度。气压面的显示高度由位势换算，垂直夸张后用于比较三层结构。</p>
        <p>最佳路径的最大持续风速与 ERA5 的格点风速是两类指标。风粒子是由源格点驱动的可视化，图面缺测保留为空。作品展示资料中的空间和时间变化。</p>
      </section>
    </article>
  </main>
}
