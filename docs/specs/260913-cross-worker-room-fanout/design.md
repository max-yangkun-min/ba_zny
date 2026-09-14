# 技术设计 · 多 worker 下的房间事件扇出

> Issue：https://github.com/blade-hq/blade-agent/issues/2690
> 关联：[260901-chat-rooms](../260901-chat-rooms/design.md)（协同空间本体）、[mess_mode](../../../mess_mode/README.md)（多实例转发机制，本设计复用它的形状）

## 1. 问题

单容器多 uvicorn（`BLADE_AGENT_PYTHON_WORKERS > 1`）时，**房间事件到不了不在同一个 worker 上的成员**。

`server/src/blade_agent/server/app.py` 的 `socketio.AsyncServer` 没有配跨进程 `client_manager`，`emit(room=...)` 只在当前进程内广播。nginx 按 `blade_token` 做一致性 hash（`docker/runtime/nginx.conf.template`），但它保证的是**单用户自己的 HTTP 与长连接落在同一个 worker**：

```
map $cookie_blade_token $blade_agent_worker_hash {
    "" $remote_addr;
    default $cookie_blade_token;
}
```

对**一个房间里的不同人**没有任何约束。A 和 B 分属 worker1 / worker2 时，A 发消息（HTTP 落在 worker1）触发的 `broadcast_room_message` 只在 worker1 emit，B 的 socket 在 worker2 收不到——**B 要刷新页面才看得到 A 说的话**。

协同空间的三个事件全部受影响：`room:message`、`room:members_changed`、`room:stage`。房间是多人实时协作，这条直接破坏核心体验。

`BLADE_AGENT_PYTHON_WORKERS` 默认是 `1`，所以默认部署不受影响；受影响的是显式开了多 worker 的部署。

## 2. 设计结论

**不引入新的跨进程 transport。按既有的「实例归属 + 应用层转发」模型接入。**

仓库里已经有一套成熟的跨实例机制，`mess_mode` 就是靠它工作的：

| 既有件 | 作用 |
|---|---|
| `BLADE_AGENT_SERVICE_URL` | 每个实例自己的对外地址（身份） |
| `SessionServiceRouteStore` | `session_id → service_url` 的归属表（共享 DB） |
| `SocketSessionRouteProxy` | 跨实例 Socket.IO 事件转发 |
| `server/src/blade_agent/server/daemon_forward.py` | 「应用层转发 + 单实例退化」的既有范式 |

关键事实：**entrypoint 已经给每个 HTTP worker 设了地址**。

```bash
BLADE_AGENT_WORKER_ID="$i" \
BLADE_AGENT_SERVICE_URL="http://127.0.0.1:$port" \
uvicorn blade_agent.server.app:create_app --port "$port"
```

每个 worker 的端口是 `internal_port + 2 * i`（entrypoint 里 `worker_ports` 的算法）。所以「实例身份」和「worker 之间互相寻址」都已经现成——本设计不需要新增寻址机制，只需要一个能承载**扇出**的转发面。

### 2.1 为什么不是 Redis / PG NOTIFY

考虑过 `socketio.AsyncRedisManager`（业界标准做法）和 PostgreSQL `LISTEN/NOTIFY`，两者都否决：

- **Redis**：部署里没有（`docker ps` 只有 postgres / gitea / bos / bo）。为一个可选功能新增一个基础设施组件，对**离线断网计划部署**是实打实的运维负担，与 AGENTS.md「产品核心运行链路不得默认依赖公网」「离线部署仍可用」的取向相悖。
- **PG NOTIFY**：不需要新组件，但 SQLite 部署（默认、且必须零改动）没有 `LISTEN/NOTIFY`，要按 driver 分叉两套投递逻辑；且 payload 有 8KB 上限。

既有的应用层转发不引入任何依赖，SQLite 和 PG 下走同一条代码路径，且**单 worker 部署下整个路径不启用**（与 `daemon_forward` 的退化方式一致）。这是本设计选它的决定性理由：仓库已有同一形状的先例，复用比新造更不容易错。

### 2.2 与 `SocketSessionRouteProxy` 的关系：为什么不能直接复用

`SocketSessionRouteProxy` 的模型是**按会话订阅的点对点转发**：

```python
key = (sid, session_id)          # 浏览器连接 + 它订阅的会话
route.client.call("session:subscribe", payload)
# owner 实例把事件发给 route.sid
await sio.emit(event_name, data, to=route.sid)
```

