# 技术设计：前端 SDK 强类型化重构

## 1. 架构概览

```
┌─────────────────────────────────────────────────────────────┐
│ 后端 (server)                                                │
│  ┌────────────────┐    ┌──────────────────────────────┐    │
│  │ FastAPI routes │    │ socketio_handlers.py         │    │
│  │ → /openapi.json│    │ → 引用 socket_schemas/*.py   │    │
│  └────────────────┘    └──────────────────────────────┘    │
│         │                          │                        │
└─────────┼──────────────────────────┼────────────────────────┘
          │                          │
          ▼                          ▼
    /openapi.json              socket_schemas/  (Pydantic 集中定义)
          │                          │
          ▼                          ▼
   ┌──────────────────┐     ┌────────────────────┐
   │ openapi-typescript│    │ gen_socket_types.py │
   └──────────────────┘     └────────────────────┘
          │                          │
          ▼                          ▼
    rest.ts                    socket-events.ts
          └────────────┬────────────┘
                       ▼
   ┌─────────────────────────────────────────────────┐
   │ @blade-hq/agent-kit                              │
   │  ┌──────────────┐   ┌──────────────────────┐    │
   │  │ /client      │   │ /react               │    │
   │  │ BladeClient  │←──│ Provider, Hooks      │    │
   │  │ TypedSocket  │   │ Stores, Components   │    │
   │  │ types/*      │   │                      │    │
   │  └──────────────┘   └──────────────────────┘    │
   └─────────────────────────────────────────────────┘
                       ▲
                       │
              ┌────────┴────────┬──────────────┐
              │                 │              │
        apps/web (内部)   第三方 Vue/Node   第三方 React
        (cookie 鉴权)    (Bearer Token)    (Bearer Token)
```

## 2. 包结构

### 2.1 包合并

- 删除 `@bladeai/agent-core`，其全部代码物理迁移到 `web/packages/agent-kit/src/` 下。
- 保留 `@blade-hq/agent-kit` 为唯一 SDK 包；workspace 内其他包（`apps/web`）通过它消费。
- 旧 `agent-kit/src/*.ts` 的 12 个 facade 文件全部删除，原 facade 暴露的能力由新 subpath exports 直接覆盖。

### 2.2 目录布局

```
web/packages/agent-kit/
├─ package.json
├─ tsconfig.json
├─ tsup.config.ts                       # 新：双入口构建
├─ scripts/
│  └─ gen-types.mjs                     # 调用 openapi-typescript + 触发后端生成
├─ src/
│  ├─ client/                           # 子包 1：纯网络层（零 React）
│  │  ├─ index.ts                       # 导出 BladeClient, TypedSocket, types
│  │  ├─ blade-client.ts                # BladeClient class
│  │  ├─ rest.ts                        # REST 方法集（fetch 包装）
│  │  ├─ socket.ts                      # TypedSocket（socket.io-client 包装）
│  │  ├─ auth.ts                        # buildHeaders / buildSocketAuth 辅助
│  │  ├─ resources/                     # 按资源拆分：sessions, skills, memories...
│  │  │  ├─ sessions.ts
│  │  │  ├─ skills.ts
│  │  │  ├─ memories.ts
│  │  │  ├─ models.ts
│  │  │  ├─ api-keys.ts
│  │  │  └─ ...
│  │  └─ types/                         # 生成产物（committed）
│  │     ├─ rest.ts                     # openapi-typescript 输出
│  │     ├─ socket-events.ts            # gen_socket_types.py 输出
│  │     └─ index.ts                    # 转出业务可用别名
│  ├─ react/                            # 子包 2：React 绑定
│  │  ├─ index.ts                       # 导出 Provider/Hooks/Stores/Components
│  │  ├─ provider.tsx                   # BladeClientProvider
│  │  ├─ context.ts                     # React Context
│  │  ├─ hooks/                         # 原 core/hooks/* 迁移
│  │  ├─ stores/                        # 原 core/stores/* 迁移
│  │  ├─ components/                    # 原 core/components/* 迁移
│  │  └─ devtools/
│  └─ _internal/                        # 子包间共享但不导出
│     ├─ logger.ts
│     └─ ...
└─ tests/
   ├─ client.test.ts
   ├─ socket.test.ts
   └─ ...
```

