# 线上诊断报告 · 192.168.130.220（`v2610.0.0-beta.70` + 8 worker）

> 采样时间：2026-09-15 02:04–02:34 UTC（30 分钟）
> 采样 commit：`b281d4e27`（`v2610.0.0-beta.70`）
> 环境：`production-app`，24 核 / 94G / PostgreSQL（`max_connections=200`）/ 部署目录 `/opt/box-deploy`
> 版本变更：`beta.69` + 1 worker → `beta.70` + 8 worker（本次诊断在同一批次内完成）

## 0. 结论摘要

| # | 卡点 | 严重度 | 性质 |
|---|---|---|---|
| 1 | 跨 worker `turn:events` 投递确认 100% 超时（30s 阈值） | **高** | 实现缺陷，可复现 |
| 2 | 轮询端点 90% 耗时花在解析地址与读 token 上 | 中 | 设计重，可缓存 |

**已排除**：`chrome-headless` 占用（54 进程 / 625% CPU）——那是沙盒内智能体正常执行任务，不计入服务端卡点。同时它也不是本次 8 worker 变更引入的。

规模基线：**12.4 QPS**（峰值 26.6）、22 个活跃会话、10 个在线用户、20 个沙盒容器、147 个容器总计、75 个运行中容器。

---

## 1. 卡点一 · 跨 worker 投递确认 100% 超时

### 现象

30 分钟窗口内 `routed turn delivery acknowledgement timed out` 告警共 **6095 次**（日志行 12190，每条重复一次），平均**每 0.3 秒一次**。

阈值是 `_ROUTED_DELIVERY_ACK_TIMEOUT = 30.0`（`server/src/blade_agent/server/socket_session_route_proxy.py:15`），**每一次超时都是请求实打实等了 30 秒**。按 30 分钟窗口计，累计无效等待 **≥ 50 小时**。

### 触发点

```
server/src/blade_agent/server/socket_session_route_proxy.py:242  forward
  → :233  asyncio.wait_for(received, timeout=30)
```

只有 `turn:events` 且 `_needs_delivery_ack(data)` 为真时才走这条 ack 路径（`socket_session_route_proxy.py:219`）。而 `_needs_delivery_ack` 的判据是 payload 里含 `_provider_observed_monotonic_ns`（`:250-262`），该字段由 agent loop 在 **LLM 首个 token 到达时**写入（`core/src/blade_agent/core/runtime/loop.py:689`）。

**即：每一个进入 LLM 输出阶段的 turn 都会走这条 ack 路径。**

### 根因

链路是「浏览器 → worker A（非 owner）→ worker B（owner）」。ack 的用途是测量首 token 投递延迟（`bridge.py:579-598` 的 `_delivery_acknowledgement`），属于**纯观测**，但它被放在了事件转发的关键路径上：

```python
# socket_session_route_proxy.py:220-232
await sio.emit(event_name, data, to=route.sid)          # 无 ack 的正常路径
# ...
await sio.emit(event_name, data, to=route.sid, callback=acknowledge)   # 等 ack 的路径
args = await asyncio.wait_for(received, timeout=_ROUTED_DELIVERY_ACK_TIMEOUT)
```

判定超时集中在**僵尸 route** 上，证据链：

| 观测 | 数值 |
|---|---|
| 超时涉及的 session 数 | **4** |
| 有活跃订阅（`access=owner`）的 session 数 | **11** |
| 「有超时但无活跃订阅」的交集 | **4 / 4（全部）** |
| 「有超时且有活跃订阅」的交集 | **0 / 11（没有）** |

两组完全不相交。超时的 4 个 session（`bqrdizt6` / `hczgneh7` / `mlbjskni` / `pwvl22x2`）在采样窗口内**各有 433–2543 条活跃日志**，说明智能体仍在运行，但它们的转发 ack **一次都没有成功过**。

同一秒内多个 sid 集中超时（如 `02:37:21` 一秒内 ≥10 个 sid），是「30 秒定时器批量到期」的形状，不是随机网络抖动。

`socket_session_route_proxy.py:58` 的 `self._routes` 是**进程内内存字典**，key 为 `(sid, session_id)`，仅在 `disconnect(sid)` / `unsubscribe()` 时清理（`:60-71`）。8 worker 下浏览器重连由 nginx 按 `blade_token` hash 分流，落到不同 worker 时，旧 worker 上的 route 不一定会收到对应的 `disconnect`。

### 影响

- **观测数据失真**：首 token 投递延迟这项指标在跨 worker 场景下基本没采到。
- **事件转发被阻塞**：转发协程在 30 秒内一直挂起。这是需要确认的关键点——如果同一 session 的后续事件复用同一条 route，转发会**串行排队**，表现为「跨 worker 的会话消息明显滞后」。
- 日志噪声：每 0.3 秒一条 WARNING，淹没真实问题。

