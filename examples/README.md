# AgentKit 第三方集成指南

本文档面向**接收 SDK 包与 `examples/` 目录的第三方开发者**，说明如何在自己的业务系统中对接 Blade Agent 智能体能力。

- **不讲 SDK 内部实现**。
- **v1 前端公开入口只包含 `@blade-hq/agent-kit/client` 与 `@blade-hq/agent-kit/react`**；iframe 嵌入见 [`embed/`](embed/)，与 npm 集成并列可选。

---

## 交付物清单

向第三方提供时，建议打包以下内容：

| 类型 | 文件 / 目录 | 说明 |
|------|-------------|------|
| 前端 SDK | `blade-hq-agent-kit-0.2.0.tgz` | **唯一 NPM 对接包** |
| 后端 SDK | 仓库根目录 `dist/*.whl`（在 `agent-kit-python/` 下执行 `uv build` 生成） | Python async SDK，支持 REST、Socket.IO 流式、headless 与文件上传 |
| 示例 | 本 `examples/` 目录 | `react-sdk-example/`、`python/`、`embed/` |
| 契约（可选） | `docs/specs/260508-agentkit/design.md` | REST / Socket 路径与事件表 |

---

## 一、SDK 打包指导（Blade 侧维护）

第三方拿到的 `.tgz` 需在 Blade Agent 仓库内生成，保证与当前服务端版本一致。

### 1.1 环境要求

