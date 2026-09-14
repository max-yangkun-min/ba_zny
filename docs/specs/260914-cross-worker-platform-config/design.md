# 技术设计 · 平台级运行时配置的跨 worker 生效

> Issue：https://github.com/blade-hq/blade-agent/issues/1645
> 关联：[260913-cross-worker-room-fanout](../260913-cross-worker-room-fanout/design.md)（本设计复用它的转发形状）

## 1. 问题

三处平台级运行时配置是同一个模式：管理员保存 → 存库 → 把新值装进**本进程**的 `Engine` 单例。

| 配置 | 写入口 | 生效调用 |
|---|---|---|
| 模型配置 | `routes/admin_model_config.py` 的 `_save_and_apply()`（所有模型/Provider 路由和探针应用都走它） | `apply_runtime_model_settings(engine, ...)` |
| 沙盒资源限额 | `routes/admin_sandbox_limits.py` | `engine.apply_sandbox_limits(saved)` |
| 联网检索 | `routes/admin_web_access.py` | `engine.apply_web_access_config(config)` |

单 worker 时「本进程」就是全部。`BLADE_AGENT_PYTHON_WORKERS > 1` 之后（#2649 起，这已经是默认部署形态），另外那几个进程还拿着自己**启动时**从库里读到的那一份，而管理页读的是库——于是界面显示"已生效"，被 nginx 分到其他 worker 的会话却长期按旧配置跑。

### 1.1 模型配置不是"延迟生效"，是直接坏掉

2026-09-14 在一台 5 worker 的部署上实测（`blade-agent:v2610.0.0-beta.67`）。管理员当天新加了一个 Provider 并探测通过，库里记录完整：

```json
"provider-d9661aef11::deepseek-flash": {
  "supports_reasoning": true, "reasoning_capability_probed": true,
  "dialect": "deepseek-official", "reasoning_level": "high",
  "reasoning_effort_map": {"off":"none","high":"high","max":"max"}
}
```

逐个 worker 直连 `/api/config/models`：

```
port 18020: thinkingAvailable=False   reasoningLevels=[]
port 18022: False
port 18024: True    ['off','high','max']   ← 只有处理过那次保存的 worker
port 18026: False
port 18028: False
```

两个接口自相矛盾的原因就是数据源不同：`/api/admin/model-config` 读库（全 worker 一致），`/api/config/models` 的 `_build_runtime_models_config()` 按 `config_id` 去 `engine.configured_model_profiles()` 找 profile，**找不到就静默给 `thinkingAvailable=false` / `reasoningLevels=[]`**。

更严重的是 `Engine._provider_baseline_configs` 同样只在 `apply_model_configs()` 里写入。新 Provider 在其余 worker 上完全不存在，`resolve_model_config()` 找不到基线就回退到默认服务，把整串路由 ID 当模型名发出去：

```
model_override=provider-d9661aef11::deepseek-flash
openai.NotFoundError: 404 - {'message': 'no source matches this model', 'type': 'model_not_found'}
```

nginx 轮询 5 个 worker，所以用户选这个模型时约 4/5 的概率直接聊不通。重启容器全部恢复——库里的配置一直是对的，差的只是"让其他 worker 知道"。

## 2. 设计结论

**复用 `room_fanout` 的形状：应用层转发 + 明确的"需不需要"门控。转发里只带"哪一类配置变了"，值由收到的 worker 自己回库里读。**

```mermaid
sequenceDiagram
    participant A as 管理员
    participant W1 as worker 1（收到保存）
    participant DB as PostgreSQL / SQLite
    participant W2 as worker 2..N + daemon worker

    A->>W1: PUT /api/admin/model-config/...
    W1->>W1: apply_runtime_model_settings(engine, ...)
    W1->>DB: save_settings()
    W1->>W2: POST /internal/platform-config/reload {"kind": "model"}
    W2->>DB: load_settings() + 刷新模型目录
    W2->>W2: apply_runtime_model_settings(engine, ...)
```

### 2.1 为什么不带配置值

库是唯一真源。转发里带值意味着：多一份可能和库不一致的副本；每类配置各要一套序列化；还要把管理员的模型服务凭据往别的进程里送。让接收方回库里读，走的是和启动时完全同一段代码，也就顺带保证了"重启后的行为 == 收到通知后的行为"。

### 2.2 寻址：算出来，不查登记表

`room_fanout` 的目标来自房间订阅登记表——那是"谁订阅了这个房间"。配置要送到**每一个** worker，这两件事不是一回事，所以不复用登记表，直接按 entrypoint 的排布算：

