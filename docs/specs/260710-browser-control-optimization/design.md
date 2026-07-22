# 技术设计文档

## 简介

本设计解决**坐标点击命中不准**：让"从截图上读出的坐标 → 网页真实点击坐标"的换算变成确定性；智能体显式声明截图坐标来源，系统用元数据完成换算，不再依赖模型手工判断缩放比例，也不让裸坐标语义受隐藏状态影响。

## 现状链路梳理（问题定位）

### 三个坐标空间、两次缩放

```
① viewport CSS px   ——真正点击空间（CDP Input.dispatchMouseEvent 使用）
      │  × devicePixelRatio
      ▼
② 截图 PNG（物理像素） ——扩展 Page.captureScreenshot 产出，宽 = viewport_width × dpr
      │  最长边压到 1280（host resize_image）
      ▼
③ 模型看到的图        ——Read 时二次缩放，模型据此读坐标
```

### 各段代码位置

- **② 产出 + 元数据**：`browser-extension/background.js` `executeScreenshot()`
  - `screenshot_width = round(viewport_width × dpr)`、`viewport_width`、`device_pixel_ratio`、`coordinate_space:"viewport_css_pixel"`。
- **③ 二次缩放**：`host/src/blade_agent/host/tool_host/_artifact_helpers.py` `resize_image()`，`_IMAGE_MAX_DIMENSION = 1280`；`file_ops.py` Read 时对图片调用，输出文本里附"（原始 A×B，缩放至 W×H）"。
- **换算**：`cli/internal/cmd/browser.go`
  - `browserClickCoordinatesFromFlags()`：`viewport_x = round(image_x × viewport_width / from_image_width)`（`screenshot_width` 约掉，DPR 无关）——**公式正确**。
  - `validateBrowserCoordinateClick()`：截图后若不带 `--from-image-width/height` 且不带 `--viewport-coordinates-confirmed`，报错逼模型二选一。
  - `saveBrowserScreenshotMetadata()` / `browserScreenshotMetadata`：只存 ② 与 ① 的尺寸。
- **点击派发**：`background.js` `executeClick()` → `Input.dispatchMouseEvent`（viewport CSS px，正确）；`--expect-text` 用 `elementFromPoint` 校验命中。

### 根因

1. **系统把 ②→③ 的缩放换算甩给模型手算**：模型要自己注意到图被缩放、读出"缩放至 W×H"、并选 `--from-image-width`。元数据不含 ③ 的显示尺寸，两层缩放之间只靠模型脑补。
2. **`--viewport-coordinates-confirmed` 是 footgun**：它只应给"本就是 viewport px 的坐标（read 的 rect/point）"。真机会话里模型对**缩放图坐标**用了它 → 直接把 ③ 坐标当 ① 坐标点，横向偏 `viewport_width / displayed_width`（≈10%+，DPR 越大偏得越多）。
3. （正交）**跨域 iframe**：验证码复选框在 Cloudflare iframe 内，`elementFromPoint` 只拿到外层 div，坐标点击天然进不去——与坐标换算无关，单列为需求 3。

### 真机证据（session `2026-0710-0654-e4nfxlic`）

- click(300,310) `--viewport-coordinates-confirmed` → 命中外层 div，被 `--expect-text` 拦下（保护有效）。
- click(295,285) `--viewport-coordinates-confirmed` → "已点击。命中元素：div … rect=0,56,1411x471"——点在巨大的外层容器上，未命中真实控件。

## 目标架构：单一缩放阶段 + 显式坐标来源

核心思路：**把两次缩放收敛成一次已知缩放；裸坐标固定为 viewport，截图坐标通过显式 flag 触发元数据换算。**

```
① viewport CSS px
      │  扩展一次性缩放：投影到 viewport 空间且最长边 ≤ 1280  →  displayed_width/height
      ▼
③ 模型看到的图（= displayed 尺寸；host 因 ≤1280 不再二次缩放）
      ▲
      │  CLI 换算：viewport = image × viewport_width / displayed_width
      └── click --x/--y --screenshot-coordinates（显式截图坐标）
```

