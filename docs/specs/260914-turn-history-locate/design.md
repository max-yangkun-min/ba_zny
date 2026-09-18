# 设计文档：长会话历史发言定位（#2722）

## 架构概览

```mermaid
flowchart LR
  subgraph py[Python server]
    IDX["GET /turn-index<br/>用户发言目录"]
    TURNS["GET /turns?from_entry_id=<br/>定位窗口"]
    PROJ[ProjectionBuilder<br/>同一份分支投影]
    IDX --> PROJ
    TURNS --> PROJ
  end
  subgraph gw[网关]
    NGX["nginx: 带 from_entry_id 的 /turns<br/>与 /turn-index 都交给 Python"]
  end
  subgraph sdk[agent-client]
    REST["getSessionTurnIndex<br/>getSessionTurnsPage({fromEntryId})"]
    SESS["AgentSession.locateEntry<br/>loadTurnIndex"]
  end
  subgraph react[agent-react]
    HOOK["useTurnNavigation<br/>滚动 / 加载态 / 高亮 唯一实现"]
    RAIL["TurnNavRail"]
  end
  subgraph web[内置 Web]
    STORE["session-store.locateHistoryWindow"]
    ML["MessageList（虚拟列表）"]
  end
  NGX --> py
  IDX --> REST --> HOOK
  TURNS --> SESS --> HOOK
  HOOK --> RAIL
  STORE --> HOOK
  HOOK --> ML
```

## 服务端

### 目录：`GET /api/sessions/{session_id}/turn-index`

```json
{ "session_id": "...", "items": [{ "entry_id": "...", "preview": "...", "created_at": "..." }] }
```

- 与 `/turns` **同一份** `ProjectionBuilder.from_history`（同一个 `branch_tip`），所以
  `entry_id` 就是 `/turns` 的 `turn_id`，可直接当 `before` 游标；没有第二套消息模型。
- 只列根循环里渲染成用户发言的轮：`role == "user"`，以及带 `ask_user_answer` 块的轮
  （消息列表把它渲染成用户消息，entry id 是那一轮的 `turn_id`）。子循环发言不进目录。
- 内部提示按**未截断**的全文判定后排除（判据与前端 `isHiddenInternalMessage` 逐条对应）。
  超长发言被外部化成 `__FILE__:` 引用时按单条读回正文（`JsonlHistoryStore.read_externalized`），
  其余条目不为 IO 付代价；纯图片发言保留，标题回空串。
- 非原生恢复路径会把同一个回答写成「标记 + 紧随其后的同内容用户消息」，目录做相邻去重、
  只留后者（前者没有对应行）。判据是**逐字**相等，与客户端 `materialize()` 完全一致：
  只差空白时客户端两行都渲染，目录就必须两条都列，否则会有一行点不到。
- 同步 handler：FastAPI 放线程池，不占事件循环。不做缓存——缓存要跟着历史失效，收益不抵复杂度。

### 定位：`GET /api/sessions/{session_id}/turns?from_entry_id=`

- 复用现有 handler 与响应类型（`SessionTurnsPage`），**只改切片起点**：命中当前分支投影里
  `turn_id == from_entry_id` 的那一轮，`start = anchor`、`end = len(turns)`，窗口即「目标到最新」。
- `next_before = page[0].turn_id if start > 0`：窗口首条就是目标本身，所以继续往上滚时
  `before=<目标>` 恰好接回原有分页语义（`before` 是排他的）。
- 错误：同时给 `before` 与 `from_entry_id` → 400 `invalid_history_query`；目标不在当前分支但
  存在于本会话历史（`JsonlHistoryStore.entry_exists`）→ 409 `entry_not_in_branch`；完全未知 → 404
  `entry_not_found`。都不返回空窗口——空窗口会被前端当成「这段历史就是空的」。
- 定位窗口必须**包含目标及其后的最新消息**（验收要求）：列表不会在目标之后留一段取不到的空白。
  试过给窗口加上限（目标之后最多 `limit` 轮），但那样会砍掉尾段、而 `next_before` 只能往上翻，
  被砍掉的那段没有加载路径——所以不加。一次定位的响应因此可能比一页大，这是这条接口的取舍。

### 网关分流

标准镜像里 `GET /turns` 归 Go。本方案最初把带 `from_entry_id` 的请求整条交给 Python，
理由是「Go 不认识 `from_entry_id`，认领就会按『没有这个参数』返回最新一页」。