房间广播需要的东西它一个都不满足：

| 房间广播需要 | 现有机制 |
|---|---|
| 一份事件 → **多 worker** 扇出 | 一条连接对 `(sid, session_id)`，`to=route.sid` 是单点 |
| 按 **room_id** 找接收者 | 按 `session_id` |
| 人（可能没有 session） **和** 智能体 | 只有 session |

所以本设计**新增一个扇出面**，但不新增 transport——仍然走 worker 之间已有的 HTTP + Socket.IO 通道，只是从「按会话点对点」扩到「按房间扇出」。

## 3. 目标与非目标

**目标**

- 多 worker 部署下，房间里任何成员发起的三个事件（`room:message`、`room:members_changed`、`room:stage`）**无需刷新**即可送达所有在线成员。
- 单 worker 部署行为**逐字节不变**（快路径，零额外开销）。
- SQLite 与 PG 部署都可用。
- 不引入新的基础设施组件。

**非目标**

- 不改 `mess_mode` / `cluster_mode` 的多实例行为（它们已有自己的转发链路；本设计不破坏它，但也不在本次验证范围）。
- 不做「房间事件持久化后重放」——补拉仍然由客户端订阅回执里的 `latest_seq` + 各自的 `catchUp` 负责（既有机制，见 `chat-rooms/design.md`）。
- 不做智能体跨 worker 执行的归属转发（`_engage` 落到 session owner）。那是同一族问题的另一个面，见 §8。

## 4. 关键不变量

编号供验收表引用。

| # | 不变量 |
|---|---|
| **I1** | **送达语义是「尽力而为 + 可补拉」**，不是恰好一次。房间事件的唯一事实源始终是消息表；实时通道丢一条不改变最终状态，客户端靠 `latest_seq` 补。任何实现都不得为了「不丢事件」引入阻塞或重试放大。 |
| **I2** | **单 worker 部署走进程内快路径**，不发起任何跨 worker 调用、不写登记表。判据见 §5.5：`BLADE_AGENT_SERVICE_URL` 未配置、或 worker 数 ≤ 1 时整个扇出面不启用（对齐 `daemon_forward.is_forwarding_enabled` 的退化方式）。 |
| **I3** | **扇出失败不得影响消息写入与本地广播。** 远端投递失败只记日志；本 worker 的接收者必须照常收到。调用方（`send_message` 等）不因扇出失败而报错。 |
| **I4** | **worker 注册的存活必须有上界。** worker 崩溃/重启后，过期登记不得让后续事件无限重试到一个死地址。 |
| **I5** | **扇出路径不得在事件循环上做同步 IO。** 登记表读写走线程池（对齐 AGENTS.md 的性能条款）。 |
| **I6** | **扇出端点只接受房间的三个事件名（白名单）。** 它会把事件名原样 emit 给该房间的连接，不能变成一个「能向任意客户端报任意事件」的反射面。 |

## 5. 设计

### 5.1 组成

```
             ┌─────────────────── worker 1 ───────────────────┐
  A 发消息 → │ send_message → store.append_message            │
             │              → broadcast_room_message(room)    │
             │                 ├─ 本地 emit(room=...)          │
             │                 └─ RoomFanout.publish(room, ev) │
             └───────────────────────┬────────────────────────┘
                                     │ 按订阅者所在 worker 分组
              ┌──────────────────────┴──────────────────────┐
              ▼                                             ▼
   ┌── worker 2 ──────────┐                    ┌── worker 3 ──────────┐
   │ POST /internal/rooms/ │                    │ POST /internal/rooms/ │
   │      fanout           │                    │      fanout           │
   │  → emit(room=...,     │                    │  → emit(room=...,     │
   │     to=本 worker 的)   │                    │     to=本 worker 的)   │
   └───────────────────────┘                    └───────────────────────┘
```

新增三个部分：

1. **`RoomSubscriptionRegistry`** —— 「哪个 worker 上有人在订阅这个房间」。放共享 DB（默认 SQLite、配了 `BLADE_AGENT_DATABASE_URL` 则 PG）。
2. **`RoomFanout`** —— 按登记表把事件投递给其他 worker，复用 `daemon_forward.py` 的形状（HTTP 客户端 + 明确的异常分类）。
3. **`POST /internal/rooms/fanout`** —— 接收方端点，收到后在本进程内 `emit(room=...)`。nginx 对 `/internal/` 直接 404，所以外部不可达。

