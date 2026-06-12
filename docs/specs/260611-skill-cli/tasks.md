# 实施计划

- [x] 1. host 内核 + server 路由（CLI 的后端能力先行）
  - **文件**: `host/src/blade_agent/host/skills/use_service.py`（新）、`host/src/blade_agent/host/skills/tools_ast.py`（新）、`host/src/blade_agent/host/_engine_runtime.py`、`host/src/blade_agent/host/engine.py`、`server/src/blade_agent/server/routes/skills.py`、对应新测试
  - **做什么**: 按 design.md 抽取 `SkillUseService`（search / use_skill / run_skill_tool，含「会话已使用技能」记录、AST 静态工具摘要、大结果落盘、emit 路径）；新增 3 个 session-scoped 路由（含所有权与 `skill_tools_enabled` 校验）。本任务不删旧工具，新旧并存
  - **完成标准**: 新增单测通过（use 四态 / run 校验 / 绑定仅 ship-attack / 已用记录 / AST 解析 / 路由鉴权与 422）；`uv run pytest` 全量通过；ruff 通过
  - **关联决策**: D-02, D-03, D-04, 致命 1/3, 应修 5/10, 建议 11/13

- [ ] 2. CLI `blade skill` 命令组
  - **文件**: `cli/internal/cmd/skill.go`（新）、`cli/internal/cmd/root.go`、`cli/internal/client/client.go`、`core/builtin_skills/builtin/blade-cli/SKILL.md`
  - **做什么**: 按 design.md 实现 search/use/run 三个子命令（request 级超时：use 60s、run 10min；`--args` JSON 校验；退出码约定；语义化文本输出 + `--json`/`--jq`）；更新 blade-cli SKILL.md 命令矩阵（强调 run 需大 Bash timeout）
  - **完成标准**: `cd cli && make build && make test` 通过；本机以 `--api-url/--api-token` 对启动的后端冒烟 search/use/run
  - **关联决策**: D-02, 致命 3, 建议 15

- [ ] 3. 切换：删除旧工具 + MCP 注入链路 + ReadSkill/planning + 记忆扫描删除
  - **文件**: `host/tool_host/skill.py`、`host/tool_host/_dynamic_skill_tool.py`（删）、`host/tool_host/mcp.py`（删）、`host/tool_host/registry.py`、`host/orchestrator/chat_hooks.py`、`host/memory/store.py`、`host/memory/coordinator.py`、`host/sessions/modes/planning.py`、`host/tool_host/tool_registry_setup.py`、`host/orchestrator/fork_resume.py`、`host/orchestrator/chat.py`、`host/orchestrator/autotune.py`
  - **做什么**: 按 design.md 删除清单：`SkillToolProvider` 5 工具、MCP 注入链路、`MutableLoopToolRegistry`/`DynamicToolEntry` 动态注入机制、记忆消息扫描归因（`detect_skill_from_messages`/`detect_latest_skill_for_injection`）及连带死代码；新增 `SkillReadToolProvider`（仅 `ReadSkill`，planning 白名单启用、其他模式排除）
  - **完成标准**: 受影响测试文件全部改造/删除后 `uv run pytest` 通过；planning 模式工具白名单测试覆盖 ReadSkill
  - **关联决策**: D-01, D-05, D-09, 致命 1/2, 应修 4, 建议 14

- [ ] 4. 提示词与模板全面重写
  - **文件**: `host/orchestrator/prompt.py`（4 处）、`host/sessions/modes/planning.py` 提示词、`server/routes/skill_data.py`、5 个 solution `AGENTS.md.j2`、4 个 builtin SKILL.md
  - **做什么**: 按 design.md 的删除清单，把所有旧工具名引用改写为 `blade skill` CLI 工作流（planning 改为 ReadSkill）
  - **完成标准**: 全仓 grep 5 个旧工具名仅剩历史 spec 文档与本 spec；`test_orchestrator_prompt.py` 断言新提示词
  - **关联决策**: D-06, 应修 6

- [ ] 5. web 清理与 Plan UI 改造
  - **文件**: `display-utils.ts`、`AgentLoopBlock.tsx`、`ToolCallBlock.tsx`、`CompactionCard.tsx`、`AssistantTurnBlock.tsx`、`parse-plan-messages.ts`、`schemas/message.ts`、`ToolCallBlock.test.tsx`
  - **做什么**: 按 design.md 清理旧工具名硬编码；Plan 解析改为 ReadSkill；`step-ranges.ts` 与 SkillStatusBar 不动
  - **完成标准**: `pnpm typecheck` + `pnpm lint` + web 测试通过；历史会话回放降级展示不崩溃
  - **关联决策**: D-07, 致命 2, 应修 9

- [ ] 6. 文档对齐与收尾
  - **文件**: `CLAUDE.md`、本 spec 目录
  - **做什么**: 更新 CLAUDE.md 架构小节；specs 对齐最终实现；全量验证（pytest / ruff / go test / typecheck / lint）
  - **完成标准**: 全部验证命令通过
  - **关联决策**: 全部
