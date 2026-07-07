# 浏览器控制可靠性改进方案

## 背景

最近两次飞书云文档会话暴露出浏览器助手在复杂网页上的两类稳定性问题：

1. 打开“新建”这类浮层菜单后，`blade browser read --filter all` 没有稳定返回菜单项，助手只能改用截图和坐标点击。
2. 截图会为了节省上下文被缩放，但 `blade browser click --x --y` 接收的是浏览器原始 viewport CSS pixel。助手按缩放后的截图估坐标并直接点击，导致命中左侧导航而不是目标菜单项。

本方案目标不是为飞书单独写规则，而是把浏览器控制能力收敛成通用闭环：

**语义 ref 优先 + 可见浮层扫描 + 截图坐标严格换算 + 操作后验证。**

## 总体原则

### 1. 语义 ref 优先

所有页面操作优先使用 `read` 输出的稳定 `ref`，而不是坐标。

浏览器助手应优先选择：

- 有业务文字的按钮、链接、菜单项、选项。
- 有 `role`、`aria-label`、`title`、placeholder、附近标题或上下文的控件。
- `read` 摘要中明确给出的表格、筛选、选择、浮层、候选项、拖拽项、上传项等结构。

坐标只作为最后兜底，并且必须能解释目标位置来自哪张截图、哪个尺寸、如何换算。

### 2. 可见浮层扫描

`read` 不应只遍历普通文档结构。现代前端框架常把菜单、下拉框、候选项、日期面板、弹窗通过 portal 挂到 `body` 下，导致它们脱离触发按钮子树。

浏览器插件需要增加统一的浮层扫描层，先覆盖通用组件模式，再按需补充摘要类型。

现有 `popup_summary`、`visible_option_summary`、`autocomplete_summary`、`cascader_summary` 等能力不应继续各自扩散。`overlay_summary` 应作为面向助手的一等摘要层，逐步统一这些可见浮层能力；旧字段可以短期保留用于兼容和辅助提示，但助手决策优先读取 `overlay_summary`。

### 3. 截图坐标严格换算

截图可以继续缩放，以控制多模态上下文成本；但任何从截图推导出的点击坐标，必须换算回浏览器原始 viewport CSS pixel。

如果 `Read` 返回：

```text
已读取图片: shot.png (原始 1411x881, 缩放至 1280x799)
```

助手在缩放图上看到的点 `(x, y)` 应换算为：

```text
click_x = round(x * 1411 / 1280)
click_y = round(y * 881 / 799)
```

更通用的规则是分两步换算：

```text
raw_x = scaled_x * screenshot_width / read_image_width
raw_y = scaled_y * screenshot_height / read_image_height
click_x = round(raw_x * viewport_width / screenshot_width)
click_y = round(raw_y * viewport_height / screenshot_height)
```

当截图原始像素与 viewport CSS pixel 一致时，第二步比例为 1；当高分屏、浏览器缩放或截图实现导致两者不一致时，必须按 `viewport_width / screenshot_width` 和 `viewport_height / screenshot_height` 换算，不能把图片像素直接当作点击坐标。

如果无法确定原始尺寸、缩放尺寸或当前 viewport 是否变化，不允许继续坐标点击，应重新 `read` 或重新截图。

### 4. 操作后验证

任何 `click`、`fill`、`type`、`choose`、`select`、`key`、坐标点击之后，都必须重新感知页面：

- 首选 `blade browser read --filter all`。
- 如果目标是视觉布局、图片内容或 `read` 无法解释的状态，再截图并用 `Read` 查看。
- 如果点击后跳到错误页面、命中导航、出现 `Element covered`，应停止继续复用旧 ref 或旧坐标，重新读取页面和当前浮层。

`overlay_summary` 中的 ref 只对当前页面和当前浮层状态有效。点击、输入、滚动、页面跳转、浮层关闭或候选列表刷新后，都必须重新 `read`，不能继续复用旧浮层 ref。

## 当前缺口

### 缺口 1：浮层没有一等摘要

现状：

- `read` 已有普通 accessibility tree、`upload_summary`、`sortable_summary` 等特化摘要。
- 飞书“新建”菜单之前被误收进 `upload_summary type="upload_trigger"`；收紧上传识别后，菜单项又从 `read` 中消失。

影响：

- 助手看不到“文档”菜单项的稳定 ref。
- 助手被迫用截图坐标，增加误点风险。

### 缺口 2：上传触发识别过宽

现状：

