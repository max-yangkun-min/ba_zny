# 实施计划

- [x] 1. 建立记忆控制层基础设施和数据模型
  - **文件**: `host/src/blade_agent/host/memory/`, `host/src/blade_agent/host/engine.py`, `host/src/blade_agent/host/llm/config.py`, `tests/test_memory*.py`
  - **做什么**: 扩展现有记忆存储，支持 `record_type`、`scope`、`owner`、`topic`、`mem0_id`、`superseded_by`、`write_reason`、待整理状态和整理审计字段，并提供统一的 `MemoryService` 入口。接入 mem0 SDK、Chroma 和 score 归一化逻辑，启动时验证记忆基础设施可用。
  - **完成标准**: 旧 SQLite 记忆仍可读；旧 `skill_name` 记录兼容为 Skill Comment；新记忆可按 scope/owner/topic 保存和查询；mem0/Chroma 初始化失败会阻止启动；Chroma distance 归一化测试通过。
  - **关联决策**: D-01, D-02, D-03, D-05, D-06, D-07

- [x] 2. 实现会话级整理调度和 Memory Manager Agent
  - **文件**: `host/src/blade_agent/host/memory/`, `host/src/blade_agent/host/_engine_memory.py`, `host/src/blade_agent/host/orchestrator/chat.py`, `tests/test_memory*.py`
  - **做什么**: assistant turn 完成后只标记 Session 为待整理候选；后台调度器在 Session 10 分钟无新用户发言、无运行中 turn/后台任务且通过低价值过滤后，运行受限工具空间的 Memory Manager Agent。提供 `search_memory`、`write_memory`、`finish` 工具，并实现工具调用上限、replace ID 校验、scope/owner 权限校验、写入原因审计和冲突失效。
  - **完成标准**: 活跃 Session 不整理；新用户消息会推迟整理；“你好/谢谢”等低价值会话跳过；用户偏好可写入 user；角色共享规则可写入 biz_role；skill 改进可写入 Skill Comment；纠正旧偏好时旧记录 disabled 且新记录 active。
  - **关联决策**: D-10, D-11, D-13

- [x] 3. 实现用户记忆、BizRole 记忆和 Skill Comments 的读取注入
  - **文件**: `host/src/blade_agent/host/memory/`, `host/src/blade_agent/host/memory/coordinator.py`, `host/src/blade_agent/host/orchestrator/chat.py`, `host/src/blade_agent/host/tool_host/skill.py`, `host/src/blade_agent/host/orchestrator/prompt.py`, `tests/test_memory*.py`
  - **做什么**: 将用户记忆和 BizRole 记忆按当前消息语义召回，并保留独立预算；将 Skill Comments 从语义召回中移除，改为随 `GetSkillContent` 或 skill 运行准备阶段附带。保证 WebSocket 流式和 REST 历史加载一致。
  - **完成标准**: 用户消息只召回当前用户记忆；BizRole Session 只召回当前角色记忆；未加载 skill 时不出现 Skill Comments；加载 skill content 时附带对应 active comments；无关查询不强行注入。
  - **关联决策**: D-11, D-12

- [x] 4. 扩展记忆管理 API 和前端弹窗
  - **文件**: `server/src/blade_agent/server/routes/memories.py`, `web/packages/core/src/api/`, `web/packages/core/src/schemas/`, `web/apps/web/src/pages/MemoriesPage.tsx`, `web/apps/web/src/components/`
  - **做什么**: 扩展 `/api/memories` 支持 record type、scope、owner、topic、BizRole、Skill Comments、状态筛选、编辑、停用、删除和同步错误提示。保留 `/memories` 路由，并新增用户菜单下的记忆管理弹窗。
  - **完成标准**: 用户可查看和管理用户记忆、BizRole 记忆、Skill Comments；读取和写入按当前用户隔离；记忆同步失败有明确提示；Skill Comment 不强制同步 mem0；前端 typecheck 和 lint 通过。
  - **关联决策**: D-08, D-09

- [x] 5. 完成配置、验证和文档对齐
  - **文件**: `.env.example`, `docs/specs/260520-mem0-memory-gateway/`, `tests/`, `web/`
  - **做什么**: 补齐必要配置和运行时设置说明，避免新增用户可见的全局记忆禁用开关；更新 requirements/design/tasks 与最终实现一致；补齐自动化测试和人工冒烟清单。
  - **完成标准**: `uv run pytest` 相关测试通过；`uv run ruff check ...` 通过；`cd web && pnpm typecheck && pnpm lint` 通过；文档描述与实现一致。
  - **关联决策**: D-04, D-05, D-06
