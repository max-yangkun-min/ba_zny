# 用户登记执行资源隔离

本次完整解决 #4407；#2555 的跨用户并发和整体容量验收继续独立跟踪。实现基线为 main `92cda6cd2`。

2026-11-11 prodapp 登录回调出现 `503 user database is busy`，重启后恢复。故障 worker 约占 13 GiB RSS，事件循环存在秒级延迟；没有 heap/core，内存对象来源尚未确认。独立复现证实：默认 executor 被无关任务占满时，用户登记耗尽 500ms 预算，数据库调用次数为零。扩大预算不能消除这项资源竞争。

## 选择与边界

`BladeAgentProvisioner` 拥有单线程专池，随 provisioner 创建，线程在首次提交时启动。继续使用原有串行锁：只有持锁者可以提交，且实际同步作业结束的回调才释放锁。因此执行池最多存在一个已提交作业，取消或超时不会形成后台积压。等待锁仍计入原有 500ms 总预算；不改造跨用户并发，不新增环境变量，也不复用 daemon-store 或 sandbox 的业务线程池。

同步数据库工作继续调用 `UserDB.ensure_casdoor_user_with_result`，传递原有 deadline 和取消事件，保留事务及 SQLite/PostgreSQL 预算协议。用户身份绑定、撤销、401、Cookie 和现有短暂 profile cache 均保持原语义；没有新增认证成功缓存或 OAuth code 重试。

`aclose()` 先停止接纳并通知当前作业取消，再异步等待同一把锁。拿到锁意味着同步工作已经退出，这时调用 `shutdown(wait=False)`；不在 event loop 中 join，也不把关闭工作排进默认 executor。现有 `close_auth()` 接入这个关闭步骤，应用 lifespan 随后才销毁数据库引擎。关闭开始后的登记请求（包括等待锁的旧请求）返回原有可重试 503，不能在数据库销毁后迟到执行。

外部错误文案、状态码及 `Retry-After: 1` 保持不变，避免改变 SDK 错误包装契约。内部 warning 只输出低基数原因 `admission_timeout`、`execution_timeout`、`database_busy`，不输出 claims、OAuth code/state、token、用户身份或异常内容。

## 入口与消费方核查

OAuth 回调通过 blade-auth-client 的 provisioner 登记；REST、Socket.IO 与内部身份桥接通过 `verify_and_provision` 调用同一 `auth.provision`。它们共享本次隔离与错误语义，无需逐入口改造。`_refresh_verify_and_provision` 继续将登记 503 包装成 `AuthDependencyUnavailable` 并保留 Retry-After；内置 Web、扩展和嵌入式 SDK 的认证契约不变。名册同步走自己的 UserDB 边界及执行路径，不迁入认证池。

PA 的 I1–I5 涉及输入消费、runner、工具发布及时间线归属，本次不触达；聊天实时事件与历史投影均无修改。现有 daemon-store、sandbox 专池没有应用关闭所有权，且有各自业务负载，不能承担登录隔离。

## 验证

在 `tests/test_auth_provision.py` 复用真实临时 SQLite UserDB，补充默认池唯一线程被占用时仍完成身份绑定、取消/超时后同步作业退出前不放行，以及关闭等待期间 event loop 继续运行且不使用默认池的回归。保留并运行首次绑定、资料更新、事务回滚、连接池耗尽、名册与首次登录共用映射边界等既有测试。另跑认证缓存、凭证、上游错误与 HTTP 客户端测试，验证错误及关闭接线；受影响正式 Python 模块执行 Cython 原生编译检查。具体命令与结果写入实现回报。

这项修复不保证严重阻塞的 event loop 满足 500ms 预算，也不解释或解决所有内存增长。生产发布、部署及完整容量验证不属于本次范围；PostgreSQL 验证是否执行以实现回报为准，不能以 SQLite 通过代替。