**该分流已被 #2865 取消**：定位的切片与校验（含 404 / 409 / 400）已搬进 Go handler，
`route.pythonQueryParam` 机制本身随之删除，`/turns` 全形态归 Go。下面保留原始设计，
仅作为当时取舍的记录：

- ~~`ownsRouteIn` 遇到带该参数的请求不再认领，`ba serve` 与开发网关自动回落 Python~~。
- ~~生成 nginx 时给该路由单独一个变量 `$ba_sessions_turns`~~，以及配套的 `map $args`。

当时选择分流的真正代价在 #2865 里被量化：定位请求落在「运行结束 / 重连补数」的对账路径上，
每次都触发 Python 侧的全量投影构建（#2103），且会话越长越慢——恰好抵消了定位本身的价值。

- `turn-index` 仍不进 Go 路由表，按 `/turn-commands` 的既有做法落回 nginx 的 `/api/` 前缀。
  定位搬进 Go 后，目录与定位分别由 Python 和 Go 实现，两侧对「哪些轮可导航」的判据必须保持一致。

两侧都由同一张路由表推出来，Go 单测钉住「带参数的请求回落 Python」，Python 侧钉住生成产物里的
那条 map 规则与 location，改路由时不会静默退化。

## 客户端

### agent-client（数据层）

- `getSessionTurnsPage(sessionId, { limit?, before?, fromEntryId? })`：`fromEntryId` → `from_entry_id`。
- `getSessionTurnIndex(sessionId)`：目录（snake_case → camelCase），不新增独立资源类型。
- `AgentSession.locateEntry(entryId)`：复用 `replaceFromHistory` 的既有提交路径（作废在途旧分页、
  timeline epoch 守卫、队列串行、失败恢复游标），只是把取数换成按 `entryId` 定位；返回
  `boolean` 表示这次定位有没有落地。过期判断只有**一个流水号**（`locateToken`）：发请求时记一格，
  回来时号变了就丢弃（用户改选 / 切会话 / rewind）。它的 `AbortController` **只服务定位**，
  不与权威刷新共用——共用会让"运行刚结束时点一下侧栏"把终态对账也中止掉。
- `AgentSession.loadTurnIndex()`：拉目录，不缓存（刷新时机由调用方决定）。

**权威刷新不记"用户想看哪段"**：运行结束、重连补数、`is_running=false` 的修正、翻页之后的对账
一律走 `refreshAuthoritativeHistory()`，规则只有一条——`from_entry_id = 当前窗口第一条 turn_id`，
窗口空就按最新一页；那条已经不在分支上（404 / 409）时回落最新一页。窗口本身就是"用户在看哪段"
（首屏是最新一页，向上翻页 / 定位之后首条就是用户滚到的位置），所以不需要意图、锚点、已落地锚点
这些状态。#2722 说的"仅保留必要的请求过期判断"就是上面那一个流水号。

### agent-react：`useTurnNavigation`

定位时序的**唯一实现**，内置 Web 与 SDK 共用同一份：

| 输入 | 说明 |
|---|---|
| `sessionId` | 会话变化即作废在途结果、目录与高亮 |
| `getLoadedEntryElement(entryId)` | 已加载窗口里目标行；没加载返回 null |
| `locateEntry(entryId)` | 一次定位请求，返回是否落地 |
| `loadTurnIndex?()` | 目录来源；不传就不请求目录 |
| `fallbackItems?` | 没有目录来源时的兜底条目（分享页） |
| `revealEntry?` | 虚拟列表：让宿主把目标行挂出来 |
| `beforeSeek?` | 开始定位前宿主放弃自己的滚动控制 |
| `reloadKey` | 目录刷新信号：**最新一条**用户发言 |
| `rewriteKey` | timeline 被**外部**整体重写：旧目录当场丢掉 |

`selectEntry` 的时序：

1. 记请求号、清上一条错误、把选中态给目标，调 `beforeSeek`。
2. 行已在 DOM → 滚动 + 高亮，结束（不发请求）。
3. 否则置加载态，发**一次**定位请求。
4. 成功后走帧循环（上限 20 帧，前台约 0.3 秒）：每帧重查目标行，没有就让宿主 `revealEntry`
   再挂一次；用帧数而不是墙钟，后台标签页的 rAF 被节流时不会停很久。
5. 找到 → 滚动 + 高亮（先摘掉上一行的高亮再换）；找不到或失败 → 可重试提示 + 重新拉目录，
   **不动滚动位置**（滚错比不滚更糟）。
