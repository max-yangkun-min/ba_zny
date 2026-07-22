# 实施计划

## 阶段原则

- 本 spec 与桌宠 2.0（`260708-browser-assistant-pet-v2`）解耦：**各走独立分支、独立 PR**。建议分支名 `feat/browser-control-coordinate-accuracy`（或 `fix/...`）。
- 每个阶段形成可独立验收的闭环；完成后更新本文件 checkbox 与未覆盖风险。
- 出现"截图链路两次缩放"相关改动时，扩展、host、CLI 三端约束必须对齐（产图 ≤1280 ↔ host 不再二次缩放 ↔ CLI 用 displayed 尺寸换算）。

- [x] 1. 扩展截图产出显示尺寸并压到 ≤1280
  - `background.js` `executeScreenshot()`：CDP 截图后在 viewport 空间重采样到最长边 ≤ 1280（`createImageBitmap`/`OffscreenCanvas`，高质量重采样）。
  - 响应新增 `displayed_width`、`displayed_height`；保留 `viewport_width/height`、`device_pixel_ratio`、`coordinate_space`。
  - 契约测试：响应含 `displayed_*` 且 ≤1280；坐标空间字段不变。
  - _需求：1, 2_

- [x] 2. host 对已 ≤1280 的截图不再二次缩放
  - 确认 `_artifact_helpers.py` `resize_image` 对 `w,h ≤ 1280` 直接返回原图（现状即如此，补测试固化）；不改 `_IMAGE_MAX_DIMENSION`。
  - pytest：≤1280 不缩放、>1280 仍缩放；Read 输出文本尺寸提示正确。
  - _需求：2_

- [x] 3. CLI 用显式截图坐标模式按 displayed 尺寸换算
  - `browserScreenshotMetadata` 增 `DisplayedWidth/DisplayedHeight`；`saveBrowserScreenshotMetadata` 从扩展响应写入；旧 metadata 无该字段时回退 + 提示重截。
  - `browserClickCoordinatesFromFlags`：裸 `click --x/--y` 固定为 viewport；`--screenshot-coordinates` 用 displayed 尺寸换算 `viewport = image × viewport_width / displayed_width`；`--from-image-width/height` 保留为手动覆盖。
  - 移除易误用的 `--viewport-coordinates-confirmed`，避免坐标空间依赖隐藏截图状态。
  - `browser_test.go`：裸坐标稳定 / 显式截图换算 / 手动覆盖 / 缺元数据 / 恒等（displayed=viewport）/ DPR≠1 一致 等分支。
  - _需求：1, 2_

- [x] 4. 提示与文案收敛
  - 截图 hint 改为"截图坐标直接用图上坐标，加 `--screenshot-coordinates` 由 CLI 换算"。
  - `--screenshot-coordinates`、`--from-image-width/height` 帮助文案更新；强调优先 `read → click --ref`。
  - `skill_header.md` / `blade docs gen-skill` 生成物相应更新。
  - _需求：1, 4_

- [x] 5. 端到端验收（自动化）
  - DPR=1 / DPR=2、窄 viewport（≤1280）/ 宽 viewport（>1280）四组换算已由 `browser_test.go` 单测覆盖（显式截图换算 / 手动覆盖 / 缺元数据 / 裸坐标透传 / DPR 无关）。
  - 回归 `read → click --ref` 不受影响。
  - CLI（WSL Go 1.24）/ host（pytest）/ 扩展（node）三端测试全绿。
  - 待补：真机四组截图点击（需后端 + 扩展 + Chrome，当前受 LLM 网关故障阻塞）。
  - _需求：1, 2, 5, 6_

- [ ] 6.（后续，可拆下一 PR）跨域 iframe 内控件反馈与点击
  - 目标控件在跨域 iframe 内时给可识别反馈（避免"点中外层 div 却无效"静默）。
  - 评估按-frame 坐标派发 / `--iframe` 读后 frame 坐标点击的可行性。
  - _需求：3_

## 第二批：富文本编辑器通用输入模型（需求 4）

> 与第一批正交（第一批改坐标换算，第二批改文本输入模型），共用 `background.js` 但函数不重叠，可同分支分提交或独立 PR。

- [x] 7. 新增"飞书式"复现 fixture 并锁死回归
  - 落地方式调整：仓库无 `browser-control-fixtures/runner` harness，改为现有 `bg-*.test.mjs` node 契约测试。
  - `bg-text-target.test.mjs`：飞书式场景（标题在前 + 自研 contenteditable 正文）断言 `click(正文)` 命中、聚焦标题→`focus_target_mismatch`、标准控件不回归。
  - _需求：4.1, 4.8_