- Node.js ≥ 20，pnpm ≥ 10
- Python ≥ 3.12，[uv](https://docs.astral.sh/uv/)（仅打 Python 包时需要）
- 已能本地启动 Blade Agent 服务（默认 `http://127.0.0.1:8020`）

### 1.2 打包前端 npm 包

在仓库根目录执行：

```bash
pnpm --dir web run examples:pack
```

产物输出到：

```text
examples/react-sdk-example/vendor/
  blade-hq-agent-kit-0.2.0.tgz
```

脚本 [`scripts/examples-pack.mjs`](../scripts/examples-pack.mjs) 会：

1. 编译内部 core 与 `@blade-hq/agent-kit`
2. 生成发布形态的 `@blade-hq/agent-kit` staging package
3. 只打包一个 `blade-hq-agent-kit-<version>.tgz`

**交付给第三方时**：只提供 `blade-hq-agent-kit-<version>.tgz`；版本号以 `package.json` 中 `version` 为准，文件名会随之变化。

### 1.3 打包 Python 包

在 `agent-kit-python/` 目录执行 `uv build`（或在仓库根执行 `uv build --package blade-agent-kit`）。产物一律写到**仓库根** `dist/`：

```bash
cd agent-kit-python
uv build
cd ..
```

**产物位置（UV workspace 约定，在仓库根目录）：**

```text
blade-agent/dist/                          # 与根 pyproject.toml 同级，不是 agent-kit-python/dist/
  blade_agent_kit-0.1.0-py3-none-any.whl   # 文件名随 version 略有变化，以 dist/ 下实际为准
```

查看实际文件名（在仓库根目录）：

```bash
ls dist/*.whl
```

**交付给第三方**：提供 `dist/*.whl` 即可（不必附带整个 monorepo）；对方安装示例见下文 §2.4「安装 SDK」。

Blade 侧本地开发也可不打包，直接可编辑安装：

```bash
# 仍在仓库根目录
uv pip install -e ./agent-kit-python
```

### 1.4 本地验证示例可运行

```bash
pnpm --dir web run examples:dev
# 浏览器 http://localhost:5930，顶栏应显示 Socket: connected
```

---

## 二、第三方对接指南

### 2.1 架构与通道

```text
┌──────────────────── 你的 React 业务站 ────────────────────┐
│  BladeClientProvider（鉴权 + REST baseUrl + Socket 初始化）│
│  ├─ @blade-hq/agent-kit/client：轻量 REST client            │
│  └─ @blade-hq/agent-kit/react：Provider + hooks             │
└──────────────────────────┬──────────────────────────────┘
                           │ Bearer JWT
                           ▼
              ┌────────────────────────┐
              │  Blade Agent 服务       │
              │  HTTP /api/*           │
              │  WebSocket /socket.io  │
              └────────────────────────┘

┌──────────────────── 你的 Python 服务（可选）──────────────┐
│  blade_agent_kit.BladeAgentClient → REST、Socket.IO、headless│
│  可用于批处理、一次性执行、工作区文件上传与实时事件消费     │
└────────────────────────────────────────────────────────────┘
```

| 通道 | 用途 | v1 SDK |
|------|------|--------|
| REST | 会话 CRUD、历史、工作区文件、检查点等 | 前端 `@blade-hq/agent-kit/client` / 后端 `BladeAgentClient` |
| Socket.IO | 流式对话、headless 一次性执行、任务/文件变更推送 | 前端 `@blade-hq/agent-kit/react` / 后端 `BladeAgentClient.chat()`、`BladeAgentClient.headless.run()` |
| iframe | 不引 npm，整页嵌入 | [`embed/host-demo.html`](embed/host-demo.html) |

### 2.2 前置条件

1. 可访问的 Blade Agent 服务地址（如 `https://agent.example.com`）
2. 有效 **Bearer JWT**（与贵司登录体系对接后注入 SDK）
3. 前端：React 19 + TypeScript；只调用 REST 的 Vue / Node.js 项目可只使用 `@blade-hq/agent-kit/client`

---

### 2.3 前端对接（React + TypeScript）

完整可运行工程见 [`react-sdk-example/`](react-sdk-example/)。下面按**对接顺序**说明关键片段（路径均相对该目录）。

#### 步骤 1：安装 SDK

`package.json` 中通过本地 tgz 引用（第三方生产环境可改为私有 npm 源上的版本号）：

```json
{
  "dependencies": {
    "@blade-hq/agent-kit": "file:./vendor/blade-hq-agent-kit-0.2.0.tgz",
    "@tanstack/react-query": "^5.95.2",
    "react": "^19.0.0",
    "react-dom": "^19.0.0",
    "sonner": "^2.0.7"
  }
}
```

`@blade-hq/agent-kit` 的 React hooks 依赖 `react`、`react-dom` 与 `@tanstack/react-query`。只使用 `@blade-hq/agent-kit/client` 时，不需要 React。

#### 步骤 2：根节点 — 鉴权 + 初始化（必做）

[`src/main.tsx`](react-sdk-example/src/main.tsx) 是整个对接的**锚点**：

```tsx
import { BladeClientProvider, bootstrapBladeClient } from "@blade-hq/agent-kit/react"

const baseUrl = import.meta.env.VITE_BACKEND_URL?.trim().replace(/\/$/, "") ?? ""
// baseUrl 为空时，SDK 使用当前页面 origin（适合 dev 代理：前端 5930 → 后端 8020）

const client = bootstrapBladeClient({
  baseUrl,
  token: () => yourJwt,
})

<BladeClientProvider client={client}>
  {children}
</BladeClientProvider>
```

要点：

- **REST 与 Socket 共用** `token`。
- 未走全局登录 Cookie 时，**必须**通过 `token` 注入；否则 REST 可能可用但 **Socket 不会连接**。
- `bootstrapBladeClient` 会初始化客户端并绑定 stores，应用根节点再包一层 `BladeClientProvider` 即可。

#### 步骤 3：加载会话列表

[`src/App.tsx`](react-sdk-example/src/App.tsx)：

```tsx
const { fetchSessions } = useSession()
useEffect(() => { void fetchSessions() }, [fetchSessions])
```

#### 步骤 4：会话侧栏 — 创建 / 切换

[`src/layout/SessionSidebar.tsx`](react-sdk-example/src/layout/SessionSidebar.tsx)：

```tsx
import { useSession } from "@blade-hq/agent-kit/react"

const { sessions, createSession, setActiveSession } = useSession()
```

`setActiveSession` 会触发 SDK 内 **`session:subscribe`**，后续该会话的 `turn:patch` 才会进入 store。

#### 步骤 5：对话区 — 流式消息（核心）

[`src/layout/ChatColumn.tsx`](react-sdk-example/src/layout/ChatColumn.tsx)：

```tsx
import { useChat } from "@blade-hq/agent-kit/react"

function ChatColumnActive({ sessionId }: { sessionId: string }) {
  const { messages, send, stop, isStreaming } = useChat(sessionId)
  return <YourOwnChatUi messages={messages} send={send} stop={stop} />
}
```

- `useChat(sessionId)` 提供 `messages` / `send` / `stop` / `isStreaming`。
- 如果使用 `ChatView` / `SessionList` / `WorkspaceFilesPanel` 等预制 React UI，应用入口需要导入 `@blade-hq/agent-kit/style.css`。

#### 步骤 6：轻量 REST client

Vue、Node.js 或不需要 React hooks 的场景可只使用 `@blade-hq/agent-kit/client`：

```ts
import { BladeClient } from "@blade-hq/agent-kit/client"

const client = new BladeClient({
  baseUrl: "https://agent.example.com",
  token: () => yourJwt,
})

const session = await client.sessions.getSession(sessionId)
```

示例中的 `InspectorColumn.tsx` 使用 bootstrapped client 读取工作区文件列表。

#### 步骤 7：样式

1. `index.html` 根节点：`data-theme="light"`
2. 使用预制 React UI 时，在应用入口导入 `@blade-hq/agent-kit/style.css`
3. [`src/app.css`](react-sdk-example/src/app.css) 提供示例自己的 Tailwind 与主题变量

#### 前端公开子路径

| 子路径 | 用途 |
|--------|------|
| `@blade-hq/agent-kit/client` | 轻量 REST client：`BladeClient` 与各资源方法 |
| `@blade-hq/agent-kit/react` | `bootstrapBladeClient`、`BladeClientProvider`、`useSession`、`useChat`、`useSkills`、`useBackgroundTasks` |

#### 前端常见坑

1. **Zustand selector 不要返回新数组**：`useStore(s => s.messages[id] ?? [])` 会导致无限重渲染；使用 SDK 提供的 `useChat`，或模块级 `const EMPTY = []`。
2. **切换会话必须 `setActiveSession`**：否则 Socket 未订阅，看不到实时流。
3. **生产环境 `baseUrl`**：填 Blade Agent 对外 HTTPS 源；开发可用 Vite 代理 + 空 `baseUrl`。

---

### 2.4 后端对接（Python）

v1 官方包 **`blade-agent-kit`**（import 名 `blade_agent_kit`）是 async-only SDK，提供 REST、Socket.IO 流式对话、headless 一次性执行、工作区文件上传等能力。脚本示例见 [`python/scripts/`](python/scripts/)（`01`–`09` 连续编号）。

#### 安装 SDK

wheel 在 **仓库根目录** `dist/` 下生成（在 `agent-kit-python/` 里执行 `uv build` 也会写到根 `dist/`，因 UV workspace 统一输出目录）。安装示例：

```bash
# 当前目录为 blade-agent 仓库根
uv pip install ./dist/blade_agent_kit-0.1.0-py3-none-any.whl

# 若只拿到 whl 文件、没有源码树
uv pip install /path/to/blade_agent_kit-0.1.0-py3-none-any.whl
```

安装后验证：

```bash
python -c "from blade_agent_kit import BladeAgentClient; print('ok')"
```

#### 一键全流程

```bash
# 仓库根目录；需 examples/python/.env 中配置 BLADE_AGENT_TOKEN
uv run python examples/python/scripts/00_run_all.py
```

自动执行健康检查 → 建会话 → 详情/历史/工作区/检查点 → Socket 短订阅；结束时打印 `SESSION_ID`。加 `--cleanup` 会删除本次创建的会话。

#### 分步运行（注意当前目录）

文档中的命令默认 **当前工作目录 = 仓库根目录 `blade-agent/`**（与 `pyproject.toml` 同级），路径为：

```bash
uv run python examples/python/scripts/01_health.py
```

若在 `examples/` 子目录下执行，不要再写前缀 `examples/`，否则会拼成 `examples/examples/...` 并报 `No such file or directory`：

```bash
# 当前目录已是 examples/ 时
uv run python python/scripts/04_session_get.py
```

| 当前目录 | 正确命令 |
|----------|----------|
| `blade-agent/`（推荐） | `uv run python examples/python/scripts/01_health.py` |
| `blade-agent/examples/` | `uv run python python/scripts/01_health.py` |

环境变量见 [`python/.env.example`](python/.env.example)（复制为 `python/.env`）；脚本通过 `_env.py` 读取 `BLADE_AGENT_URL`、`BLADE_AGENT_TOKEN`。

#### 客户端用法

```python
import asyncio

from blade_agent_kit import BladeAgentClient, ChatEnd


async def main() -> None:
    async with BladeAgentClient(
        "http://127.0.0.1:8020",
        token="sk-blade-...",
    ) as client:
        await client.health()
        sessions = await client.list_sessions()
        created = await client.create_session(intent="业务系统发起的会话")
        await client.upload_file(created.id, "/path/to/report.md")
        result = None
        async for event in client.chat(
            created.id,
            "读取刚上传的 report.md，输出标题和 metadata 信息",
            headless=True,
            output_schema={
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "metadata_keys": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["title", "metadata_keys"],
            },
        ):
            if isinstance(event, ChatEnd):
                result = event.result
                break
        print(result)


asyncio.run(main())
```

环境变量约定见 [`python/.env.example`](python/.env.example)：`BLADE_AGENT_URL`、`BLADE_AGENT_TOKEN`、`SESSION_ID`。

#### 脚本与能力对应

| 脚本 | 演示能力 |
|------|----------|
| `00_run_all.py` | **一键串联**上述 REST + Socket 冒烟 |
| `01_health.py` | 连通性 |
| `02_sessions_list.py` | 列出会话 |
| `03_session_create.py` | 创建会话 |
| `04_session_get.py` | 会话详情 |
| `05_session_delete.py` | 删除会话 |
| `06_session_history.py` | 历史树 |
| `07_workspace_list_dir.py` | 工作区目录 |
| `08_checkpoints.py` | 检查点 |
| `09_socket_subscribe.py` | Socket 旁路订阅 |

#### 关于 Python 与 Socket

`blade-agent-kit` 已内置 Socket.IO 客户端能力：`client.chat()` 可消费流式事件，`client.subscribe()` 可旁路订阅会话事件，`client.headless.run()` 封装了一次性执行并返回最终结果。若贵司后端只需要普通交互流，使用 `client.chat()`；若要把 Blade Agent 当成“智能 API”调用，优先使用 `client.headless.run()`。

---

### 2.5 对接验收清单

**前端（React）**

- [ ] `bootstrapBladeClient` 注入 JWT，顶栏或调试工具显示 Socket **connected**
- [ ] 能创建会话、切换会话、发送消息并看到**流式**回复
- [ ] 工作区上传/列表、规划模式、回溯等按产品需要逐项验证（见 [`react-sdk-example/README.md`](react-sdk-example/README.md) 能力矩阵）

**后端（Python）**

- [ ] `00_run_all.py` 通过（或分步 `01` → `03` → `04` → `06`）
- [ ] 与前端共用同一 `session_id` 时，`09_socket_subscribe` 能收到 `turn:patch`

**iframe（可选）**

- [ ] 阅读 [`embed/INTEGRATION_GUIDE.md`](embed/INTEGRATION_GUIDE.md)，用 `host-demo.html` 验证 postMessage / bridge

---

### 2.6 契约与进一步阅读

- REST / Socket 路径与事件：**[`docs/specs/260508-agentkit/design.md`](../docs/specs/260508-agentkit/design.md)** §4–§7
- 快速跑通示例：[`react-sdk-example/README.md`](react-sdk-example/README.md)、[`python/README.md`](python/README.md)

---

## 子目录索引

| 目录 | 说明 |
|------|------|
| [`react-sdk-example/`](react-sdk-example/) | React + TS 全能力示例（推荐对接模板） |
| [`python/`](python/) | Python REST + Socket 契约脚本 |
| [`embed/`](embed/) | iframe 嵌入，无需 React SDK |
