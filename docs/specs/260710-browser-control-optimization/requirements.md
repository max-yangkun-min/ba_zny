# 需求文档

## 简介

本目录专门收敛**浏览器助手底层控制能力**（页面读取、坐标点击、iframe、动作可靠性等）的优化，与「浏览器助手桌宠 2.0」（`260708-browser-assistant-pet-v2`，纯视觉/入口层）解耦。

- 桌宠 2.0 只替换入口与视觉表达，不改底层控制链路；
- 本 spec 只改底层控制链路（CLI `blade browser`、扩展 `background.js` 执行层、host 图片/读取处理），不碰桌宠视觉层。
- 二者后续各走一个独立分支、独立 PR。

本 spec 收敛两条互相独立的底层控制优化：

- **第一批（需求 1-3）：坐标点击命中不准**。真机会话 `workspace/2026-0710-0654-e4nfxlic`（ScienceDirect 的 Cloudflare 验证码页）暴露：智能体读缩放截图后用 `--viewport-coordinates-confirmed` 直接点，坐标落在 viewport 空间以外的比例位置，未命中真实控件。
- **第二批（需求 4）：复杂富文本编辑器输入错位**。真机现象：在飞书文档等自研富文本编辑器里，助手把正文内容**全部灌进标题**；react-antd / vue-element-plus 等标准控件页面则正常。根因是文本输入采用"DOM 白名单猜输入框 + 设值/整体选中"模型，无法泛化到自研编辑器。

## 需求

### 需求 1 - 坐标点击命中准确（消除"缩放图坐标 → viewport 坐标"的人工换算）

**用户故事：** 作为智能体，我想要「从截图上读出的坐标能被自动、准确地换算成网页真实点击坐标」，以便点击命中率不再依赖我手工判断缩放比例。

**背景（三坐标空间 / 两次缩放）：**

1. **viewport CSS px** —— 真正的点击空间（CDP `Input.dispatchMouseEvent` 使用）。
2. **截图 PNG（物理像素）** —— 扩展 `Page.captureScreenshot` 产出，尺寸 = `viewport × devicePixelRatio`。
3. **模型看到的图** —— host `resize_image` 在 Read 时把最长边压到 `_IMAGE_MAX_DIMENSION = 1280`，模型看到的是二次缩放后的图。

现状 CLI 换算公式本身正确（`viewport_x = image_x × viewport_width / from_image_width`，`screenshot_width` 约掉、与 DPR 无关），但它要求模型**主动**填对 `--from-image-width/height`（= ③ 的显示尺寸）。元数据只记录了 ①↔② 的缩放，不记录 ②→③ 的 1280 二次缩放，两层之间只能靠模型脑补，且存在 `--viewport-coordinates-confirmed` 这个易被误用的 footgun。

#### 验收标准

1. 当智能体对最近一次截图执行坐标点击时，如果坐标是从模型看到的截图上读出的，那么智能体**应该**显式使用 `--screenshot-coordinates`，CLI 再用元数据里的"显示尺寸"换算为 viewport 坐标，无需模型提供 `--from-image-width/height`。
2. 当截图产出时，扩展/CLI **应该**把"模型将看到的图的显示宽高（displayed_width/height）"写入截图元数据，保证与 host `resize_image` 的最终尺寸一致（即扩展侧就把最长边压到 ≤ 1280，避免 host 再缩一次造成第二段未知缩放）。
3. 当 devicePixelRatio ≠ 1 时，坐标换算结果**应该**与 DPR = 1 时一致（DPR 不得进入最终点击坐标）。
4. 当智能体使用裸 `--x/--y` 时，CLI **应该**始终把它解释为 viewport CSS px，不得因最近存在截图元数据而改变坐标空间；截图来源坐标必须显式使用 `--screenshot-coordinates`。
5. 当点击落点与期望目标不符时，现有 `--expect-text` 命中校验**应该**保持不变（点前校验、命中不符即取消）。
6. 坐标换算相关逻辑**应该**有单元测试覆盖（缩放比、DPR、缺元数据、显示尺寸=物理尺寸等分支）。

### 需求 2 - 截图与坐标空间的确定性（单一缩放阶段）