- [x] 8. 可编辑区识别改为行为信号 + 焦点标注（观察侧）
  - `accessibility-tree.js`：新增 `isBehaviorEditable`（`isContentEditable` / `role="textbox"` / `aria-multiline`），`getRole` 把自研 contenteditable 正文暴露为 `textbox`，`isInteractive`/`isTextInputReady` 同步。
  - `pageSummary` 新增 `focused_editable` 标注当前光标/焦点可编辑区。
  - _需求：4.5, 4.6_

- [x] 9. `type` 切换到光标驱动输入模型（动作侧）
  - `actions/text.js` `executeType`：主路径改为光标驱动——光标已在目标区→CDP `Input.insertText`；聚焦目标区外→`focus_target_mismatch`；目标可编辑→聚焦后输入；非直接可编辑→兜底找内部输入框。退役 `selectNodeContents` 主路径，`clearFirst` 改 CDP Ctrl+A。
  - 决策逻辑抽为纯函数 `actions/text-target.js`（注入脚本内联同一份、测试锁死）。
  - 待办：`executeFill` 暂未切（带读回校验、主打标准输入框，回归风险 > 收益，作为后续续做）。
  - _需求：4.1, 4.2, 4.3, 4.4_

- [x] 10. 第二批端到端验收（自动化）
  - 飞书式契约测试（`bg-text-target`）：`click(正文)` 命中、焦点错位→`focus_target_mismatch`。
  - 回归：`bg-actions-text` / `bg-actions-form` 标准输入路径全绿。
  - 待补：真机飞书 / 语雀 / Notion 手工抽验（当前受 LLM 网关故障阻塞）。
  - _需求：4.1, 4.7, 4.8_

## 第三批：底层能力系统性加固（需求 5-9）

> 来自观察/动作/连接三层审计的 33 条缺陷，按"两引擎 + 通用基建"编排。建议独立分支、按需求分 PR。
>
> **执行顺序（据评审调整）**：`任务 10.5 模块化 → 11(需求5) + 15(需求8) 并列 → 12/13(需求6) → 14(需求7) → 16(需求9)`。理由：① 33 条缺陷集中改同一个 4762 行 `background.js`，不先模块化必 merge 地狱；② 需求 8（连接健壮性）是长会话可靠性下限，提前到与需求 5 并列，不排末尾。
>
> **验收原则**：每条缺陷尽量映射一个自动化断言（fixture + 契约测试），真机仅作补充。性能改动须过基准 fixture 的预算门槛。

- [x] 10.5 前置：`background.js` 模块化（已在 main 完成，随 #1239 合入）
  - `browser-extension/src/bg/` 已建 15 个模块（util/cdp/auth/connection/indicators/geometry/observe/actions*/...），动作层全部抽出，`bg-*.test.mjs` 127+ 项契约测试作安全网。
  - 详见 [HANDOFF.md](HANDOFF.md)：低风险机械搬迁已收尾，残留有状态控制器（绑定/连接/bot 任务）留"改它时才重构它"（连接层随需求 8、错误诊断随需求 9）。
  - _需求：5, 6, 7, 8, 9（工程前置）_

- [~] 11. 统一等待/就绪/超时框架（需求 5，根因 A）——核心已落，少量延伸项待补
  - [x] `util.js` 新增单一 `waitFor(condition, {timeout, poll})` + `withTimeout` 原语。
  - [x] click ref 路径动作前轮询 actionability（可见+未遮挡）达成才派发（治 H1）；坐标派发**紧邻前**复核命中点（ref 重取坐标 / 坐标重 hit-test，治 H5）。
  - [x] 导航/newtab 就绪改轮询 `tab.status` + `document.readyState=complete`，替代盲 sleep。
  - [x] `cdp()` 单一封装加超时上界；超时主动 detach 并返回 `command_timeout` 结构化错误（治 D1 死锁）。
  - [x] 自定义下拉选项等待改轮询到出现或超时（治 M4）。
  - [ ] 延伸待补：actionability 轮询扩到 type/fill/select；SPA `webNavigation.onHistoryStateUpdated`；frame 路径 H1；其余动画类 sleep 甄别清扫。
  - _需求：5_

- [ ] 12. 语义引擎：规范级 ARIA 库替换手搓语义（需求 6，根因 B/G，**主措施**）
  - 扩展 bundle `dom-accessibility-api`（accname）+ `aria-query`（role），本地打包，不引 CDN。
  - `accessibility-tree.js`：`getRole`/`getLabel`/editable 判定改用库；补 checked/readonly 等状态入主快照；限定候选节点计算保证性能。
  - `walk()` 加 open shadow root 遍历（含 slotted）。
  - 保持 ref_id 分配、输出格式契约、模型接口不变（不让模型写 JS）。
  - 契约测试：shadow 内控件可见、slider 角色正确、aria-labelledby 名称正确、checkbox checked 可读。
  - **性能预算**：新增大页面基准 fixture（飞书文档式 + 大型 SPA），度量快照耗时；门槛 P95 < 150ms，纳入 CI。
  - _需求：6.1-6.5, 6.10_