### 2.3 package.json 关键字段

```jsonc
{
  "name": "@blade-hq/agent-kit",
  "version": "0.2.0",
  "private": true,
  "type": "module",
  // 同时含 source / import 两个条件：dev/typecheck 走源码（pnpm workspace 友好），
  // 未来发布时由 publishConfig 切到 dist。
  "exports": {
    "./client": {
      "source": "./src/client/index.ts",
      "types": "./src/client/index.ts",
      "import": "./src/client/index.ts"
    },
    "./react": {
      "source": "./src/react/index.ts",
      "types": "./src/react/index.ts",
      "import": "./src/react/index.ts"
    },
    // —— 保留 side-effect 入口（apps/web 通过 import 直接执行注册逻辑）——
    "./cards/register": "./src/react/cards/register.ts",
    "./devtools/bridge-devtools": "./src/react/devtools/bridge-devtools/index.ts"
  },
  // 发布时的 exports：types/import 指向 dist
  "publishConfig": {
    "exports": {
      "./client": {
        "types": "./dist/client/index.d.ts",
        "import": "./dist/client/index.js"
      },
      "./react": {
        "types": "./dist/react/index.d.ts",
        "import": "./dist/react/index.js"
      },
      "./cards/register": "./dist/react/cards/register.js",
      "./devtools/bridge-devtools": "./dist/react/devtools/bridge-devtools/index.js"
    }
  },
  "files": ["dist", "src", "README.md"],
  "peerDependencies": {
    "react": "^19.0.0",
    "react-dom": "^19.0.0",
    "@tanstack/react-query": "^5.0.0"
  },
  "peerDependenciesMeta": {
    "react": { "optional": true },
    "react-dom": { "optional": true },
    "@tanstack/react-query": { "optional": true }
  },
  "dependencies": {
    "socket.io-client": "^4.8.0"
  },
  "scripts": {
    "build": "tsup",
    "gen:types": "node scripts/gen-types.mjs",
    "gen:types:check": "node scripts/gen-types.mjs && git diff --exit-code src/client/types/",
    "typecheck": "tsc --noEmit",
    "test": "vitest run"
  }
}
```

- React 等列为 **可选** peerDependency；Vue/Node 用户只装 SDK 不装 React 也能跑 `client` 子包。
- `tsup` 用于双入口构建。
- **dev/typecheck 走源码**：apps/web 不依赖先 build agent-kit，Vite 自动 transform TS。

**root export 主动移除**：apps/web 必须改用 `from '@blade-hq/agent-kit/react'` 显式 import，禁止 `from '@blade-hq/agent-kit'` 模糊导入。原 root 暴露的 `setBaseUrl` / `initSocket` / `setAnalyticsClient` / store hooks 等全部在 `/react` 中重新暴露（store hooks 同时在 `/client` 不暴露）。

## 3. REST 类型生成

### 3.1 流程

1. 开发者本地或 CI 启动 dev 后端（`uv run uvicorn ... --port 8020`）。
2. 执行 `pnpm -F @blade-hq/agent-kit gen:types`，`scripts/gen-types.mjs` 做两件事：
   - `curl http://localhost:8020/openapi.json > .openapi-snapshot.json`
   - `openapi-typescript .openapi-snapshot.json -o src/client/types/rest.ts`
3. 同一脚本接着调用 Python：`uv run python -m blade_agent.server.scripts.gen_socket_types > src/client/types/socket-events.ts`（详见 §4.3）。
4. `src/client/types/index.ts` 手写薄层，从 rest.ts 抽取业务别名（如 `export type Session = paths['/api/sessions/{id}']['get']['responses']['200']['content']['application/json']`）。

