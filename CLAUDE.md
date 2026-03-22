# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目状态

本项目尚未发布，开发时不需要考虑任何向后兼容，始终选择最优雅的方案。

### 当前优先级（2026-03-12 周）

- **规划模式 UI 对接**是本周最重要的功能：ChatInput 规划模式开关 + PlanVisualization 动画与新规划模式架构的重新对接

## 开发环境配置

首次搭建开发环境请参考 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 常用命令

```bash
# Python 依赖安装 (UV workspace, Python 3.12+)
uv sync

# TUI 交互模式（通过远程 Skill Registry 获取技能）
python -m blade_agent.tui --workspace ./workspace
# TUI 交互模式（加载本地技能目录）
python -m blade_agent.tui --workspace ./workspace --skills ./agent_env/skills
# 单次 prompt 模式
python -m blade_agent.tui --prompt "your prompt here"

# Server (FastAPI + Socket.IO, port 8927)
# 必须用 uv run 启动，直接用 uvicorn 会使用系统 Python 导致依赖缺失
uv run uvicorn blade_agent.server.app:create_app --factory --reload --port 8927

# Web 前端 (Vite, port 5927, 自动代理 /api 和 /socket.io 到 8927)
cd web && pnpm install && pnpm dev

# Pi-Prototype (TypeScript 多智能体实现, 独立于 Python 主项目, 依赖 npm 包 @mariozechner/pi-coding-agent)
# 以下命令均在 pi-prototype/ 目录下执行
pnpm install && pnpm build
pnpm start                                     # TUI 交互模式
node dist/index.js --workspace ./workspace "prompt"  # 单次模式

# 测试
uv run pytest
uv run pytest tests/test_tasks.py              # 单个文件
uv run pytest tests/test_tasks.py::test_name   # 单个用例

# Lint
uv run ruff check core/src/ tui/src/ server/src/ tests/
cd web && pnpm lint                             # Biome
cd web && pnpm typecheck                        # TypeScript
```

## 架构

UV workspace monorepo，4 个顶层模块通过 namespace package `blade_agent` 共享命名空间：

```
core  ←── tui    (Terminal UI, Textual)
  ↑
  └── server (FastAPI + Socket.IO)
            ↕ REST + WebSocket
        web  (React 19 + Vite, pnpm monorepo)
```

**core** (`blade-agent-core`) -- 无上游依赖
- `Engine`: 顶层协调器，管理 session、skill、MCP、hooks，支持 planning/executing 双模式切换
- `agent_loop()`: 核心 LLM/tool 循环 -- 调用 LLM → 解析 tool calls → 执行 → 累积历史 → 重复
- `executor/`: fork (并行子 agent)、background (后台任务)、tasks (任务追踪)、compaction (上下文压缩)、tools (工厂函数按模式提供不同工具集)
- `events.py`: 事件系统 (`Event`, `EventHandler`, `emit()`)，驱动 Server 端 Socket.IO 实时流
- `hooks.py`: 生命周期钩子 (PreToolUse, PostToolUse, Stop, ChatStart)，支持 allow/deny 语义
- `entries.py`: 两层对话历史 -- Layer 1 EventLog (JSONL 持久化全量 Entry)，Layer 2 LLM 上下文 (过滤子集)
- `SkillRegistry`: 技能语义搜索 (SiliconFlow embedding + ClawhHub)
- `McpRegistry` + `McpClient`: MCP server 生命周期管理与客户端连接
- `SessionIndex` + `ConversationLog`: SQLite session 元数据、对话日志，支持 checkpoint/rewind
- `openai_compat.py`: 多 LLM 提供商兼容层 (OpenRouter, MiniMax, Qwen, Kimi 等)

**tui** (`blade-agent-tui`) -- 依赖 core，基于 Textual 框架
- `python -m blade_agent.tui` 入口
- 会话管理: `/new`, `/switch`, `/resume`, `/list`, `/status`, `/rewind`
- 规划模式: `/plan` (进入)、`/endplan` (退出并同步 PLAN.yaml)、`/mode` (查看当前模式)
- 技能浏览: `/skills`, `/skill <name>`
- 其他: `/help`, `/quit`
- ESC 中断运行中的 agent loop