- 只要 class 名包含 `upload`，或祖先节点看起来像上传组件，就容易被标成上传入口。

影响：

- 普通菜单项可能被误标为 `upload_summary`。
- click 保护逻辑会把普通菜单项当作“可能打开系统文件框”的上传按钮并拦截。

### 缺口 3：浏览器截图缺少专属坐标元数据

现状：

- 通用 `Read` 工具会提示原始图片尺寸和缩放后尺寸，但它不知道图片是否来自浏览器截图。
- `blade browser screenshot` 当前只输出图片路径，没有同步输出 viewport、DPR、截图尺寸和点击坐标空间。
- 浏览器控制 skill 虽然说明 click 坐标是 viewport CSS pixel，但没有把截图路径、截图尺寸和点击坐标空间绑定成一条明确规则。

影响：

- 助手容易把缩放图坐标直接传给 `blade browser click --x --y`。
- 在飞书会话中，缩放图估算 `x=280` 直接点击后命中了左侧导航；正确换算后约为 `x=309`。

### 缺口 4：坐标点击缺少命中前后的强校验

现状：

- `click --x --y` 执行后只返回“已点击”，需要助手主动验证。
- 工具没有在坐标点击前输出命中元素，也没有在明显命中导航/控制层时提示风险。

影响：

- 助手会连续猜测坐标，直到页面跳错或状态更复杂。

### 缺口 5：受控点击打开的新页面没有自动接管

现状：

- server 侧当前核心绑定仍是 `session_id -> tab_id`，同一会话同一时刻只向一个 active tab 下发浏览器命令。
- extension 侧已经有 `groupAssistantContexts` / `tabToAssistantGroup`，支持一个助手 session 对应一个 Blade tab group。
- agent 显式执行 `blade browser open <url>` 时，`handleExecute()` 会在 `action === "open"` 成功后调用 `attachOpenedTabToSessionGroup()`，把新 tab 加入当前 group，并启用同组 side panel。
- 但如果 agent 是通过 `click --ref` / `click --x --y` 点击网页按钮，页面自己使用 `target="_blank"`、`window.open()`、OAuth 跳转或文档站新窗口打开新 tab，目前没有监听并继承这个新 tab。

影响：

- 用户视觉上已经进入新页面，但 server 仍把后续命令发给旧 tab。
- 新 tab 没有当前助手 group/session 的绑定，侧边栏可能不显示同一会话，助手也不能继续在新页面 `read`、`click`、`fill`。
- 这类问题常出现在云文档、OAuth 授权、支付/审批确认、后台系统“查看详情/新建文档”等真实业务页面。

边界：

- 用户自己手动打开的无关新 tab 不应自动接管。
- 只有“受控 tab 中 agent 动作直接触发的新页面”才应自动继承当前助手会话。
- `chrome://`、扩展页面、下载页、浏览器设置页等不可控页面不应接管。

## 改进方案

### 方案 A：新增 `overlay_summary` 最小集

不先新增临时 `menu_summary`，而是一步建立通用 `overlay_summary` 输出协议。第一版只实现高确定性的最小子集：`menu`、`listbox`、`dialog`。这样后续增加日期面板、级联、tooltip、popover 时只新增 `kind` 和 item 字段，不需要迁移输出协议。

`overlay_summary` 是对现有 `popup_summary`、`visible_option_summary` 等浮层信号的统一升级，而不是新增一套长期并行协议。实现时可以复用当前 `controlPopupSummary()` 的识别逻辑和可见候选项扫描，但输出应收敛到可直接操作的 overlay/item/action 结构。

输出示例：

```text
overlay_summary 1: kind="menu" [ref_201] label="新建" rect="311,137,344x491"
 item 1: [ref_202] label="多维表格" role="menuitem" rect="328,153,312x40"
 item 2: [ref_203] label="文档" role="menuitem" rect="328,193,312x40"
 item 3: [ref_204] label="表格" role="menuitem" rect="328,233,312x40"

overlay_summary 2: kind="listbox" [ref_301] label="跟进人候选" rect="520,310,180x180"
 option 1: [ref_302] label="刘金山" role="option" selected="false" rect="528,318,164x32"
 option 2: [ref_303] label="刘扬" role="option" selected="false" rect="528,350,164x32"

overlay_summary 3: kind="dialog" [ref_401] label="确认发布" rect="420,240,480x260"
 action 1: [ref_402] label="取消" role="button" rect="682,446,72x32"
 action 2: [ref_403] label="确认" role="button" rect="766,446,72x32"

overlay_summary 4: kind="dialog" [ref_501] label="模板库" rect="91,42,1229x797"
 action 1: [ref_502] label="搜索模板" role="textbox" rect="572,64,272x20"
 card 1: [ref_503] label="新建空白文档" role="card" recommended_action="click" rect="324,246,202x180"
 card 2: [ref_504] label="业务经营周报" role="card" recommended_action="click" rect="574,246,202x180"
 action 2: [ref_505] label="预览" role="button" rect="574,399,97x32"
 action 3: [ref_506] label="使用" role="button" rect="679,399,97x32"
```