### 改动点

#### 1. 扩展 `executeScreenshot()`（`background.js`）

- CDP 截图后，把图**在 viewport 空间**缩放到最长边 ≤ 1280（用 `OffscreenCanvas`/`createImageBitmap` 重采样），使 `displayed_width = min(viewport_width, 1280 按比例)`。
- 响应新增 `displayed_width`、`displayed_height`（模型将看到的尺寸）；保留 `viewport_width/height`、`device_pixel_ratio`。
- 收益：图更小（DPR=2 时体积大幅下降）；`displayed_width` 确定、可被 CLI 直接用于换算。

> 备选：不在扩展缩放，而是让 host 把 `resize_image` 的最终尺寸回传，并落进截图元数据。缺点是元数据由 CLI 从扩展响应写、`resize_image` 在 host Read 时才发生，跨进程回填时序复杂。**优先在扩展侧一次缩放到 ≤1280**，让 host 不再二次缩放，链路最简。

#### 2. host `resize_image`（`_artifact_helpers.py`）

- 因扩展已把图压到 ≤1280，此处对截图**不再二次缩放**（`w,h ≤ 1280` 直接返回原图）。保持对其他大图的既有行为不变。
- 无需改动 `_IMAGE_MAX_DIMENSION`；只要扩展产图 ≤ 阈值即天然跳过。

#### 3. CLI（`browser.go`）

- `browserScreenshotMetadata` 增 `DisplayedWidth/DisplayedHeight`；`saveBrowserScreenshotMetadata` 从扩展响应写入。
- `browserClickCoordinatesFromFlags`：裸 `click --x/--y` 始终按 viewport CSS px 原样传递；只有显式使用 `--screenshot-coordinates` 时，才用 `displayed_width/height` 换算：
  `viewport_x = round(image_x × viewport_width / displayed_width)`（`displayed_height` 同理）。
- `--from-image-width/height` 保留为**手动兜底**：当模型看到的是别的缩放图（非最近一次截图）时覆盖 displayed 尺寸。
- `validateBrowserCoordinateClick`：仍要求 `--expect-text` 或显式风险豁免；坐标空间由 `--screenshot-coordinates` 明确，不读取隐藏状态猜测来源。
- 若 `displayed_width == viewport_width`（无缩放，如小 viewport），截图坐标换算为恒等。

#### 4. 提示 / 文案（`skill_header.md` / 截图 hint / 命令帮助）

- 截图 hint 从"如后续 Read 缩放请自行换算"改为"**截图坐标直接用图上坐标，并加 `--screenshot-coordinates` 由 CLI 换算**"。
- CLI 帮助明确裸坐标是 viewport，`--screenshot-coordinates` 才读取最近截图元数据。
- 强调优先 `read → click --ref`，坐标点击为兜底。

## 换算正确性推导

设 viewport 宽 `VW`、DPR `d`、截图物理宽 `PW = VW·d`、显示宽 `DW = min(PW, 1280)`（扩展在 viewport 空间缩放后再考虑 DPR：实际实现为"投影到 viewport 后最长边 ≤1280"，故 `DW ≤ min(VW, 1280)`）。模型在显示图上读到 `image_x ∈ [0, DW]`：

```
viewport_x = image_x × VW / DW
```

- DPR 不出现在最终式 → 需求 1.3 满足。
- `DW = VW`（无缩放）时 `viewport_x = image_x` → 截图坐标换算为恒等。
- 与旧公式 `image_x × VW / from_image_width` 一致，只是 `from_image_width` 由元数据 `DW` 自动提供，不再要模型手填。

## 测试策略

### 单元 / 静态

