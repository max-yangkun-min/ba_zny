---
name: spec-builder
description: 把产品需求生成为可演示、可独立打开的原型（瘦 HTML + 公共 assets + spec.json）。
---

# 产品原型产出规范

产出到 `product-spec/` 目录，**原型 HTML、公共资源与元数据分离**：

```
product-spec/
  spec.json                 # 元数据（不含 html）
  assets/
    app.css                 # 多屏共用样式
    app.js                  # 多屏共用交互（可选）
    *.svg                   # 复杂图形/插画/品牌图标（可选）
  screens/
    <screenId>.html         # 每屏一个完整页面，可直接打开
```

## 生成顺序（硬规则）
1. 先规划 `screenId`、文件名与关键 `anchorId`，但不要先写空壳 `spec.json`。
2. 先写或更新 `product-spec/assets/app.css`、可选的 `app.js` 与本地图形资源，再写第一个核心屏 HTML：页面、假数据、`data-anchor`、`data-goto` 与可见交互都要真实落地。
3. 根据已经写出的 HTML 编写或更新 `product-spec/spec.json`；后续每完成一个新屏 HTML，就同步把它加入 `spec.json`。`screens[].file`、`anchors`、`modules[].screens`、`moduleTour`、`userStories.steps` 只能引用真实存在的 HTML 文件、`screenId` 与 `data-anchor`。
4. 最后运行校验脚本；如果报错，回到对应 HTML 或 `spec.json` 修正后再跑。

增量修改也按这个顺序：先改受影响的公共资源和 HTML，再同步更新 `spec.json`，每一轮都保持 `spec.json` 只引用已落地内容，最后校验。

## 渐进式预览
为了让右侧原型尽快出现，不要等所有屏幕都写完才第一次写 `spec.json`：
1. 先写公共资源和第一个核心屏 HTML。
2. 立刻写一个合法的最小 `spec.json`，只引用已经存在的第一个屏、锚点和基础导览。这样前端轮询能先显示首屏。
3. 后续每完成一个新屏 HTML，就更新一次 `spec.json` 把该屏加入 `screens`、`modules`、`moduleTour` 或 `userStories`。每次更新仍然必须只引用已经写出的 HTML 和锚点。
4. 全部完成后再补齐完整导览、故事、数据模型、算法与自检。

## screens/<id>.html —— 独立页面
- 完整文档：`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>…</title><link rel="stylesheet" href="../assets/app.css"></head><body> …页面… <script src="../assets/app.js"></script></body></html>`。没有公共脚本时可省略 `app.js`。
- 自带样式、具体假数据（**不要**留模板占位符）、横版桌面观感、精致完整。
- **控制体积**：每个 HTML 通常 120-500 行，复杂屏最多约 800 行；绝不要生成几千行、上万行的页面。信息密度靠布局、分组、状态与关键样例表达，不靠复制大量 DOM。
- **重复内容要收敛**：表格、列表、卡片墙、时间线等重复结构，保留 5-12 条有代表性的具体假数据即可；需要更多行时用内联 JS 数组 + render 函数生成，数组数据必须具体可读，不写模板占位符。
- **公共样式和交互要复用**：多屏共用 CSS 放 `assets/app.css`，多屏共用 JS 放 `assets/app.js`。每屏只保留该屏独有的少量样式或脚本，避免重复输出同一套布局、按钮、导航、弹层逻辑。
- **图形资源要轻量**：小型 UI 图标可用简洁内联 SVG；复杂 SVG、插画、品牌图形放 `assets/*.svg` 后用 `<img src="../assets/xxx.svg" alt="...">` 引用。不要把长 SVG 重复内联到 HTML。
- 演示要指向的元素加 `data-anchor="锚点id"`（与 spec.json 里的 anchors 对应）。
- **交互要真正可用、且多用弹层**：切 tab、开关弹窗/抽屉/浮层、加购物车 +1、展开折叠、表单校验提示、确认框等，点了必须有反应，别做成一动不动的静态图。两种做法都行：① 元素 + 内联 `<script>`（onclick / addEventListener）真正改 DOM/类名；② 纯 CSS `:target` 弹层（`<a href="#dlg">打开</a>` 配 `#dlg:target{...}`）。鼓励每屏都安排一两处弹窗/浮层这类可见反馈。
- **跨页要互相关联，用 `data-goto` 导航**：每屏放统一的导航（顶栏/侧栏）+ 页内的"查看详情""进入 X"等入口，串起主要屏幕。导航元素写成 `<a href="<目标屏文件名，通常同目录如 detail.html>" data-goto="<目标屏 screenId>">名称</a>`——宿主读 `data-goto` 切屏（screenId 必须是 spec.json 里真实存在的屏），当前页在导航里高亮；相对 `href` 仅为"单独双击该 html"时也能跳，App 内不依赖它。
- **区分两种 `#` 用法**：`#` 只用于**同页** `:target` 弹层/锚点；**跨页跳转绝不要用 `href="#..."` 或相对路径**（srcdoc 里它们会解析到外层地址），跨页一律 `data-goto`。
- **禁止 emoji**：需要图标用简洁 SVG（约 16-20px、`fill/stroke: currentColor`），可取自 Lucide/Heroicons/Tabler/Material 等常见图标库；高频小图标可内联，复杂图形放 `assets/*.svg` 引用。不要 📊🛒📕 这类字符，**不引外部 CDN/字体图标**。
- **禁止 `alert()` / `confirm()` / `prompt()` 及一切浏览器原生模态框**：演示会自动"点"原型里的元素，一旦弹出原生对话框会**阻塞整个演示、直接卡死**。所有"提示/确认/删除确认/提交成功"等反馈一律用**页内 DOM**实现——`:target` 弹层、自写的确认弹窗/toast、内联提示条等，点了在页面里给可见反馈，绝不弹系统框。
- **地图用 Leaflet，别手绘 SVG 草图**：需要地图的屏，引 Leaflet（CDN，锁版本）画真实底图（OSM 瓦片），再用矢量图层叠自己的标注/路线/热点/围栏（见下方「地图片段」）。这是**唯一联网例外**（地图无法内联）——除 Leaflet 库 + 瓦片外，其余一切仍不引外部 CDN/字体/图标；离线打开时地图空白属正常。不要用一堆 `<path>` 画个假地图糊弄。
- 单独在浏览器打开该文件 = 一个完整可看的原型页面。