第一版扫描对象：

- `[role="menu"]`, `[role="menubar"]`, `[role="menuitem"]`
- `[role="listbox"]`, `[role="option"]`
- `[role="dialog"]`, `[role="alertdialog"]`
- 常见类名：`dropdown`, `popover`, `popup`, `menu`, `select-dropdown`, `modal`, `dialog`
- 具有明显浮层特征的可见节点：`position: fixed/absolute`、较高 `z-index`、可见面积合理、包含多个可点击文本项。

过滤规则：

- 排除 Blade 浏览器控制层：`#pi-stop-container`, `#pi-stop-button`, `#pi-phantom-cursor`, `#pi-cursor`, `#pi-agent-intent-bubble`。
- 排除不可见、面积为 0、完全在 viewport 外的节点。
- 排除正文大容器，避免把整页内容当菜单。
- 普通页面没有浮层时不输出 `overlay_summary`；不能把整页主内容、侧边栏、表格区域、正文列表误报为浮层。
- 同一候选项按 DOM 节点去重，优先保留最具体、文本最短、可点击性最强的节点。

优先级：

- item/option/action ref 应指向真实可点击元素；如果文本子节点不可点击，向上寻找最近的 `button`、`a`、`[role=menuitem]`、`[role=option]`、`[role=button]` 或有 click handler 的父节点。
- `dialog` 内除 `action` 外，还可以输出 `card`，用于模板卡片、文件卡片、应用入口、商品卡片等“可点击内容项”。`card` 不是按钮，但应满足可见、面积适中、文本明确、具备卡片/模板/入口特征，并带 `recommended_action="click"`。
- `card` 的 ref 指向卡片容器；如果卡片内部还有“预览”“使用”等按钮，这些按钮仍作为 `action` 保留，助手按用户目标选择 `card` 或具体 `action`。
- `overlay_summary` 放在普通 tree 之前，让助手先看到当前浮层。

### 方案 B：扩展 `overlay_summary` kind

第一版稳定后，再增加更丰富的 `kind`：

```text
overlay_summary 4: kind="date_picker" [ref_501] label="选择日期" rect="480,260,320x360"
 option 1: [ref_502] label="2026-07-06" role="gridcell" selected="true" rect="520,382,36x32"
```

建议分类：

- `menu`：菜单、下拉操作列表。
- `listbox`：选择器、候选项、autocomplete。
- `dialog`：业务弹窗、确认框。
- `control_popup`：日期面板、颜色面板、tooltip/popover。
- `unknown_overlay`：可见浮层但无法确定语义。

第一阶段只实现 `menu`、`listbox`、`dialog`，避免一次性扩大范围；但协议名称从一开始就是 `overlay_summary`。

### 方案 B.1：旧浮层字段过渡策略

`popup_summary`、`visible_option_summary`、`autocomplete_summary`、`cascader_summary` 等旧字段短期保留，但不再作为新的主协议扩展。

过渡分三步：

1. 短期保留旧字段，CLI 和助手提示优先展示 `overlay_summary`，旧字段只作为兼容和辅助提示。
2. 中期把旧字段改为从 `overlay_summary` 派生，避免同时维护两套浮层扫描逻辑：
   - `has_dialog` / `popup_summary.visible_dialog_title` 来自 `overlay_summary kind="dialog"`。
   - `has_control_popup` 来自 `overlay_summary kind="menu"`、`kind="listbox"`、`kind="date_picker"`、`kind="control_popup"`。
   - `visible_option_summary` 来自 `overlay_summary kind="listbox"` 的 option 项。
3. 后期将旧字段标记为兼容字段。等 browser-control skill、CLI 输出、测试和近期真实会话都稳定后，再删除旧字段或仅在 debug 模式输出。

最终形态：`overlay_summary` 是唯一的一等浮层协议，旧字段只是过渡兼容层。

### 方案 C：在 browser-control 链路内严格化截图坐标

