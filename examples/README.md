# AgentKit 第三方集成指南

本文档面向**接收 SDK 包与 `examples/` 目录的第三方开发者**，说明如何在自己的业务系统中对接 Blade Agent 智能体能力。

- **不讲 SDK 内部实现**（不描述 `agent-core` 源码结构）。
- **v1 前端仅支持 React + TypeScript**；iframe 嵌入见 [`embed/`](embed/)，与 npm 集成并列可选。

---

## 交付物清单

向第三方提供时，建议打包以下内容：

| 类型 | 文件 / 目录 | 说明 |
|------|-------------|------|
| 前端 SDK | `bladeai-agent-core-0.1.0.tgz` | 实现包，通常由 `@bladeai/agent-kit` 间接依赖 |
| 前端 SDK | `bladeai-agent-kit-0.1.0.tgz` | **对接主入口** |
| 后端 SDK | 仓库根目录 `dist/*.whl`（在 `agent-kit-python/` 下执行 `uv build` 生成） | Python REST 客户端 |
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
  bladeai-agent-core-0.1.0.tgz
  bladeai-agent-kit-0.1.0.tgz
```

脚本 [`scripts/examples-pack.mjs`](../scripts/examples-pack.mjs) 会：

1. 对 `web/packages/agent-core`、`web/packages/agent-kit` 执行 `pnpm pack`
2. 打包 `@bladeai/agent-kit` 时，将依赖中的 `@bladeai/agent-core` 临时写为 semver `0.1.0`（避免 `workspace:*` 进入 tgz）

**交付给第三方时**：至少提供上述两个 tgz；版本号以 `package.json` 中 `version` 为准，文件名会随之变化。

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
│  AgentKitProvider（鉴权 + REST baseUrl + Socket 初始化）   │
│  ├─ REST：sessionsApi / uploadFiles / get_history …       │
│  └─ Socket.IO：chat:send、turn:patch、workspace:files…    │
└──────────────────────────┬──────────────────────────────┘
                           │ Bearer JWT
                           ▼
              ┌────────────────────────┐
              │  Blade Agent 服务       │
              │  HTTP /api/*           │
              │  WebSocket /socket.io  │
              └────────────────────────┘

┌──────────────────── 你的 Python 服务（可选）──────────────┐
│  blade_agent_kit.BladeAgentClient → REST 编排、批处理       │
│  实时旁路监听可参考 examples/python/09_socket_subscribe.py  │
└────────────────────────────────────────────────────────────┘
```

| 通道 | 用途 | v1 SDK |
|------|------|--------|
| REST | 会话 CRUD、历史、工作区文件、检查点等 | 前端 `sessionsApi` / 后端 `BladeAgentClient` |
| Socket.IO | 流式对话、任务/文件变更推送 | **前端 `@bladeai/agent-kit`（必选）** |
| iframe | 不引 npm，整页嵌入 | [`embed/host-demo.html`](embed/host-demo.html) |

### 2.2 前置条件

1. 可访问的 Blade Agent 服务地址（如 `https://agent.example.com`）
2. 有效 **Bearer JWT**（与贵司登录体系对接后注入 SDK）
3. 前端：React 19 + TypeScript，构建工具能解析 npm 包内 `.ts` 源码（或贵司预编译）

---

### 2.3 前端对接（React + TypeScript）

完整可运行工程见 [`react-sdk-example/`](react-sdk-example/)。下面按**对接顺序**说明关键片段（路径均相对该目录）。

#### 步骤 1：安装 SDK

`package.json` 中通过本地 tgz 引用（第三方生产环境可改为私有 npm 源上的版本号）：

```json
{
  "dependencies": {
    "@bladeai/agent-core": "file:./vendor/bladeai-agent-core-0.1.0.tgz",
    "@bladeai/agent-kit": "file:./vendor/bladeai-agent-kit-0.1.0.tgz",
    "@tanstack/react-query": "^5.95.2",
    "react": "^19.0.0",
    "react-dom": "^19.0.0",
    "sonner": "^2.0.7",
    "use-stick-to-bottom": "^1.1.3"
  },
  "pnpm": {
    "overrides": {
      "@bladeai/agent-core": "file:./vendor/bladeai-agent-core-0.1.0.tgz"
    }
  }
}
```

`@bladeai/agent-kit` 的 **peer**：`react`、`react-dom`。示例另需 `@tanstack/react-query`、`sonner`、`use-stick-to-bottom` 等，与 SDK 组件内部一致。

#### 步骤 2：根节点 — 鉴权 + 初始化（必做）

[`src/main.tsx`](react-sdk-example/src/main.tsx) 是整个对接的**锚点**：

```tsx
import "@bladeai/agent-kit/cards/register"   // 注册工具卡片等可视化（按需）
import { AgentKitProvider } from "@bladeai/agent-kit/react"

const baseUrl = import.meta.env.VITE_BACKEND_URL?.trim().replace(/\/$/, "") ?? ""
// baseUrl 为空时，SDK 使用当前页面 origin（适合 dev 代理：前端 5930 → 后端 8020）

const getAccessToken = useCallback(() => yourJwt, [])
const getSocketToken = useCallback(() => yourJwt, [])

<AgentKitProvider baseUrl={baseUrl} auth={{ getAccessToken, getSocketToken }}>
  {children}
</AgentKitProvider>
```

要点：

- **REST 与 Socket 共用** `getAccessToken` / `getSocketToken`（或仅传 `getAccessToken`）。
- 未走全局登录 Cookie 时，**必须**通过 `auth` 注入；否则 REST 可能可用但 **Socket 不会连接**。
- `AgentKitProvider` 内部会 `configureClient` + `initSocket`，应用根节点包一层即可。