6. 请求号过期（会话切换、timeline 重写、点了下一条）→ 丢弃结果，不 setState、不滚动。

高亮类名 `blade-turn-nav-flash`：agent-react 的 `style.css` 与内置 Web 的 `app.css` 各有一份
（内置 Web 只加载 app.css），减少动效时保留静态高亮。

**`rewriteKey` 必须只由外部改写推进**：定位本身也会换窗口，**不能**拿"窗口世代"当这个信号：
那会把正在进行的定位当场作废（点了没反应，要再点一次）。内置 Web 因此在 store 里单独记
`historyRewriteRevision`（只有 `reloadSessionHistory` 推进——rewind / checkout / 修复重载都
走它），SDK 用会话的 `rewind` 事件。

**目录新鲜度**只认最新一条用户发言（`latestUserSpeechEntryId`，SDK 取投影轮、内置 Web 取渲染后的
消息，同名同判据、互相注释指明）：往前翻页补进的更早发言不改变目录的结尾，用「窗口里全部发言」
当信号会把正在进行的定位判成过期。目录刷新失败保留同一会话上一份可用目录；timeline 重写则当场清空。

### 内置 Web 接线

- `session-store.locateHistoryWindow(id, entryId)`：走 `queueHistoryReplace` 的自定义 loader，
  成功后整窗替换 + 游标换成目标；失败恢复原游标（`catch` 返回 false）。
  刻意不复用 `startHistoryLoad` 的 403/404 处理：定位的 404 是「这条发言找不到」，
  不是会话不可读，按那套处理会把用户踢出正常会话。
- `MessageList`：目录条目是轨道的数据源（`id` 用稳定 `entry_id`，不再是渲染期分配的
  `chat-turn-N`）；`revealEntry` 借虚拟器把目标行挂出来；`beforeSeek` 停掉「新轮置顶动画」和
  「跟随到底」；刻度轨的选中态优先用视口测量（换算成用户发言 entry id），没有测量结果时用
  选中/最后一条。分享页不请求目录，用窗口推出的兜底条目。
- 删掉只为旧导航服务的 `handleSelectTurn` / `animateScrollToTurn` 与三个滚动时长常量。
  `?turn=` 深链走的 `scrollToEntryKey` 路径不动，仍是它的唯一入口。

## 测试策略

- **Python**：目录的顺序 / 过滤（子循环、内部提示、纯图片、回答去重）/ 外部化读回 /
  不物化工具结果；定位窗口、会话首条时 `next_before=None`、未知目标 404、旧分支 409、
  两个参数同给 400。
- **Go**：`/turns` 的定位窗口、400/404/409、翻页衔接，以及与 Python handler 的逐字段
  parity；`turn-index` 不被 Go 认领且请求真的落到 Python。
- **Go（#2865 后）**：生成产物里不再有 `$ba_sessions_turns`，turns 的 location 走共用方法
  map；定位请求不再转发 Python。
- **Python（部署）**：Python 仍注册 `turn-index`（定位实现保留作为直连 uvicorn 部署的路径
  与 parity 参照）。
- **agent-client**：分页/定位的参数透传与窗口替换路径；权威刷新按当前窗口首条取窗口、
  窗口首条不在分支上（404）时回落最新一页。
- **agent-react**：hook 的完整时序（已加载直接滚不发请求、未加载一次请求后滚、失败可重试且重拉目录、
  行始终没挂出来按失败处理、连点作废前一条、会话切换丢弃在途、rewind 当场丢目录、刷新失败保留旧目录、
  没有目录来源只用兜底条目）；轨道组件（少于两条不渲染、聚焦展开、提示与重试）。
- **内置 Web**：轨道条目来自目录（含窗口外发言）、点已加载只闪不请求、点未加载一次定位请求 +
  加载态、失败保留窗口并可重试、分享页不请求目录。

## 风险与取舍

- **目录是整段投影**：一次目录请求的 CPU 与一次 `/turns` 同量级（都不物化外部化结果），
  只在会话打开、新发言、timeline 重写时发生。相比「客户端循环翻页找目标」是净减少。
- **定位会缩短窗口**：定位后窗口从目标开始，之前的发言要靠继续上滚按 `before` 拉回。
  这是「一次请求到位」与「保留全部已加载历史」之间的取舍，验收标准选了前者。
- **分享页没有目录接口**：用整份加载的窗口推条目；长会话不适合这种推法，但那不是分享页的形态。
- **目录不缓存**：宁可多拉一次目录，也不让旧分支的 entry id 在 rewind 之后继续可点。
