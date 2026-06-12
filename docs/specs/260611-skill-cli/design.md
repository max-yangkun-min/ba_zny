# 技术设计：Skill 调用全面 CLI 化（v2，已整合对抗审查结论）

> v1 设计经独立审查发现 3 个致命缺口（MCP 注入触发源、planning 模式、use 超时），本版已修订，详见 [review.md](review.md)。

## 架构概览

```mermaid
sequenceDiagram
    participant A as 智能体 (loop)
    participant B as Bash 工具(沙盒)
    participant C as blade CLI (Go)
    participant S as server (REST)
    participant E as Engine/SkillUseService (host)
    participant X as 沙盒执行

    A->>B: Bash("blade skill use data-analysis")
    B->>C: 执行（env 已注入 BLADE_API_URL/TOKEN/SESSION_ID）
    C->>S: POST /api/sessions/{sid}/skills:use {skill}
    S->>E: use_skill(session_id, skill)
    E->>E: 三层回源 resolve（必要时 registry 下载）
    E->>E: ship-attack 首次绑定 + emit
    E->>E: AST 静态提取工具摘要（零依赖安装，秒回）
    E-->>A: SKILL.md 全文 + 工具摘要

    A->>B: Bash("blade skill run data-analysis analyze --args '{...}'", timeout=600s)
    C->>S: POST /api/sessions/{sid}/skills:run-tool（request 级长超时）
    S->>E: run_skill_tool(...)
    E->>X: 依赖安装(带缓存) + 沙盒内执行 LangChain 工具
    E-->>A: 执行结果（大结果落盘返回路径）
```

要点：

- CLI 是薄客户端（D-03），所有编排逻辑在 host；工具仍在沙盒内执行，与现状一致
- executing 模式下没有任何 skill LLM 工具，也不再向 loop 动态注入工具（D-01 / D-05）
- **planning 模式例外**：保留唯一只读工具 `skill:ReadSkill`（见下），因 planning 白名单无 Bash
- 智能体的每一步都是一次普通 Bash 调用，前端按 Bash 意图展示（D-07）

## 核心机制设计

### 1. 消息扫描推断「会话用过哪些技能」的两个消费方：一删一改（修订于 D-05/D-09 决策）

现状有三处靠扫描消息里的 `GetSkillContent`/`RunSkillTool` 工具调用推断「会话用了哪些技能」，CLI 化后该信号源消失。两个消费方分别处置：

- **MCP mid-turn 注入 → 整体删除**（`chat_hooks.py:90-142`、`tool_host/mcp.py`）：MCP 的使用方式已改为沙盒内 mcp2cli（智能体直接 `mcp2cli --mcp <url> <tool>`），host 侧「SKILL.md 声明 `mcp:` → 连接 → 注入 LLM 工具列表」链路废弃。连带删除：SKILL.md frontmatter 的 `mcp:` 解析（`parse_skill_mcp_bindings` 等）、`McpInjectionLlmRequestHook`、`langchain_mcp_adapters` 相关装配与测试（`MutableLoopToolRegistry` 机制本体因 headless 的 submit_result 注入仍在使用而保留，见删除清单）
- **记忆 skill 归因 → 改为智能体自填**（`memory/store.py:745` `detect_skill_from_messages`、`memory/coordinator.py:230` `detect_latest_skill_for_injection`，删除）：写记忆时由智能体通过 `blade memory write --skill <name>` 自填归属（CLI 参数与 REST `skill_name` 字段已存在）；blade-cli SKILL.md 与提示词中提醒「与某技能相关的记忆要带 --skill」。技能记忆的注入入口保留 `use_skill` 返回的 `workspace_memory`

由此**不需要**任何「已用技能记录」，core/host 不新增状态。

### 2. planning 模式：唯一只读工具 `skill:ReadSkill`（修复致命问题 2）

