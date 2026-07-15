# 实施计划

- [x] 1. 数据模型 + Alembic 迁移
  - `DaemonInstanceRow`（server 层）+ `SessionRuntimeRow`（host 层）
  - 删除 `AuthUser` 的 3 个 daemon 列
  - Alembic 迁移 `e2f3a4b5c6d7` 含数据搬迁

- [x] 2. DaemonStore + DaemonRegistry 重构
  - `daemon_keys.py` 删除，新建 `daemon_store.py` 操作 `daemon_instances` 表
  - `DaemonRegistry` 从 `user_id→conn` 改为 `daemon_id→conn`
  - 新增 `DaemonOfflineError` 异常

- [x] 3. WS 端点 + REST API 重构
  - WS 握手通过 key 查 `daemon_instances` 获取 `daemon_id`
  - REST API: `POST/GET/PATCH/DELETE /api/daemon/instances`

- [x] 4. Session Runtime 绑定（host 层）
  - 新建 `host/sessions/runtime_index.py`（`SessionRuntimeIndex`）
  - `_create_sandbox_provider` 按 `session_runtime` 记录选 provider
  - daemon 离线时抛 `DaemonOfflineError`

- [x] 5. Session 创建 API 变更
  - `CreateSessionRequest` 新增 `runtime_type` + `daemon_id`
  - 创建时校验 daemon 在线，离线返回 409
  - 创建后写 `session_runtime` 绑定

- [x] 6. 前端 RuntimePanel 重构
  - daemon 列表 UI（注册/删除/改名/启动命令/下载）
  - "选择默认运行时" radio 选择

- [x] 7. 前端 Session 创建集成
  - `CreateSessionRequest` 加 `runtime_type` + `daemon_id`
  - `toCreateSessionPayload` 传递

- [x] 8. 验证 + 清理
  - ruff / biome / tsc 全通过
  - 旧 `daemon_keys.py` 已删除，无残留引用