- **CLI**（`browser_test.go`）：`browserClickCoordinatesFromFlags` 覆盖——裸坐标不受截图状态影响、显式截图坐标按 displayed 元数据换算、`--from-image-width` 覆盖、缺元数据报错、`displayed == viewport` 恒等、DPR≠1 结果与 DPR=1 一致。
- **host**（pytest）：`resize_image` 对 ≤1280 图不缩放；>1280 仍缩放。
- **扩展**（`*.test.mjs`）：`executeScreenshot` 响应含 `displayed_width/height` 且 ≤1280；契约断言坐标空间字段。

### 手工验证

- 在 DPR=1 与 DPR=2 两台环境，对一个已知位置的小按钮：截图 → 读图上坐标 → `click --x/--y --screenshot-coordinates` → 命中该按钮（`--expect-text` 通过）。
- 宽 viewport（>1280）与窄 viewport（≤1280）各验一次，确认换算都命中。
- 回归：`read → click --ref` 路径不受影响。

## 安全与兼容

- 纯坐标换算与截图尺寸调整，不改鉴权、绑定、会话链路。
- `--from-image-width/height` 作为截图显示尺寸的手动覆盖入口；本功能尚未发布，不保留易误用的 `--viewport-coordinates-confirmed`。
- 项目未发布，无需向后兼容包袱；若旧 metadata 无 `displayed_*`，CLI 回退到 `screenshot_width`（= 物理尺寸）行为并提示重截，避免误换算。

## 风险与对策

| 风险 | 对策 |
| --- | --- |
| 扩展缩放引入重采样误差（±1px） | 用 LANCZOS/高质量重采样；点击取整；小目标仍建议 `--ref` |
| 跨域 iframe 内控件坐标点击无效（需求 3） | 命中外层容器时给可识别反馈；完整支持后续单列 |
| 元数据与实际显示尺寸不一致（host 又缩了一次） | 扩展保证产图 ≤1280，host 对 ≤1280 不再缩，两端约束对齐 + 契约测试 |
| pinch-zoom / 浏览器缩放导致 viewport 与截图不匹配 | 记录 `visual_viewport_scale`；非 1 时提示重置缩放或按比例修正（后续项） |

## 第二批：复杂富文本编辑器的通用输入模型（需求 4）

### 问题定位

`executeType`（`background.js` 约 4392+）与 `executeFill`（约 3701+）共用一套 `findTextTarget`：

```js
// 若 ref 自身不是输入框，则在其内部取"第一个"可编辑节点
root.querySelectorAll('textarea, input, [contenteditable="true"], .ProseMirror')
    .find(可编辑)            // ← 病根：白名单 + 取第一个
// 命中后：contenteditable 走 selectNodeContents + CDP insertText；input/textarea 走 nativeValueSetter
```

飞书翻车是两个缺陷叠加：

1. **白名单不认自研编辑器**：飞书文档正文非标准 `input/textarea/[contenteditable="true"]/.ProseMirror`，选择器匹配不到正文。
2. **匹配不到取"第一个"**：标题是规范可编辑元素、DOM 靠前，被选中；`selectNodeContents(标题)` → 内容全灌进标题。

标准控件（react-antd / vue-element-plus）正常，只因其输入框恰是标准 `input/textarea`，白名单正好覆盖——即现状**只在标准控件上成立**。

### 为什么不能继续走白名单

编辑器种类多（飞书 / 语雀 / Notion / 钉钉文档 / ProseMirror / Slate / Quill / Lexical / CKEditor…）且各自 DOM 结构不同、会改版。往白名单加 class 永远加不完。**唯一的最大公约数：所有编辑器最终都监听聚焦元素上的真实 `beforeinput / keydown`。** 我们现在却在绕过它（猜节点 + 设值），既脆弱又与编辑器内部模型冲突。

### 目标架构：光标驱动输入（focus/caret-driven），而非 ref-set-value