## spec.json —— 元数据（引用 html 文件）
只能在对应 HTML 文件已经写出后再写或修改 `spec.json`，让元数据从实际页面反推，不要先写一份理想结构再补页面。

```
ProductSpec {
  meta: { name, oneLiner, targetUser }
  concerns: [{ id, statement, source:"user"|"assumed", priority, coveredByScreens:[screenId], anchors:[anchorId] }]
  modules:  [{ id, name, purpose, screens:[screenId] }]
  screens:  [{ id, name, moduleId, file:"screens/<id>.html", anchors:[anchorId] }]   // 只引用文件，不内嵌 html
  dataModel:{ entities:[{id,name,fields:[]}], relations:[{from,to,type:"1-1"|"1-n"|"n-n"|"ref",label}] }
  algorithms:[{ id, name, purpose, pseudocode, dependsOn:[entityId], basedOn?, approach?, complexity?, inputs?, outputs?, notes?:[] }]
  assumptions:[{ id, screenId, anchorId, statement }]
  moduleTour:[{ screenId, anchorId, callout, assumptionId? }]
  userStories:[{ id, name, concernId, steps:[{ screenId, anchorId, action:{type:"click"|"input"|"select"|"navigate"|"none", value?, typeSpeedMs?}, subtitle }] }]
  style:{ accent, radius, density:"compact"|"cozy", fontScale }
}
```

### 故事步骤的动作（action）
- `type:"click"|"navigate"|"select"` —— 演示时鼠标移到该步 `anchorId`、**真的点一下**该元素（触发它自身的弹窗/切 tab/加购等）。
- `type:"input"` —— **输入文字事件**：鼠标落到 `anchorId`（应是个 `<input>/<textarea>` 或 contenteditable），把 `value` 里的文字**逐字打字**敲进去（打字机效果 + 末尾闪烁光标），并派发 `input` 事件触发该输入框自身的 `oninput`。想让搜索、填表这类"用户在输入"的动作活起来就用它。
  - 该步 `anchorId` 必须指向一个真实的输入元素；`value` 写要敲进去的完整文字；`typeSpeedMs` 可选，调每字间隔（默认按步长自适应，长文本自动加速）。
  - 例：`{ screenId:"s-list", anchorId:"search-box", action:{ type:"input", value:"三体" }, subtitle:"输入书名搜索" }`。
- `type:"none"` —— 只停留讲解，不模拟操作。
- 任意动作都可带 `mutate:[…]` 声明式改 `mockState`，制造"操作后数据变了"的效果。

## 一个屏幕文件的最小示例（screens/s-list.html）
示例已内含四条硬要求：引用公共 CSS、`data-anchor`、**`data-goto` 跨页导航**、**`:target` 同页弹层**。
```html
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>书目</title>
<link rel="stylesheet" href="../assets/app.css"></head>
<body>
  <header class="nav">
    <span class="brand"><img src="../assets/book.svg" alt="">旧书集市</span>
    <a href="list.html" data-goto="s-list" aria-current="page">书目</a>
    <a href="orders.html" data-goto="s-orders">我的订单</a>
    <input class="search" data-anchor="search-box" placeholder="搜索书名/作者">
  </header>
  <div class="grid">
    <!-- 跨页：点整卡进详情，走 data-goto（不是 href="#"） -->
    <a class="card" data-anchor="book-item" href="detail.html" data-goto="s-detail"><div class="thumb"><img src="../assets/book.svg" alt=""></div><div class="body"><div>三体（全集）</div><div class="price">¥45</div></div></a>
    <!-- 同页：加购弹层，# 只在本页触发 :target -->
    <a class="card" href="#buy"><div class="thumb"><img src="../assets/book.svg" alt=""></div><div class="body"><div>人类简史</div><div class="price">¥28</div></div></a>
  </div>
  <div class="modal" id="buy"><div class="box"><a class="close" href="#">关闭</a><h3>加入购物车</h3><p>《人类简史》¥28 已加入。</p></div></div>
</body></html>
```

