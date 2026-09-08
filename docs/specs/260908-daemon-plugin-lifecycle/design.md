# daemon 会话资产的结束边界

## 现有问题与边界

`_sync_directory` 会先删除整个目标；插件变化触发的技能同步因此会覆盖已有文件。另一个独立问题是 daemon 每条 RPC 在 goroutine 内执行，Host 超时只移除等待中的 Future。进程内取消、写入前查询 SessionRow、本地文件锁都不能阻止晚到的远端写入。

本设计扩展现有 Session runtime 绑定，不增加插件专用会话生命周期。范围是平台管理的会话资产与关联执行，不改变用户业务目录的既有访问权限，不提供旧 daemon 协议回退，不涉及生产部署或版本协商。

## 数据与状态

SessionRuntimeRow 增加 `runtime_generation`（初始 1）与 `runtime_state`（active/closing/deleted）。普通运行绑定查询只返回 active；恢复与清理使用明确的内部查询。SQLite 原地补列，PostgreSQL 走现有 Alembic 链。

关闭通过数据库 CAS 将 active 转为更高代次的 closing。完成删除必须在同一事务中验证 closing 的代次、删除 SessionRow、将 runtime 绑定标记为 deleted。恢复同样通过事务确认 SessionRow 仍存在，再转为更高代次的 active。数据库状态不能确认时保持关闭，不依据异常类型猜测提交结果。

## daemon 接收端协议

平台资产 RPC 和关联的 prepare/execute 请求附带 `runtime_session_id` 与 `runtime_generation`。执行端实例持有其准备时的代次；不能在每次 RPC 前读取新代次来给旧工作重新授权。

`session_runtime_fence` 接受 session、generation、action（open/close/cleanup），不接受任意文件路径。状态记录放在被清理目录之外的 `.blade/runtime-lifecycle`，写入需原子持久化。

- open：只开放新代次；同代次已经开放时幂等，已关闭时不能重新开放。
- close：先持久关闭，再取消关联准备/执行并等待结束；确认意味着此前写入已结束、后续旧代次操作必定被拒绝。截止时间内未结束时返回忙并保持关闭。
- cleanup：只允许对同代次的已关闭且排空状态清理平台 runtime 目录，保留状态记录。

同一会话的检查、写入或发布与关闭共享接收端屏障，不锁住其他会话。普通业务路径沿既有语义；未携带有效代次的请求不能写平台会话资产。旧代次的 open/close/cleanup 一律拒绝。

## Host 删除与恢复

先登记 closing 并请求 daemon 关闭，成功后再提交数据库删除。提交前失败时保留文件，并以更高代次恢复；提交后不再 uncancel 或重开。清理失败保留 deleted 绑定，由后续清理重试处理。RPC 超时只是结果未知，关闭和清理可按同代次重试。Host 短事务复用现有会话 mutation 协调；不将 SQLite 写锁跨网络等待持有。

所有初建、恢复、SkillUse、插件变化、单 Skill 导入以及 MCP 准备应进入同一会话资产通道。复制使用本次 staging 与 create-only 发布，保留普通执行位；既有文件不被重铺。显式更新仅作用于被更新 Skill，自身失败清理也不能删除其他资产。

## 验证

用受控事件验证两 worker、迟到写、执行超时、关闭确认丢失、数据库删除失败、新代次恢复后旧 cleanup 晚到，以及 daemon 重启后的拒绝。验证同用户不同会话不串行，已有用户文件和执行位保留。执行相关测试覆盖 POSIX 与 Windows 编译路径；真实环境验证明确记录已运行的平台。