保持通用图片读取缩放逻辑不变，`file_ops.py` 不承载浏览器坐标规则。坐标安全必须由 browser-control CLI 自身兜住：只要使用 `blade browser click --x --y`，CLI 就要知道“点什么”和“坐标来自哪个坐标系”，不能把裸坐标静默发给浏览器插件。

最近 Cloudflare 校验失败的根因是：助手看的是 `Read` 缩放后的截图，却执行了 `blade browser click --x 288 --y 308`，没有带 `--from-image-width/--from-image-height`，也没有带 `--expect-text`。因此 CLI 没有进入换算流程，只能把 `288,308` 当作 viewport CSS pixel 直接点击；插件命中外层大容器后又因为没有目标文本校验而放行。

`browser-extension/background.js` 的 `executeScreenshot()` 返回截图数据时，同时返回浏览器坐标元数据：

```json
{
  "screenshot_width": 1411,
  "screenshot_height": 881,
  "viewport_width": 1411,
  "viewport_height": 881,
  "device_pixel_ratio": 1,
  "coordinate_space": "viewport_css_pixel"
}
```

`cli/internal/cmd/browser.go` 的 `screenshot` 命令保存图片后，在 stdout 追加浏览器控制专属提示：

```text
截图坐标：blade browser click --x/--y 使用网页 viewport CSS pixel。
本次截图原始尺寸：1411x881；viewport：1411x881；devicePixelRatio：1。
如果后续 Read 工具显示图片被缩放，请先把缩放图坐标换算回本次截图原始尺寸，再按 screenshot 到 viewport 的比例换算成 viewport 坐标后再点击。
```

`click --x/--y` 增加硬约束：

- 坐标点击必须提供 `--expect-text "<目标文字>"`，除非显式加 `--allow-unknown-target`。默认不允许“点一下大概位置”。
- 如果存在最近一次 `blade browser screenshot` 的坐标元数据，并且命令没有提供 `--from-image-width/--from-image-height`，CLI 拒绝执行，提示：坐标若来自 `Read` 缩放图，必须带缩放图尺寸；如果已经确认是 viewport CSS pixel，必须显式加 `--viewport-coordinates-confirmed`。
- 如果提供了 `--from-image-width/--from-image-height`，CLI 用最近截图元数据自动把缩放图坐标换算成 viewport CSS pixel，再把换算后的 `x/y` 发给插件。
- 如果只提供其中一个 `--from-image-width` 或 `--from-image-height`，拒绝执行。
- `--allow-unknown-target` 和 `--viewport-coordinates-confirmed` 都是显式越过保护的声明，主要用于已从 `read` 的 `rect` 或其他 viewport 坐标源拿到点位的场景；从截图估坐标时不应使用它们绕过换算。

`browser-control` skill 中补充硬规则：

- 从浏览器截图估坐标时，先读取 `blade browser screenshot` 输出中的截图原始尺寸和 viewport 坐标空间。
- 如果后续 `Read` 工具把图片缩放了，应使用 `Read` 输出中的原始尺寸/缩放尺寸换算回截图原始尺寸。
- 如果截图原始尺寸与 viewport 尺寸不一致，应继续按 `viewport_width / screenshot_width`、`viewport_height / screenshot_height` 换算到 viewport CSS pixel。
- 传给 `click --x --y` 的必须是原始 viewport CSS pixel。
- 如果截图尺寸被缩放且未换算，禁止执行坐标点击。
- 截图后如果确认坐标来自 `read` 输出的 `rect`、`drop_before_point` 等 viewport 坐标源，而不是图片坐标，才可以使用 `--viewport-coordinates-confirmed`。

边界说明：

- `file_ops.py` 不做浏览器坐标换算，也不判断图片是否一定来自浏览器截图；它只负责通用文件读取和图片缩放。
- 通用图片压缩策略保持不变，避免扩大多模态 token 成本。
- 浏览器截图坐标、viewport、实际换算和 hit-test 都归 browser-control 链路负责。

### 方案 D：坐标点击命中校验

在 `browser-extension/background.js` 的坐标点击路径中增加轻量 hit-test 结果，并在带 `--expect-text` 的坐标点击前做强校验。

点击前：