**用户故事：** 作为维护者，我想要「截图链路只有一个已知的缩放阶段」，以便坐标换算是确定性的、可测试的，不再出现"两段缩放叠加、其中一段对系统不可见"。

#### 验收标准

1. 当扩展产出截图时，返回图**应该**已缩放到 viewport CSS 空间且最长边 ≤ 1280（displayed 尺寸），并在响应里带 `displayed_width/height` 与 `viewport_width/height`。
2. 当 host `resize_image` 收到该图时，因其最长边已 ≤ 1280，**应该**不再二次缩放（模型看到的尺寸 = displayed 尺寸）。
3. 当 CLI 保存截图元数据时，**应该**记录 displayed 尺寸与 viewport 尺寸，供坐标换算直接使用。

### 需求 3 - 跨域 iframe 内控件的可点击性（原"已知限制"，已升级为第三批工作项）

> **状态更新**：本需求原定"后续单列、不承诺解决"。经复核，卡点不在能力天花板——CDP 已附着，点击侧 viewport 坐标本就能穿进跨域 iframe，缺的只是观察侧（content script 读不到跨域 frame DOM，而 CDP per-frame target 读得到）。故升级为第三批实做项：观察由需求 6.9 用 CDP 兜底，点击由需求 9.7 覆盖。下方原始记录保留。

**用户故事：** 作为智能体，我想要「能操作跨域 iframe（如 Cloudflare Turnstile）里的控件」，以便处理验证码等场景。

**现状限制：** `elementFromPoint` 只能拿到外层容器 div，拿不到跨域 iframe 内部控件；坐标点击落在外层 div 上，无法命中 iframe 内的真实复选框。此项作为**已知限制**记录，第一批不承诺解决，仅评估方向（如 CDP 按 frame 派发、`--iframe` 读后按 frame 坐标点击等）。

#### 验收标准

1. 当目标控件位于跨域 iframe 内时，系统**应该**给出可识别的反馈（而非静默"点中外层 div 却无效果"），便于智能体改用其他策略。
2. 跨域 iframe 内点击的完整支持**可以**留作后续需求，本文件仅记录现状与候选方向。

### 需求 4 - 复杂富文本编辑器的文本输入（通用输入模型，而非逐家适配）

**用户故事：** 作为智能体，我想要「在任意富文本编辑器里都能把内容输入到我实际点击的位置」，以便不再出现"正文全填到标题"这类错位，也不需要为每个编辑器（飞书、语雀、Notion、钉钉文档、ProseMirror、Slate、Quill、Lexical…）单独适配。

**背景（根因）：** `executeType`（`background.js` `findTextTarget`，约 4403 行）与 `executeFill`（约 3742 行）用同一套定位逻辑——若 ref 自身不是输入框，就在其内部 `querySelectorAll('textarea, input, [contenteditable="true"], .ProseMirror')` 取**第一个**可编辑节点，随后 `.value=` 或 `range.selectNodeContents(target)` 设值。两处缺陷叠加导致飞书翻车：

1. **白名单不认自研编辑器**：飞书文档正文不是标准 `input/textarea/[contenteditable="true"]/.ProseMirror`，选择器匹配不到正文。
2. **匹配不到就退而取"第一个"**：标题是规范的可编辑元素且在 DOM 前面，于是被选中，`selectNodeContents` 把标题整个选中 → 内容灌进标题。

方向性结论：**白名单/逐家适配不可持续**（编辑器种类多且会改版）。所有富文本编辑器的最大公约数是"监听聚焦元素上的真实 `beforeinput/keydown` 事件"，因此改为**光标驱动的输入模型**：把光标放到目标位置，再对聚焦元素派发真实键盘事件，让编辑器自己消费。

#### 验收标准

