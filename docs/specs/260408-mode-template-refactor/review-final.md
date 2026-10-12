> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 最终审查结论

## 审查范围

- `git diff main` 涉及的 Mode + SessionTemplate 重构代码
- 设计文档：`docs/specs/260408-mode-template-refactor/design.md`
- 重点检查项：Bug、安全、向后兼容、一致性、设计承诺落实情况

## 已修复问题

### 1. `/api/sessions/with-skill-data` 被动态路由吞掉

- 问题：`skill_data.router` 在 `sessions.router` 之后注册，`/api/sessions/{session_id}` 会先匹配 `/api/sessions/with-skill-data`，导致技能编辑页读取“开发中技能”接口时命中错误路由。
- 修复：调整 FastAPI router 注册顺序，先注册 `skill_data.router`，确保静态路径优先匹配。
- 回归：新增 E2E 用例验证 `/api/sessions/with-skill-data` 返回 200 且可读到 skill editor session。

### 2. planning 退出后的历史顺序破坏了规划段压缩

- 问题：`switch_mode()` 在 `planning -> executing` 时先写 `plan_status/planning_summary`，后写 `mode_change`。`ContextBuilder.build_llm_context()` 的压缩逻辑要求“退出标记先出现，再保留 summary”，否则下轮执行会把完整规划对话重新塞回 LLM 上下文。
- 修复：切换顺序改为先写 `mode_change(from=planning,to=executing)`，再执行 `finalize_planning()`。
- 回归：
  - 新增 `mode_change` 历史格式下的规划压缩单测。
  - 扩展 engine 测试，锁定退出 planning 后的历史顺序为 `mode_change -> plan_status -> planning_summary`。

### 3. TUI 仍只识别旧 `planning_enter/planning_exit`

- 问题：`ProjectionTurnWidget` 仅渲染旧 marker，新 `mode_change` 会在 TUI 中显示为原始 JSON，而不是规划分隔线。
- 修复：新增 `mode_change` 渲染分支，兼容规划进入、规划退出和通用模式切换展示。
- 回归：新增 TUI 渲染测试，覆盖 planning enter / exit / generic mode change 三种情况。

### 4. 旧 ModePolicy 兼容接口仍残留，未完成架构收敛

- 问题：`ModePolicy`、`get_policy()`、`resolve_loop_params()` 已不再被运行时使用，但仍残留在 `ModeManager`、导出入口和测试里，和本次“只保留 SessionTemplate + ModeSpec”目标不一致。
- 修复：删除旧兼容接口与导出，测试改为直接校验 `ModeSpec`。
- 影响：运行时无行为变化，代码语义与设计文档对齐。

### 5. 架构文档仍保留旧术语

- 问题：`orchestrator.d2`、`sessions.d2`、`flow-chat.d2` 仍在描述 `ModePolicy`、`entry_type`、8 层 prompt 等旧架构。
- 修复：同步更新为 `SessionTemplate`、`ModeSpec`、`mode_change`、固定顺序 prompt。
- 额外同步：更新根目录 `AGENTS.md` 与 `README.md` 的当前优先级、lint 命令、`template_id/mode_change` 约定和 900 行限制说明。

## 安全检查结论

- `fork` 子 agent 现在通过 `ToolCallContext.scoped_registry` 继承父级已裁剪工具集，未发现从全局 registry 回退的逃逸路径。
- `template.extra_tools` 仍只在 `scoped_registry` 层合并，未发现通过 LLM 可见 schema 暴露到非授权 template 的路径。
- 本轮修复未扩大任何 tool scope。

## 向后兼容检查结论

- 旧 `planning_enter/planning_exit` 历史仍可被 `ModeManager`、`ContextBuilder`、Projection 解析。
- 旧 SQLite `entry_type` 数据仍会在 `SessionIndex` 初始化时自动回填到 `template_id`。
- `entry_type` 相关残留代码目前只承担迁移/兼容职责，不再参与前后端主链路。

## 一致性检查结论

- 后端历史事件与前端 stores/socket/message 处理已统一围绕 `mode_change`，旧 `planning_*` 仅作兼容解析。
- REST/API 参数主链路已经统一为 `template_id` / `template_id_prefix`。
- 流式与 REST 历史回放在模式切换显示上保持一致。

## 仍未完全落实的设计项

### 1. `SessionTemplate.skill_ids` 预装能力尚未真正落地到 Skill Editor 模板

- 现状：模板结构和 `Engine._sync_template_skills()` 已存在，但 4 个 Skill Editor 模板的 `skill_ids` 仍为空。
- 影响：需求文档中“`skill_editor_extract_history` 预装 skill-writing 相关技能”的验收标准尚未满足。
- 原因：当前仓库内并不存在对应的 skill-writing 技能资产，无法在不虚构 skill ID 的前提下安全补齐。
- 结论：这是剩余的唯一非阻塞设计落差，需要先补实际技能包，再把 `skill_ids` 写进模板定义。

## 验证结果

```text
uv run pytest -q
368 passed, 9 skipped

uv run ruff check core/src host/src server/src tui/src tests/
All checks passed!

cd web && pnpm typecheck
packages/collab-editor typecheck: Done
packages/core typecheck: Done
apps/web typecheck: Done
```