### 与既有 issue 的关系

- **#2690**（CLOSED）：修的是房间事件跨 worker 到不了对方。本问题**不在房间链路**，是 session route 链路。
- **#2712**（MERGED）：修的是 loopback 被环境代理劫持导致整条转发静默失效。**220 上未配置 `HTTP_PROXY`，不满足该 issue 的触发条件**，所以这不是 #2712 的漏网点。
- **#2687**（OPEN）：多 worker 后事件循环饱和。本条是它的一种具体表现。

### 待确认（不在本次证据范围内）

1. 转发协程挂起期间，同一 route 的后续事件是否排队（决定影响是「指标失真」还是「消息延迟」）。
2. 浏览器重连换 worker 时，旧 worker 的 route 清理路径（`disconnect` 是否必达）。

---

## 2. 卡点二 · 轮询端点 90% 耗时不在干活上

### 现象

`app-mirror/health`（3489 次）+ `browser/tabs`（2165 次）= **5654 次 / 30 分钟，占全部非长连接请求的 28.2%**。

| 类别 | 请求数 | p50 | p90 | p99 |
|---|---|---|---|---|
| **轮询端点** | 5654 (28%) | **0.83s** | **2.55s** | 5.20s |
| 其他 | 14429 | 0.028s | 0.74s | 4.37s |

轮询的 p50 是其他请求的 **30 倍**。

### 单次开销拆解（实测）

| 环节 | 耗时 | 占比 |
|---|---|---|
| Docker `inspect`（含未命中重试） | 51–110ms × N | ~30% |
| **`exec_run` 读 browserd token** | **167–210ms** | **~50%** |
| HTTP 转发到 browserd（真正干活） | **25ms** | **~10%** |

**90% 的耗时花在「找到沙盒」和「拿到 token」上，真正转发只占 10%。**

### 代码位置

- `server/src/blade_agent/server/routes/session_browser.py:119` `_browserd_base()`
  - `:134` `await asyncio.to_thread(_resolve_endpoint_sync, ...)` —— 注释自述「docker API 是阻塞调用」
  - `host/src/blade_agent/host/sandbox/_docker_browserd.py:115` `find_browserd_container()` 遍历候选容器名，未命中走异常
  - `:150` `read_browserd_token_from_container()` —— `containers.exec_run` 读 token
- `server/src/blade_agent/server/routes/session_app_mirror.py:299` `app_mirror_health()` 同构

### 放大因素

1. **前端每 3 秒轮询一次**（`web/apps/web/src/components/layout/RightPanel.tsx:84` `APP_MIRROR_RUNNING_POLL_MS = 3000`），且**每个打开的会话各自轮询**。
2. **token 缓存是进程内的**（`_docker_browserd_token_memo`），8 worker 下命中率被除以 8。
3. 实测规模：单会话 `app-mirror/health` 频率 12.7–16.5 次/分钟，22 个活跃会话叠加。

### 深挖：耗时不固定，随负载劣化 4 倍

按「单次开销拆解」逐环节实测后，**归因与初判不同**——文件 IO 和转发本身都不慢：

| 环节 | 实测耗时 |
|---|---|
| 容器内读 port 文件 | 4–6ms |
| 容器内读 token 文件 | 4–6ms |
| HTTP 到 appmirrord `/health` | 18–26ms |
| HTTP 到 appmirrord `/internal/status` | 21–27ms |
| **合计（并发发出）** | **≈ 25–30ms** |

实测全部环节加起来只有 ~30ms，而 nginx 访问日志里高峰期 p50 是 **825ms**——相差 33 倍。差额的归因见下一节。

> **更正（2026-09-15）**：本节初版把差额归因为「线程池排队」，依据是「每 worker 38 线程 > asyncio 默认执行器上限 `min(32, cpu+4)`」。**该归因已被后续实测推翻**，详见下方「关于差额来源的更正」。

### 关于差额来源的更正

初版归因错误，原因是把「线程数超过执行器上限」直接当成了「池已满」。后续实测证伪：

| 观察 | 结果 | 含义 |
|---|---|---|
| 线程状态 | 34–35/40 卡在 `futex` | 等 GIL，**不是**等 IO |
| 部分线程 UTIME | **= 0**（创建后从未运行） | 池存在空闲线程 |
| 线程数随时间 | 38–40 且**会回落**（40→39） | 池满只会涨不会落 |
| 事件循环 CPU vs rt | **无相关**（0.22 核时 rt=466ms，0.93 核时 rt=7ms） | 非 CPU 饱和 |
| 主线程等待 CPU | 仅 4.5–10.5%，宿主 CPU 空闲 42–65% | 非调度抢占 |
| 内存 / 页错误 | 稳定 9.3GiB 不增长，majflt 不增长 | 非 GC / 内存 |
| 监听队列 | Recv-Q 始终 0 | 非 accept 积压 |