## 地图片段（离线优先）
需要地图时默认做**离线可用的业务地图示意**：用本地 HTML/CSS/SVG/DOM 表达区域、路线、围栏、热区和标注，必须在断网环境也完整可看可点。不要引用 CDN、公网瓦片或外部字体图标；不要写 `https://unpkg.com/...`、`tile.openstreetmap.org` 这类外部 URL。只有用户明确提供了本地地图库资源时，才可用 `../assets/...` 相对路径引用，并同时保留下面这种 DOM fallback。
```html
<section class="ops-map" data-anchor="map">
  <svg viewBox="0 0 720 360" role="img" aria-label="配送区域与路线图">
    <rect width="720" height="360" rx="18" fill="#eef2f7"/>
    <path d="M80 96h560M80 178h560M80 260h560M160 54v260M326 54v260M520 54v260" stroke="#d4dbe7" stroke-width="3"/>
    <path d="M118 248C214 154 286 210 374 132s142-32 226-72" fill="none" stroke="#2563eb" stroke-width="8" stroke-linecap="round"/>
    <path d="M430 96l140 24 22 104-118 44-92-68z" fill="rgba(220,38,38,.12)" stroke="#dc2626" stroke-width="3"/>
    <g class="pin" transform="translate(118 248)"><circle r="12"/><text y="-18">仓库 A</text></g>
    <g class="pin" transform="translate(374 132)"><circle r="12"/><text y="-18">中转站</text></g>
    <g class="pin" transform="translate(600 60)"><circle r="12"/><text y="-18">客户区</text></g>
  </svg>
  <div class="map-tooltip">点击路线可查看预计时效：42 分钟</div>
</section>
```

## 算法要专业（重要）
每个 algorithm 要写出学术、专业的说明——**简洁、有学术感，不要口语化、不要冗长**：
- `basedOn`：**若对应某个知名算法/方法就点名**（如 Dijkstra 最短路、A*、2-opt 局部搜索、匈牙利指派、3σ 异常检测、EWMA 指数加权移动平均、卡尔曼滤波、TF-IDF、PageRank、DBSCAN…）；确无对应则省略。
- `approach`：用规范术语点出**原理与关键步骤**（一两句，学术书面语，不解释常识、不啰嗦）。
- `complexity`：时间/空间复杂度（如 `O(n log n) 时间 / O(n) 空间`）。
- `inputs` / `outputs`：输入与输出（含关键符号）。
- `pseudocode`：具体、可读、体现核心逻辑；变量命名规范。
- `notes`（可选）：调参、边界、退化情形等要点，逐条、精炼。

## 硬规则
- **内容从多（默认），代码从简**：4-6 个模块、5-6 屏、moduleTour 8-12 步、2-3 条各 5-8 步的用户故事；每屏信息密度足够，但 HTML 体积必须克制。用户说"精简一点"才减少屏幕与故事数量。
- 关切点是主线：每个 concern 必须有屏承载、有可交互锚点、被至少一条 story/tour 突出。
- 自洽：spec.json 引用的 screenId/anchorId/entityId/concernId 必须存在；每个 screen.file 必须真的写出对应 html 文件，且里面有对应的 data-anchor；html 里每个 `data-goto` 的目标也必须是真实存在的 screenId。
- 纯假数据、无服务端。

## 产出后自检（必跑）
先写完全部 `screens/*.html`，再写完 `spec.json`，并且在**收尾之前**跑一遍随技能附带的校验脚本，把"自洽"这条硬规则真正验一遍——它逐条检查上面所有 id 引用是否悬空、有无重复 id / 孤儿屏，以及每个 screen.file 是否真写出、html 里 data-anchor 是否齐、data-goto 是否指向真实屏：

```
python3 .agents/skills/spec-builder/validate_spec.py
```

（脚本默认在当前目录找 `product-spec/`；也可 `python3 <脚本> 路径/到/product-spec` 指定。纯 Python 标准库、零依赖。）

- 输出里的 **ERROR 必须清零**才算交付——按提示回去补锚点 / 改 id / 补 html 文件，再跑一遍，直到通过。
- **WARN** 是软提醒（如某 concern 没被任何 story 突出、疑似 emoji），尽量顺手处理，非阻断。
- 增量改进（用户导入上一版来改）同样在改完后跑一遍，确保没改出新的悬空引用。