1. 当智能体在飞书文档（或任一自研 contenteditable 编辑器）正文输入时，内容**应该**进入正文光标处，**不得**落到标题或其他区域。
2. 文本输入**应该**以"当前光标/聚焦位置"为目标，通过 CDP `Input.insertText` + `Input.dispatchKeyEvent` 派发真实键盘事件，**不得**依赖"在 ref 内 querySelector 取第一个可编辑节点再设值"作为主路径。
3. 标准动作序列**应该**支持"先 `click`（真实点击落光标）再 `type`"：光标落在哪里就输入到哪里，绕开"哪个 DOM 节点才是正文"的判定。
4. 输入前**应该**有"聚焦位置守卫"：校验当前聚焦/光标所在元素是否落在期望目标区域（如 bounding box 匹配）；若焦点跳到非期望元素（如想输正文却聚焦在标题）则中止并给可识别反馈，而非静默写错位置。
5. 可编辑区的识别**应该**基于行为信号（`isContentEditable`、`role="textbox"`、`aria-multiline`、`contenteditable` 祖先等）而非标签白名单，使 `read` 快照能把自研编辑器正文暴露为可输入目标。
6. `read` 快照**应该**标注当前拥有光标/焦点的可编辑区，帮助智能体明确"往哪里输"。
7. 标准 `input/textarea`（react-antd / vue-element-plus fixtures）与现有 `click --ref → type/fill` 路径**应该**保持不回归。
8. 应新增一个"飞书式"复现 fixture（自研 contenteditable 正文 + 标题在前），锁死回归。

---

## 第三批（需求 5-9）：底层控制能力系统性加固

第三批来自对观察 / 动作 / 连接三层的系统审计，共收敛 33 条机制性缺陷。**编排原则：不逐控件适配，而是把缺陷收敛到少数通用机制**——统一等待、语义引擎、代际元数据、生命周期健壮性、能力补齐。总体架构收敛为「**两个引擎 + 一层兜底**」：

- **语义引擎**（需求 6）：用规范级 ARIA 计算替换手搓语义，认得准、穿透 shadow，处理"有语义"的绝大多数控件；
- **视觉引擎**（需求 1 坐标准确 + 需求 9 兜底）：截图 + 坐标，处理 canvas 等"无语义"控件；
- **引擎选择的诚实定位**：没有独立 router 组件——走 `read→click --ref`（语义）还是 `screenshot→click --x/y`（视觉）**由模型据快照标注（`needs_visual` 等）自行选择**，本质是给模型提示。为降低对模型判断的依赖，另在 **`click` 内部**做一个确定性兜底：ref 已解析到元素但点击失败/被遮挡时，自动用该元素 rect 回退到坐标点击（需求 9.10）。**不要把它写成"对所有站点自动分流"——那是模型行为，不是系统保证。**

> 边界诚实说明：
> - **可做但本批推进的**：跨域 iframe 内控件（Turnstile、嵌入支付、SaaS 组件）。点击侧 CDP viewport 坐标本就能穿进去；卡点在观察侧 content script 读不到跨域 frame DOM，而 CDP per-frame target 读得到——与 closed shadow 同类，纳入需求 6 的 CDP 兜底，**不再无限后延**（原需求 3 由"后续单列"升级为第三批工作项）。
> - **不可约长尾（不承诺根治）**：既无语义、视觉上也难精确操作的控件（canvas 内拖拽排序、复杂手势、WebGL），是全行业浏览器智能体的共同天花板，只能靠视觉引擎渐进逼近。

### 需求 5 - 统一的等待 / 就绪 / 超时框架（消除硬编码 sleep）

**用户故事：** 作为智能体，我想要「动作在元素真正可交互时才执行、页面真正就绪后才返回」，以便不再因动画/异步渲染中的瞬时状态而误失败或点错，也不必为此多轮 read→click 往返。

**背景（根因 A，牵连 6 条）：** 全链路用固定 `sleep` 冒充"就绪"，且动作无 auto-wait / 无重试：
- 动作 H1：点击前只一次性判可交互，元素在淡入/异步挂载中就 `return error("run read again")`，触发多轮往返。
- 动作 H5：`getElementCoords` 算完坐标，隔 `sleep(200)` 再用**旧坐标**派发 CDP 点击，元素移位即点空（时序竞态，区别于坐标换算）。
- 生命周期 D5：open/navigate 后 `sleep(300/500)` 即返回，无 load/networkidle，SPA 路由切换无信号；navigate 的 `complete` 监听有捕获旧文档的竞态。
- 生命周期 D1：CDP 命令无超时，页面挂起 → 链路死锁、控制层永久隐藏、tab 半死。
- 动作 M4：自定义下拉固定等 250ms，慢菜单选项未出现即报 `option_not_found`。
- 观察 #11：read 前只 `sleep(50)`，异步内容未渲染完就返回半成品快照。

