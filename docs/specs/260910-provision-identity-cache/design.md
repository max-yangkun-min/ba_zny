# 身份映射缓存：让稳态请求不再进入用户库

对应 #2555 的测量输入。本切片只解决一件事：**已登记用户、资料没变的请求，不应该再拿一次
provision 全局锁、占一个共享线程、领一条数据库连接。**

不改凭证选择、不改本地 key 撤销、不改 license、不改 ACL，不新增环境变量、schema 或公共接口。

## 1. 问题

`BladeAgentProvisioner.provision_user` 把可信 claims 登记成本地用户。老用户即使姓名头像都没变，
仍然要走完整条路径：

```
全局 asyncio.Lock  →  默认线程池（全仓 264 处 run_in_executor 共用）
                   →  共享连接池（PG pool_size=5 + max_overflow=5，全库所有 store 共用）
                   →  2 条 SELECT（oauth_accounts + users）
```

`asyncio.timeout(0.5)` 罩住的是**排队 + 线程调度 + 连接 checkout + SQL** 这一整段。20 个验证槽
把并发 provision 限死在 20 以内，20 个作业彼此串行只有几十毫秒，够不到 0.5 秒——所以 503 不是
自己人排队排出来的，而是 provision 与会话写入、看板查询等**全站负载抢同一个线程池和连接池**。

一慢，两个出口同时冒：

- 0.5 秒预算耗尽 → `503 user database is busy`
- 慢作业占住验证槽 → 第 21 个不同 token → `429 authentication refresh is busy`

同一个原因，两种表现。

## 2. 为什么做缓存，以及与 #2555 I2 的分歧

#2555 的硬性约定 I2 写明「不新增用户资料/身份绑定结果缓存」，§2.4 给的理由是三点顾虑，并说
「本期先利用已有只读快路径并行化，**再用测量决定是否需要另一项缓存设计**」。

本 PR 就是那份测量，同时对三点顾虑逐条给出处理。**它不替代 #2555 的有界并发**——两者互补且
可叠加：缓存命中在池入口之前返回，未命中仍完整走 `_ProvisionWorkPool`。

### 2.1 测量

真实 `UserDB` + 真实 provisioner，24 个已登记用户、20 并发，SQLite。

**空闲库**（只有鉴权在跑）：

| 形态 | 吞吐 | 503 | p50 | p99 |
| --- | --- | --- | --- | --- |
| 无缓存 | 2,906 req/s | 0/800 | 3.51 ms | 7.83 ms |
| 有缓存 | 69,079 req/s | 0/800 | 0.00 ms | 4.24 ms |

**有竞争**（16 个后台任务占住共享线程池并写同一个库，模拟会话/看板负载）——这才是线上出 503
的场景：

| 形态 | 吞吐 | 503 | p50 | p99 |
| --- | --- | --- | --- | --- |
| 无缓存 | 40 req/s | **210/600（35.0%）** | 396.03 ms | 501.66 ms |
| 有缓存 | 603 req/s | **8/600（1.3%）** | 0.00 ms | 501.02 ms |

无缓存时 p50 贴着 396 ms，几乎每个请求都在 0.5 秒预算边缘——这正是「和全站抢资源」的直接证据。
剩余 1.3% 是 24 个用户各自的**首次 miss** 撞上竞争，属于冷场景，缓存治不了，**正是 #2555 有界
并发要解决的部分**。

> **2026-11-12 更新**：`scripts/pressure_whoami.py` 随 whoami 退出一起下线（#4439）。`useLocalAuthChain` 启用后 Go 不再调用 `/api/internal/whoami`，该端点与这份复现脚本均已删除；下面的数值保留为当时决策的依据。

~~复现：`scripts/pressure_whoami.py`（对活服务），或 PR 描述里的离线对照脚本。~~

### 2.2 逐条回应 §2.4 的三点顾虑