#### 步骤 3：加载会话列表

[`src/App.tsx`](react-sdk-example/src/App.tsx)：

```tsx
const fetchSessions = useSessionStore((s) => s.fetchSessions)
useEffect(() => { void fetchSessions() }, [fetchSessions])
```

#### 步骤 4：会话侧栏 — 创建 / 切换

[`src/layout/SessionSidebar.tsx`](react-sdk-example/src/layout/SessionSidebar.tsx)：

```tsx
import { SessionList } from "@bladeai/agent-kit/session"
import { useSession, useSessionStore } from "@bladeai/agent-kit"

<SessionList
  sessions={sessions}
  onSessionSelect={(id) => void setActiveSession(id)}
  onSessionCreated={(id) => void setActiveSession(id)}
/>
```

`setActiveSession` 会触发 SDK 内 **`session:subscribe`**，后续该会话的 `turn:patch` 才会进入 store。

#### 步骤 5：对话区 — 流式消息（核心）

[`src/layout/ChatColumn.tsx`](react-sdk-example/src/layout/ChatColumn.tsx)：

```tsx
import { useChat } from "@bladeai/agent-kit"
import { ChatView } from "@bladeai/agent-kit/chat"

function ChatColumnActive({ sessionId }: { sessionId: string }) {
  const { messages, send, stop, isStreaming } = useChat(sessionId)
  return <ChatView sessionId={sessionId} />
}
```

- **`ChatView`**：输入框 + `MessageList` + 连接状态条，内部通过 Socket 发 `chat:send`、收 `turn:*`。
- 若自研 UI，可只用 `useChat(sessionId)` 的 `send` / `stop`，自行渲染 `messages`（勿在 selector 里写 `?? []`，见下）。

规划模式示例：顶栏调用 `useSessionStore.getState().togglePlanningMode(sessionId)`，展示侧用 `@bladeai/agent-kit/plan` 的 `PlanVisualization`。

#### 步骤 6：工作区 / 回溯等（预制组件）

| 能力 | 导入路径 | 示例位置 |
|------|----------|----------|
| 工作区文件 | `@bladeai/agent-kit/workspace` → `WorkspaceFilesPanel` | `InspectorColumn.tsx` |
| 历史回溯 | `@bladeai/agent-kit/session` → `SessionDetail` | `InspectorColumn.tsx` |
| 后台任务 | `useBackgroundTasks` | `InspectorColumn.tsx` |
| 上下文压缩 | `getSocket().compact(sessionId)` | `HeaderBar.tsx` |

#### 步骤 7：样式（否则界面会「素」或像缺 CSS）

SDK 组件使用 Tailwind class，且大量写在 `@bladeai/agent-core` 内。示例做法：

1. `index.html` 根节点：`data-theme="light"`
2. [`src/app.css`](react-sdk-example/src/app.css) 与主站同源主题变量，并声明：

```css
@import "tailwindcss";
@plugin "@tailwindcss/typography";
@source "../node_modules/@bladeai/agent-core/src";
```

3. 构建工具需启用 Tailwind v4（或贵司等价方案扫描 `node_modules/@bladeai/agent-core`）

#### 前端子路径速查

| 子路径 | 用途 |
|--------|------|
| `@bladeai/agent-kit` | 全量导出（`sessionsApi`、stores、hooks） |
| `@bladeai/agent-kit/react` | `AgentKitProvider` |
| `@bladeai/agent-kit/chat` | `ChatView`、`MessageList` |
| `@bladeai/agent-kit/plan` | 规划 UI |
| `@bladeai/agent-kit/session` | 会话列表、回溯 |
| `@bladeai/agent-kit/workspace` | 工作区文件树 |

#### 前端常见坑

1. **Zustand selector 不要返回新数组**：`useStore(s => s.messages[id] ?? [])` 会导致无限重渲染；使用 SDK 提供的 `useChat`，或模块级 `const EMPTY = []`。
2. **切换会话必须 `setActiveSession`**：否则 Socket 未订阅，看不到实时流。
3. **生产环境 `baseUrl`**：填 Blade Agent 对外 HTTPS 源；开发可用 Vite 代理 + 空 `baseUrl`。

---

### 2.4 后端对接（Python）

v1 官方包 **`blade-agent-kit`**（import 名 `blade_agent_kit`）提供 REST；**不含** Socket 客户端（实时流由前端负责）。脚本示例见 [`python/scripts/`](python/scripts/)（`01`–`09` 连续编号）。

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
from blade_agent_kit import BladeAgentClient

client = BladeAgentClient(
    "http://127.0.0.1:8020",
    token="Bearer 对应的 JWT",
)

client.health()
sessions = client.list_sessions()
created = client.create_session(intent="业务系统发起的会话")
session_id = created["session_id"]
client.get_history(session_id)
client.list_dir(session_id, ".")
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
| `09_socket_subscribe.py` | Socket 旁路订阅（**契约示例**，见下） |

#### 关于 Python 与 Socket

`09_socket_subscribe.py` 使用 `python-socketio` 按服务端契约订阅 `turn:patch`、`workspace:files_changed` 等，**不属于 `blade-agent-kit` 官方 API**。若贵司后端要旁路消费实时事件，可参考该脚本；主路径仍建议 **浏览器 + `@bladeai/agent-kit`** 负责对话流。

---

### 2.5 对接验收清单

**前端（React）**

- [ ] `AgentKitProvider` 注入 JWT，顶栏或调试工具显示 Socket **connected**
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
