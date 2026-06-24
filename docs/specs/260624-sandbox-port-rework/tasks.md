# 实施计划

- [ ] 1. 端口池核心重构
  - 常量迁移：HOST_PORT_START=21000, HOST_PORT_END=25000, DEFAULT_ALLOCATION_COUNT=3
  - 删除 CONTAINER_PORT_START，allocate 返回 container_port == host_port
  - allocate 查询加 `host_port BETWEEN ? AND ?` 限定
  - bind 探测改为懒探测（先查已分配，新分配时只探测候选块）
  - reconcile 改为按 sessions 表存在性清理
  - 新增 reclaim_ports 方法（同一连接查 sessions 表，按 last_sequence ASC 回收未置顶会话）
  - 新增 port_change_notifications 表
  - 更新 test_sandbox_port_pool.py
  - **文件**: `server/src/blade_agent/services/sandbox_port_pool.py`, `tests/test_sandbox_port_pool.py`
  - _关联决策：D-01, D-03, D-04, D-05_

- [ ] 2. 会话路由 + JSON 快照清理 + reaper 解耦
  - sessions.py：删除 vibe-coding-v2 条件，统一分配 3 端口，删除 write_sandbox_ports 调用，会话删除无条件释放
  - manager.py：删除 json 读写方法，read_sandbox_ports 改查 SQLite（注入 db_path）
  - app.py：reaper 不传 on_reap，reconcile 传 sessions 表 session_ids
  - sessions.py：_session_host_port_map 简化为纯 port_pool 查询
  - 更新 test_server_sessions_routes.py
  - **文件**: `server/src/blade_agent/server/routes/sessions.py`, `host/src/blade_agent/host/sessions/manager.py`, `server/src/blade_agent/server/app.py`, `tests/test_server_sessions_routes.py`
  - _关联决策：D-02, D-05, D-06, D-09_

- [ ] 3. PortMapping 简化 + 提示词模板更新
  - prompt_renderer.py：PortMapping 新增 port 属性
  - port_context.py：构建时 container_port == host_port
  - prompt.py：_normalize_sandbox_ports 适配
  - AGENTS.md.j2（vibe-coding-v2 模板）：端口表只展示 port 和 access_url
  - 更新 test_orchestrator_prompt.py, test_fork_prompt_cwd.py
  - **文件**: `host/src/blade_agent/host/solutions/prompt_renderer.py`, `host/src/blade_agent/host/orchestrator/port_context.py`, `host/src/blade_agent/host/orchestrator/prompt.py`, `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/AGENTS.md.j2`, 相关测试
  - _关联决策：D-01, D-07_

- [ ] 4. 端口变化通知 Hook
  - 新建 port_change_hook.py：消费 SQLite 通知记录，注入一次性 reminder
  - chat.py：注册 hook（独立于 compactor）
  - 新增测试：通知出现一次、不进历史、后续轮不重复
  - **文件**: `host/src/blade_agent/host/orchestrator/port_change_hook.py`(新), `host/src/blade_agent/host/orchestrator/chat.py`, 测试
  - _关联决策：D-08_

- [ ] 5. 全量验证
  - `uv run ruff check core/src/ host/src/ server/src/ tests/`
  - `uv run pytest`
  - 确认所有现有测试通过（特别是 test_deploy_manager.py 不受影响）
