# 实施计划

## 阶段原则

- 本 spec 与桌宠 2.0（`260708-browser-assistant-pet-v2`）解耦：**各走独立分支、独立 PR**。建议分支名 `feat/browser-control-coordinate-accuracy`（或 `fix/...`）。
- 每个阶段形成可独立验收的闭环；完成后更新本文件 checkbox 与未覆盖风险。
- 出现"截图链路两次缩放"相关改动时，扩展、host、CLI 三端约束必须对齐（产图 ≤1280 ↔ host 不再二次缩放 ↔ CLI 用 displayed 尺寸换算）。

- [ ] 1. 扩展截图产出显示尺寸并压到 ≤1280
  - `background.js` `executeScreenshot()`：CDP 截图后在 viewport 空间重采样到最长边 ≤ 1280（`createImageBitmap`/`OffscreenCanvas`，高质量重采样）。
  - 响应新增 `displayed_width`、`displayed_height`；保留 `viewport_width/height`、`device_pixel_ratio`、`coordinate_space`。
  - 契约测试：响应含 `displayed_*` 且 ≤1280；坐标空间字段不变。
  - _需求：1, 2_

- [ ] 2. host 对已 ≤1280 的截图不再二次缩放
  - 确认 `_artifact_helpers.py` `resize_image` 对 `w,h ≤ 1280` 直接返回原图（现状即如此，补测试固化）；不改 `_IMAGE_MAX_DIMENSION`。
  - pytest：≤1280 不缩放、>1280 仍缩放；Read 输出文本尺寸提示正确。
  - _需求：2_

- [ ] 3. CLI 用 displayed 尺寸自动换算坐标
  - `browserScreenshotMetadata` 增 `DisplayedWidth/DisplayedHeight`；`saveBrowserScreenshotMetadata` 从扩展响应写入；旧 metadata 无该字段时回退 + 提示重截。
  - `browserClickCoordinatesFromFlags`：截图后 `click --x/--y` 默认用 displayed 尺寸换算 `viewport = image × viewport_width / displayed_width`；`--from-image-width/height` 保留为手动覆盖。
  - `validateBrowserCoordinateClick`：截图后不再逼二选一；`--viewport-coordinates-confirmed` 收敛为"仅 read 输出的 viewport 坐标"。
  - `browser_test.go`：自动换算 / 手动覆盖 / 缺元数据 / 恒等（displayed=viewport）/ DPR≠1 一致 等分支。
  - _需求：1, 2_

- [ ] 4. 提示与文案收敛
  - 截图 hint 改为"截图坐标直接用图上坐标，CLI 自动换算"。
  - `--viewport-coordinates-confirmed`、`--from-image-width/height` 帮助文案更新；强调优先 `read → click --ref`。
  - `skill_header.md` / `blade docs gen-skill` 生成物相应更新。
  - _需求：1, 4_

- [ ] 5. 端到端验收
  - DPR=1 / DPR=2、窄 viewport（≤1280）/ 宽 viewport（>1280）四组：截图 → 读图上坐标 → `click --x/--y`（不带 flag）命中已知小按钮（`--expect-text` 通过）。
  - 回归 `read → click --ref` 不受影响。
  - `git diff --check`；运行 CLI / host / 扩展相关测试。
  - _需求：1, 2, 5, 6_

- [ ] 6.（后续，可拆下一 PR）跨域 iframe 内控件反馈与点击
  - 目标控件在跨域 iframe 内时给可识别反馈（避免"点中外层 div 却无效"静默）。
  - 评估按-frame 坐标派发 / `--iframe` 读后 frame 坐标点击的可行性。
  - _需求：3_

## 第二批：富文本编辑器通用输入模型（需求 4）

> 与第一批正交（第一批改坐标换算，第二批改文本输入模型），共用 `background.js` 但函数不重叠，可同分支分提交或独立 PR。

- [ ] 7. 新增"飞书式"复现 fixture 并锁死回归
  - `browser-control-fixtures/apps` 加一页：标题在前的规范可编辑元素 + 正文为自研 `contenteditable`（非 `input/textarea/[contenteditable="true"]/.ProseMirror` 直接命中）。
  - 纳入 `runner/cases.json`：`click(正文) → type` 后断言正文含内容、标题不变。
  - _需求：4.1, 4.8_