```
click(目标位置)                 read 快照
  │  真实点击落光标（已有命中校验）   │  可编辑性用行为信号识别
  ▼                              ▼  标注当前聚焦/光标区
document.activeElement / 光标   →  type：对聚焦元素派发真实键盘事件
  │  聚焦位置守卫（bbox 是否落在期望目标）
  ▼
Input.insertText + Input.dispatchKeyEvent   ——编辑器自行消费 beforeinput
```

三条主线：

1. **输入目标 = 当前光标/聚焦处，不是解析出的 ref**。`type` 不再 `findTextTarget` + 设值；改为确认 `document.activeElement` 可编辑后，直接对聚焦元素发 CDP `Input.insertText` + `Input.dispatchKeyEvent`。CDP 输入能力已存在（`executeFill` 约 3823 行已在用），只是当前被包在错误的目标解析之后。
2. **靠点击落光标定位**。标准序列 `click(正文) → type`：真实点击把光标打进正文（点击本身已稳、且有命中校验），绕开"哪个节点是正文"的判定。`selectNodeContents(target)` 作为主路径退役（它假设目标节点已选对，正是灌进标题的直接原因）。
3. **聚焦位置守卫**（对标 click 的命中校验）。输入前校验聚焦/光标元素的 bbox 是否落在期望目标区；若焦点跳到非期望元素（想输正文却在标题）→ 中止并给可识别反馈（`code: focus_target_mismatch` 之类），而非静默写错。

### 观察侧配合（否则 agent 瞄不到正文）

若 `accessibility-tree.js` 未把自研编辑器正文识别为可编辑区，快照里只有标题一个 textbox，智能体只能往标题填。故：

- 可编辑性判定改用**行为信号**：`isContentEditable`（顺祖先计算）、`role="textbox"`、`aria-multiline`、`contenteditable` 祖先——覆盖多数自研编辑器正文。
- 快照标注**当前拥有光标/焦点的可编辑区**，让智能体明确输入落点。

### 改动点

- **`background.js` `executeType` / `executeFill`**：主路径切到"聚焦元素 + CDP 真实键盘事件"；`findTextTarget` 的"白名单取第一个"降级为兜底（仅当无光标且 ref 明确是单一标准输入框时）；加入聚焦位置守卫。
- **`accessibility-tree.js`**：可编辑性行为信号识别 + 焦点/光标区标注。
- **`browser-control-fixtures/apps`**：新增"飞书式"复现页（自研 `contenteditable` 正文 + 标题在前，正文非标准选择器可命中），纳入 `runner/cases.json` 回归。

### 与第一批的关系

正交：第一批只改坐标换算/截图尺寸，第二批只改文本输入模型；共用扩展 `background.js` 但函数不重叠。可同一分支分提交，或独立提交，互不阻塞。

### 测试策略（第二批）

- **扩展契约测试**：在飞书式 fixture 上 `click(正文) → type` → 正文含输入、标题不变；聚焦守卫在"焦点错位"构造下返回 `focus_target_mismatch`。
- **回归**：react-antd / vue-element-plus 标准输入框 + `click --ref → type/fill` 不变。
- **手工**：真机飞书文档，正文输入不再进标题；语雀 / Notion 抽验各一次验证泛化性。

## 第三批：底层控制能力系统性加固（需求 5-9）

### 设计原则：把 33 条缺陷收敛到少数通用机制，而非逐控件适配

系统审计（观察 / 动作 / 连接三层）共发现 33 条机制性缺陷。设计的核心不是逐条修补，而是识别**贯穿性根因**并用通用机制一次性消化一片。总体收敛为「**两个引擎 + 模型选择 + click 内确定性兜底**」：

```
                    read/click/type … （固定 CLI 动词，语义计算层模型接口不变）
                         │
          模型据快照标注(needs_visual 等)选择引擎  ← 注意：非系统自动 router，是模型行为
            ├──────────────────────────┐
            ▼                          ▼
   语义引擎（需求 6）              视觉引擎（需求 1 + 9）
   规范级 ARIA 计算(JS)            截图 + 坐标 + 命中校验
   role/name/state、穿透 shadow    canvas / 纯视觉控件
            │                          ▲
            └── click 内确定性兜底 ─────┘  ref 解析到元素但点击失败/遮挡
                （需求 9.10：自动用 rect 回退坐标，不依赖模型）
            └──────────── 两引擎共享的通用基建 ────────────┘
         统一等待/就绪/超时(需求5) · 生命周期健壮性(需求8) · 代际/时效元数据(需求7)
```