#### 验收标准

1. 当执行 click/type/fill/select 等动作时，系统**应该**轮询等待目标可交互（可见、未被遮挡、rect 稳定），达成后才派发；仅超时（如 2–5s 可配）后才返回可诊断错误，**不得**一次判定即失败甩回模型。
2. 当派发坐标点击时，系统**应该**在派发**紧邻前**刷新/复核命中点，**不得**沿用数百毫秒前算出的旧坐标。
3. 当 open/navigate/点击触发导航时，系统**应该**以 CDP 生命周期事件（`load`/`networkIdle`/`readyState`）或主 mutation 静默判定就绪，SPA 路由用 `webNavigation.onHistoryStateUpdated` 感知，**不得**仅凭固定 sleep 返回。
4. 每个 CDP 调用与每个动作**应该**有超时上限；超时后系统**应该**主动 detach + 恢复控制层 + 返回带 `command_timeout` 码的结构化错误，**不得**静默挂起。
5. 自定义下拉/浮层的选项等待**应该**为"轮询到出现或超时"，**不得**固定睡眠后一次性查询。
6. 上述等待原语**应该**收敛为**单一可复用实现**（如 `waitFor(condition, timeout, poll)`），供各动作与就绪判定统一调用，**不得**各处散落硬编码 sleep。

### 需求 6 - 语义引擎：以规范级 ARIA 计算替换手搓语义（JS 路线，主措施）

**用户故事：** 作为智能体，我想要「任意控件的角色、名称、状态都被准确识别，包括 shadow DOM 与自定义组件」，以便不再因我方语义识别覆盖不全而看不到或看错控件——且这种覆盖是规范驱动的，不需要为每个组件库逐条补映射。

**背景（根因 B/G，牵连 7+ 条）：** 现状 `accessibility-tree.js` 手搓语义（`TAG_ROLE_MAP` / 手写 label / 手写 editable / 手写 role），凡不落进手搓模型的控件即翻车——这本身就是 case-by-case。通用出路是**在现有 content script 内 bundle 规范级 ARIA 库**（如 `dom-accessibility-api` 算 accname、`aria-query` 做 role 映射），本地打包符合离线约束；**模型接口零变更**（仍是 `read`/`click`），改的只是 read 的语义计算内脏。涉及缺陷：#1 shadow 不穿透、#3 checked/readonly 状态丢失、#4 忽略 aria-labelledby、#10 role 映射盲区（slider→textbox 等）、#2 视口外元素不入快照且无滚动标注、#5 canvas 静默漏掉、#7/#8 iframe 平铺丢位置且无法聚焦读取。

**关键定位：JS 规范库为主措施（替换手搓语义），非辅助；CDP AX 树仅作 closed-shadow 等极窄长尾的局部兜底，不整体迁移。**

#### 验收标准

