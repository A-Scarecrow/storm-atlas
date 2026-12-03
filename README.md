# 风暴纪元 · STORM ATLAS

**全球热带气旋时空演化与多层风场交互地图**

周吉哲 · 中国科学院地理科学与资源研究所 · 学号 202628006010006

中国科学院大学《现代地图学》 · 互联网地图学模块 · 2026 年

## 作品简介

周吉哲制作的《风暴纪元》追踪全球热带气旋的生成、移动和强度变化。作品以 NOAA 的 IBTrACS 最佳路径档案分析 1980—2025 年各海盆的活动与季节差异，使用 Cesium 三维地球浏览个例，以 Equal Earth 等积图比较生成和轨迹密度。杜苏芮专题利用 2023 年 ERA5 再分析资料，对照近地面风、海平面气压及三个气压面的水平环流。读者可按年和海盆筛选，辨认交汇轨迹，播放时间轴，或沿叙事章节比较全球与个例。来源、单位和缺测标记为读者复核地图与统计提供依据。

## Windows 本地运行

1. 双击 `启动风暴纪元.cmd`。脚本使用 Python 3.8 或更新版本启动本地 HTTP 服务。网页位于 `dist/`，运行数据位于 `data/`。
2. 默认访问地址为 `http://127.0.0.1:8000/`，浏览器会自动打开。若 8000 被其他服务占用，以脚本显示的回环地址为准。重复启动同一目录时复用已有服务。
3. 在启动窗口按 Ctrl+C 可停止本次服务。若已安装 Node.js 和 npm，可在仓库根目录执行 `npx --yes http-server . -a 127.0.0.1 -p 8000`，再打开 `http://127.0.0.1:8000/dist/`。首次使用需能访问 npm 仓库。网页需通过 HTTP 加载 JSON、风场和 Cesium Workers。

## 源码重建

安装 Node.js 22.17 或更新版本及 npm，在本目录执行：

```powershell
cd source
npm install
npm run build
```

输出写入同级 `../dist`。请保留仓库根目录的 `data/`。重建使用其中已有的运行数据与底图纹理，文件均可通过数据清单的 SHA-256 核查。历史轨迹按年、ERA5 按时次加载。源文件存放在 `source/src`，数据清单和处理脚本随仓库保留。 [数据清单](source/data/data_manifest.json)

## 数据来源、变量与许可

项目原创代码采用 MIT 许可证。第三方依赖、底图和数据适用各自的许可及署名条款。 [原创代码许可证](LICENSE) · [第三方依赖许可](source/third-party-licenses/)

| 数据及版本 | 使用范围与变量 | 许可或署名 |
| --- | --- | --- |
| NOAA NCEI IBTrACS v04r01 | 1980–2025 年。SID、UTC 位置，经纬度为度，USA 1 分钟最大持续风速为 kt、中心气压为 hPa。生成及轨迹密度按格网面积、时间窗与格内 SID 去重。 | NOAA 数据目录列为 CC0 1.0。引用 IBTrACS 版本和 DOI。 [数据源](https://doi.org/10.25921/82ty-9e16) · [许可目录](https://catalog.data.gov/dataset/international-best-track-archive-for-climate-stewardship-ibtracs-project-version-4-01) |
| ECMWF/Copernicus ERA5 单层及 ARCO-ERA5 | 杜苏芮区域为 2023-07-20 至 07-30 的 0.25° 逐小时资料。显示 10 m 风 U/V（m/s）、海平面气压（显示为 hPa）、逐小时降水（mm）及总云量。全球样例为 2023-07-27 的四个 0.5° 10 m 风时次。 | ERA5 气象数据为 CC BY 4.0，注明 C3S/ECMWF 与 ARCO 的分发。 [ERA5 单层](https://doi.org/10.24381/cds.adbb2d47) · [ARCO-ERA5](https://github.com/google-research/arco-era5) |
| ECMWF/Copernicus ERA5 气压层 | 杜苏芮区域 2023-07-24 至 07-28，850、500、200 hPa 三层，U/V 为 m/s，位势高度为 m。显示垂直夸张及缺测掩膜。 | CC BY 4.0，注明 C3S/ECMWF。 [气压层资料](https://doi.org/10.24381/cds.bd0915c6) |
| Natural Earth | Natural Earth II 晕渲与水体 1:50m（3.2.0），另以 1:110m 物理陆地数据绘制 Equal Earth 底图。 | 公共领域。 [Natural Earth 许可](https://www.naturalearthdata.com/about/terms-of-use/) |
| Copernicus DEM GLO-30 与 ESA WorldCover | 晋江沿海。DEM 采用 2021 年公开分发的 DSM 数据，展示椭球高（m）。WorldCover 为 2021 v200 地表覆盖类别。 | DEM 按 Copernicus 数据使用条款及 DLR/Airbus 署名，WorldCover 为 CC BY 4.0，保留 ESA 与 Sentinel 归属。 [DEM](https://registry.opendata.aws/copernicus-dem/) · [WorldCover](https://doi.org/10.5281/zenodo.7254221) |
| NASA GPM IMERG Early Run V06E 与 NASA COOLR | 2023-07-28 02:00 UTC 降水率（mm/h，NOAA AOML 镜像），及 2023-07-28 福建沿海人工解译滑坡位置（经纬度）。 | 按 NOAA 镜像使用与再分发条件及 NASA 归属；COOLR 保留编目和记录源归属。 [IMERG 镜像](https://erddap.aoml.noaa.gov/hdb/erddap/info/precipitation_2023/index.html) · [COOLR](https://gpm.nasa.gov/applications/landslides/coolr) |

## 技术栈与提交

CesiumJS 负责 WGS 84 三维地球和轨迹，React 与 TypeScript 组织交互，ECharts 绘制统计图表，D3-geo 实现 Equal Earth，Python/Xarray 处理数据，Vite 构建页面。附 [Vibe Mapping 实践日志](Vibe_Mapping实践日志.md) 和 [课程提交说明](GitHub提交说明.md)。

- [GitHub 源码仓库](https://github.com/A-Scarecrow/storm-atlas)
- [在线访问地址](https://a-scarecrow.github.io/storm-atlas/dist/)
- [课程提交 Issue #335](https://github.com/Jianghao/ucasmap/issues/335)

本仓库包含可运行网页、原创源码、公开数据说明、三张作品截图和课程提交材料。 [正式作业](https://raw.githubusercontent.com/Jianghao/ucasmap/gh-pages/docs/assignment-2026.md) · [十项自查](https://raw.githubusercontent.com/Jianghao/ucasmap/gh-pages/docs/checklist-10.md)