- 使用 `document.elementFromPoint(x, y)` 获取命中元素。
- 同时向上查找最近的可操作祖先：`button`、`a`、`input`、`textarea`、`select`、`[role="button"]`、`[role="menuitem"]`、`[role="option"]`、`[onclick]`、`[tabindex]` 等。
- 输出命中元素和可操作祖先的简短文本、直接文本、`aria-label`、`title`、role、tag、rect、面积、是否可操作、是否大容器。
- 如果命中 Blade 控制层，直接拒绝。
- 如果命中的是包含目标文字的大容器，而不是具体可操作元素，直接拒绝，返回 `coordinate_target_ambiguous`。
- 如果命中的是具体可操作元素，但文本、`aria-label`、`title` 或 role 均不匹配 `--expect-text`，拒绝，返回 `coordinate_target_mismatch`。
- 只有命中具体可操作元素且可确认匹配 `--expect-text` 时，才允许继续派发鼠标事件。

点击后：

- 保持现有“用 read 或 screenshot 确认页面变化”提示。
- 返回 `hit` 和 `hit_test`，帮助助手发现实际点击目标。

示例：

```text
已点击。命中元素：button "知识库" rect="8,179,280x36"。
用 read 或 screenshot 确认页面变化。
```

拒绝示例：

```text
坐标点击命中了包含 "新建空白文档" 的大容器，无法确认具体目标，已取消点击。请重新 read、使用 ref，或重新换算截图坐标。
```

这样即使坐标错了，助手也能立刻知道点到了“知识库”，而不是继续以为点了“文档”。

飞书模板弹窗这类场景尤其需要这条规则：坐标 `305,325` 命中的是整块模板弹窗容器，容器文本虽然包含“新建空白文档”，但不是具体按钮或卡片。工具层必须拒绝这类模糊点击，避免模型把“附近有目标文字”误判成“已经点到目标”。

### 方案 E：受控动作产生的新页面自动继承当前会话

把浏览器助手从“固定控制一个 tab”升级为“一个助手 session 控制一个 Blade group，并跟随 agent 动作产生的新页面”。server 侧仍保持一个当前 active tab，避免一次命令落到多个页面；extension 侧负责识别新 tab 是否属于当前 agent 动作，并把 active tab 切到新页面。

#### 当前实现基线

已实现能力：

- `blade browser open <url>` / `action === "open"` 成功后，会调用 `attachOpenedTabToSessionGroup(sourceTabId, openedTabId, sessionId)`。
- `attachOpenedTabToSessionGroup()` 会把新 tab 加入当前 Blade group，写入 `groupAssistantContexts`、`tabToAssistantGroup`、`bindings`，并启用同组 side panel。
- 用户自己打开的普通新 tab 默认不会加入旧 group。

未实现能力：

- 没有记录 `click` / `key` / 表单提交等受控动作的短期“新页面候选窗口”。
- 没有监听 `chrome.webNavigation.onCreatedNavigationTarget` 或 `chrome.tabs.onCreated` 的 `openerTabId` 来识别网页自己打开的新 tab。
- 没有在新 tab 被识别后通知 server 将该 session 的 active binding 切换到新 tab。

#### 目标行为

用户流程应该是：

1. 用户在当前网页打开浏览器助手，发送任务。
2. 助手读取当前页并点击网页中的按钮或链接。
3. 如果页面在当前 tab 内跳转，助手继续在当前 tab `read` 并操作。
4. 如果页面打开新 tab，新 tab 自动加入当前 Blade group，显示同一侧边栏会话和页面连接状态。
5. server 将当前 session 的 active tab 切到新 tab，后续 `read` / `click` / `fill` 都作用于新页面。
6. 助手在新页面自动重新 `read --filter all`，继续任务。
7. 用户手动打开的无关新 tab 不加入旧 group；用户主动点击助手时才创建或恢复该 tab 自己的助手上下文。

#### 识别规则

extension 在执行可能打开新页面的动作前记录短期 pending action：

```json
{
  "source_tab_id": 12,
  "session_id": "sess_xxx",
  "group_id": 3,
  "action": "click",
  "started_at": 1780000000000,
  "expires_at": 1780000010000,
  "description": "点击新建文档"
}
```

触发记录的动作：

- `click`
- `key Enter`
- `type` / `fill` 后紧跟的提交动作
- `select` / `choose` 中可能触发跳转的选项
- 后续可扩展到表单 submit、文件预览、详情打开等动作

监听新页面：

- 优先监听 `chrome.webNavigation.onCreatedNavigationTarget`，使用 `sourceTabId` / `tabId` 判断新 tab 来源。
- 兜底监听 `chrome.tabs.onCreated`，使用 `openerTabId` 判断来源。
- 如果新 tab 的来源 tab 属于当前 pending action，且在时间窗口内创建，则自动继承当前 session。