- 新 `SkillReadToolProvider`（namespace 仍为 `skill`），仅含一个工具 `ReadSkill(skill: string)`：id-or-query 合一（语义同 `blade skill use`，复用 `SkillUseService.use_skill`，只读、不执行、不装依赖）
- `sessions/modes/planning.py` 白名单：`skill:SearchSkills`/`skill:GetSkillContent` 替换为 `skill:ReadSkill`；planning 模式提示词同步改写
- **executing 等其他模式排除 `skill:ReadSkill`**：在默认模式的工具过滤中排除 `skill:*`（机制与 solution 的 `skill_tools_enabled` 排除逻辑一致，`tool_registry_setup.py`）
- 前端 `parse-plan-messages.ts` 的解析从 SearchSkills/GetSkillContent 两个 case 改为 ReadSkill 一个 case（`/plan-dev` 页面验证）

### 3. `use` 轻、`run` 重的超时策略（修复致命问题 3）

- `use_skill` **不安装依赖、不 import tools.py**：新增 AST 静态解析器（`host/skills/tools_ast.py`），best-effort 提取 `@tool` 装饰函数的 name、docstring 首句、参数签名（参数名 + type hint + 默认值）。提取失败时降级为「该技能包含工具，参数以 run 时校验为准」
- `run_skill_tool` 才走 `install_skill_deps`（带现有缓存）+ 沙盒执行
- CLI：client 增加 request 级超时支持；`skill run` 默认 10 分钟，`skill use` 默认 60s
- 提示词与 blade-cli SKILL.md 明确教智能体：`blade skill run` 必须给 Bash 工具传大 timeout（首次执行含依赖安装）
- `run` 结果超过 10KB 时由 host 落盘到 session workspace（`.blade/skill_results/` 之类），返回文件路径 + 截断预览，规避 docker exec 输出截断并替代旧 compaction 归档（应修 7）

## 模块变更

### host：抽取 `SkillUseService`，删除 `SkillToolProvider`

新模块 `host/src/blade_agent/host/skills/use_service.py`，类 `SkillUseService`。把 `tool_host/skill.py` 的内核逻辑迁入：

- `search(session_id, query)`：复用 `skill_registry.search(query, session_dir=session_skill_root, registry_token=...)`，保留会话本地技能与 solution `session_only` 语义（应修 5）
- `use_skill(session_id, skill)`：
  - 先按 id 走 `_resolve_skill_async`（含三层回源、`AmbiguousSkillNameError`）；解析失败退化为 search，唯一命中直接读取，多候选返回 `candidates`。注意调整顺序避免解析失败时多打一次注定 404 的 registry download（建议 13）
  - 返回 skill_id、description、content、skill_tree、workspace_memory（复用 `_attach_skill_memories`）、tools（AST 静态摘要）
  - 成功后：触发 `maybe_bind_first_skill`，绑定成功 emit `session:updated`；registry 下载 emit `skills:changed`
- `run_skill_tool(session_id, skill, tool_name, args)`：复用 `_invoke_skill_tool` 内核（`install_skill_deps`、`LangChainToolAdapter`、`sandbox_type`、skill 级 env 注入、`scrub_sandbox_error`）；删除「必须先 ListSkillTools」校验；langchain 参数校验失败时返回错误 + 此时可得的完整 schema；大结果落盘

事件发射：用 `engine._event_handler_for_session()`（`_engine_runtime.py:203`）拿 per-session handler；`session:updated`/`skills:changed` 已在 SocketBridge `_FORWARDED_CONTROL_EVENTS`，无活跃 turn 可广播。**已知限制**：后端重启后、该会话首次 chat 前 handler 为 None，emit 静默丢失（可接受，文档标注）。

装配：`_engine_runtime.py` 中创建并注入与原 `SkillToolProvider` 相同的 resolver 集合，暴露 `engine.skill_use_service`。

删除清单（host）：

