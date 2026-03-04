# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 常用命令

```bash
# Python 依赖安装 (UV workspace, Python 3.12+)
uv sync

# TUI 交互模式
python -m blade_agent.tui --workspace ./workspace --skills ./agent_env/skills
# 单次 prompt 模式
python -m blade_agent.tui --prompt "your prompt here"

# Server (FastAPI + Socket.IO, port 8927)
uvicorn blade_agent.server.app:create_app --factory --reload --port 8927

# Web 前端 (Vite, port 5927, 自动代理 /api 和 /socket.io 到 8927)
cd web && pnpm install && pnpm dev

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
core  ←── tui    (Terminal UI, prompt_toolkit)
  ↑
  └── server (FastAPI + Socket.IO)
            ↕ REST + WebSocket
        web  (React 19 + Vite, pnpm monorepo)
```

**core** (`blade-agent-core`) -- 无上游依赖
- `Engine`: 顶层协调器，管理 session、skill、MCP、hooks
- `agent_loop()`: 核心 LLM/tool 循环 -- 调用 LLM → 解析 tool calls → 执行 → 累积历史 → 重复
- `executor/`: fork (并行子 agent)、background (后台任务)、tasks (任务追踪)、compaction (上下文压缩)
- `SkillRegistry`: 技能语义搜索 (SiliconFlow embedding + ClawhHub)
- `McpRegistry`: MCP server 生命周期管理
- `SessionIndex`: SQLite 存储 session 元数据和对话日志

**tui** (`blade-agent-tui`) -- 依赖 core
- `python -m blade_agent.tui` 入口
- REPL 命令: `/help`, `/load`, `/save`, `/rewind`, `/checkpoint`, `/clear`
- ESC 中断运行中的 agent loop

**server** (`blade-agent-server`) -- 依赖 core
- `create_app()` 工厂函数，REST routes + Socket.IO 实时流
- JWT 认证 (`auth.py`)，路由: `/api/auth/*`, `/api/sessions/*`, `/api/tasks/*`

**web** (pnpm monorepo)
- `packages/core` (`@agent/core`): Zustand stores、API client、Chat 组件、Arktype schemas
- `apps/web` (`@agent/web`): Vite + React 19 + Tailwind CSS 4

## 关键约定

- Python namespace packages: `core/src/blade_agent/core/`, `tui/src/blade_agent/tui/`, `server/src/blade_agent/server/` -- `blade_agent/` 下无 `__init__.py`
- `.env` 从项目根目录加载 (config.py 中硬编码了相对路径)
- Hatchling 作为 Python build backend
- Web 端: Biome (line width 100, double quotes, no semicolons), Vite dev server 代理后端
- 禁止直接推送到 main 分支，必须通过 PR 来更新 main 分支的代码
