# A3：Python / Go 幂等用户事务

对应 #2464，Related to #2461。本文落实 [行为契约 D1](behavior-contract.md)，不是生产切流证明。

## 需求与边界

- 当登录、HTTP、Socket.IO、组织名单或 Go 同时落地同一可信身份时，所有成功调用必须返回同一个 BA 用户 ID。
- 当创建绑定或资料更新失败时，本次创建的用户必须一并回滚。已有绑定不能由普通鉴权改绑；dangling 绑定保留的 BA ID 也不能分给新身份。
- 当资料未变化时，只读返回；当数据库竞争超过预算时明确返回 busy，不误报凭证无效。
- 不新增 schema、迁移、环境变量或写入服务，不直接用 sub 替代已有 BA ID。Go 组件不接生产路由，A5 才做完整接线。

## 事务与字段规则

Python `UserDB` 的公开入口拥有 commit，内部 `_create_oauth_user` / `_link_oauth` / `_sync_user_profile` 不再提前提交。登录的 display_name 同步并入同一事务，组织名单复用该入口，不另外创建绑定；其后 org_id 批量对账也使用同一有界事务执行器，不能在用户解析完成后再进入普通 5 秒锁等待。Go `internal/host/users.Store.Resolve` 接收已验证的身份字段，不依赖 SDK 或 Python。

```text
只读查询绑定 + 用户 + 资料 → 无变化直接返回
需要写入 → 新事务 → 重查绑定
  已绑定：只沿用原 user_id；缺失用户按同 ID 恢复
  无绑定：sub 未被 users 或任何 oauth_accounts.user_id 占用且 provider=casdoor 时优先沿用，否则分配同样检查两表占用的随机 ID
  创建用户 + 建立绑定 + 更新变化字段 → 一次 commit
已知竞争 → 整笔 rollback → 新事务重读
```

SQLite 写事务用 `BEGIN IMMEDIATE`；连接只在本次借用期间 busy_timeout=0，退出前恢复，不改变共享池配置。PG 使用 READ COMMITTED。唯一约束仍为 users.id、users.username、oauth_accounts(provider, provider_user_id)，Go 不建表。

PG 只重试 23505 的对应约束、40001、40P01；SQLite 重试 UNIQUE/PRIMARY KEY 与 BUSY。Python 在 READ COMMITTED 下可能创建用户后再次读到竞争者的新绑定，此时抛专用竞争异常并整体回滚，不覆盖绑定。其他 SQL/触发器错误直接失败；SQLAlchemy 连接池 TimeoutError 和本次 statement_timeout 到期直接报 busy，不混同任意 SQL 错误。

最多 8 次尝试，退避从 5ms 指数增长、单次不超过 64ms，总数据库预算为剩余请求预算与 500ms 的较小值。首次混合实验发现线性 2ms 退避过短，已调整；不通过放宽总预算隐藏竞争。

用户名保留原基础名与后缀规则，Go 同步 Python str.strip 对 U+001C–001F 的处理；avatar=None 保留用户头像；显式 display_name=None 清空显示名，未提供则不更新。绑定中的 provider_username / union_id / avatar 仍同步输入值。只更新变化列。不引入资料版本，不能承诺旧 Claims 永远不覆盖新资料。

## 取消和同步驱动的边界

Go 的查询、借连接、事务均传入 context。Python SDK provisioner 从排队开始限时 500ms，到期返回 503 / Retry-After: 1；取消通过线程 Event 传到 UserDB，在 checkout 后、每条 SQL 前和 commit 前检查。PG 每条语句按剩余预算设置 statement_timeout。真实和 mock 名单的解析、对账及本地查询都经过 500ms 有界异步入口，不能直接在线程池无界等待或阻塞事件循环。deadline/Event 贯穿所有成员 ensure 和最后的 set_org_ids；每个 UserDB 最多一个名单 worker，在同步工作真正退出前保留 slot，后续请求直接返回 503，不继续堆积后台任务。org_id 无变化时同样走只读快路径。

Python 同步 SQLAlchemy checkout / 新建连接本身不能强制打断。请求到期会停止等待，但后台线程可能仍等待 checkout；锁保留到该工作退出，防止同一 provisioner 或名单入口不断堆积线程。迟到的连接在访问用户表前检查取消/期限，不得继续写入。已进入同步 commit 的操作允许结束，幂等保证客户端重试取回同一绑定。这里不宣称整个同步驱动可在 500ms 内强制释放，也不改变共享 pool_timeout；A6 仍需验证故障时后台工作收敛。

## 附属写入和 A5 接口

mock 自动 key 在用户事务后处理；普通登录不恢复已撤销的固定 mock PAT，重复创建作为幂等结果。Go `CheckPAT` 只查 hash 对应的可选本地记录（ID / UserID / Revoked），无记录不否定中心有效 PAT；不承担凭证验证，也不接受旧 key。A5 仍须保证所有适用来源执行本地撤销。

两种语言 `TouchLastUsed` / `touch_last_used` 将新时间写为 UTC，只在存储时间更小时更新，不回退统计值；统计不参与放行。已有时间由当前统计写入路径产生 UTC ISO 格式，不做历史数据迁移。

## 验证与发布顺序

- Python 回归覆盖：事务断点无孤立用户、相同资料无写、资料清空/保留、锁竞争预算、迟到 checkout 取消不写、真实/mock 两条名单路由在 30 秒池超时配置下 500ms 返回且不堆任务、登录与名单竞争、mock 撤销不复活、统计时间不回退。
- Go 回归覆盖：已有 ID 不抢用、资料后缀、写锁下只读快路、绑定失败回滚、预算/取消、本地 PAT 和单调统计；运行 race 检查。
- `uv run python scripts/check_auth_user_transactions.py [--postgres-url <临时本机库>]` 使用实际 ORM 建表和生产实现，4 Go + 4 Python 独立进程同时操作。Go worker 位于 testdata，不是产品 CLI。脚本只允许 localhost PG，创建并清理随机 schema，凭据通过 stdin 传递，不写日志。
- 本轮在 SQLite WAL / PostgreSQL 16 上各完成 112 次跨进程调用：首次、sub 占用、同名不同身份、已有异 ID 绑定、dangling、保留 ID 冲突及并发恢复、Unicode 资料同步、写锁下只读、插入后故障回滚与重试，均符合预期。不是 A6 整条鉴权链容量验收。

先升级全部共享数据库的 Python 写入者，再由 A5 启用 Go 写入。上线前只读核查实际约束和异常记录；回退 Go 接线时保留 Python 修复。当前未发版、部署或访问生产数据库。