> **诚实修正**（据评审）：早期图把引擎选择画成"系统自动 router"。实际没有 router 组件——决定走 ref 还是坐标的是**模型**，`needs_visual` 等只是提示。唯一的系统级确定性兜底是 `click` 内部"ref 点击失败 → 自动 rect 回退坐标"（需求 9.10）。文档不得把模型行为表述为系统保证。

### 缺陷 → 通用机制映射（体现"不 case-by-case"）

| 根因 | 通用机制（需求） | 一次性消化的缺陷 |
|---|---|---|
| A 全靠固定 sleep | 需求 5 统一 `waitFor` 原语 + CDP 生命周期就绪 + 超时回收 | 动作 H1/H5/M4、生命周期 D1/D5、观察 #11 |
| B/G 手搓语义 + 观察边界窄 | 需求 6 规范级 ARIA 库替换手搓 + open-shadow 遍历 + 视口外标注 + canvas 占位 + iframe 嵌入 | 观察 #1/#2/#3/#4/#5/#7/#8/#10 |
| C 无代际/时效元数据 | 需求 7 page-generation + captured_at + tab/url 归属校验 | 观察 #6、生命周期 D4/D7 |
| D 连接状态一致性 | 需求 8 storage.session 持久化 + getTargets 校验 + per-tab 队列 | 生命周期 D2/D3/D6/D9 |
| E 能力缺失 + 诊断差 | 需求 9 hover/组合键/原生弹窗/容器滚动/下载/多tab + 视觉兜底路由 + 错误码 | 动作 H2/H3/H4/M1/M2/M3/M5/L1/L2、生命周期 D8/D10 |

### 需求 6 的关键取舍：为什么走 JS 规范库，而非 CDP AX 树

三条路对比（详见对话结论）：

| | 手搓 walker（现状） | CDP AX 树 | **JS + 规范库（选定）** |
|---|---|---|---|
| 语义准确度 | 低 | 高 | 高（规范级） |
| 要 debugger 黄条 | 否 | **是** | 否 |
| AX→可点元素映射 | 直接(ref_id) | 别扭(backendDOMNodeId) | 直接(保留 ref_id) |
| open shadow | 无 | 有 | 有 |
| closed shadow | 无 | 有 | 无（极窄，局部 CDP 兜底） |
| 维护成本 | 高(不断加特例) | 中 | 低(库维护规范) |

- **不是让模型写 JS**：模型接口零变更，仍调 `read`/`click`；改的只是 `accessibility-tree.js` 里 `getRole`/`getLabel`/editable 判定的实现，换成 `dom-accessibility-api`（accname）+ `aria-query`（role）。
- **本地 bundle**（扩展已有 vite），不引 CDN，符合离线约束。
- **性能**：仍是页面内同步 JS，无新增跨进程往返；比 CDP AX 更快。规范级 accname 每节点稍重，但限定在候选可交互/地标节点上，且被链路现有 sleep/CDP 往返淹没，用户无感。
- **改动面**：集中在 `accessibility-tree.js` 语义层 + `walk()` 加 open-shadow 遍历 + 一个 bundle 步骤；ref_id 分配、输出格式、`background.js` 动作层、CLI、server 均不动。「换发动机不换车壳」。
- **CDP AX 降级为兜底**：仅 closed shadow 等纯 JS 够不到的极窄场景局部调用，不整体迁移。

### 需求 5 的关键设计：单一等待原语

