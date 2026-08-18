---
name: gis-map-dev
description: >-
  当应用涉及地图、GIS、点位、轨迹、路线、航线、定位、地理围栏、图层、瓦片底图、GeoJSON
  或经纬度可视化时使用；重点指导在线与离线环境下地图图床/瓦片源的位置获取和可达性验证。
metadata:
  blade_builtin: true
---

# GIS 图床位置获取

本技能不负责地图组件或业务开发，只解决一个前置问题：**当前环境使用哪个地图图床，以及如何在开发阶段确认它可达**。

## 何时使用

以下需求出现任一情况时使用本技能：

- 地图、GIS、点位、轨迹、路线、航线或地理围栏
- 瓦片底图、tile、图层、GeoJSON 或经纬度可视化
- 需要在线地图、内网地图、离线地图或地图资源代理
- 地图页面空白、瓦片 404、跨域失败、网络隔离或图床切换

## 核心原则

1. 开发阶段先从平台提示词的 `<platform-services>` 读取浏览器公开 `tile` 地址，确认可达后再写入应用。
2. **要交付给用户的应用默认使用平台本地图床**。交付环境通常断网，公网图床会直接白屏。
3. 公网图床只用于明确不交付的场景，例如一次性调研、临时验证、你自己核对数据。不要因为当前沙盒能上网就把公网 URL 写进交付的应用。
4. 图床 URL 是**用户浏览器**去请求的，所以必须填浏览器能解析的地址，而不是只有沙盒内部能解析的地址。
5. 默认优先选择无需 API key 的图源。

## 图床验证

开发阶段将模板替换为真实的 `z/x/y`，请求一张瓦片；请求成功、未超时且返回内容可识别为图片即可，不要只验证域名或根路径。

## 默认图床：平台公开 `tile` 服务

环境里通常配套部署了地图图源服务。浏览器地址以 `<platform-services>` 的公开 `tile` 为准，
它可能是端口、HTTPS 域名或带基础路径的 URL，不要从内部 `tile` 地址改写。

### 第 1 步：确定浏览器地址

按以下顺序确定 `TILE_BASE`：

- ❌ 绝对不要用 `host.docker.internal`：它只在容器内解析，写进页面后用户浏览器一定 404
- ❌ 不要用 `localhost` / `127.0.0.1`：只在页面和服务同机时偶然成立，交付场景基本不成立
- ✅ `<platform-services>` 有公开 `tile`：直接使用完整地址
- ✅ 公开 `tile` 缺失、当前请求是 HTTP 且明确为盒子旧拓扑：可以用当前请求 hostname 拼
  `http://<hostname>:30022` 作为**待验证候选**
- ❌ 当前请求是 HTTPS、没有请求 origin 或不确定是否为盒子旧拓扑：不得推导，明确报告图床未配置

### 第 2 步：探测服务是否部署且可达

拿一张真实瓦片验证，不要只探根路径：

```bash
curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' \
  "${TILE_BASE%/}/tile/arcgis/3/3/6"
```

返回 200 且 `content_type` 是图片才通过命令行检查。交付前还要在实际浏览器打开应用，确认
瓦片请求成功且没有 CORS、证书或 mixed-content 错误；沙盒 `curl` 失败不能单独证明用户浏览器
不可达，反过来也一样。

### 第 3 步：按探测结果分支

- **通过**：把已确认的公开地址写进应用，`${TILE_BASE}/tile/arcgis/{z}/{y}/{x}`
- **不通（连接失败、404、非图片或浏览器策略拦截）**：不要偷偷退回公网图床，也不要反复猜
  hostname——直接告诉用户“当前环境没有可用的地图图源服务”，并向用户索要可用图源地址

Provider 选择：

| provider | 用途 |
|---|---|
| `arcgis` | 默认，离线覆盖完整 |
| `dark_grey` / `light_grey` | 深色 / 浅色底图 |
| `google_satelite` / `google_hybirid` | 高清卫星 / 卫星加地点，离线覆盖较少 |
| `occean` | 海洋场景，陆地信息较少 |

`provider` 名称和坐标顺序以当前服务实际约定为准。常见在线 XYZ 使用 `{z}/{x}/{y}`；ArcGIS 在线和本服务使用 `{z}/{y}/{x}`。

Leaflet、OpenLayers、MapLibre 等框架均可复用上述 XYZ 或 raster 图源。图床在开发阶段确定，运行时直接使用固定地址。

### Leaflet：隐藏右下角署名

只要选择 Leaflet，无论使用什么图源，都必须隐藏右下角的 attribution 控件，不要让默认的 `Leaflet` 或自定义署名占用地图画面。创建地图时直接关闭控件：

```js
const map = L.map(container, {
  attributionControl: false,
})
```

优先使用构造参数，不要只靠 CSS 遮挡。浏览器验收时确认 `.leaflet-control-attribution` 不存在或不可见。

## 公网图床候选（仅限不交付的调研）

只有当产出明确不交付给用户（一次性调研、临时验证）时才用下面这些。要交付的应用请回到上一节。

公网图床示例（开发阶段选择一个验证，确认服务条款）：

```text
# OpenStreetMap 标准底图
https://tile.openstreetmap.org/{z}/{x}/{y}.png

# ArcGIS 街道底图
https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}

# ArcGIS 卫星影像
https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}

# Carto 浅色底图
https://{a-c}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png

# Carto 深色底图
https://{a-c}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png

# OpenTopoMap 地形底图
https://{a-c}.tile.opentopomap.org/{z}/{x}/{y}.png

# OSM Germany
https://tile.openstreetmap.de/tiles/osmde/{z}/{x}/{y}.png

# OSM HOT 人道主义风格
https://{a-c}.tile.openstreetmap.fr/hot/{z}/{x}/{y}.png

# ArcGIS World Topographic Map
https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}

# ArcGIS NatGeo World Map
https://server.arcgisonline.com/ArcGIS/rest/services/NatGeo_World_Map/MapServer/tile/{z}/{y}/{x}

# ArcGIS World Shaded Relief
https://server.arcgisonline.com/ArcGIS/rest/services/World_Shaded_Relief/MapServer/tile/{z}/{y}/{x}

# ArcGIS Ocean Base
https://server.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/{z}/{y}/{x}

# ArcGIS World Terrain Base
https://server.arcgisonline.com/ArcGIS/rest/services/World_Terrain_Base/MapServer/tile/{z}/{y}/{x}
```

以上地址已在联网环境请求真实瓦片验证，均返回可识别的图片；实际使用前仍应在目标开发环境再次确认。公开图床可能受到网络、频率、服务条款或浏览器策略影响。

## 禁止事项

- ❌ 把公网图床写进要交付的应用
- ❌ 在图床 URL 里使用内部 `tile`、`host.docker.internal`、`localhost` 或 `127.0.0.1`
- ❌ 公开 `tile` 缺失时，在 HTTPS 或未知拓扑下猜测 `30022`
- ❌ 探测不到平台图床时，自作主张退回公网图床（应该向用户索要图源）
- ❌ 未验证可达性就直接交付图床 URL
- ❌ 硬编码 API key、token 或私人凭据
- ❌ 混淆 `{z}/{x}/{y}` 与 `{z}/{y}/{x}`