安全过滤：

- 只接受来源 tab 已绑定当前助手 session 的新 tab。
- 时间窗口建议 10 秒；超时后丢弃 pending action。
- 排除 `chrome://`、`edge://`、`about:`、`chrome-extension://`、下载页、浏览器设置页。
- 如果同一动作打开多个 tab，默认只接管第一个可控 tab；其余 tab 可加入 group 但不切 active，或先记录为候选，后续按产品需要处理。

#### 状态更新

识别到新 tab 后，extension 应执行：

1. 调用现有 `attachOpenedTabToSessionGroup(sourceTabId, openedTabId, sessionId)`，复用已有 group/session 继承逻辑。
2. 发送 server 绑定更新，让后续命令路由到新 tab。
3. 更新 `groupAssistantContexts[groupId].activeTabId = openedTabId`。
4. 为新 tab 显示页面连接标识和同组 side panel。
5. 通知 side panel 刷新当前页面状态。

server 侧需要补强：

- 当前 `BrowserChannelManager.bind()` 会把同一 session 的旧 tab 绑定移除，符合“active tab 切换”的路由模型。
- 需要让 extension 在自动继承新 tab 后发送明确的 `bind` 或新增 `active_tab_changed` 消息，保证 server 的 `session_id -> tab_id` 同步到新 tab。
- `group_tabs_changed` 只能用于 UI/状态同步，不足以改变 server 命令路由；不能只发这个事件。

推荐协议：

```json
{
  "type": "bind",
  "tab_id": 18,
  "group_id": 3,
  "tab_ids": [12, 18],
  "active_tab_id": 18,
  "session_id": "sess_xxx",
  "url": "https://example.com/new",
  "title": "新页面"
}
```

或新增更明确的消息：

```json
{
  "type": "active_tab_changed",
  "session_id": "sess_xxx",
  "group_id": 3,
  "tab_id": 18,
  "tab_ids": [12, 18],
  "reason": "agent_action_opened_tab"
}
```

如果新增消息，server 需要把它等价处理为该 session 的 active binding 切换。

#### UI 表达

- 新 tab 自动接管后，side panel 显示同一会话内容，不要求用户点击“在当前页面继续”。
- 页面状态条显示“已连接当前网页”。
- 旧 tab 仍属于同一 Blade group，但 active controlled tab 是新 tab。
- 如果用户切到不属于该 group 的 tab，继续保持现有保护：不展示旧会话内容，提示用户可在当前页面打开助手。
- 如果新 tab 是不可控页面，side panel 应提示“此页面无法由浏览器助手操作”，不要静默失败。

## 实施优先级

### P0：避免飞书新建菜单继续误点

1. `read` 新增 `overlay_summary` 最小集，覆盖 `kind="menu"`、`kind="listbox"`、`kind="dialog"`。
2. 上传摘要保持收紧，只有真实 `input[type=file]` 或明确上传文案才进入 `upload_summary`。
3. `browser-control` skill 增加截图缩放坐标换算硬规则。
4. CLI `read` 输出优先展示 `overlay_summary`，并提示当前浮层 ref 需要在操作后重新读取。

完成标准：

- 飞书云文档点击“新建”后，`read --filter all` 能返回 `overlay_summary kind="menu"`，并包含“文档”的稳定 ref。
- 助手不需要坐标即可点击“文档”。
- 进入模板弹窗后，`overlay_summary kind="dialog"` 能把“新建空白文档”这类模板入口输出为 `card`，助手不需要截图坐标即可点击空白模板。
- 真实上传按钮仍能出现在 `upload_summary`。
- 普通页面没有浮层时不输出 `overlay_summary`，不能把整页主内容、侧边栏或表格容器误报为浮层。

### P1：提高所有浮层组件覆盖率

1. 扩展 `overlay_summary` 的 kind 和 item 字段。
2. 覆盖 autocomplete、日期面板、级联面板、业务 popover。
3. `Element covered` 错误后提示优先读取当前 `overlay_summary`。

完成标准：

- 输入跟进人后出现候选弹窗，`read` 能返回候选项 ref。
- 下拉框、级联、日期选择器至少能给出当前可见选项和操作建议。

### P2：降低坐标兜底风险

1. 坐标点击前返回 hit-test 信息。
2. 坐标点击命中导航、控制层或明显非目标文本时，提示重新读取而不是继续盲点。
3. 浏览器截图输出提供截图原始尺寸、viewport 尺寸、DPR 和坐标空间。

