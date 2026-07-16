# 实施计划

全部完成。

- [x] 1. `DaemonInstanceRow`（server 层）+ `SessionRuntimeRow`（host 层）+ Alembic 迁移
- [x] 2. `DaemonStore`：密钥管理（单 key）+ 实例 upsert/list/delete
- [x] 3. `DaemonRegistry`：`daemon_id → conn` + `DaemonOfflineError`
- [x] 4. WebSocket `/ws/daemon` 端点 + REST API（密钥 + 实例 CRUD + 下载）
- [x] 5. `SessionRuntimeIndex`：session_runtime bind/get
- [x] 6. session 创建时绑定 runtime + init_session RPC 获取真实路径
- [x] 7. `_try_create_daemon_provider` 按 session_runtime 记录选 provider
- [x] 8. 路径透传：`passthrough_paths` + `register_daemon_session_path`
- [x] 9. `ensure_daemon_session_path` 在 `_chat` 入口提前注册展示路径
- [x] 10. machine_id 包含 OS 用户名
- [x] 11. 前端 RuntimePanel：daemon 列表 + 默认运行时选择 + 改名/删除
- [x] 12. 前端按系统区分的下载 + 启动命令 + 前置步骤
- [x] 13. `CreateSessionRequest` + `toCreateSessionPayload` 加 runtime_type/daemon_id