### 3.2 REST 方法封装

`src/client/resources/sessions.ts` 示例：

```ts
import type { paths } from '../types/rest'
import type { BladeClient } from '../blade-client'

type ListResp = paths['/api/sessions/']['get']['responses']['200']['content']['application/json']

export class SessionsResource {
  constructor(private client: BladeClient) {}
  list(): Promise<ListResp> {
    return this.client._request('GET', '/api/sessions/')
  }
}
```

`BladeClient` 在构造时实例化所有 Resource：`this.sessions = new SessionsResource(this)`。

## 4. Socket.IO 类型生成

### 4.1 后端集中 schema

新建 `server/src/blade_agent/server/socket_schemas/__init__.py`，按事件方向分组。

**重要原则**：事件清单必须 **覆盖现有所有真实使用的事件**（含 SocketBridge 转发的 turn/task/artifact/bg），否则 TypedSocket 收紧后会让现有 `socket.ts` 编译失败。本期 D-05 的"先覆盖核心"指的是**给哪些事件写精确 Pydantic schema**，而非"事件表只列核心"。未精确建模的事件必须出现在事件表中，payload 标 `None`（生成器输出 `unknown`）。

各事件 payload 字段以 `socketio_handlers.py` / `bridge.py` 中真实读取/发送的字段为准（具体 Pydantic 定义留给实现阶段）。事件路由表（生成器输入）：

```python
# ── client → server（前端 emit）──────────────────────────────
CLIENT_TO_SERVER: dict[str, type[BaseModel] | None] = {
    # 核心（精确 schema）
    "chat:send": ChatSend,            # 字段：session_id, message, mode("planning"|"executing"),
                                       #       askuser_answer?, model?, whatif?, replay_decision?,
                                       #       runtime_env? —— 见 socketio_handlers.py:532
    "chat:stop": ChatStop,             # session_id
    "chat:compact": ChatCompact,       # session_id (ACK)
    "session:subscribe": SessionSubscribe,
    "session:unsubscribe": SessionUnsubscribe,
    # 占位（未精确化，payload=unknown）
    "asr:start": None,
    "asr:audio": None,                 # 含 ArrayBuffer / bytes，非 JSON。详见 §4.5
    "asr:stop": None,
    "vibe:logs:start": None,
    "vibe:logs:stop": None,
    "gis.event.analysis.request": None,  # 有 ACK
}

# ── server → client（前端 on）────────────────────────────────
SERVER_TO_CLIENT: dict[str, type[BaseModel] | None] = {
    # 核心（精确 schema）
    "chat:end": ChatEnd,
    "session:updated": SessionUpdated,
    "workspace:files_changed": WorkspaceFilesChanged,
    "system:error": SystemError,
    "system:notification": SystemNotification,
    # 流式投影（前端关键路径，bridge.py 转发）—— 复用现有 Python TurnProjection/PatchEnvelope
    "turn:start": TurnProjectionPayload,
    "turn:patch": PatchEnvelopePayload,
    "turn:end": TurnProjectionPayload,
    # 任务/产物/后台（payload=unknown 占位，本期不精确化）
    "task:updated": None,
    "task:synced": None,
    "artifact:created": None,
    "artifact:updated": None,
    "bg:started": None,
    "bg:tasks_completed": None,
    "skills:changed": None,
    "session:rewind": None,
    # ASR / Vibe / replay（占位）
    "asr:partial": None,
    "asr:final": None,
    "asr:closed": None,
    "asr:error": None,
    "vibe:logs:end": None,
    "replay:input_mismatch": None,
}

# ── 带 ACK 的 client→server 事件 ────────────────────────────
ACK_EVENTS: dict[str, type[BaseModel] | None] = {
    "chat:compact": ChatCompactAck,    # 返回 {status, ...}
    "gis.event.analysis.request": None,  # 返回 dict，本期 unknown
}
```