- [ ] 13. 观察完整性：视口外标注 + canvas 占位 + iframe 结构（需求 6 续）
  - 视口外但已渲染的元素入快照并标 `offscreen(above/below)`+相对滚动量；输出附 `scrollHeight`/`scrollTop`。
  - 无 aria-label 的 canvas/大面积视觉区作占位节点标 `needs_visual`。
  - iframe 子树嵌入父树 iframe 节点位置（非尾部平铺）；跨帧可见性用顶层 rect 裁剪；`read --ref frame_N:ref_M` 支持 iframe 内聚焦读取（`executeReadPage` 先 `parseFrameRef`）。
  - **跨域 iframe（升级项）**：closed shadow 与跨域 iframe 内部结构用 CDP per-frame target（`Page.getFrameTree` + per-frame `Accessibility`/`DOM`）兜底读取；点击侧确认 CDP viewport 坐标能穿进跨域 frame（配合任务 16）。
  - 验证 fixture：跨域 iframe 内嵌一个可点控件（模拟 Turnstile 式布局），read 能看到、click 能点到。
  - _需求：6.6, 6.7, 6.8, 6.9_

- [ ] 14. 代际/时效/归属元数据（需求 7，根因 C）
  - content script 初始化生成 page-generation token，ref 编码 `g<gen>:ref_N`；操作时校验 gen，不匹配强制报 stale。
  - 已绑定 tab 跨 origin/主文档导航时发 `binding_changed`（新旧 URL）+ 动作前置校验。
  - 截图元数据带 `tab_id`+`url`+`captured_at`；换算前校验一致且未过期。
  - 快照附 `captured_at`+gen；`page_busy` 时 hint 建议重读。
  - _需求：7_

- [ ] 15. 连接与生命周期健壮性（需求 8，根因 D）
  - poller/绑定确认/新标签追踪等瞬态落 `storage.session` + SW 冷启动 rehydrate。
  - `attachDebugger` 用 `getTargets` 校验真实态 + 捕获 already-attached 映射 `debugger_taken_over`。
  - `onDetach` 区分 reason 并上报 server + 提示模型暂停。
  - per-tab 命令串行队列。
  - debugger 批处理结束/idle 后主动 detach（或 UI 明示占用）。
  - _需求：8_

- [ ] 16. 缺失动作能力、视觉兜底路由与错误诊断（需求 9，根因 E）
  - 新增 hover 动作（CDP `mouseMoved` 停留）。
  - key 动作支持修饰键位掩码+组合键、正确 VK 映射、可打印字符补 `text`。
  - 原生弹窗经 `Page.javascriptDialogOpening`+`handleJavaScriptDialog` 应答并回传文案。
  - scroll 支持指定容器增量滚 + 坐标点 CDP `mouseWheel`。
  - 点击触发下载经 `chrome.downloads` 跟踪回传。
  - 无 AX 语义目标在快照标 `needs_visual` 供模型选视觉引擎（提示，非自动分流）；iframe 内点击走 CDP 可信事件、覆盖跨域 frame；type 补读回校验+确保聚焦。
  - **`click` 内确定性兜底（需求 9.10）**：ref 解析到元素但点击失败/被遮挡时，自动用元素 rect 回退坐标点击（保留 `--expect-text`），不甩回模型。这是唯一不依赖模型判断的引擎间兜底。
  - status 返回组内全部 tab；CLI 支持 tab 选择/切换/关闭；按 tab_id 路由。
  - 受限页（chrome://）前置拦截返回 `restricted_url`；attach/executeScript 受限失败映射诊断码。
  - _需求：9_

- [ ] 17. 第三批端到端验收
  - 动态渲染页（淡入/异步挂载）：动作自动等待命中，不再多轮往返。
  - 组件库复杂控件（shadow DOM 下拉、树、穿梭框）：语义引擎认得准、可操作。
  - hover 二级菜单、组合键（Ctrl+A/Shift 选择）、原生 confirm 弹窗、容器内滚动：均可处理。
  - 用户把绑定 tab 导航走：会话被 `binding_changed` 拦截，不误操作。
  - 回归：标准控件页面（react-antd/vue-element-plus）与既有路径不变。
  - _需求：5, 6, 7, 8, 9_

## 未覆盖风险 / 待办

- pinch-zoom / 浏览器缩放（`visual_viewport_scale ≠ 1`）下的坐标一致性未处理，记录待后续。
- 坐标点击落点可视化回执（命中元素轮廓）未做。
- 验证码（Cloudflare Turnstile 等需人类视觉判断）不在本 spec 承诺范围。
- **纯 canvas 渲染 + 无 DOM 光标的编辑器**（部分文档产品的新版渲染）是光标驱动模型的边界：无可聚焦 DOM 节点时，回退到"截图坐标点击定位 + 键盘事件"，其可靠性依赖第一批的坐标换算，作为已知边界记录。