完成标准：

- 坐标点击日志能说明实际命中了什么。
- 坐标从缩放截图推导时，助手能按原始 viewport 坐标点击。

### P3：自动接管 agent 动作打开的新页面

1. extension 为 `click` / `key Enter` 等动作记录短期 pending action。
2. 监听 `chrome.webNavigation.onCreatedNavigationTarget` 和 `chrome.tabs.onCreated`。
3. 判断新 tab 是否由当前受控 tab 在 pending action 窗口内打开。
4. 复用 `attachOpenedTabToSessionGroup()` 把新 tab 加入当前 Blade group。
5. 向 server 发送 `bind` 或 `active_tab_changed`，切换当前 session 的 active tab。
6. side panel 刷新为同一会话，并在新 tab 显示“已连接当前网页”。

完成标准：

- agent 点击网页里的 `target="_blank"` 链接后，新 tab 自动加入当前 Blade group。
- 后续 `blade browser read` 作用于新 tab，而不是旧 tab。
- 新 tab 显示同一侧边栏会话。
- 用户手动打开的新 tab 不被旧 session 接管。
- 不可控页面不会被接管，并给出明确提示。

## 文件改动建议

### `browser-extension/accessibility-tree.js`

- 新增浮层候选收集函数：
  - `collectVisibleOverlays()`
  - `isVisibleOverlay(node)`
  - `classifyOverlay(node)`
  - `collectOverlayItems(container, kind)`
  - `renderOverlaySummaries()`
- 在 `generateSummary()` 或当前摘要汇总位置，把 `overlay_summary` 放在 `upload_summary` 之前。
- 复用现有 `assignRef()`、`cleanText()`、`getLabel()`、`isVisible()`。

### `browser-extension/background.js`

- `executeScreenshot()` 返回截图宽高、viewport 宽高、DPR 和 `coordinate_space: "viewport_css_pixel"`。
- 坐标点击路径增加 hit-test 摘要。
- ref 点击路径继续保持上传保护，但上传触发判断必须依赖真实 file input 或明确上传文案，不再仅凭 class 名。
- 新增 pending agent action 记录：
  - `recordPendingNavigationAction(tabId, action, args)`
  - `clearExpiredPendingNavigationActions()`
  - `consumePendingNavigationAction(sourceTabId)`
- 监听新页面：
  - `chrome.webNavigation.onCreatedNavigationTarget`
  - `chrome.tabs.onCreated` 的 `openerTabId` 兜底
- 新增自动继承函数：
  - `maybeAttachAgentOpenedTab(sourceTabId, openedTabId, reason)`
  - 复用 `attachOpenedTabToSessionGroup()`
- 自动继承后必须同步 server active binding，不能只更新本地 group context。

### `server/src/blade_agent/server/browser/manager.py`

- 明确支持 extension 将同一 session 的 active tab 切到新 tab。
- 如果复用现有 `bind` 消息，确认它会更新 `session_id -> tab_id` 并通知被旧 active tab 接管的本地状态。
- 如果新增 `active_tab_changed` 消息，则在 manager 中等价调用 `bind()`，并保留旧 tab 的 group UI 信息由 extension 管理。

### `cli/internal/cmd/browser.go`

- `read` 命令格式化输出 `overlay_summary`，位置优先于旧的弹窗和可见选项提示。
- `screenshot` 命令保存图片后，把插件返回的截图宽高、viewport 宽高、DPR 和坐标空间写入 stdout。
- 明确提示 `click --x/--y` 使用 viewport CSS pixel。
- 当截图原始尺寸与 viewport 尺寸不一致时，提示必须按截图到 viewport 的比例换算。

### `core/builtin_skills/builtin/browser-control/SKILL.md`

- 增加 `overlay_summary` 使用说明。
- 增加浏览器截图坐标换算硬规则。
- 明确 `overlay_summary` ref 是当前浮层快照，页面或浮层状态变化后必须重新 `read`。
- 强化坐标点击仅为最后兜底，且执行前必须说明换算来源。

### `browser-extension/tests/`

- 增加 accessibility tree 单测或 smoke test：
  - 飞书式 portal 菜单能输出 `overlay_summary kind="menu"`。
  - 候选弹窗能输出 `overlay_summary kind="listbox"`。
  - 业务弹窗能输出 `overlay_summary kind="dialog"`。
  - 业务弹窗里的模板卡片能输出 `card`，并带 `recommended_action="click"`。
  - 普通页面、侧边栏、正文列表、表格容器不会误输出 `overlay_summary`。
  - 上传按钮仍输出 `upload_summary`。
  - 普通带 `upload` class 但非上传文案的菜单不进入 `upload_summary`。
