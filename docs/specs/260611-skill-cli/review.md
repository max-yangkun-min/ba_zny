# 设计审查结论（对抗性审查，独立上下文）

> Codex MCP 当前会话不可用，由独立子 agent 对照真实代码完成审查。原始设计判定为**不可直接实现**，以下问题已全部回灌进 design.md 修订版。

## 致命问题（已修订设计）

1. **MCP mid-turn 注入的触发源就是被删的工具名**：`chat_hooks.py:90-93` 通过扫描消息中的 `GetSkillContent`/`RunSkillTool` 工具调用发现会话用过的技能，再注入其 MCP 工具。CLI 化后该路径永远命不中。
   → 修订：引入 engine 级「会话已使用技能」记录（`use_skill`/`run_skill_tool` 写入），hook 改读该记录。
2. **Planning 模式整体失效**：`sessions/modes/planning.py:76-91` 白名单只有 `skill:SearchSkills`/`skill:GetSkillContent` + 只读文件工具，没有 Bash；前端 Plan UI（`parse-plan-messages.ts`）也按这两个工具名解析。全删后规划模式技能调研能力归零。
   → 修订：保留一个只读 LLM 工具 `skill:ReadSkill`（search+读取合一），仅 planning 模式启用；Plan UI 解析同步改造。
3. **`blade skill use` 必然撞超时**：工具 schema 提取（`list_tools_via_sandbox`）第一步就是 pip 装依赖（首次数分钟），而 CLI 全局超时 30s、Bash 默认 120s。
   → 修订：`use` 改为零依赖安装（AST 静态提取工具摘要，秒回）；依赖安装延迟到 `run`，`run` 走 per-request 长超时 + 提示词教智能体设置 Bash timeout。

## 应修问题（已修订设计）

4. 记忆系统 skill 归因（`memory/store.py:745`、`coordinator.py:230`）同样靠扫描工具名 → 改读「已使用技能」记录（与问题 1 共用数据源）。
5. `blade skill search` 不能直接复用全局 `/api/skills/search`（丢会话本地技能与 solution 的 `session_only` 约束）→ 改为 session-scoped 搜索端点。
6. 提示词/模板引用远不止一处：`prompt.py` 另有 3 处、5 个 solution 的 `AGENTS.md.j2`、4 个 builtin SKILL.md、`routes/skill_data.py:60` → 删除清单补全。
7. ship-attack 步骤进度（`step-ranges.ts`）与 compaction 大结果归档依赖旧工具调用 → 决策：历史回放不变、新会话步骤进度退化（ship-attack 模板已废弃，仅兼容历史）；`run` 大结果落盘 workspace 返回路径，规避 Bash 输出截断。
8. 测试影响面是 17 个文件（含 `tests/conftest.py:278` fixture 级引用），不是 2 个 → 任务拆分按全量清单。
9. web 清理遗漏 `AssistantTurnBlock.tsx:119`、`parse-plan-messages.ts`、`step-ranges.ts`、`schemas/message.ts:47` 注释与 `ToolCallBlock.test.tsx`；**SkillStatusBar 数据源是 REST，与工具名无关，不需要动**。
10. solution manifest 的 `skill_tools_enabled` 旋钮会被 REST 绕过 → 新路由检查该字段，false 时拒绝。

## 采纳的建议

11. emit 路径参照物改为 `engine._event_handler_for_session()`（`_engine_runtime.py:203`），`session:updated`/`skills:changed` 已在 SocketBridge `_FORWARDED_CONTROL_EVENTS` 中，无活跃 turn 可广播；后端重启后首次 chat 前 handler 为 None，emit 静默丢失，可接受。
12. 沙盒并发 exec 无障碍（docker 每条命令独立 exec_create/start），REST 冷调用会惰性起容器，可行。
13. `resolve_skill` 无模糊匹配，id-or-query 退化成立；注意避免解析失败时多打一次注定 404 的 registry download。
14. 连带死代码：`fork_resume.py:532` 的 `skill_dynamic:` 过滤、`chat.py` 暂停恢复中的 skill 动态工具、`tool_registry_setup.py:46` 的 `is_skill_tool_runtime`；`autotune.py` 按 RunSkillTool 统计的调优数据失真需标注。
15. CLI 侧：`BLADE_SESSION_ID` 有 deploy 先例；超时需 request 级机制（resty 支持）。

## 实现后 Codex 硬审

审查范围：`git diff main...HEAD` 全部改动，重点核对 `cli/internal/cmd/skill.go`、`server/src/blade_agent/server/routes/skills.py`、`host/src/blade_agent/host/skills/use_service.py` 与背景设计文档的请求/响应契约。

### 已修复的确凿问题

1. `blade skill run` 未处理服务端候选响应：`skills:run-tool` 在技能名歧义时返回 `{"candidates": [...]}`，CLI 结构体没有该字段，导致成功退出并打印“无输出”。已补齐候选渲染，并收紧 `--args null` 的本地参数校验。
2. session 带失效 `solution_id` 时新技能路由会 500：`_get_owned_session_for_skills` 对 `solution_registry.get()` 返回 `None` 直接访问 `skill_tools_enabled`。已与 chat 路径对齐，缺失 solution 元数据时默认不拦截，只有明确 `skill_tools_enabled=false` 才 403。
3. `blade skill use` 的工具字段契约不一致：服务端实际返回 `tools[].signature` 为参数 schema 对象，CLI 声明为字符串，真实调用会 JSON 反序列化失败。已改为兼容对象/字符串并按 schema 渲染。
4. 容器全局技能可读取但不可执行：`/root/.agents/skills/...` 技能只存在于容器内，`LocalExecutionRuntime.run_skill_tool` 的宿主文件预检会提前返回 `Tool file not found`。已对容器全局技能跳过宿主预检，继续走 Docker runner。
5. 容器技能参数校验失败时 schema 为空：`SkillUseService` 只通过宿主 adapter 读取 schema，容器来源技能拿不到参数提示。已复用容器内 `tools.py` 的 AST 静态摘要为 validation error 返回 schema。

### 未修复项

- `BLADE_SESSION_ID` 缺失目前沿用 deploy 命令的 `ErrInput`，退出码为 2；design 文档中写过退出码 4。该行为已有 CLI 测试覆盖，且不影响本次新增 REST/服务端契约，未改。

### 验证结果

- `cd cli && go test ./...` 通过。
- `uv run ruff check core/src/ host/src/ server/src/ tests/` 通过。
- `uv run pytest -q`：1658 passed, 111 skipped；仅 `tests/test_sandbox_port_pool.py` 5 个环境基线失败，按任务说明忽略。