`chat_room_socket.py` 的三个 `broadcast_room_*` 改为「本地 emit + `RoomFanout.publish`」。

### 5.2 订阅登记表

现有 `SessionServiceRoute`（`session_id → service_url`）解决智能体成员的归属。人类成员没有 session，需要新表。

```python
class RoomSubscription(Base):
    __tablename__ = "room_subscriptions"
    __table_args__ = (
        # 主键天然去重：一个用户在一个房间对一个 worker 只登记一行。
        sa.PrimaryKeyConstraint("room_id", "user_id", "service_url", name="pk_room_subscriptions"),
        sa.Index("idx_room_subscriptions_room", "room_id"),
        sa.Index("idx_room_subscriptions_heartbeat", "heartbeat_at"),
    )

    room_id = sa.Column(sa.Text, nullable=False)
    user_id = sa.Column(sa.Text, nullable=False)
    service_url = sa.Column(sa.Text, nullable=False)
    """登记这个用户在这个 worker 上有活跃订阅。"""
    heartbeat_at = sa.Column(sa.Text, nullable=False)
    """最后一次心跳。超过 TTL 视为过期（I4）。"""
```

**为什么需要 `user_id` 而不只是 `service_url`**：同一个用户可能开着多个标签页、落在多个 worker 上（socket 按 `blade_token` 亲和，同一用户通常同 worker，但重连后可能变化）。按用户登记、投递时发给所有登记的 worker，由各 worker 自己 `emit(room=...)`（socket 连接在那个进程里，无需精确定位）。

**sid → rooms 必须自己跟踪。** Socket.IO 的 `basic_disconnect` 在断开时会先把该 sid 从所有 room 里移掉再删 sid（`socketio/base_manager.py`），所以轮到我们的 `disconnect(sid)` handler 时，**已经查不到它订阅过哪些房间了**。注销登记需要这个信息，因此进程内要维护一份 `sid -> set[room_id]` 映射，在 `room:subscribe` / `room:unsubscribe` 时维护，在 `disconnect` 时读完再清。

这份映射是**进程内**的，不需要入库：它只用于本 worker 自己断开时清理自己写的登记行。

**生命周期**

| 时机 | 动作 |
|---|---|
| `room:subscribe` 成功 | `upsert(room_id, user_id, 本 worker url)`，启动/续期心跳 |
| 心跳 | 每 `HEARTBEAT_INTERVAL`（建议 30s）更新 `heartbeat_at` |
| `room:unsubscribe` / socket 断开 | **引用计数减到 0 才删**该 `(room_id, user_id, 本 worker)` 行 |
| 读登记表时 | 过滤 `heartbeat_at < now - TTL`（建议 90s = 3× 心跳）的行（I4） |
| 兜底 | 后台任务定期删除过期行，避免表无限增长 |

**为什么注销要引用计数**：同一个用户的多个标签页可能在同一 worker 上（同一 `blade_token` → 同一 worker）。一个标签页关掉时如果直接删行，另一个还开着的标签页就收不到广播了，而且不会自己恢复——它不会重新订阅。所以进程内按 `(room_id, user_id)` 计数，减到 0 才注销。这跟 `event-bridge.ts` 里 `chatRoomRefCounts` 的引用计数是同一个理由（前端已经这么做了）。

**为什么用共享 DB 而不是内存**：worker 之间没有共享内存。用共享 DB 的理由与 `SessionServiceRouteStore` 完全一致（它已经这么做了）。心跳间隔与 TTL 的取值理由：太短会在 GC 或慢请求下误判离线（漏投递），太长会在 worker 崩溃后把事件投给死地址（I4 要求有上界）；30s/90s 是「容忍一次 GC 停顿 + 一次网络抖动」的量级。（这两个值已经与 issue 提出者确认。）

### 5.3 扇出

```python
# server/src/blade_agent/server/room_fanout.py

FANOUT_PATH = "/internal/rooms/fanout"

def fanout_enabled() -> bool:
    """本进程是否需要跨 worker 扇出。单 worker 部署为 False（I2）。

    完整判据见 §5.5——这里只给形状，两处必须一致。
    """

class RoomFanout:
    async def publish(self, room_id: str, event: str, payload: dict) -> None:
        """把一次房间事件投给其他 worker。

        失败只记日志，绝不抛出：调用方是消息写入路径，扇出是尽力而为（I1、I3）。
        """
```