**server** (`blade-agent-server`) -- 依赖 core
- `create_app()` 工厂函数，REST routes + Socket.IO 实时流
- JWT 认证 (`auth.py`)，路由: `/api/auth/*`, `/api/sessions/*`, `/api/tasks/*`, `/api/skills/*`
- `SocketBridge`: 实现 `EventHandler` 协议，将 Engine 事件转换为 Socket.IO room 广播
- Socket.IO 事件: `session:subscribe/unsubscribe`, `chat:send` (支持 planning mode), `chat:stop`

**web** (pnpm monorepo)
- `packages/core` (`@agent/core`): Zustand stores (7 个)、API client (REST + Socket.IO)、Chat 和 Plan 组件、Arktype schemas、custom hooks (useChat, useSession, useSkills)
- `apps/web` (`@agent/web`): Vite + React 19 + Tailwind CSS 4 + Wouter 路由，业务域组件 (runtime, session, skill, task, preview)

**pi-prototype** (独立 TypeScript 项目，位于 `pi-prototype/`)
- 基于 `@mariozechner/pi-coding-agent` (pi-mono, npm 包) 运行时的"技能树驱动 + 文件协作"多智能体实现
- `AgentManager`: 管理 root/child agent 生命周期，支持 blocking/async 两种子 agent 模式
- 自定义工具: `spawn_agent`、`search_skills`、`load_skill`、`start_background`、`check_background`
- Plan Mode: 规划/执行两阶段切换，规划阶段只读 + 技能搜索，执行阶段完整工具访问
- `SkillClient` 连接 Skill Registry (localhost:8765)，`McpClientPool` 管理技能 MCP 工具
- Helicone observability: header-based tracing，session path 结构 `/interact-{n}:{label}/agent:{agentId}/turn-{t}`
- `.env` 配置: `SKILL_REGISTRY_URL`、`MINIMAX_API_KEY`、`MINIMAX_BASE_URL`、`MINIMAX_MODEL`、`HELICONE_API_KEY`
- TUI 命令: `/agents`、`/agent <id>`、`/abort <id>`、`/plan`、`/bg`、`/memory`
- **本地 skill/extension 已禁用**: `DefaultResourceLoader` 设置了 `noSkills: true` 和 `noExtensions: true`，不加载 `~/.pi/agent/skills/` 和 `<cwd>/.pi/skills/` 的本地 skill，也不加载本地 extension。所有 skill 统一通过 SkillClient 从远程 Skill Registry 获取，模拟生产环境

## 关键约定

- Python namespace packages: `core/src/blade_agent/core/`, `tui/src/blade_agent/tui/`, `server/src/blade_agent/server/` -- `blade_agent/` 下无 `__init__.py`
- `.env` 从项目根目录加载 (config.py 向上遍历至 `.git` 所在目录)
- Hatchling 作为 Python build backend
- Web 端: Biome (line width 100, double quotes, no semicolons), Vite dev server 代理后端
- `/plan-dev` 页面是 Plan UI 的独立开发调试页面，不要删除，方便未来迭代和 debug
- **流式/历史一致性**: WebSocket 流式输出与 REST 历史加载必须产生相同的事件序列和渲染结果（唯一例外：流式时 LLM token 逐字到达，历史加载时合并为完整消息）。新增前端事件路径时，必须同时验证流式和历史两个通道
- 禁止直接推送到 main 分支，必须通过 PR 来更新 main 分支的代码
- commit 前先运行 `uv run ruff format <changed_files>` 格式化代码，确保 pre-commit hook 的 format 步骤为 no-op

### Git 操作与提交信息