`socketio_handlers.py` 在每个核心 handler 顶部用对应 schema `model_validate()` 校验入参，校验失败时 **`emit('system:error', {code, message})` 而非 raise**，保持向后兼容。占位事件保持现有 dict 处理逻辑不变。

### 4.2 生成器

新建 `server/src/blade_agent/server/scripts/gen_socket_types.py`：

```python
"""生成 TypeScript Socket.IO 事件类型表。"""
import json, sys
from blade_agent.server.socket_schemas import CLIENT_TO_SERVER, SERVER_TO_CLIENT

def _ts_for(model):
    if model is None:
        return "unknown"
    schema = model.model_json_schema()
    # 调用 json-schema-to-typescript 的 Python 端等价：
    # 这里采取最简策略：把 schema 内嵌为 JSON 注释，前端再用 ts 包消化
    # 实际实现见 §4.3
    ...

def main():
    # 输出形如：
    # export interface ClientToServerEvents { 'chat:send': (p: {...}) => void; ... }
    # export interface ServerToClientEvents { ... }
    ...
```

### 4.3 实现策略

避免在 Python 端手写 JSON Schema → TS 转换器（容易出 bug），分两步：

1. Python 生成器只输出**中间 JSON 清单**：`{ client_to_server: { 'chat:send': <pydantic json schema> }, server_to_client: {...} }`，写到 `.socket-events-schema.json`。
2. Node 端 `scripts/gen-types.mjs` 用 `json-schema-to-typescript`（已有成熟生态）把每个 schema 编译成 TS interface，再拼装成最终的 `socket-events.ts`：

```ts
export interface ClientToServerEvents {
  'chat:send': (payload: ChatSendPayload) => void
  'chat:stop': (payload: ChatStopPayload) => void
  // ACK 事件：第二参数是回调
  'chat:compact': (payload: ChatCompactPayload, ack: (resp: ChatCompactAck) => void) => void
  'gis.event.analysis.request': (payload: unknown, ack: (resp: unknown) => void) => void
  // 占位
  'asr:start': (payload: unknown) => void
  'asr:audio': (payload: ArrayBuffer | Uint8Array) => void  // binary，见 §4.5
  'asr:stop': (payload: unknown) => void
  // ...其他占位事件，签名同上
}

export interface ServerToClientEvents {
  'chat:end': (payload: ChatEndPayload) => void
  'turn:start': (payload: TurnProjectionPayload) => void
  'turn:patch': (payload: PatchEnvelopePayload) => void
  'turn:end': (payload: TurnProjectionPayload) => void
  'task:updated': (payload: unknown) => void
  // ...全部 server→client 事件均出现，未精确化的 payload=unknown
}

export interface ChatSendPayload {
  session_id: string
  message: unknown  // MessageContent，对应后端结构
  mode: 'planning' | 'executing'
  askuser_answer?: string
  model?: string
  whatif?: boolean
  replay_decision?: unknown
  runtime_env?: unknown
}
// ...其余 payload 接口
```

### 4.5 ASR 二进制通道

`asr:audio` 真实 payload 包含 PCM ArrayBuffer / Uint8Array（音频字节流），不是 JSON 结构，Pydantic 无法描述。处理方式：

- 生成器对 `asr:audio` **不生成**类型，事件表中由 `socket-events.ts` **手写**签名为 `(payload: ArrayBuffer | Uint8Array) => void`。
- 后端 handler 保持现状（直接接收 bytes），不走 schema 校验路径。
- 在 `client/types/socket-events.ts` 头部留一个 `// MANUAL OVERRIDES` 区块，生成器执行时**保留**该区块不覆盖（通过特殊注释边界识别）。

### 4.6 TypedSocket 包装

`src/client/socket.ts`：