**结论：不要调大线程池。** 池没满，且线程在等 GIL 而非等 IO，调大只增加 GIL 争抢。

### 测量方法的坑（重要）

本节的早期采样用 `curl` 逐发打点。**`curl` 每次都要 fork+exec 新进程**，在高负载宿主（load 14、79 容器、55 个 chrome 进程）上，这个进程创建本身会被延迟调度，被误读成服务端尖峰。典型伪影：

| 伪影 | 真实解释 |
|---|---|
| 「纯常量端点 p90 比 Docker 端点还高」 | 两个都是 curl 开销，非端点差异 |
| 尖峰孤立、无固定周期 | 进程创建被随机调度延迟 |
| 三个通道尖峰互不同时 | 每次 curl 是独立进程，各自随机 |
| rt=317ms 但主线程 CPU 增量仅 3 ticks | 服务端只花 3ms，其余是 curl 等 fork/exec |
| 尖峰时主线程 wchan=`ep_poll` | 服务端本身**没有阻塞** |

**换用单进程 Python socket 连续 100 发后**（避开进程创建）：

```
n=100  min=2.5ms  p50=3.0ms  p90=5.2ms  p99=34.3ms  max=34.3ms  >50ms: 0 次
```

**纯常量端点的真实 p50 是 3ms、p99 是 34ms —— 服务端当前健康。**

### 因此哪些结论仍然成立

| 数据来源 | 是否可信 | 说明 |
|---|---|---|
| nginx 访问日志的 `rt=` | ✅ **可信** | 服务端记录，不经 curl |
| 单进程 Python socket 采样 | ✅ **可信** | 见上 |
| `curl` 逐发采样 | ❌ **有伪影** | 进程创建开销混入 |

所以「高峰期轮询端点 p50 0.83s / p90 2.55s」（来自 nginx 日志）**仍然成立**，是真问题；而「阵发性全局劣化」「排队延迟」这些基于 curl 的推论**不成立**。

问题范围因此收窄回：**这两个具体端点在负载下确实慢**，而不是全局调度问题。当前低负载（~5 QPS）下未复现，需要在高峰期复测。

### 两处仍然明确的实现问题

**1. `app-mirror/health` 的地址解析在事件循环上同步执行**

| 端点 | 解析方式 |
|---|---|
| `browser/tabs` | `await asyncio.to_thread(_resolve_endpoint_sync, ...)`（`session_browser.py:134`）✅ |
| `app-mirror/health` | `_appmirrord_base(...)` **同步，直接跑在事件循环上**（`session_app_mirror.py:125`）❌ |

`_appmirrord_base` 内的 `read_appmirrord_host_port` / `read_appmirrord_token` 是 `Path.read_text()` 同步文件 IO，且**每次轮询最多读 4 个文件**（`user_port_key` 与 `session_id` 各试一次）。这直接违反 AGENTS.md 的「不得在事件循环上做同步 IO」。注意 `app-mirror/health` 的调用量（3489 次/30min）**高于** `browser/tabs`（2165 次）。

**2. `_get_owned_session` 也在这两处的 `to_thread` 之外**

`session_browser.py:132` 的 `_get_owned_session(engine, ...)` 位于 `to_thread` 之前、在事件循环上执行。当前实现是内存索引查询（`_engine_session_state.py:344` → `self._session_manager.index.get(...)`），不碰 DB，所以**当前**开销很小；但它与同步文件 IO 混在同一段同步代码里，是同一个「解析路径整体没挪进线程池」的问题。

### 未确认

token 缓存（`_browserd_token_memo`，进程内、8 worker 下命中率除以 8）与 `forget_browserd_token()` 全清的相互作用，未做命中率实测。本次证据不足以量化它对总分摊的贡献。

### 与既有 issue 的关系

**#2684**（OPEN）记录的是同一族问题：「`check-skill-file` 三次 stat 耗时 79ms，与跨容器往返相当」。本条是它的同类——**每个轮询都在做本可缓存/本可异步的重活**。建议一并处理。

---

## 3. 延迟全貌（非 101 请求）

样本 19922（已排除 HTTP 101 长连接——其 `rt` 是连接存活时长，不适用）：

| p50 | p90 | p95 | p99 | max |
|---|---|---|---|---|
| 0.084s | 1.500s | 2.409s | 4.680s | 23.367s |