1. 角色 / 可访问名 / 状态的计算**应该**由规范级 ARIA 库承担（覆盖 aria-labelledby/describedby、role 映射、checked/expanded/disabled/readonly/value），**替换**手写的 `TAG_ROLE_MAP` / label / role 逻辑，而非在其旁叠加。
2. 快照遍历**应该**穿透 open shadow root（含 slotted 内容），使 Web Components 内部控件可见。
3. 原生 checkbox/radio 的 `.checked`、输入的 `readonly` 等状态**应该**出现在主快照，**不得**只在专用 summary 里可读。
4. 库与遍历逻辑**应该**本地 bundle 进扩展（vite 构建），**不得**引入任何 CDN / 运行时联网依赖。
5. 模型侧接口在语义计算层面**应该**保持不变：CLI 动词、ref 的**不透明性**（模型只回传、不解析 ref 内容）、输出格式契约不变；本需求**不得**要求模型编写或执行任意 JS。（注：需求 7 会给 ref 内部编入 generation 并新增 `stale`/`binding_changed` 错误语义——ref 仍不透明，但"遇 stale 需重读"是模型侧新增行为，须在 skill header 中与本需求协调说明，避免两需求对"接口是否变化"表述打架。）
6. 视口外但已渲染的元素**应该**入快照并标注 `offscreen`（above/below）+ 相对滚动量，输出附 `scrollHeight`/`scrollTop`，使智能体能判断"是否需滚动"，**不得**静默丢弃并让智能体误判"无此元素"。
7. 无 aria-label 的 canvas / 大面积纯视觉区域**应该**作为占位节点入快照并标 `needs_visual`，提示改走视觉引擎（坐标点击），**不得**静默漏掉。
8. iframe 子树**应该**嵌入父树中 iframe 节点的位置（而非尾部平铺），跨帧可见性用 iframe 在顶层文档的 rect 裁剪；`read --ref frame_N:ref_M` **应该**能对 iframe 内子树聚焦读取。
9. **纯 JS 够不到、CDP 够得到**的场景（closed shadow DOM、跨域 iframe 内部结构）**应该**局部调用 CDP（per-frame target / AX）兜底读取，**不得**为此将整个观察层迁移到 CDP。跨域 iframe 由"后续单列"升级为本批工作项。
10. 性能：单次快照的语义计算**应该**限定在候选可交互/地标节点上，避免对全部文本节点做完整 accname 计算；**应该**设定明确性能预算——大页面（如飞书文档、大型 SPA）快照耗时 **P95 < 150ms**（基准以专门的大页面 fixture 度量），并作为 CI/回归指标，**不得**仅以"用户无感"的定性断言替代预算。

### 需求 7 - 代际 / 时效 / 归属元数据（消除状态静默过期）

**用户故事：** 作为智能体，我想要「ref、快照、截图、tab 绑定都带代际与归属标识」，以便过期或错配时被明确拦截，而不是悄悄操作到错误的元素或页面。

**背景（根因 C，牵连 3 条）：** #6 ref_id 跨页面重载静默复用，旧 ref 指向新页面错误元素且无报错；生命周期 D4 用户把绑定 tab 导航到别的站（如 docs→bank），无检测、不发 `binding_changed`，agent 继续操作非预期页；生命周期 D7 截图元数据文件无 tab/url/时间戳，多 tab 或导航后串味、永不过期。

#### 验收标准

1. 每次 content script 初始化**应该**生成 page-generation token，ref 编码为 `g<gen>:ref_N`；操作时 gen 不匹配**应该**强制报 stale 让智能体重读，**不得**静默解析到新元素。
2. 当已绑定 tab 发生跨 origin / 主文档导航时，扩展**应该**向 server 发 `binding_changed`（带新旧 URL）并在动作前置校验，**不得**让会话在用户导航后继续操作非预期页面。
3. 截图坐标元数据**应该**带 `tab_id` + `url` + `captured_at`；坐标换算前**应该**校验与当前绑定 tab 一致且未过期，不匹配则要求重新截图，**不得**跨 tab/导航复用旧元数据。
4. 快照**应该**附 `captured_at` + page-generation；`page_busy` 为真时 hint **应该**明确建议重读/等待。

### 需求 8 - 连接与生命周期健壮性（MV3 + CDP 附着一致性）

**用户故事：** 作为智能体与维护者，我想要「连接状态在 Service Worker 回收、debugger 抢占、并发命令下都保持一致，失败时给出可诊断反馈」，以便长会话不出现静默卡死与状态漂移。

**背景（根因 D，牵连 4 条）：** 生命周期 D2 MV3 SW 被回收，内存里的 poller/绑定确认/新标签追踪全丢；D3 `debuggerAttached` 与真实附着漂移，"另一个调试器已附加"无处理无诊断码、黄条反复拉锯；D6 同 tab 并发命令无序列化，光标/控制层/attach 竞态；D9 debugger 全程驻留，黄条长期不消失且互斥 DevTools。

#### 验收标准