```ts
import { io, type Socket } from 'socket.io-client'
import type { ClientToServerEvents, ServerToClientEvents } from './types/socket-events'

export type TypedSocket = Socket<ServerToClientEvents, ClientToServerEvents>

export function createSocket(opts: {
  baseUrl: string
  token?: string
  path?: string
}): TypedSocket {
  return io(opts.baseUrl, {
    path: opts.path ?? '/socket.io',
    withCredentials: true,
    auth: opts.token ? { token: opts.token } : undefined,
    autoConnect: false,
  })
}
```

`socket.io-client` 原生支持 `Socket<L, E>` 双向事件类型参数，emit/on 的 payload 自动推断 —— 零自写运行时代码。

## 5. BladeClient 与认证

### 5.1 Class 设计

```ts
// src/client/blade-client.ts
export interface BladeClientOptions {
  baseUrl: string
  token?: string
  fetchImpl?: typeof fetch  // 便于 Node 端注入
}

export class BladeClient {
  readonly sessions: SessionsResource
  readonly skills: SkillsResource
  readonly memories: MemoriesResource
  readonly models: ModelsResource
  readonly apiKeys: ApiKeysResource
  // ... 其他 resource

  private _socket: TypedSocket | null = null

  constructor(public readonly options: BladeClientOptions) {
    this.sessions = new SessionsResource(this)
    // ...
  }

  /** 懒初始化共享 socket 实例 */
  socket(): TypedSocket {
    if (!this._socket) {
      this._socket = createSocket({
        baseUrl: this.options.baseUrl,
        token: this.options.token,
      })
    }
    return this._socket
  }

  // ── 基础请求层（覆盖现有所有调用形态）──
  async json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetch(method, path, {
      body: body !== undefined ? JSON.stringify(body) : undefined,
      headers: { 'content-type': 'application/json' },
    })
    return res.json() as Promise<T>
  }

  async text(method: string, path: string): Promise<string> {
    const res = await this.fetch(method, path)
    return res.text()
  }

  async blob(method: string, path: string): Promise<Blob> {
    const res = await this.fetch(method, path)
    return res.blob()
  }

  async formData(method: string, path: string, form: FormData): Promise<Response> {
    return this.fetch(method, path, { body: form })  // 不设 content-type，浏览器自动加 boundary
  }

  async fetch(
    method: string,
    path: string,
    init?: { body?: BodyInit; headers?: Record<string, string>; credentials?: RequestCredentials }
  ): Promise<Response> {
    const headers: Record<string, string> = { ...(init?.headers ?? {}) }
    if (this.options.token) {
      headers['authorization'] = `Bearer ${this.options.token}`
    }
    const res = await (this.options.fetchImpl ?? fetch)(
      `${this.options.baseUrl}${path}`,
      {
        method,
        headers,
        body: init?.body,
        credentials: init?.credentials ?? 'include',  // D-07：默认带 cookie，可显式 omit
      }
    )
    if (!res.ok) throw new BladeApiError(res)
    return res
  }

  /** 构造带认证的 URL（用于 <a href> / <img src> / SSE 等无法走 fetch 的场景） */
  buildAuthedUrl(path: string): string {
    if (this.options.token) {
      const u = new URL(this.options.baseUrl + path)
      u.searchParams.set('access_token', this.options.token)
      return u.toString()
    }
    return this.options.baseUrl + path
  }
}
```

### 5.3 完整 resource 迁移矩阵