- HTTP worker：`BLADE_AGENT_INTERNAL_PORT + 2 * i`，`i ∈ [0, BLADE_AGENT_PYTHON_WORKERS)`
- daemon worker：entrypoint 通过 `BLADE_AGENT_DAEMON_WORKER_URL` 交给 HTTP worker

自己被排除掉靠 env 本身：HTTP worker 认得自己的 `BLADE_AGENT_SERVICE_URL`；daemon worker 这两个变量都没有，而它的端口也不在 HTTP worker 的序列里，所以同样不会发给自己。收到之后不再往外转——源头那一跳已经覆盖了全部 worker，再转一次会放大成 N²。

### 2.3 同步实现，但并发投递

三个写入口都是同步的 FastAPI 路由（`def` 而非 `async def`），FastAPI 把它们放在线程池里跑，所以 `httpx.Client` 的阻塞 IO 不会压到事件循环上。反过来，接收端的重新加载会读库、并且可能去模型服务拉一次目录，都是同步 IO，所以 `/internal/platform-config/reload` 整段丢进 `asyncio.to_thread`。

**投递本身必须并发。** 接收方那次目录刷新慢起来就是一整个超时；逐个等的话上限是"目标数 × 超时"，支持的最大 16 worker 下逼近 80 秒，早就超过 nginx 的上游超时，管理员会看到保存报错——而配置其实已经存进库了。并发之后整次扇出的上限回到单个超时。`httpx.Client` 线程安全，共用一个连接池即可。

**客户端必须 `trust_env=False`。** 目标是同容器的 loopback 端口。部署里配了 `HTTP_PROXY` / `ALL_PROXY` 而没把 `127.0.0.1` 写进 `NO_PROXY` 时，httpx 默认会把这些请求送进代理，代理够不着容器内部端口，于是每一次投递都静默失败，整个机制等于没做。仓库里 `session_route_proxy` 和 `session_port_proxy` 的内部客户端已经是这个约定。

### 2.4 尽力而为，不重试

调用方是管理员的保存请求，它已经存库成功了。一个 worker 没收到不该让管理员看到保存失败，更不该为此重试——重试只会在故障时放大负载。失败记 warning；真正的兜底是重启后从库里重新加载。

### 2.5 一个进程里"装这类配置"只有一个临界区

每类配置一把进程内 `threading.Lock`（`config_apply_lock(kind)`）。**本进程里所有会改动这类配置的路径都要拿它**——收到的重载，以及管理员落在本 worker 上的保存。

不加锁时两条路径互相错序都会留下同一种后果：Engine 上装的比库里旧，而且没有任何后续动作会来纠正它（管理员那次保存的扇出不发给本 worker 自己）。

| 交错 | 结果 |
|---|---|
| 两次重载并发 | 先开始的读到旧快照后卡在目录刷新上，后开始的读到新快照并先装好；前一次回来把**旧**快照装在了新的后面 |
| 重载撞上本地保存 | 重载读到旧快照卡住，其间管理员在本 worker 保存并存库了新的，重载回来又把旧的装了上去 |

拿了锁之后，后进入的那次一定在前一次装完之后才去读库（重载的读也在锁内），读到的必然更新。

临界区只覆盖"读/算 + 装进 Engine + 存库"，**不包含扇出投递**：那一段最长是一个超时，圈进来会把本 worker 的锁一起占住，白白挡下别人发来的重载。

三处配置一视同仁地拿锁，不因为"沙盒限额那条路径快、撞不上"就只给模型配置加——这正是本仓库最容易出问题的那种"只改一个入口"。

这里用 `threading.Lock` 不违反 AGENTS.md 里"多 worker 下进程内锁不再是单点保证"那条：被保护的是**本进程**的 Engine 单例，本来就是进程内资源；跨 worker 的一致性由这套扇出保证，不靠锁。

### 2.6 通知不占用户请求配额

`HTTPAdmission` 默认把没分类的路径归进 `ordinary` 池。重载通知落在那里的话，高负载下它会先被 429 掉，而发送方只记日志、不重试，那个 worker 就一直停在旧配置上——恰恰是这套扇出要解决的问题。所以 `request_class()` 对这条路径返回 `None`（同 `/api/internal/whoami` 的做法）：它不是用户流量、频率极低，而且 nginx 对 `/internal/` 一律 404，容器外发不进来。

路径常量在 `http_admission` 和 `platform_config_fanout` 各有一份（前者 import 后者会成环），两处互相注释，并由测试盯着它们一致。

### 2.7 重载要复刻原路径的副作用