投递目标的计算：

```python
async def _targets(room_id: str, exclude: str) -> set[str]:
    """除自己以外、有该房间订阅者的 worker 地址。"""
    subscribers = await asyncio.to_thread(registry.list_active, room_id)  # I5
    return {s.service_url for s in subscribers} - {exclude}
```

接收方端点：

```python
@app.post("/internal/rooms/fanout", include_in_schema=False)
async def room_fanout(payload: RoomFanoutPayload) -> dict:
    """接收其他 worker 转来的房间事件，在本进程内广播。

    与 ``/internal/daemon/rpc`` 同类：nginx 对 ``/internal/`` 直接 404
    （``docker/runtime/nginx.conf.template``），所以外部根本到不了这个端点；
    容器内可达性就是信任边界。

    但**必须校验 payload 形状**，不能因为“只可能来自内部”就信任 body——
    同容器内还有沙盒等其它进程。用 Pydantic 模型收参数，并对 ``event``
    做白名单：只允许房间的三个事件，防止把任意事件名反射给该 room 的
    所有连接（一个能把任意事件名报给客户端的端点。）
    """
```

### 5.4 时序

**发消息（正常路径）**

```
1. send_message → append_message（写库，含 room.updated_at 同事务——见 #2692）
2. broadcast_room_message(room_id, view)
   2a. 本地 emit(room=chat-room:<id>)         ← 总是先做，最快、最可靠（I3）
   2b. await fanout.publish(room_id, ...)     ← 失败只记日志
3. 返回
```

**关键取舍**：2a 在 2b 之前，且 2b 不阻塞 2a 的语义。远端 worker 收到后各自 `emit`，本进程的接收者已经收到了，不需要等。

**worker 崩溃**

```
worker3 崩溃，登记表里还有它的行
  → TTL 到期前，事件会投给死地址
  → publish 失败（连接拒绝）→ 记日志，不重试（I4）
  → TTL 到期后，不再投递
  → 该 worker 重启后重新订阅时重新登记
```

**投递失败不重试的理由**：I1 已经说明送达语义是「尽力而为 + 可补拉」。客户端订阅时拿到 `latest_seq`，且每次收到 `room:message` 都会触发 `catchUp()` 补拉（既有实现）。对实时通道做重试只会放大故障时的负载。

### 5.5 单 worker 退化（I2）

`BLADE_AGENT_SERVICE_URL` 在 entrypoint 里对每个 HTTP worker 都设置，但**单 worker 部署下 nginx 只有一个 upstream**，跨 worker 投递无意义。

判据复用既有的 `worker_count()`（`server/src/blade_agent/server/http_admission.py`，已读 `BLADE_AGENT_PYTHON_WORKERS`、非法值回落 1）与 `current_service_url_from_env()`（`session_service_routes.py`）：

```python
def fanout_enabled() -> bool:
    # 单 worker 部署没有可投递的远端；不登记、不投递、不心跳。
    return bool(current_service_url_from_env()) and worker_count() > 1
```

两个 helper 都是现成的，不新写。`worker_count() == 1` 时三个 `broadcast_room_*` 只做进程内 emit，与改动前**逐字节一致**。

`worker_count()` 的既有注释顺带确认了本设计的前提——「nginx 按 `blade_token` 一致性 hash 分流，同一用户永远落在同一个 worker」。房间扇出要补的正是它覆盖不到的「同房间不同用户」。

## 6. 改动清单

| 文件 | 改动 |
|---|---|
| `host/src/blade_agent/host/db_models.py` | 新增 `RoomSubscription` 模型 |
| `server/alembic/versions/<新>.py` | 建表迁移 |
| `host/src/blade_agent/host/db.py` | SQLite 老库补表（`create_all` 已覆盖新表，需确认无需额外补列） |
| `ba/internal/db/db.go` | `RequiredRevision` 同步到新 head |
| `server/src/blade_agent/server/room_subscriptions.py` | 登记表读写（异步包装，I5） |
| `server/src/blade_agent/server/room_fanout.py` | 扇出客户端 + 端点 handler（新文件，照 `daemon_forward.py` 的形状） |
| `server/src/blade_agent/server/chat_room_socket.py` | `broadcast_room_*` 改为本地 emit + publish；`room:subscribe`/`unsubscribe`/断开时登记与注销；新增进程内 `sid → rooms` 映射 |
| `server/src/blade_agent/server/socketio_handlers.py` | 全局 `disconnect(sid)` 里调房间注销（读上面的映射） |
| `server/src/blade_agent/server/app.py` | 挂 `/internal/rooms/fanout`（带事件名白名单，I6）；登记表实例化进 deps |
| `server/src/blade_agent/server/deps.py` | `get_room_subscription_registry()` |
| `tests/test_multi_uvicorn.py` | 该文件已是多 worker 行为的测试归属地，扇出的退化与开关判据放这里 |