- [ ] 8. 可编辑区识别改为行为信号 + 焦点标注（观察侧）
  - `accessibility-tree.js`：可编辑性判定用 `isContentEditable` / `role="textbox"` / `aria-multiline` / `contenteditable` 祖先，替代标签白名单。
  - 快照标注当前拥有光标/焦点的可编辑区。
  - _需求：4.5, 4.6_

- [ ] 9. `type`/`fill` 切换到光标驱动输入模型（动作侧）
  - `background.js`：主路径改为"确认 `document.activeElement` 可编辑 → CDP `Input.insertText` + `Input.dispatchKeyEvent`"；`findTextTarget` 白名单降级为兜底。
  - 退役 `selectNodeContents(target)` 主路径；支持 `click(目标) → type` 序列（光标落点即输入点）。
  - 加入聚焦位置守卫：聚焦/光标元素 bbox 不在期望目标区时中止并返回 `focus_target_mismatch`。
  - _需求：4.1, 4.2, 4.3, 4.4_

- [ ] 10. 第二批端到端验收
  - 飞书式 fixture：`click(正文) → type` 正文命中、标题不变；焦点错位构造返回 `focus_target_mismatch`。
  - 回归：react-antd / vue-element-plus 标准输入框 + `click --ref → type/fill` 不变。
  - 手工：真机飞书文档正文输入不进标题；语雀 / Notion 各抽验一次验证泛化。
  - _需求：4.1, 4.7, 4.8_

## 第三批：底层能力系统性加固（需求 5-9）

> 来自观察/动作/连接三层审计的 33 条缺陷，按"两引擎 + 通用基建"编排。建议独立分支、按需求分 PR。
>
> **执行顺序（据评审调整）**：`任务 10.5 模块化 → 11(需求5) + 15(需求8) 并列 → 12/13(需求6) → 14(需求7) → 16(需求9)`。理由：① 33 条缺陷集中改同一个 4762 行 `background.js`，不先模块化必 merge 地狱；② 需求 8（连接健壮性）是长会话可靠性下限，提前到与需求 5 并列，不排末尾。
>
> **验收原则**：每条缺陷尽量映射一个自动化断言（fixture + 契约测试），真机仅作补充。性能改动须过基准 fixture 的预算门槛。

- [ ] 10.5 前置：`background.js` 模块化（第三批开工前必做）
  - **详细方案见 [background-refactor-plan.md](background-refactor-plan.md)**（目标模块树、函数归属表、状态封装、迁移顺序、安全网）。
  - 将 4762 行 `background.js` 拆到 `src/bg/`：util/state/cdp/auth/connection/indicators/sidepanel/binding/bot-task/observe/actions*/router，`background.js` 瘦身为仅监听器 + connect 启动。
  - 唯一技术难点：ES module 不能跨模块重赋值——会被整体重赋值的状态（ws/wsState/authedUser/bindings 等）收进 `state.js` 持有者对象。
  - 纯重构行为不变；**开工前先补契约测试**（runCommand 分发、纯函数快照、状态封装回归）作安全网，按"叶子先行、入口最后"9 步迁移，每步跑 `node --check`+typecheck+build+测试。
  - _需求：5, 6, 7, 8, 9（工程前置）_

- [ ] 11. 统一等待/就绪/超时框架（需求 5，根因 A）
  - `background.js` 新增单一 `waitFor(condition, {timeout, poll})` 原语，替换所有硬编码 `sleep`。
  - 动作前轮询 actionability（可见+未遮挡+rect 稳定）达成才派发；坐标派发**紧邻前**复核命中点（治 H5 竞态）。
  - 导航/open 就绪改用 CDP `Page.lifecycleEvent`(load/networkIdle)/`readyState`+mutation；SPA 用 `webNavigation.onHistoryStateUpdated`。
  - 每个 CDP 调用与动作加 `Promise.race([op, timeout])`；超时 detach + 恢复控制层 + 返回 `command_timeout`。
  - 自定义下拉选项等待改轮询到出现或超时。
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