| 顾虑 | 处理 |
| --- | --- |
| 资料修改 | 缓存键就是 `UserDB._provision_changes` 比较的那组字段。资料一变，键就变，必然 miss 并走真实 provision 同步——同步语义**一字未改**，不存在「缓存挡住了资料更新」这条路径 |
| 跨进程失效 | 缓存的是 `sub → 本地 user_id` 映射。`oauth_accounts` 的 `uq_oauth_provider_sub` 保证它一旦建立就不再变，是单调量，多实例各存一份不产生分歧 |
| 用户删除 | 本地不删用户（删号是 blade-oauth 侧的动作，本地行保留）。直接改库的运维动作由 300 秒 TTL 兜底，与 blade-oauth 侧 5 秒缓存「兜管理员直接改库」的定位一致 |

## 3. 缓存契约

```python
ProvisionFingerprint = tuple[str, str, str | None, str | None]
#                        sub   username  picture   name
```

- **键是验签后的 claims，不是 token。**内存里不多留一份凭据；同一个人的 cookie、沙盒 PAT、
  SDK PAT 是三枚 token、一个 sub，共享同一条缓存。
- **值只有 `User`。**其中被下游读到的只有 `id` / `username` / `avatar_url`
  （`AuthenticatedUser` 与 `/api/auth/me` 只取这三个）；`org_id` / `display_name` 的消费方一律
  另查数据库，不经过这里。
- TTL 300 秒，上限 4096 条；淘汰先清过期项，仍超限再按到期时间裁最早的。clock 可注入，测试
  不依赖 sleep。
- 内部常量，**不新增环境变量**（与 `_VERIFY_PROVISION_REFRESH_CAPACITY` 同一处理）。

### 3.1 它没有缓存什么

这**不是** #2486 删掉的那个 fresh 60s / stale 120s 整包缓存。那一个连「凭证此刻是否有效」一起
冻住，把撤销推到 5 秒预算之外，删得对。本切片只记住「这个 sub 对应哪个本地用户」，下面三样
全部留在缓存外面、逐请求判定：

```python
# api_key_middleware.py / auth_setup.authenticate_request 的实际顺序
require_current_user_key(token, store)   # 本地吊销 ①
user, claims = await verify_and_provision(token)   # ← 缓存只在 provision 这一步之内
require_current_user_key(token, store)   # 本地吊销 ②（覆盖验证期间发生的撤销）
require_http_user_capacity(...)
await enforce_license(token)             # license 门
```

SDK 侧的 PAT 5 秒缓存、JWT 吊销 5 秒缓存、JWKS 300 秒缓存和 fail-open/fail-close 策略一律不动。
端到端撤销延迟不变。

回归 `test_one_person_two_credentials_share_a_single_entry` 钉住这条边界：同一人两枚凭据，
**verify 逐请求执行三次，落库只一次**。

## 4. 已知边界

- **冷场景不受益。**首登风暴、进程重启后缓存为空、批量开户——全是 miss，仍在全局锁后排队。
  这部分由 #2555 的有界并发处理，两者叠加。
- **上游慢时无效。**键来自 claims，缓存查询在 `verify` 之后。blade-oauth 慢且 SDK 5 秒缓存已
  过期时，槽位照样被占满，仍会 429。
- **`503 user database is busy` 有第二个来源。**`routes/_org_directory.py` 用同样的文案和 0.5 秒
  预算，服务 agent-board 的组织成员目录，与鉴权无关。排查时必须按路径区分，否则会误判本改动
  的效果。
- **一次 v3 PAT 请求仍有 3 次 `user_api_keys` 查询**（其中两次是同一个 hash），本 PR 不动。
  它们不产生这条 503，但继续占用同一个线程池与连接池，值得单独合并。

## 5. 本 PR 不做什么

不实现 #2555 的 `_ProvisionWorkPool` 有界并发；不拆 `_bounded_user_transaction` 的读写路径；
不合并 `user_api_keys` 的重复查询；不恢复整包认证成功 SWR；不改 SDK TTL、连接池规格或 0.5 秒
预算；不改 Go 侧鉴权与 whoami 归属。