## 7. 验收

| 约定/场景 | 验证方式 | 期望 |
|---|---|---|
| **I1** 送达尽力而为 | 构造远端 worker 不可达，发消息 | 本地接收者照常收到；调用方不报错；日志有失败记录 |
| **I2** 单 worker 退化 | `BLADE_AGENT_PYTHON_WORKERS` 不设或为 `1`，发房间事件 | 不写登记表、不发起 HTTP；行为与改动前一致（回归既有 socket 测试，放 `tests/test_multi_uvicorn.py`） |
| **I3** 扇出失败不影响本地 | 扇出客户端抛异常 | `broadcast_room_*` 不抛；本地 emit 已发生 |
| **I4** 过期登记 | 登记后把 `heartbeat_at` 调到 TTL 之外 | 不再投递；后台清理删除该行 |
| **I4** worker 崩溃 | 停止一个 worker 后发事件 | 投递失败被吞、记日志、不重试；TTL 后不再尝试 |
| **注销** socket 断开 | 断开后检查登记表 | 该 `(room_id, user_id, worker)` 行已删；多标签页时只删自己的那一行/那次引用 |
| **同一用户两个标签页** | 同用户同 worker 开两个标签页，其中一个调 `room:unsubscribe` | 登记行仍在；另一个标签页继续收到广播 |
| **同一用户两个标签页**全部关闭 | 两个都关掉 | 登记行被删（引用计数归 0） |
| **I5** 不在事件循环做同步 IO | 检查实现 | 登记表读写经 `asyncio.to_thread` |
| **I6** 事件名白名单 | POST `/internal/rooms/fanout` 传 `event="anything"` | 400 拒绝；三个房间事件正常 |
| **I6** 外部不可达 | 从容器外请求 `/internal/rooms/fanout` | nginx 返回 404（与 `/internal/daemon/rpc` 同行为） |
| **端到端**（**归属：本项**，需真实多 worker） | `BLADE_AGENT_PYTHON_WORKERS=2` 起容器，两个用户分属不同 worker，A 发消息 | B **无需刷新**看到 A 的消息；`room:members_changed`、`room:stage` 同样 |
| **多标签页** | 同一用户两个标签页被分到不同 worker | 两个标签页都收到 |
| **补拉兜底** | 人为让实时投递失败，客户端仍收到 `latest_seq` 回执 | `catchUp` 能补齐（既有机制） |

**必须真实多 worker 才能证明的那条**不能用 mock 替代：单进程测试里两个 worker 其实是同一个进程，`emit` 天然可见，会假绿。端到端验收按 `docs/local-linux-container-server.md` 的容器挂载方式跑。

## 8. 遗留与后续

以下三项**已与 issue 提出者确认分开做**，不纳入本设计，各自单独跟踪。它们与本设计同属「跨 worker 行为不一致」一族，但改动面、风险与归属不同：

- **`_engage` 落到 session owner**（单独做）：智能体被房间叫醒时，`chat_room_agents._engage` 直接在本进程调 `engine.chat`，绕过了 `SessionServiceRouteStore` 的归属校验。多 worker 下这会让执行跑在「收到消息的 worker」而不是「会话 owner」。与本设计的扇出无关（扇出解决的是「事件送得到」，这里解决的是「谁执行」），且会改动智能体执行路径，单独做更安全。修法清晰：用现成的 `session_id → service_url` 查归属，远端则转发。
- **限流计数跨 worker**（单独做）：`_WAKE_RECORDS` 是进程内的，多 worker 下实际上限变成 `3 × worker_count`。与本设计的登记表用途不同（那是订阅位置，这是成本窗口），不共用表。
- **`mess_mode` / `cluster_mode` 对齐**（条件触发）：它们有自己的转发链路。本设计不改变其行为，也不在本次范围内验证。若后续要求「几种部署形态行为一致」，需要另做对齐。