| 现有模块 (`core/src/api/*`) | 新位置 | 备注 |
|---|---|---|
| `client.ts` | `client/blade-client.ts` + `client/rest.ts` | 拆为构造层 + 基础请求层 |
| `auth.ts` / `auth-resolve.ts` | `client/auth.ts` | 移除对 `useAuthStore` 的直接读取，改由 `BladeClientOptions.token` 注入 |
| `sessions.ts` | `client/resources/sessions.ts` | 含 FormData 上传、blob 下载 |
| `skills.ts` / `partner-skill.ts` | `client/resources/skills.ts` | 合并 |
| `memories.ts` | `client/resources/memories.ts` | |
| `models.ts` | `client/resources/models.ts` | |
| `api-keys.ts` | `client/resources/api-keys.ts` | |
| `scenarios.ts` | `client/resources/scenarios.ts` | |
| `software-factory.ts` | `client/resources/software-factory.ts` | |
| `solutions.ts` | `client/resources/solutions.ts` | |
| `vibe-coding.ts` | `client/resources/vibe-coding.ts` | 含 multipart |
| `licenses.ts` | `client/resources/licenses.ts` | |
| `gis-api.ts` | `client/resources/gis.ts` | |
| `registry.ts` | `client/resources/registry.ts` | |
| `user-preferences.ts` | `client/resources/user-preferences.ts` | |
| `socket.ts` | 拆分：协议层 → `client/socket.ts`；事件订阅与 store 联动 → `react/sockets/event-bridge.ts` | 见 §6.4 |

### 5.2 认证 fallback 验证（对照 D-07）

| 构造 | REST `Authorization` 头 | REST `credentials` | Socket `auth` |
|---|---|---|---|
| `new BladeClient({ baseUrl })` | 不发送 | `include` | 不设置 |
| `new BladeClient({ baseUrl, token: 'sk-xxx' })` | `Bearer sk-xxx` | `include` | `{ token: 'sk-xxx' }` |

后端 `extract_socket_token` / `api_key_middleware` 现有逻辑保持不变，由后端决定优先级，SDK 不二选一。

## 6. React 子包

### 6.1 同步 bootstrap（关键决策修订）

**问题背景**：apps/web 现状是渲染前就调 `setBaseUrl()` / `initSocket()` / `attachHostBridgeListener()`，首屏 `hydrateFromCookie()` 也在挂载前异步发起。如果把 client 注入延迟到 Provider 的 `useEffect`，会出现 store action 在 attach 前调用 → 请求打到空 baseUrl 或空 socket。

**修订方案**：采用 **bootstrap 函数 + Provider 双层**模式：

```ts
// src/react/bootstrap.ts —— 由 apps/web main.tsx 在 createRoot.render() 之前同步调用
import { BladeClient, type BladeClientOptions } from '../client'
import { attachClientToStores } from './stores'

let bootstrappedClient: BladeClient | null = null

export function bootstrapBladeClient(options: BladeClientOptions): BladeClient {
  const client = new BladeClient(options)
  attachClientToStores(client)  // 同步注入到所有 Zustand stores
  bootstrappedClient = client
  return client
}

export function getBootstrappedClient(): BladeClient {
  if (!bootstrappedClient) {
    throw new Error('bootstrapBladeClient() must be called before any SDK usage')
  }
  return bootstrappedClient
}
```

```tsx
// src/react/provider.tsx —— Provider 只承载 context，不做初始化
export function BladeClientProvider({ client, children }: { client?: BladeClient; children: React.ReactNode }) {
  const instance = client ?? getBootstrappedClient()
  return <BladeContext.Provider value={instance}>{children}</BladeContext.Provider>
}

export function useBladeClient(): BladeClient {
  return useContext(BladeContext) ?? getBootstrappedClient()
}
```

apps/web 改写后 `main.tsx`：

```tsx
import { bootstrapBladeClient, BladeClientProvider } from '@blade-hq/agent-kit/react'

const client = bootstrapBladeClient({ baseUrl: resolveBackendUrl(...) })
// 此后任何 store/hook 调用都安全
createRoot(el).render(
  <BladeClientProvider client={client}><App /></BladeClientProvider>
)
```

### 6.2 Stores 与 client 的绑定

`attachClientToStores(client)` 同步遍历所有 Zustand store，将 `client` 写入 store 的 `_client` 字段（或调用 store 的 `setClient(client)` action）。store action 内通过 `get()._client` 取出实例调用 resource，不再依赖模块级全局。

