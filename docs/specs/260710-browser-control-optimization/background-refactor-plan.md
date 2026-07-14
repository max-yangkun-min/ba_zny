# background.js 模块化拆分方案（第三批前置 · task 10.5）

## 目标与约束

- **纯重构，行为不变**：不改任何逻辑，只拆分文件，让第三批（waitFor 全局铺开、gen token 渗入 ref、per-tab 队列、语义引擎等）能落在各自模块，避免任务 11-16 交叉改同一文件导致 merge 地狱。
- **先补安全网再动刀**：拆分前先对现有行为补契约测试（见文末"安全网"），每步拆分后跑通再进行下一步。
- **保持 ES module**：现状已是 ES module（`import ./config.js` / `./ba-client.js`，manifest `service_worker type:"module"`），MV3 支持模块化 SW，直接 `import`/`export` 即可，无需打包成单文件。
- **不扩大改动面**：本任务只搬函数、建 import/export，不顺手改逻辑；任何行为变更都属于后续需求任务。

## 现状盘点（背景 4762 行）

- 顶层可变状态 12 处：`ws/wsState/authedUser/reconnectDelay/heartbeatTimer/reconnectTimer`（连接）、`bindings/groupAssistantContexts/tabToAssistantGroup`（绑定）、`debuggerAttached`（CDP）、`pendingNavigationActions/pendingOpenedTabCandidates/pendingBindAcks`（打开新页/绑定确认）、`botBaClient/botBaClientServerUrl/botTaskPollers`（网页内助手任务）。
- 监听器 8 个：`action.onClicked`、`tabs.onActivated/onUpdated/onCreated/onRemoved`、`webNavigation.onCreatedNavigationTarget`、`runtime.onMessage`、`debugger.onDetach`。
- 入口：`runCommand` switch 分发 14 个 tool → `execute*`；启动 `connect()`。

## 目标模块树

分层依赖，低层不反向依赖高层。`src/bg/` 下新建：

```
background.js                 ← 仅入口：注册监听器 + connect() 启动（~120 行）
src/bg/
  util.js         (L0)  sleep、parseFrameRef、isControllableUrl、isWaitingForFinalUrl、常量
  state.js        (L0)  可变状态的封装持有者（见"状态封装"一节）——解决 ES module 不能跨模块重赋值
  cdp.js          (L1)  attachDebugger / detachDebugger / cdp + debugger.onDetach   ★需求5/8 落点
  auth.js         (L1)  getConfig / login / refresh / logout / saveAuth
  connection.js   (L1)  ws 连接 / 心跳 / 重连 / send / bindAck 等待   ★需求8 落点
  indicators.js   (L2)  控制层与光标：show/hideIndicators、updateCursor、hideForToolUse…（叶子，纯 tabs.sendMessage）
  sidepanel.js    (L2)  side panel / overlay 同步：notifySidePanelStateChanged、sync*、openSidePanelForGroupTab…
  binding.js      (L2)  会话-tab 绑定 + 助手组 + 打开新页跟踪   ★需求7(binding_changed)/8(storage 持久化) 落点
  bot-task.js     (L2)  网页内助手任务轮询：getBotBaClient、startBotTaskPolling…   ★需求8(poller 持久化) 落点
  observe.js      (L3)  executeReadPage / fallbackReadPageSnapshot / executeScreenshot / executeIntent + 合并/截断   ★需求6 桥接、需求1 截图元数据 落点
  actions/        (L3)  见下方细分   ★需求5/9 落点
  router.js       (L4)  handleExecute / normalizeResult / inferErrorCode / runCommand 分发   ★需求8(per-tab 队列)/9(错误码) 落点
```

`actions/`（现状 1927-4731 约 2800 行，必须细分，否则单文件仍超标）：

