# 实现审查：我的电脑模式

审查范围：`host/src/blade_agent/host/sandbox/docker.py`、session 创建链路、重置接口、前端入口、SDK 暴露面、OOM 事件处理。

## 结论

发现 4 个问题；已修 3 个；待决策 1 个。

## 🔴 已修复

1. `web/packages/agent-kit/src/client/resources/sessions.ts:7`：SDK 的 `CreateSessionRequest` 曾暴露 `is_persistent`，且 `toCreateSessionPayload` 会原样转发，第三方 SDK 可绕过入口限制开启持久容器。  
   修复：移除 SDK 请求类型和 payload 中的 `is_persistent` 字段。提交：`e5ccfcf5 fix(review): 移除 SDK 持久会话入口`

2. `host/src/blade_agent/host/_engine_session_create.py:39`：`is_persistent=True` 且 `user_id=None` 时，session 可先创建成功，直到首次创建沙盒才抛错，留下语义不完整的会话。  
   修复：在 `Engine.create_session()` 入口提前校验并拒绝。提交：`a365d9d4 fix(review): 校验持久会话用户身份`

3. `host/src/blade_agent/host/sandbox/docker.py:1247`：`reap_orphans` 的持久容器分支未使用与 `_ensure_persistent_container` 相同的用户级锁，可能在 ensure 启动容器但尚未写入租约时基于陈旧 label stop 容器。  
   修复：抽出 `_persistent_lock_key()`，reap 持久分支按 `(user_id, sandbox_type)` 加锁，并在锁内重新 `reload`、读取 heartbeat 和 active leases 后再 stop。提交：`be4282fa fix(review): 避免 reap 误停持久容器`

## 🟡 待决策

1. `host/src/blade_agent/host/sandbox/docker.py:69`：设计文档要求进程重启后从 `session_index` 恢复持久容器租约，但当前实现只有进程内 `_lease_counts`，未看到启动恢复逻辑。  
   风险：server 进程重启后，Docker label 中的 `blade.active_leases` 可能与真实 active session 不一致；如果后续恢复运行中的 session，reap 可能过早 stop 持久容器。  
   建议：如果产品需要支持进程重启后恢复 active session，启动时按 `list_active_persistent(user_id)` 重建 `_lease_counts`/label；如果不支持恢复，则把 design.md 中该承诺删除，并在启动时保守清零或中断旧 running session。

## 核查结果

- reset 鉴权：`/api/users/me/reset-computer` 只从 `get_current_user_id` 取当前用户，调用 `engine.reset_user_computer(user_id)`，未发现可重置他人容器的参数入口。
- reset 清理顺序：当前实现先 `container.remove(force=True)`，再 `volume.remove(force=True)`；Docker `remove(force=True)` 可处理 running 容器，顺序正确。
- Conflict 重试：最多 3 次，当前不会无限循环。
- 资源限制：内存、CPU、pids、storage size 均来自后端 `SandboxConfig`，前端请求体不能注入这些参数。
- 同用户双 tab 新建：同进程通过 `_persistent_container_locks[(user_id, type)]` 串行；跨进程依赖 Docker name conflict 后 `get(name)` 回收，未发现双 create。
- OOM 事件桥：前端识别 `exit_code=137`/文本中的 137 并归一成业务文案，覆盖基本路径；建议后续补一个前端单测锁定该行为。

## 验证

- `uv run pytest server/tests/test_session_create_is_persistent.py host/tests/test_docker_persistent.py`
- `uv run pytest host/tests/test_docker_persistent.py`
- `cd web && pnpm typecheck`
