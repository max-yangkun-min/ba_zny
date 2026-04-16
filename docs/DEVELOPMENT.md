# 开发环境启动指南

本文档说明如何在本地启动 Blade Agent 全套服务进行开发。

## 包结构

UV workspace monorepo，5 个 Python 包通过 namespace package `blade_agent` 共享命名空间：

| 包目录 | 包名 | 职责 |
|--------|------|------|
| `core/` | `blade-agent-core` | 协议定义 + `agent_loop` 纯函数（无上游依赖） |
| `host/` | `blade-agent-host` | 所有具体实现（execution、sessions、llm、skills、tool_host、orchestrator、projections） |
| `tui/` | `blade-agent-tui` | Terminal UI（Textual），依赖 host |
| `server/` | `blade-agent-server` | 传输层 + 投影层（FastAPI + Socket.IO），依赖 host |
| `web/` | — | React 19 前端（pnpm monorepo） |

## 前置条件

- Python >= 3.12 + [UV](https://docs.astral.sh/uv/)
- Node.js >= 20 + pnpm

## 启动顺序

```
1. Skill Registry  ──→  2. Blade Agent 后端  ──→  3. Web 前端
```

后端本身启动时不连接 Skill Registry，但 Agent 运行时需要调用 Registry 的技能搜索/加载接口，因此 Registry 需要先启动。

---

## 第一步：启动 Skill Registry

Skill Registry 由两个仓库组成：

- [skill_registry](https://github.com/blade-hq/skill_registry) — 注册服务本身
- [skill_registry_data](https://gitee.com/blade-ai/skill_registry_data) — 技能数据

```bash
git clone https://gitee.com/blade-ai/skill_registry_data.git
git clone https://github.com/blade-hq/skill_registry.git

# 按 skill_registry 仓库的 README 启动，默认监听 localhost:8010
cd skill_registry
# ...
```

验证服务可用：

```bash
curl http://localhost:8010/api/skills/search?q=test
```

---

## 第二步：启动 Blade Agent 后端

```bash
cd lagos-v1

# 安装依赖
uv sync

# 配置环境变量
cp .env.example .env
```

编辑 `.env`，至少填写：

```bash
API_KEY=sk-your-key
BASE_URL=https://openrouter.ai/api/v1
MODEL_ID=minimax/minimax-m2.5
SKILL_REGISTRY_URL=http://localhost:8010
```

启动后端（必须用 `uv run`，直接用 `uvicorn` 会缺依赖）：

```bash
uv run uvicorn blade_agent.server.app:create_app --factory --reload --port 8020
```

---

## 第三步：启动 Web 前端

```bash
cd web
pnpm install
pnpm dev
```

前端运行在 `http://localhost:5927`，自动将 `/api` 和 `/socket.io` 代理到后端 `localhost:8020`。

---

## 验证

打开 `http://localhost:5927`，注册账号后发送消息，确认 Agent 正常响应。

## 常见问题

| 问题 | 排查方向 |
|------|----------|
| 后端启动报 `ModuleNotFoundError` | 确认使用 `uv run` 启动 |
| 技能搜索无结果 | 检查 `SKILL_REGISTRY_URL` 是否指向已启动的 Registry |
| WebSocket 连不上 | 确认后端在 8020 端口运行 |