1. poller / 绑定确认 / 新标签追踪等瞬态**应该**持久化到 `storage.session` 并在 SW 冷启动 rehydrate，**不得**因 SW 回收静默丢失导致任务卡"进行中"或新 tab 不被接管。
2. `attachDebugger` **应该**在 attach 前用 `chrome.debugger.getTargets` 校验真实附着态（不只信内存 Set），并捕获 already-attached 映射为诊断码（如 `debugger_taken_over`）。
3. `onDetach` **应该**区分 `reason`（用户取消 / target 关闭 / 被 DevTools 替换）并上报 server + 提示模型暂停，**不得**只删 Set 后静默重连造成黄条拉锯。
4. 同一 tab 的命令**应该**按 tabId 串行执行（per-tab 队列），**不得**并发交错导致控制层/attach 竞态。
5. debugger **应该**在命令批处理结束或 idle 后主动 detach（下条命令再懒附着），或在 UI 明确告知调试态由 Blade 占用，减少黄条长期驻留与 DevTools 互斥。

### 需求 9 - 视觉引擎兜底、缺失动作能力与错误诊断

**用户故事：** 作为智能体，我想要「hover 菜单、组合键、原生弹窗、容器滚动、下载、多标签这些常见交互都能处理，无语义控件有视觉兜底，失败有可区分的诊断」，以便复杂流程不再整条不可达或静默失败。

**背景（根因 E，牵连多条）：** 动作 H2 无 hover（hover 菜单不可达）、H3 key 不支持组合/修饰键且字母 keyCode 错、H4 原生 alert/confirm/prompt/beforeunload 无处理会挂起、M3 scroll 无法在页内可滚容器按增量滚且不派发 wheel、M5 点击触发的下载无跟踪、M1 iframe 点击用不可信合成事件、M2 type 无校验/不保证聚焦、L1/L2 click 与自定义 select 无生效校验；生命周期 D8 多标签不可寻址（会话只能操作单一活动 tab）、D10 chrome:// 等受限页静默失败、错误无诊断分类。

#### 验收标准

1. 系统**应该**提供 hover 动作（CDP `mouseMoved` 移动并停留），使 hover 触发的菜单/子菜单可展开后再操作。
2. key 动作**应该**支持修饰键位掩码与组合键（Ctrl/Cmd/Shift/Alt + 键），维护正确 VK 映射，对可打印字符补 `text`，**不得**把 `"Ctrl+A"` 当字面量算出乱码 keyCode。
3. 原生 JS 弹窗**应该**经 `Page.javascriptDialogOpening` 监听 + `handleJavaScriptDialog` 按策略应答，并把弹窗文案回传模型，**不得**静默阻塞挂起。
4. scroll **应该**支持对指定容器 ref 做增量滚动，并能在坐标点派发 CDP `mouseWheel`，**不得**只能 `scrollIntoView` 或滚窗口。
5. 点击触发的下载**应该**经 `chrome.downloads` 事件跟踪并回传结果（是否开始/文件名/完成）。
6. 无 AX 语义的目标（canvas 等）在快照中**应该**被标注 `needs_visual`，供模型选择走视觉引擎（截图 + 坐标，复用需求 1 的坐标准确性）。**这是给模型的提示，不是系统自动分流**；确定性兜底见 9.10。
7. iframe 内点击**应该**尽量走 CDP 可信事件（带 frame 坐标换算），并覆盖**跨域 iframe**（CDP viewport 坐标由浏览器 hit-test 路由进 frame，配合需求 6.9 的跨域 iframe 观察）；type 动作**应该**补读回校验、无 ref 路径先确认/建立聚焦。
8. status **应该**返回会话组内全部 tab 列表，CLI **应该**支持 tab 选择/切换/关闭，server 支持按 tab_id 路由命令。
9. open/navigate 到 chrome:// 等受限页**应该**前置拦截并返回专用码（如 `restricted_url`）；attach/executeScript 在受限页失败**应该**识别并映射诊断码，**不得**返回无诊断价值的生错误。
10. **`click` 内部确定性兜底**：当 ref 已解析到真实元素、但点击被判失败或被遮挡时，系统**应该**自动用该元素的 rect 回退为坐标点击（并保留 `--expect-text` 命中校验），**不得**直接报错甩回模型让其手动改用坐标。这是唯一不依赖模型判断的引擎间兜底。

## 非目标

- 不改桌宠 2.0 的视觉层、入口、气泡、结果卡等（属 `260708-browser-assistant-pet-v2`）。
- 不重写 1.0 的连接 / 绑定 / 会话链路。
- 第一批不承诺攻克 Cloudflare Turnstile 等需人类视觉判断的验证码。
