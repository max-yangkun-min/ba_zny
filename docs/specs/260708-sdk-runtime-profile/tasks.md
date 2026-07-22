# 实施计划

- [x] 1. SessionAssetStore 核心实现
  - 新增 `host/src/blade_agent/host/session_asset_store.py`
  - AssetMetadata 数据类
  - upload_solution_files：文本路径、数量和总大小校验 + solution.yaml 验证 + 原子 rename + metadata 写入
  - load_solution：TTL 检查 + 独立加载 Solution 对象（不走 SolutionRegistry）
  - get_metadata、count_user_assets、cleanup_expired
  - _需求：需求 1, 需求 9_

- [x] 2. Session Asset Store 单元测试
  - 新增 `tests/test_session_asset_store.py`
  - 正常上传/加载/metadata
  - 路径穿越拒绝、文本总大小和文件数量超限
  - 用户配额、TTL 过期、缺少 solution.yaml
  - 临时目录异常清理
  - _需求：需求 8, 需求 9_

- [x] 3. SessionInfo + compaction_ratio 持久化
  - 修改 `sessions/_index_models.py`：新增 compaction_ratio 字段
  - 修改 `sessions/index.py`：_ensure_column、create 参数、_SELECT_COLUMNS
  - 修改 `sessions/_index_serialization.py`：row_to_info、_session_to_dict
  - 修改 `sessions/manager.py`：create_session 接收 compaction_ratio
  - _需求：需求 3_

- [x] 4. compaction_ratio 全链路透传
  - 修改 `_engine_compaction.py`：新增 resolve_compaction_ratio 函数 + _build_compactor 接收 override
  - 修改 `orchestrator/chat_types.py`：ChatRequest 新增 compaction_ratio
  - 修改 `orchestrator/chat.py`：动态 compaction_enabled + 传递 override
  - 修改 `_chat_service.py`：透传 compaction_ratio
  - 修改 `fork_resume.py`：透传 compaction_ratio
  - _需求：需求 3_

- [x] 5. compaction_ratio 覆盖逻辑测试
  - 新增 `tests/test_compaction_override.py`
  - resolve_compaction_ratio 三层覆盖
  - 0 值正确处理
  - 全局 0 但 session/run 非 0 时启用
  - _需求：需求 8_

- [x] 6. Server 层扩展（路由 + socket）
  - 新增 `server/src/blade_agent/server/routes/session_assets.py`：上传路由
  - 修改 `routes/sessions.py`：CreateSessionRequest 新增字段 + 校验 + asset 加载逻辑
  - 修改 `socket_schemas/__init__.py`：ChatSend 新增 compaction_ratio
  - 修改 `socketio_handlers.py`：提取 compaction_ratio 加入 chat_kwargs
  - 修改 `app.py`：注册路由 + 启动清理任务
  - _需求：需求 1, 需求 2, 需求 3_

- [x] 7. Engine 装配
  - 修改 `engine.py`：创建 SessionAssetStore 实例、暴露属性
  - 修改 `_engine_session_create.py`：接收 compaction_ratio 参数
  - _需求：需求 2, 需求 3_

- [x] 8. Python SDK 新增类型和方法
  - 新增 `agent-kit-python/src/blade_agent_kit/types.py`：所有新类型
  - 修改 `client.py`：新增 prepare_solution、ensure_solution、create_session_with_profile、run、collect_trace
  - 更新 `__init__.py` 导出
  - _需求：需求 5, 需求 6, 需求 7_

- [x] 9. TS SDK 新增类型和方法
  - 新增 `web/packages/agent-kit/src/client/types/sdk-profile.ts`
  - 修改 `resources/solutions.ts`：prepareFromFiles、ensureFromRegistry
  - 修改 `resources/sessions.ts`：createWithProfile
  - 新增 `resources/runs.ts`：RunsResource
  - 修改 `blade-client.ts`：挂载 runs
  - 更新 socket 类型
  - _需求：需求 5, 需求 6, 需求 7_

- [ ] 10. 集成测试
  - 新增 `agent-kit-python/tests/e2e/test_profile_flow.py`
  - 完整流程：prepare solution → create session with profile → run → collect trace
  - _需求：需求 8_