- 增加坐标提示文本或 hit-test 输出的 smoke test。
- 增加新 tab 继承 smoke test：
  - background 包含 `webNavigation.onCreatedNavigationTarget` 监听。
  - background 包含 `tabs.onCreated` / `openerTabId` 兜底。
  - agent 动作打开的新 tab 会调用 `attachOpenedTabToSessionGroup()`。
  - 用户手动打开的新 tab 不会自动加入旧 group。

### `tests/test_browser_channel.py`

- 增加 server 绑定切换测试：
  - 同一 session 从旧 tab bind 到新 tab 后，后续 command 路由到新 tab。
  - 旧 tab 的 pending command 被正确取消或不再接收新命令。
  - 未绑定 tab 或跨用户 tab 不可切换 active binding。

## 测试方案

### 自动测试

1. JS 语法检查：

```bash
node --check browser-extension/accessibility-tree.js
node --check browser-extension/background.js
```

2. 侧边栏 smoke：

```bash
node browser-extension/tests/sidepanel-smoke.test.mjs
```

3. 浏览器截图通道测试：

```bash
uv run pytest tests/test_browser_channel.py
```

4. Git 空白检查：

```bash
git diff --check
```

### 手动复测

1. 飞书云文档主页点击“新建”。
2. 执行 `blade browser read --filter all`。
3. 确认输出包含 `overlay_summary kind="menu"`，并且“文档”有可点击 ref。
4. 执行 `blade browser click --ref <文档 ref>`，确认进入新建文档流程。
5. 输入跟进人触发候选弹窗，确认 `read` 能返回候选项 ref。
6. 截图后确认 `blade browser screenshot` 输出包含截图原始尺寸、viewport 尺寸、DPR 和坐标空间。
7. 再使用 `Read` 查看截图；如果 Read 显示图片被缩放，先换算回截图原始尺寸，再按 screenshot 到 viewport 的比例换算后执行坐标点击。
8. 回到普通无浮层页面执行 `read --filter all`，确认不会把侧边栏、正文列表或表格容器误报为 `overlay_summary`。
9. 在测试页面点击 `target="_blank"` 链接，确认新 tab 自动加入当前 Blade group，并显示同一侧边栏会话。
10. 在新 tab 执行 `blade browser read`，确认读取的是新页面。
11. 用户手动打开普通新 tab，确认不会显示旧 group 的会话内容，也不会被旧 session 控制。
12. 点击打开 `chrome://` 或不可控页面，确认不会自动接管，并显示明确提示。

## 风险与边界

- 浮层扫描过宽会增加 `read` 噪声，需要优先限制在当前 viewport 内、文本密集且可交互的节点。
- 不同组件库 portal 结构差异较大，第一阶段不追求所有浮层完美分类，先保证菜单和候选项稳定暴露。
- 截图坐标仍然不如 ref 稳定；即使有换算，也只能作为最后兜底。
- Chrome side panel 不改变网页 viewport 坐标系，任何手动补偿侧边栏宽度都会制造新错误。
- 自动接管新 tab 需要严格限制在 agent 动作后的短时间窗口内，否则可能误接管用户自己打开的页面。
- `webNavigation.onCreatedNavigationTarget` 需要确认 manifest 权限；如果权限成本过高，可先用 `tabs.onCreated` + `openerTabId` 做低能力版本。
- 某些网站会先打开 `about:blank` 再跳转真实地址，接管逻辑需要等待 URL 更新后再决定是否显示不可控提示。
- 同一动作打开多个新 tab 时，默认只切 active 到第一个可控 tab；多 tab 批量任务后续再设计。

## 结论

浏览器助手的可靠性不应依赖模型猜坐标。下一阶段应优先把当前可见浮层转成稳定语义 ref，再把截图坐标兜底做成可换算、可验证、可停止的安全路径。

最终目标是让助手在复杂网页上形成稳定闭环：

1. 先读语义和浮层摘要。
2. 能按 ref 操作就不用坐标。
3. 必须坐标时严格按原始 viewport 换算。
4. 操作后用 read/screenshot 验证，不连续盲点。
5. agent 动作打开新页面时，自动继承当前助手会话并继续操作新页面。