**Git 操作策略：**
- **无需许可**: 只读操作如 `git status`, `git diff`, `git log`, `git show` 等
- **需要用户明确指示**: 写操作如 `git add`, `git commit`, `git push`, `git merge`, `git rebase` 等
- 不要自动执行任何 git 写操作
- GitHub PR 描述使用 `gh pr create/edit --body-file`（或 heredoc）而非 `--body "...\n..."`，避免换行符转义问题
- 如果 PR 对应某个 issue，在 PR 描述开头加 `Closes #<issue号>`，PR 合并时 GitHub 会自动关闭该 issue
- 开发过程中发现 bug 或问题但不便立刻修复时，通过 `gh issue create` 提 issue 记录，不要忽略

**提交信息格式：**
- 以下列前缀之一开头，后跟冒号: build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test
- **提交信息主体采用中文**，前缀保持英文
- **PR 标题和描述同样使用中文**
- 首字母小写
- **完成功能/任务时，自动生成提交信息（仅生成文本，不要执行 git commit 命令）**
- **提交描述规则：**
  - 小改动不写描述，避免描述变更细节
  - 仅当摘要行不足以传达完整上下文时才添加描述
  - **禁止在描述中包含 "Generated with Claude Code"、"Co-Authored-By: Claude" 或类似归属信息**
- 可选择在前缀后的括号中包含 scope
- 示例：
  - `feat: 添加语义搜索支持`
  - `fix(executor): 修复 agent loop 中的内存泄漏`
  - `refactor(planner): 将规划逻辑拆分为独立模块`
  - `docs: 更新安装说明`
  - `test(tasks): 添加任务追踪单元测试`
  - `chore: 更新依赖`

常用 scope（基于项目架构）：
- **Core 模块**: `engine`, `executor`, `llm`, `session`, `planner`, `mcp`, `skills`, `events`, `hooks`
- **Executor 子模块**: `agent-loop`, `fork`, `background`, `tasks`, `compaction`
- **Server**: `api`, `auth`, `routes`, `socketio`
- **TUI**: `tui`, `display`, `commands`
- **Web**: `ui`, `chat`, `plan`, `stores`, `schemas`
- **Pi-Prototype**: `pi-proto`, `agent-manager`, `plan-mode`, `skill-client`
- **其他**: `build`, `ci`, `deps`, `config`

### 分支命名

- 分支名以类型前缀开头，使用 `/` 层级（例如：`feat/...`, `fix/...`, `refactor/...`）

## 需求与设计工作流

实现新功能时，遵循以下结构化工作流：

### 1. 需求分析
收到新需求时，先澄清问题和需求，再进行实现。

### 2. 需求文档
使用 EARS（Easy Approach to Requirements Syntax）方法论创建需求文档：
- 保存路径: `docs/specs/YYMMDD-feature-name/requirements.md`（例如 `docs/specs/260304-semantic-search/requirements.md`）
- **语言：所有 spec 文档（需求、设计、任务）必须用中文撰写**
- 格式：

```markdown
# 需求文档

## 简介

需求的简要描述

## 需求

### 需求 1 - 需求名称

**用户故事：** 作为 [用户类型]，我想要 [目标]，以便 [好处]

#### 验收标准

1. 当 <可选前提条件> 时，如果 <可选触发条件>，那么 <系统名称> 应该 <系统响应>
2. 当选择"静音"时，笔记本电脑应该禁止所有音频输出
3. ...
```

### 3. 技术设计
需求确认后，创建技术设计文档：
- 保存路径: `docs/specs/YYMMDD-feature-name/design.md`
- **语言：用中文撰写**
- 包含：
  - 架构概览
  - 技术栈与选型
  - 数据库/API 设计
  - 测试策略
  - 安全考虑
  - 适当使用 Mermaid 图表

### 4. 任务拆分
将实现拆分为具体任务：
- 保存路径: `docs/specs/YYMMDD-feature-name/tasks.md`
- **语言：用中文撰写**
- 格式：

```markdown
# 实施计划

- [ ] 1. 任务描述
  - 具体子任务 1
  - 具体子任务 2
  - _需求：相关需求编号_

- [ ] 2. 另一个任务
  - 详细信息
  - _需求：相关需求编号_
```

### 5. 实现
所有文档审查确认后才开始实现。实现过程中同步更新任务状态。