绑定时序保证：
- bootstrap 同步完成 → store 一定持有 client。
- Provider mount 前 store action 被调用（罕见，但可能由 `import` 顶层副作用触发）→ `_client` 仍存在。
- 严禁 store 模块顶层执行 `apiFetch(...)` 等 IO。

### 6.3 Hooks 改写

- `core/hooks/use-chat.ts` 等迁移到 `react/hooks/`，内部直接 `useBladeClient()` 取实例并调用 resource 方法，替代当前的全局 `apiFetch` / `getSocket`。
- store 已通过 `attachClientToStores` 持有 client，hook 不再需要在每次调用前重新注入。

### 6.4 socket 事件桥接

`core/api/socket.ts` 中大量逻辑是"收到 server→client 事件 → 调 store action 更新状态"。这部分**不属于纯 client 层**，移到 `react/sockets/event-bridge.ts`：

- 在 `attachClientToStores` 内调用 `bridgeSocketEvents(client.socket(), stores)`，订阅所有需要的事件。
- 纯 `client` 子包只导出 `TypedSocket`，第三方非 React 用户自行 `.on('chat:end', ...)`。

### 6.5 全局变量退场

当前 `agent-kit/src/client.ts` 用模块级 `let baseUrl` / `let clientAuth`，新设计中：

- `BladeClient` 实例自带状态。
- bootstrap 后通过 module-private 单例 `bootstrappedClient` 持有（仅 apps/web dogfooding 场景使用，第三方在 Vue/Node 中可直接 `new BladeClient()` 跳过 bootstrap）。
- 不再有公开的 `setBaseUrl()` / `configureClient()` 全局函数。

## 7. apps/web 迁移

### 7.1 改写步骤

1. `apps/web` 替换所有 `import ... from '@bladeai/agent-core'` 和 `import ... from '@blade-hq/agent-kit/<subpath>'` 为 `from '@blade-hq/agent-kit/react'` 或 `/client`。
2. 应用入口 `apps/web/src/main.tsx` 在 `createRoot.render()` 之前同步调用 `bootstrapBladeClient({ baseUrl })`（不传 token，走 cookie，dogfooding 场景），并用 `<BladeClientProvider client={client}>` 包裹根组件。
3. 保留 side-effect import：`import '@blade-hq/agent-kit/cards/register'`、devtools-bridge 等。
4. grep 校验（用 ripgrep 精确匹配，覆盖单/双引号）：
   ```bash
   rg "from ['\"]socket\.io-client['\"]" apps/web/src
   rg "\bfetch\(" apps/web/src --type ts --type tsx | rg -v "// SDK-EXEMPT"
   ```
   业务代码零匹配；少数合理 fetch（如下载第三方 blob）用行尾 `// SDK-EXEMPT` 标注白名单。
5. 删除 `@bladeai/agent-core` 包目录，更新 `pnpm-workspace.yaml`。

### 7.2 时序保证

参见 §6.1：bootstrap 同步完成在 React tree 挂载之前，store 内 `_client` 字段一定可用。Provider 不再承担初始化职责，**严禁**把 `bootstrapBladeClient` 调用放到 `useEffect`。

## 8. CI 守护

### 8.1 类型同步校验

`.github/workflows/web.yml`（或现有 web CI）新增 step：

```yaml
- name: Provide OAuth mock config
  run: cp configs/oauth_config.mock.yaml configs/oauth_config.yaml
- name: Start backend (minimum env for OpenAPI export)
  env:
    OAUTH_CONFIG_YAML_PATH: configs/oauth_config.yaml
    WORKSPACE_PATH: ${{ runner.temp }}/blade-workspace
    BLADE_DISABLE_BACKGROUND_JOBS: "1"   # 禁用 sandbox 回收等定时任务
  run: |
    uv sync
    mkdir -p "$WORKSPACE_PATH"
    uv run uvicorn blade_agent.server.app:create_app --factory --port 8020 &
    # 轮询直到 /openapi.json 200，最多 30s
    for i in $(seq 1 30); do
      curl -fsS http://localhost:8020/openapi.json -o /dev/null && break
      sleep 1
    done
- name: Regenerate types
  working-directory: web
  run: pnpm -F @blade-hq/agent-kit gen:types
- name: Verify no drift
  run: git diff --exit-code web/packages/agent-kit/src/client/types/
```