```
src/bg/actions/
  geometry.js   视口/坐标/命中：getViewportMetrics、hitTestPoint、validateCoordinateClickTarget、
                resolveViewportPoint、coordinateEpoch*、各 dragPath 计算、getDragOrderSignature*   ★需求1 坐标换算 落点
  cursor.js     moveCursorToRef / moveCursorToUploadTarget / moveCursorToFocusedElement
  click.js      executeClick、rejectIfBladeOverlayAt、getElementCoords   ★需求5(auto-wait)/9.10(click 内兜底) 落点
  drag.js       executeDrag、performCdpDrag、performDomPointerDrag、dispatchHtml5DragEvent
  upload.js     executeUpload、clearUploadedInput、isSafeUploadPath
  select.js     executeSelect
  fill.js       executeFill    ★需求4(光标驱动输入) 落点
  choose.js     executeChoose、findChoiceCandidatesAcrossFrames、findChoiceCandidatesInFrame
  type.js       executeType、executeKey   ★需求4/9(组合键) 落点
  navigate.js   executeNavigate、executeNewTab、executeScroll   ★需求5(就绪判定)/9(容器滚动) 落点
```

拆完每个文件目标 < 400 行（`geometry.js`/`binding.js` 可能到 ~600，仍远小于 4762）。

## 函数 → 模块归属表

