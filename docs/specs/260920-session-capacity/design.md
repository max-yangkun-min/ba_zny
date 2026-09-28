# 每用户并行活跃会话上限

关联 #2718。原限制在创建接口计算一分钟内创建数量，同时只统计当前进程的 running 任务；续聊未检查，后台还有按十分钟创建数量停止任务的逻辑。这些口径不能代表同时执行数量。

## 产品口径

- 运营中心 → 运行资源配置每用户同时执行的沙盒会话上限，默认 16，正整数。
- 开始执行（包括准备阶段）、模型生成、工具执行占名额。AskUserQuestion 和工具权限确认导致的暂停不占，回答后恢复重新检查。
- 空会话、历史、已完成、已停止不占；同会话内 fork 不另算会话。daemon/native 行为不变。
- 保存后新启动按新值检查；降低上限不终止已开始的任务。
- 删除每分钟创建限制和十分钟创建过多的停止规则；保留父链深度、长时间无交互回收。HTTP 请求保护独立保留。

## 实现与链路

复用 sandbox.resource_limits 平台配置及管理员鉴权。统一 Engine._chat 的操作范围负责活动名额，包括 Socket.IO、REST 恢复、定时任务、后台与 fork 恢复。软件工厂提前到工作区准备之前占用名额，再交给同一 Engine 执行链。新建空会话不占名额。

复用 session_activity_lease 表，不新增 schema。执行前同步完成异步数据库准入：按用户串行统计未到期活动租约并登记本次活动，SQLite 写事务和 PG 用户事务锁防止跨进程超卖。只按租约统计，不依赖上轮 completed 状态（续聊准备时状态尚未变更）。结束、暂停和取消释放；进程退出遗留记录按现有 30 秒租约过期。数据库操作在线程中运行，不阻塞 Python event loop。

超限显示配置的实际值与可操作建议：当前同时执行的会话已达到上限（每用户 N 个），请等待任务结束，或停止其他正在执行的会话后重试。Socket.IO 通过拒绝 ack 返回，不落失败历史、不消耗用户的待回答问题；其他后台执行入口沿用现有失败呈现链路。

## 验收证据

覆盖配置保存/鉴权、跨 worker 用户配额竞争、用户隔离、完成/暂停/取消释放、过期恢复、重复续聊与配置变更、等待用户不占位，以及创建超过十个空会话不被拦截。验证实际 Engine 装饰器和 Socket.IO 拒绝链路；检查 SDK/Web 的 ack 文案传播。增加数据库 IO 不阻塞 event loop 的定向证据。

不修改网关请求保护，不扩展 daemon 配额，不新增环境变量，不调整父链深度规则。

## 已验证

- 相关 Python 回归：`test_session_activity_lease`、`test_admin_sandbox_limits`、`test_server_socketio_handlers`、`test_server_sessions_routes`、`test_scheduler_service`、`test_host_sessions`、`test_server_socketio_projection`、`test_agent_board_task_runs`、`test_server_legacy_session`、`test_session_layout`：279 passed，2 skipped（现有测试）。覆盖取消准入、暂停释放、过期租约不复活、失去名额停止执行、软件工厂准备前拒绝、续聊拒绝时保留提问与 REST 409。
- 独立 PostgreSQL 16 容器，真实迁移后 4 个进程竞争启动 12 个会话，上限 3：放行 3、拒绝 9；单次准入最大 33.05 ms。所有新增准入/心跳/释放 IO 在线程池运行，受阻 IO 与取消的测试证明 event loop 仍可推进。
- Ruff、`pyright core/src/ server/src/`、Web typecheck、修改文件 Biome、SDK 类型生成检查通过；SDK 现有会话测试 78 项通过（含拒绝后的乐观状态回滚）。
- 不新增表或迁移。进程异常退出依靠现有 30 秒租约过期；心跳确认租约已失效时停止旧执行，禁止直接复活已过期的名额；结束时释放失败只记录日志、等租约到期，不把已完成任务误报为失败。
- 未进行真实浏览器/沙盒端到端运行或线上部署；本次前端是现有配置表单新增数值输入，未调整加载与分包。