**前置工作**：本期需新增 `configs/oauth_config.mock.yaml`（committed），含最小可启动的 mock provider 配置；该文件**不**被 `.gitignore` 排除。同时核查 `create_app()` 中其他 eager 加载点（DB / 后台 worker）是否需要 mock 或环境变量开关。

若后端 schema 变了但前端类型未重生成，diff 非空 → CI 失败。

### 8.2 现有检查保持

- `pnpm -F @blade-hq/agent-kit typecheck`
- `pnpm -F @blade-hq/agent-kit test`
- `pnpm -F @agent/web typecheck` / `build`

## 9. 测试策略

### 9.1 单元测试

- `client.test.ts`：BladeClient 构造（带/不带 token）→ 验证 fetch 调用参数（用 `vi.spyOn(global, 'fetch')`）。
- `socket.test.ts`：createSocket 行为，TypedSocket 类型断言（用 `expectTypeOf`）。
- `auth.test.ts`：headers / socket auth 构造逻辑。

### 9.2 类型测试

新增 `tests/types.test-d.ts`（vitest 的 `*.test-d.ts` 支持类型断言）：

```ts
import { expectTypeOf } from 'vitest'
import type { ClientToServerEvents } from '../src/client/types/socket-events'

expectTypeOf<Parameters<ClientToServerEvents['chat:send']>[0]>().toMatchTypeOf<{
  session_id: string
  text: string
}>()
```

### 9.3 集成测试

不在本次范围。手动验证 apps/web 跑通主流程（聊天 / 会话 / 技能 / API Keys）由 §10 端到端覆盖。

## 10. 端到端验证清单

- [ ] `pnpm -F @blade-hq/agent-kit gen:types` 后产物可 commit
- [ ] `pnpm -F @blade-hq/agent-kit typecheck` 通过
- [ ] `pnpm -F @blade-hq/agent-kit test` 通过
- [ ] `pnpm -F @agent/web build` 通过
- [ ] `grep -rE "from 'socket\.io-client'" apps/web/src` 返回空（业务代码）
- [ ] apps/web 启动后：新建会话 → 发送消息 → 流式响应 → 结束 工作正常
- [ ] apps/web 计划模式 / 技能浏览 / API Keys 管理工作正常
- [ ] 手工构造第三方测试：在 Node REPL 用 `new BladeClient({ baseUrl, token })` 调用 `client.sessions.list()` 成功

## 11. 风险与决策

| 风险 | 缓解 |
|---|---|
| Socket.IO schema 收紧后旧前端绕过校验路径会断 | 后端 handler 在 schema 校验失败时 `emit('system:error')` 而非 raise，保持向后兼容 |
| openapi-typescript 生成的类型太冗长，IDE 卡 | 在 `types/index.ts` 手写业务别名，apps/web 只引用别名 |
| 全局变量退场可能漏改 | grep `configureClient\|setBaseUrl\|apiFetch` 全量列出后逐一改造 |
| React store 与 client 实例绑定时序复杂 | 用 Provider 内 `useEffect` 触发 `attachClient`，store 在 attach 前的 action 入队等待 |
| 类型生成依赖后端启动，本地开发不便 | 提供 `.openapi-snapshot.json` 兜底（committed），无后端也能生成 |

## 12. 安全考虑

- Bearer Token 来自用户输入，SDK 不持久化，构造时直接写入 instance 私有字段。
- `credentials: 'include'` 仅向同源或显式 CORS 允许的后端发送 cookie，不影响第三方场景。
- 生成的类型文件包含后端 schema 信息，若敏感字段不希望暴露给第三方，需在 Pydantic 模型中用 `Field(exclude=True)` 控制。