- `tool_host/skill.py`：`SkillToolProvider` 与 5 个 ToolSpec、`_listed_tools`、`_SKILL_TRIGGER_TOOL_NAMES`（内核方法迁出；`_skill_sandbox_tools.py` 原地保留供 service 复用）
- `tool_host/_dynamic_skill_tool.py` 整体删除
- **MCP 注入链路整体删除**：`tool_host/mcp.py`、`chat_hooks.py` 的 `McpInjectionLlmRequestHook` 与 `extract_skill_ids_from_messages`、SKILL.md frontmatter `mcp:` 解析、相关装配与测试
- **动态注入机制保留**（实现期修正）：`MutableLoopToolRegistry`/`DynamicToolEntry` 还有第三个用户——headless 模式注入 per-request `submit_result` 工具（`headless_setup.py`），因此机制本体保留；删除的是它的 skill 用途（`_LoadedSkillToolProvider`）与 MCP 用途（`mcp_provider_names`/`provider_as_dynamic_entries`）
- **记忆扫描归因删除**：`memory/store.py` 的 `detect_skill_from_messages`、`memory/coordinator.py` 的 `detect_latest_skill_for_injection` 及其调用点（写记忆归属改由智能体 `blade memory write --skill` 自填）
- 连带死代码（建议 14）：`fork_resume.py:532` 的 `skill_dynamic:` 前缀过滤、`orchestrator/chat.py` 暂停恢复中的动态工具路径、`tool_registry_setup.py:46` 的 `is_skill_tool_runtime`
- `autotune.py` 按 RunSkillTool 统计的部分：标注失真并移除 skill 工具维度（统计来源消失）

### host：提示词与模板重写（D-06，已获许可；清单含应修 6）

全部改为 `blade skill` CLI 工作流（search → use → run，强调 run 设大 timeout）：

- `orchestrator/prompt.py`：`DEFAULT_SKILL_GUIDANCE_PROMPT`、`DEFAULT_CHILD_AGENT_BASE_PROMPT`（:82）、`<available_skills>` 头部（:420）、`_build_auto_search_reminder`（:613）
- `sessions/modes/planning.py` 模式提示词（改为 ReadSkill）
- `server/routes/skill_data.py:60` 注入提示词
- 5 个 solution 模板：`solutions/builtin/{multica,skill_editor,smart_bid,software_factory,vibe-coding-v2}/roles/*/AGENTS.md.j2`
- builtin SKILL.md：`skill-registry`、`system_smoke_test_local`、`system_smoke_test_registry`、`smart_bid/skills/bid_generate`
- `core/builtin_skills/builtin/blade-cli/SKILL.md`：新增 `blade skill` 命令矩阵（D-08）

### server：三个新路由（`routes/skills.py`）

沿用 session-scoped + 冒号动作风格，全部做所有权校验（404/403），并检查 solution manifest 的 `skill_tools_enabled`，为 false 时 403（应修 10）：

```
POST /api/sessions/{session_id}/skills:search   body {"q": "...", "limit"?: 10}
  200: {"results": [{"skill_id", "display_name", "description"}]}

POST /api/sessions/{session_id}/skills:use      body {"skill": "<id 或查询词>"}
  200: {"skill_id", "description", "content", "skill_tree"?, "workspace_memory"?,
        "tools": [{"name", "description", "signature"}]}
  200(歧义): {"candidates": [...]}
  404: 技能不存在（附 available_skills 提示）

POST /api/sessions/{session_id}/skills:run-tool body {"skill", "tool", "args": {}}
  200: {"skill_id", "tool_name", "result"} 或 {"result_file", "preview"}
  422: 参数校验失败（附 schema）
```

路由 `async def` 直接 await service；`registry_token` 复用 `_registry_token(auth)`。

### cli：`blade skill` 命令组

新文件 `cli/internal/cmd/skill.go`（cobra，noun-verb）：

| 命令 | 端点 | 超时 | 说明 |
|------|------|------|------|
| `blade skill search <query> [--limit N]` | skills:search | 默认 | 输出 id / 名称 / 描述 |
| `blade skill use <id-or-query>` | skills:use | 60s | 语义化文本：元信息与工具清单在前，SKILL.md 全文在后；歧义时列候选 |
| `blade skill run <id> <tool> --args '<json>'` | skills:run-tool | 10min | `--args` 须为 JSON 对象，缺省 `{}`；422 → 退出码 2 |