| 模块 | 函数 / 状态 | 现行号 |
|---|---|---|
| util | sleep、parseFrameRef、isControllableUrl、isWaitingForFinalUrl、HEARTBEAT/RECONNECT/TTL 等常量 | 46-51,68,1214,1227,1927 |
| state | 12 处顶层可变状态（封装为持有者） | 53-66,947-949 |
| cdp | attachDebugger、detachDebugger、cdp、debugger.onDetach、debuggerAttached | 63,1590-1620,1617 |
| auth | getConfig、apiUrl、authExpiresAt、normalizeAuthPayload、saveAuth、launchWebAuthFlow、loginWithBA、refreshAuth、logoutFromBA、authedUser | 55,138-282 |
| connection | wsEndpoint、send、connect、disconnect、scheduleReconnect、startHeartbeat、stopHeartbeat、bindAckKey、waitForServerBinding、resolveServerBinding、rejectPendingBindAcks(ForTab)、ws/wsState/reconnect*/heartbeat*/pendingBindAcks | 53-58,66,625-802 |
| indicators | showIndicators、hideIndicators、showStaticIndicator、updateCursor、setCursorDragging、setAgentIntent、clearAgentIntent、hideControlLayer、showControlLayer、hideForToolUse、showAfterToolUse | 1554-1589 |
| sidepanel | notifySidePanelStateChanged、syncBotOverlayForActiveTab/ForTab、syncSidePanelForActiveTab、closeSidePanelForWindow、openSidePanelForGroupTab、getSidePanelKeepOpenContext | 70-137,283-311,459-557 |
| binding | buildBrowserRuntimeContext、load/saveBindings、load/saveGroupAssistantContexts、buildRegisterBindings、contextForGroupTab、ensureGroupAssistantContext、getCurrent/ForTab GroupAssistantContext、updateGroupAssistantSession、findGroupAssistantContextBySession、restoreSessionTab、removeTabFromAssistantGroup、setLocalBinding、removeLocalBinding、userUnbind、bindSessionToTab、pendingNavigation 全组、maybeAttach*、attachOpenedTabToSessionGroup、ensureTabGroup、bindings/groupAssistantContexts/tabToAssistantGroup/pendingNavigationActions/pendingOpenedTabCandidates | 18,313-624,872-945,1148-1343,1532 |
| bot-task | getBotBaClient、getBotSessionForTab、ensureBotSessionForTab、extractLatestAssistantText、findLastBotAskUser、stopBotTaskPolling、stopBotTask、startBotTaskPolling、botBaClient/botBaClientServerUrl/botTaskPollers | 947-1146 |
| observe | executeScreenshot、executeIntent、executeReadPage、fallbackReadPageSnapshot、rewriteFrameRefsInContent、limitMergedPageContent、mergeReadSummaries | 1621-1926 |
| actions/* | 见上方 actions 细分（1927-2245、2246-3299、3300-3440、3441-3717、3718-3907、3908-4408、4409-4568、4569-4630、4631-4732） | 1933-4732 |
| router / 入口 | ACTION_TO_TOOL、handleExecute、normalizeResult、inferErrorCode、runCommand、全部 chrome.* 监听器、connect() 启动 | 83-137,804-870,1345-1359,4733-末尾 |

## 状态封装（本次重构的唯一技术难点）

ES module 的导入绑定是只读的：`import { bindings }` 后不能在别的模块 `bindings = {}`。而现状里 `loadBindings()` 用 `bindings = ...` **整体重赋值**，`ws = new WebSocket()`、`wsState = "..."`、`authedUser = ...`、`reconnectDelay = ...` 同理。处理规则：

- **Map/Set/对象只做原地增删改**（`.set/.delete/.clear`、`obj[k]=v`）的状态：直接从所属模块 `export`，其它模块 import 后原地改即可（`debuggerAttached`、`botTaskPollers`、`pendingNavigationActions/OpenedTabCandidates/BindAcks`、`groupAssistantContexts`、`tabToAssistantGroup`）。
- **会被整体重赋值的原始值/对象**（`ws`、`wsState`、`authedUser`、`reconnectDelay`、`heartbeatTimer`、`reconnectTimer`、`bindings`）：不能裸 export。收进 `state.js` 的持有者对象并配 getter/setter，例如：
  ```js
  // state.js
  export const conn = { ws: null, wsState: "disconnected", reconnectDelay: RECONNECT_MIN_MS, ... }
  export const auth = { user: null }
  export const bindingState = { bindings: {} }   // load 时 bindingState.bindings = {...}
  ```
  各模块通过 `conn.ws = ...` / `bindingState.bindings` 读写，规避重赋值限制。
- 这一步是重构中**最容易引入行为差异**的地方，务必配合安全网逐个验证。

## 循环依赖处理

- **connection ↔ binding**：`connect()` 里调 `buildRegisterBindings()`（属 binding），而 binding 的 `bindSessionToTab/send` 又依赖 connection 的 `send`。解耦：`send` 放 connection（低层），`buildRegisterBindings` 放 binding（高层），connection 在需要时通过参数/回调拿注册数据，或由 router 在 `connect` 成功回调里调 binding——避免 connection 直接 import binding。
- **indicators** 被 observe 和 actions 共用：它是叶子（只发 `tabs.sendMessage`），不 import 任何业务模块，无循环风险。
- **cdp** 被 observe/actions 共用：同为低层叶子（只依赖 util/state），无循环。

## 迁移顺序（每步独立可跑、可回滚）

按"叶子先行、入口最后"，每步一个小 PR 或一个 commit，拆完即跑安全网：

1. `util.js` + `state.js`（抽常量、纯函数、状态持有者）——最底层，风险最低。
2. `cdp.js`、`auth.js`（依赖少、边界清晰）。
3. `connection.js`（连接/心跳/bindAck）。
4. `indicators.js`、`sidepanel.js`（UI 叶子）。
5. `bot-task.js`。
6. `binding.js`（最大的业务簇，状态最多，重点验证）。
7. `observe.js`。
8. `actions/geometry.js` → `cursor.js` → 各 `execute*`（click/drag/upload/select/fill/choose/type/navigate）。
9. `router.js` + 瘦身后的 `background.js` 入口（只剩监听器注册 + connect）。

> 顺序原则：先搬被依赖多、逻辑独立的低层（util/cdp/connection），最后处理 router 与入口；binding 因状态最密集放在中段并单独重点回归。

## 安全网（拆分前必须先建）

现状扩展测试仅 `tests/*.test.mjs`（sidepanel-smoke 等），覆盖不足以保重构安全。拆分**开工前**先补：

- **命令分发契约测试**：对 `runCommand` 的 14 个 tool 各构造一次调用，断言分发到正确 execute、错误路径（无 tabId、unknown tool）返回既有结构。
- **纯函数快照测试**：`parseFrameRef`、`normalizeResult`、`inferErrorCode`、`validateCoordinateClickTarget`、`mergeReadSummaries`、`limitMergedPageContent`、坐标换算等无副作用函数，用现有输出打快照。
- **状态封装回归**：针对 load/save bindings、连接状态迁移、debuggerAttached 增删，验证封装前后行为一致。
- 每步迁移后跑：`node --check`（各文件）、`pnpm --filter @blade/browser-extension typecheck`、`build`、上述测试。

## 执行进度与对原方案的修正（截至当前 checkpoint）

分支 `feat/browser-control-optimization`（**基于 pet-v2**，非 main——pet-v2 才有扩展的最新代码；main 落后 ~1845 行但缺陷同在）。已完成 7 个模块，`background.js` **4762 → 4196 行**，每步 node --check + 新模块单测 + 全量回归（smoke/bot-overlay）+ tsc 全绿，累计 64 项模块单测。

已抽离：
```
src/bg/ util.js  cdp.js  auth.js  connection.js  indicators.js  geometry.js  observe.js
        actions/navigate.js
```

**执行中对原方案的修正（重要，续做者按此）：**

1. **行号已失效**：上文"函数归属表"的行号来自更早快照，会随每步抽离漂移。定位一律用**函数名 grep**，不要信行号。
2. **auth.js 只放无状态助手**：`getConfig/apiUrl/authExpiresAt/normalizeAuthPayload/saveAuth/launchWebAuthFlow` 已抽；`loginWithBA/refreshAuth/logoutFromBA` 因重度回指 connection/binding/sidepanel，属**编排层**，留 background，最后随 router 处理。
3. **connection.js 分两步**：自包含的 **bindAck 子系统已抽**（pendingBindAcks + 5 函数，Map 不重赋值无需持有者）；**传输层 + conn 状态持有者（ws/wsState/authedUser/reconnectDelay/heartbeatTimer/reconnectTimer，~50 处 conn.\* 迁移）是风险段，延后**。
4. **`authedUser` 归属修正**：它在 connect/disconnect 里读写，属 **conn 状态**（不是 auth），随 connection 传输层进持有者。
5. **geometry.js 已播种 `getViewportMetrics`**（observe 与 actions 共用）；其余几何/命中/坐标数学助手散落，随 actions 抽 cursor/drag 时归位。
6. **actions 必须先抽公共依赖**：`executeScroll`→`moveCursorToRef`、`executeKey`→`moveCursorToFocusedElement`、click/drag→hitTest/坐标数学。**顺序：先 cursor 助手 + geometry 剩余，再 click/drag/form/text/scroll/upload。** navigate.js 因无此依赖已先抽。
7. **smoke 测试维护**：`sidepanel-smoke.test.mjs` 有大量对 `background` 源码字符串的断言。代码搬到 src/bg 后，这些断言改用已引入的合并源码变量 `backgroundModules`（= background + 递归读 src/bg/**/*.js）。每抽一个模块跑一次 smoke，命中即改。

**剩余顺序**：① cursor 助手 + geometry 剩余 → ② actions 各子模块 → ③ binding.js（binding 状态持有者，风险）+ bot-task/sidepanel → ④ connection 传输层（conn 持有者，风险）→ ⑤ router.js + 瘦身入口。

## 与第三批的衔接（拆完即可并行开工）

| 第三批任务 | 落在拆分后的模块 |
|---|---|
| 需求 5 waitFor / 超时 | `cdp.js`（CDP 超时）、`actions/click.js` 等（动作前 auto-wait）、`navigate.js`（就绪判定） |
| 需求 6 语义引擎 | 主要在 `accessibility-tree.js`（content script，独立）+ `observe.js` 桥接 |
| 需求 7 gen/binding_changed | `binding.js`（binding_changed）、observe/cdp（ref gen）、CLI 侧 |
| 需求 8 SW 持久化 / 附着校验 / per-tab 队列 | `bot-task.js`+`binding.js`（storage.session）、`cdp.js`（getTargets 校验）、`router.js`（队列） |
| 需求 9 缺失能力 / 错误码 / click 兜底 | 各 `actions/*`、`router.js`（错误码） |

拆分后这些任务落在**不同文件**，可独立分支、并行推进，不再相互阻塞。