模型被运行期拒图之后会在进程内留一个 text-only 标记（`_text_only_overrides`）。`_save_and_apply()` 的第一步就是 `clear_model_capability_overrides()`，所以处理保存的那个 worker 会忘掉旧结论；其余 worker 不在重载时做同一件事的话，会继续按旧结论拒图——重新装 profile 并不会顺带清掉它，`apply_discovered_model_capabilities()` 只清"由无到有"的能力跃迁。

这也是"接收方回库里读"这个选择的一个隐含要求：**重载要和原路径做同样的事，不只是把值读回来。**

同理，"要不要通知"的判据是**库变没变**，不是"本 worker 的 Engine 换没换"。管理员停用最后一个可聊天模型时，保存那个 worker 装不上新 profile，但它已经清掉了自己的 text-only 标记；不通知的话其余 worker 的旧结论还留着。

反过来，peer 重载后一个 profile 都没装上（目录暂时读不到，或那个 Provider 的清单要带用户令牌）时打一条 warning：这时它可能和保存那台不一致，而且不会自愈，必须留下痕迹。

### 2.8 安全

端点在 `/internal/` 下，nginx 对该前缀一律 404（`docker/runtime/nginx.conf.template`），容器外到不了。但同容器里还有沙盒等别的进程，所以**类别走白名单**（`model` / `sandbox_limits` / `web_access`）——handler 会照着类别去调 `Engine` 的 `apply_*`，不限制就成了一个"让任意进程触发任意配置重放"的入口。请求体里没有任何配置值，也就没有被注入配置的可能。

## 3. 测试策略

`tests/test_platform_config_fanout.py`：

- **开关与退化**：不设 `BLADE_AGENT_PYTHON_WORKERS` 时 `publish_reload` 一个请求都不发。
- **寻址**：端口排布、不发给自己、daemon worker 能覆盖到 HTTP worker。
- **尽力而为**：远端 connection refused 不抛异常；被拒绝不重试。
- **接收端**：回库里读而不是用 payload；未知类别拒绝；两次重载并发时不会把旧快照装在新快照后面。
- **临界区共用**：管理员保存被一个进行中的重载挡在"装进 Engine"之前。
- **内部客户端**：`trust_env=False`，不被部署里的 `HTTP_PROXY` 劫持。
- **并发投递**：barrier 要求所有投递同时在飞，退回串行就会卡到超时。
- **不占配额**：`request_class()` 对这条路径返回 `None`，且两处路径常量一致。
- **副作用复刻**：重载模型配置会清掉进程内的 text-only 标记。
- **三个写入口各一条**：漏掉任何一个，那一类配置就退回修复前的行为。这是本仓库最高频的缺陷形态（改了一个入口漏了另一个），所以逐个盯住。

"两个 worker 各持一个 Engine"只有真多进程才验得出来，单进程测试里两个 worker 其实是同一个对象，会假绿。容器内手工验证：改配置后逐个 `curl 127.0.0.1:{18020,18022,...}/api/config/models`，全部一致。

## 4. 本设计不做什么

- **不让 peer 拿到"按用户令牌才读得到"的模型目录。** `auth_mode="current_user"` 的 Provider，保存那个 worker 是带管理员 PAT 去拉的目录，peer 的重载是匿名的。一个只存在于网关清单、库里没有任何 override 的模型，peer 重建不出来，于是保持原 profile。

  这是有意的，两个理由：一是凭据不跨进程传；二是这类 Provider 的目录本来就按凭据指纹隔离（`ModelCatalogService` 里的租户隔离不变量），把管理员那一份搬给别的 worker 等于让一个人的目录变成全局目录，比不同步更糟。

  结果与"重启一次"完全一致——本设计的保证是"收到通知后的行为 == 重启后的行为"，这条边界不破坏它。但 peer 装不上任何 profile 时会打一条 warning，不让它静默（见 §2.7）。

- **不覆盖跨容器的多实例部署。** 本方案寻址靠的是同容器内 entrypoint 的端口排布；不同容器共享一个 PostgreSQL 的部署仍然只有处理请求的那个实例立即生效。仓库里没有"活跃实例"登记表（`SessionServiceRouteStore` 记的是会话归属，`daemon_instances` 记的是用户电脑），要覆盖它需要 #1645 里提到的版本号比对方案，属于另一件事。
- **不改 `/api/config/models` 在 profile 缺失时的静默降级。** 它是这次排查绕远路的直接原因，但补日志与本设计的同步机制是两回事，避免把两个改动混在一个 PR 里。