- session_id 取 `BLADE_SESSION_ID`（deploy 已有先例），缺失退出码 4
- client.go 增加 request 级超时机制（resty request context）
- `--json`/`--jq` 复用现有机制

### web：清理与改造（含应修 9 修订）

- `display-utils.ts`：删 5 个工具名的别名映射、中文标签、摘要模板（历史回放降级为通用展示）
- `AgentLoopBlock.tsx`：`COLLAPSED_SUMMARY_HIDDEN_TOOLS` 移除 4 个名字
- `ToolCallBlock.tsx` / `CompactionCard.tsx` / `AssistantTurnBlock.tsx:119`：删相关 case/特判
- `parse-plan-messages.ts`：SearchSkills/GetSkillContent 解析改为 ReadSkill（`/plan-dev` 验证）
- `step-ranges.ts`：保留（历史 ship-attack 会话回放仍有旧工具数据）；新会话步骤进度退化为不显示——ship-attack 模板已废弃仅兼容历史，**接受此退化**
- `schemas/message.ts:47` 注释、`ToolCallBlock.test.tsx` 同步更新
- **SkillStatusBar 不动**（数据源是 REST stats，与工具名无关）

## 测试策略

- **host**：`SkillUseService` 单测（use 四态：id 命中/query 唯一/歧义/未找到；run 校验与未 use 直接 run；绑定仅 ship-attack；已用技能记录写入）；`tools_ast.py` 静态解析单测
- **受影响存量测试（17 个文件，逐一改造或删除）**：`tests/conftest.py`（fixture 级）、`test_skill_binding.py`、`test_skill_tool_provider_errors.py`、`test_tool_providers_runtime.py`、`test_tool_registry.py`、`test_skill_sandbox_integration.py`、`test_sandbox_path_leak.py`、`test_replay_mode.py`、`test_fork_pause_resume.py`、`test_phase2_regression.py`、`test_container_skill_source.py`、`test_orchestrator_chat.py`、`test_orchestrator_prompt.py`、`test_sandbox_docker_integration.py`、`test_skill_paths.py`、`tests/compaction/test_archive.py`、`host/tests/test_chat_orchestrator_solution.py`、`host/tests/test_solution_registry.py`
- **server**：3 个新路由（鉴权 404/403、`skill_tools_enabled` 拒绝、成功/歧义/422）
- **cli**：`go test`（参数解析、`--args` 校验、SESSION_ID 缺失退出码、超时配置）
- **web**：`pnpm typecheck` + `pnpm lint`；含旧 skill 工具调用的历史会话回放验证；`/plan-dev` 页面验证 ReadSkill 渲染
- **回归**：动态注入/MCP 注入删除后 loop 工具列表生成正常；planning 模式工具白名单测试；`blade memory write --skill` 路径可用

## 安全考虑

- 新路由强制 session 所有权校验；solution `skill_tools_enabled=false` 拒绝
- `skills:run-tool` 信任边界与原 RunSkillTool 等价（执行入口仍在 Bash 审批语义之内；REST 侧信任持有用户 PAT 的调用方）
- 错误信息经 `scrub_sandbox_error` 清洗宿主路径

## 实现顺序约束

CLI 路径先可用，再删旧工具，避免中间态无技能可用：
host service + server 路由 → CLI 命令 → 删旧工具 + ReadSkill/planning + 消息扫描改造 + 提示词/模板 → web 清理 → 文档对齐。

## 已知取舍

- ship-attack 新会话的步骤进度展示退化（模板已废弃，仅兼容历史回放）
- 服务重启后、首次 chat 前的 emit 静默丢失
- autotune 失去 RunSkillTool 维度的统计数据
- AST 静态工具摘要是 best-effort，复杂动态定义的工具退化为「run 时校验」
- 存量技能 SKILL.md 中的 `mcp:` 声明失效，需技能作者改写为 mcp2cli 用法（提 issue 跟踪，范围外）
- 记忆的技能归因从系统推断改为智能体自填 `--skill`，遗漏归属的概率取决于提示词遵循度