所有"等就绪"收敛为一个 `waitFor(condition, {timeout, poll})`：
- 动作前：轮询 actionability（可见 + 未遮挡 + rect 稳定），达成才派发；派发**紧邻前**再复核命中点（治 H5 竞态）。
- 导航后：`Page.lifecycleEvent`（load/networkIdle）或 `readyState` + mutation 静默；SPA 用 `webNavigation.onHistoryStateUpdated`。
- CDP 调用：统一 `Promise.race([op, timeout])`，超时 detach + 恢复控制层 + `command_timeout` 码。
- 替换目标：`background.js` 中所有硬编码 `sleep(50/150/200/250/300/500)`。

### 第三批执行策略（据评审补强，降低落地风险）

第三批是 33 条缺陷的巨型工程，任务集中改动同一个 4762 行的 `background.js`。若不先处理工程结构，独立 PR 会陷入 merge 冲突。执行上追加四条硬约束：

1. **前置：`background.js` 模块化**。第三批任何功能开工前，先把 `background.js`（4762 行）按职责拆分（CDP 封装 / 动作执行 / 连接与绑定 / 观察桥接 / 消息路由），使 waitFor 全局铺开、gen token 渗入 ref、per-tab 队列等改动落在各自模块，避免交叉冲突。此为第三批的 task 0。
2. **顺序：可靠性下限优先**。执行顺序为 `模块化 → 需求 5 + 需求 8（并列）→ 需求 6 → 需求 7 → 需求 9`。需求 8（MV3 SW 回收、debugger 抢占、黄条拉锯）决定长会话可靠性下限——两个引擎再准，连接层静默卡死照样全盘皆输，故与需求 5 一起提前，不排在末尾。
3. **性能是预算不是断言**。需求 5 会删掉现有 sleep，"被 sleep 淹没"的挡箭牌随之消失。语义引擎必须有独立性能预算（大页面快照 P95 < 150ms）+ 专门的大页面基准 fixture，纳入 CI，防止规范级 accname 计算换来肉眼可感的读取延迟。
4. **验收逐条映射自动化断言**。33 条缺陷每条尽量对应一个可自动执行的断言（fixture + 契约测试），而非"手工/真机"兜底，避免静默回归。真机验证仅作补充。

### 跨域 iframe：从"后延"到"可做"的技术依据

原需求 3 把跨域 iframe 列为不承诺解决的天花板，经复核是**自我设限**：

- **点击侧本就能进**：CDP `Input.dispatchMouseEvent` 按 viewport 坐标派发，浏览器 hit-test 会把落在跨域 iframe 区域的点击路由进该 frame——视觉引擎（截图读坐标 + 需求 1 换算）已能点到 Turnstile 复选框这类目标。
- **卡点只在观察侧**：content script 受同源策略限制读不到跨域 frame 的 DOM/结构，拿不到 ref。但 **CDP 在浏览器层按 frame target 组织**，`Page.getFrameTree` + per-frame `Accessibility`/`DOM` 能读跨域 frame 内部。
- **结论**：跨域 iframe 与 closed shadow 同属"JS 够不到、CDP 够得到"，归入需求 6.9 的 CDP 兜底一并处理，不再无限后延。Turnstile 等需人类视觉判断的验证码本身仍不承诺（那是识别问题，非控制问题）。

### 不可约长尾（记录，不承诺根治）

既无语义、视觉上也难精确操作的控件（canvas 内拖拽排序、复杂手势、WebGL），语义引擎看不到、视觉引擎点得到但做不了连续手势。这是全行业浏览器智能体（含 Codex、Claude in Chrome）的共同天花板，靠视觉引擎持续增强渐进逼近，不在本 spec 承诺范围。

## 后续演进（记录，不在第一批）

- 需求 3：跨域 iframe 内控件的按-frame 坐标派发 / `--iframe` 读后 frame 坐标点击。
- 坐标点击落点可视化回执（返回命中元素轮廓截图）辅助智能体自检。
- `read` 输出的 rect/point 与截图坐标统一到同一 viewport 空间的一致性校验。
