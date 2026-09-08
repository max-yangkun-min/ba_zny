# 用户本地记录写入移出事件循环（#2437）

## 问题与方案

`BladeAgentProvisioner.provision_user` 是异步入口，但用户绑定、显示名查询/更新及 mock key 查询/创建都同步执行，数据库等待会阻塞同一事件循环的其他请求。

将上述完整单元放入默认线程池；所有数据库 session 仍由原存储方法在线程内创建、使用、关闭，不传递活 session。每个 provisioner 只有一个执行名额，保持登录请求的串行写入顺序。UserDB 的 `find_or_create_oauth_user_with_result` 另以线程锁覆盖完整读取、创建、绑定与资料同步，所有 Casdoor 包装入口复用此边界，避免登录和花名册补建竞争。等待名额的请求留在异步锁队列中，不占线程，也不向 executor 提交工作；不新增配置或缓存。

请求取消可以立即返回，但不能取消已提交的同步工作。`shield` 保护 executor future，完成回调在实际工作完成后才释放名额并取走异常。尚未拿到名额的请求取消后不执行写入。执行失败原样传回调用者，下一请求可重试；原有部分提交和重试幂等语义不变。

## 覆盖入口

- REST SDK dependency：装配时注入同一个 `BladeAgentProvisioner`，SDK 认证调用其 `provision_user`。
- `/internal/whoami`：`get_current_user_id_with_query_token` → BA `authenticate_request` → SDK request authenticator → `auth.provisioner`。
- Socket.IO 和 API key middleware：`verify_and_provision_cached` → 缓存刷新 → `auth.provision` → 同一 provisioner。
- Agent Board 的 `resolve_member_ids` 和 `list_assignable_users` 在获取 BO roster 后，将整段 `provision_roster_users` 移入线程，等待 UserDB 锁也不会阻塞 loop。仓库生产代码中没有其他直接调用 OAuth find/create 的入口；同步测试调用仍受领域锁保护。
- 显式 `auth.provision` 和 OAuth 回调也使用该实例。缓存命中仍保持现状，不扩大缓存或撤销窗口。

## 验证与范围

通过事件控制慢数据库，验证 loop 可以继续处理取消和排队、取消不能提前释放名额、取消排队者不提交工作。并发首次登录验证唯一用户绑定及 mock key，已有用户显示名更新和数据库失败重试复用真实临时 SQLite 库。回归 OAuth 和 Socket.IO 相关现有测试。

这是单进程实例的调度修复，不更改数据库 schema、跨进程唯一性策略、SDK client 生命周期或 Go 鉴权实现。不承诺提高单库写入吞吐；数据库慢时请求仍需排队，但其他异步工作可继续。

## 本地对照（2026-09-08）

使用 blade-auth-client 0.4.18、真实临时 SQLite 库；12 个同时到达的不同用户请求，每次同步工作额外注入 20 ms 等待，以 1 ms heartbeat 采样。改前直接执行提取出的原同步方法，改后走新异步入口；SQLAlchemy 事件统计 SQL，在线程提交与开始处分别计时。这是本地阻塞注入实验，不是生产压测。

| 指标 | 改前 | 改后 |
| --- | ---: | ---: |
| 全部完成耗时 | 329.62 ms | 450.83 ms |
| 从同时到达到完成的平均耗时 | 183.18 ms | 264.74 ms |
| 最大 loop lag | 328.70 ms | 1.07 ms |
| heartbeat 采样数 | 1 | 355 |
| 到达到实际执行的平均排队时间 | 155.73 ms | 227.35 ms |
| executor 提交到工作开始的平均等待 | 不使用线程池 | 0.09 ms |
| SQL 次数 | 108 | 108 |

本地调度和 SQLite 耗时有波动；不据此宣称吞吐改善。验证目标是同步等待不再占用事件循环，SQL 工作量保持不变。

executor 的底层工作持有完成回调链，调用方取消不会丢失工作引用。完成回调消耗异常，避免取消后出现未取走的 future 异常。正常事件循环关闭会等待默认 executor 收尾；不承诺进程被强杀时完成尚未提交的事务，也不新增关机等待协议。

## 线上审查修正：登录与花名册交错

provisioner 队列只覆盖登录；花名册原先在 loop 同步调用 UserDB，移线程后会与首次登录竞争。
互斥下沉到共享 UserDB 领域方法，锁内 helper 不回调公开 provision 方法，避免非重入锁递归。
应用通过 `get_user_db` 共享同一个 UserDB；锁保证该实例所有线程入口。独立 UserDB 实例或不同进程的原有竞争不在此调度修复内，不宣称数据库级原子 upsert。
事件控制的真实 SQLite 回归交错登录和两个花名册入口，验证在登录创建前暂停时花名册仍允许 loop 前进，结束后只保留一个用户及绑定且成员不被遗漏。

反证检查：临时只移除领域锁、保留线程迁移，新增竞态用例在真实 SQLite 产生第二个随机本地用户并失败；恢复锁后两个入口用例通过。