p50 健康（84ms），**p90 起明显劣化**（1.5s）。本节数据来自 **nginx 访问日志的 `rt=`**（服务端记录，可信），不受后文提到的 curl 采样伪影影响。

尾部延迟的构成**尚未定位**：初版归因于两个卡点，但卡点二的归因已被推翻（见 §2），卡点一只影响 ack 观测不阻塞转发（见 §1），两者都解释不了 p90 的 1.5s。这是一个**开放的待查项**。

### 慢请求 Top（>1s，按累计耗时）

| 累计耗时 | 次数 | 平均 rt | 端点 |
|---|---|---|---|
| 561s | 496 | 1.13s | `GET .../app-mirror/health` |
| 557s | 605 | **0.92s** | `GET /api/published-apps/online-summary` |
| 509s | 405 | 1.26s | `GET .../app-mirror/health` |
| 480s | 1640 | 0.29s | `GET /api/agent-board/projects/{id}/board-tasks` |
| 343s | 301 | 1.14s | `GET .../browser/tabs` |

**旁证**：`online-summary` 无缓存地同步调用 blade-os（`server/src/blade_agent/services/app_publish.py:1990` `list_deployments`），605 次 / 平均 0.92s / **max 22s**。次数不多但单次很重。blade-os 本身健康（40ms 响应），所以耗时在 `list_deployments` 的遍历与网络往返上。

---

## 4. 非卡点观测（记录备查）

### PG 连接

`max_connections` 60 → 200（本次同批调整，治标）。8 worker 稳定占用 48–57 条。启动瞬间曾有 6 次 `too many clients already`，已记入 **#2686**。

### 负载构成（排除 chrome）

| 来源 | CPU |
|---|---|
| chrome-headless（54 进程，沙盒内智能体任务） | 625% |
| 8 个 uvicorn worker | ~170% |
| 其他 | 余量 |

load average 14.8（24 核，`us 25% / sy 14% / id 61%`）。**CPU 未饱和但 run queue 有 10–14 个**，说明等待压力来自 IO/锁，不是算力不足。

### 异常统计（30 分钟）

| 异常 | 次数 |
|---|---|
| `TimeoutError`（即卡点一） | 5775 |
| `WebSocketDisconnect` | 13 |
| `RuntimeError` | 8 |
| `ConnectionClosedOK` | 4 |

状态码分布：200 × 18538、401 × 647、404 × 156、499 × 130、500 × 23、502 × 9、503 × 7、**429 × 4**。

**429 从 beta.69 时代的 9.2% 降到 4 次** —— #2721 的限流修复在 8 worker 下验证有效。

---

## 5. 建议优先级

1. **卡点一**（#2743）：ack 是观测，不应让转发等它。改成 fire-and-forget，或给 route 加存活判定。**严重度已修正为 P2**（见 #2743 补充评论：事件确实送达、不阻塞、不丢消息，但日志噪声每 0.3 秒一条）。
2. **卡点二**：把 `_appmirrord_base` 的两次文件读取挪进 `to_thread`（与 `browserd` 侧对齐）——这是明确违反红线的实现问题。**它是不是 rt 的主要来源仍未确定**（初版说「不是」的依据已被推翻），需在高峰期用 nginx 日志口径复测才能判断。
3. `online-summary` 加短 TTL 缓存。

**明确不建议做的**：调大 asyncio 默认执行器上限。实测池未满，且线程在等 GIL 而非等 IO，调大只会加重 GIL 争抢。

### 已登记的 issue 关联

| 卡点 | 去向 | 动作 |
|---|---|---|
| 一 | **#2743**（新建，`bug` / `area: server`） | 完整记录 + 影响面修正评论 |
| 二 | **#2685**（既有） | 补充 220 实测：rt 与 120.73 差 10 倍、逐环节归因、对迁移收益评估的提醒 |
| 二 | **#2055**（既有） | 补充：`app-mirror/health` 是 AST 规则外的第 6 处，及 lint 判据建议 |
| PG 连接 | **#2686**（既有） | 补充 8 worker 实测撞顶证据 |

## 6. 本次未覆盖

- 真实压测负载下的表现（本次是自然流量，12.4 QPS）。
- 卡点一在单 worker 部署下是否完全不发生（预期不涉及跨 worker 转发，但未实测）。
- web 侧 SDK（`agent-react`）是否有同款轮询行为（本仓库约定：改内置 Web 聊天行为必须同时查 SDK）。
- **卡点二在高峰期的复测**：本次低负载复测时该端点已不慢（重测时 p50 0.072s），且后续发现 curl 采样有伪影。要判定 `rt` 的真实构成，须在高负载时段以**nginx 日志的 `rt=`** 为准重做一次逐环节对照，而不是用客户端采样。
