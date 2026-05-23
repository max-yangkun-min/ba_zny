# 需求文档：前端 SDK 强类型化重构

## 简介

当前 web monorepo 内的两个前端包 `@bladeai/agent-core` 和 `@blade-hq/agent-kit` 处于半成品状态：未发布到 npm，事件类型靠字符串字面量松散维护，前后端各写一份 schema，REST 和 Socket.IO 都不具备编译期类型保障。本次重构将其整合为单个 npm 包 `@blade-hq/agent-kit`，通过 subpath exports 暴露 `client`（纯网络层，Vue/Node 可用）和 `react`（组件/Hooks/Stores）两个子模块，并以后端 Pydantic / FastAPI 为单一类型来源，自动化生成 TypeScript 类型，最终让本仓库 `apps/web` 全栈 dogfooding 调用 SDK，同时为后续第三方 Bearer Token 接入预留干净表面。本次不涉及实际发布到 npm。

## 关键决策

- **D-01** 包结构：单 npm 包 `@blade-hq/agent-kit`，subpath exports `/client` 与 `/react`；旧包 `@bladeai/agent-core` 内部代码合并进新结构，旧包名废弃。
- **D-02** `client` 子模块零 React 依赖，可在 Vue 项目、Node.js 服务端使用。
- **D-03** REST 类型来源：FastAPI 已默认暴露 `/openapi.json`（仅 `docs_url` / `redoc_url` 被禁用，OpenAPI schema 本身可用），无需后端改动。CI/本地 script 用 `openapi-typescript` 直接消费 `/openapi.json` 生成 `client/types/rest.ts`。
- **D-04** Socket.IO 类型来源：后端为 Socket.IO 事件集中定义 Pydantic schema，自写 ~100 行 Python 生成器输出 `client/types/socket-events.ts`（事件名 → payload 类型映射）。
- **D-05** Socket.IO schema 本期范围：先覆盖核心高频事件（chat:send / chat:stop / chat:compact / chat:end / session:subscribe / session:unsubscribe / session:updated / workspace:files_changed / system:error / system:notification），其余事件（asr:* / vibe:logs:* / gis.event.analysis.request / replay:input_mismatch）payload 标注为 `unknown` 占位，后续迭代补全。
- **D-06** `client` 暴露 `TypedSocket` 包装层：`socket.on('chat:end', payload => ...)` 中 payload 自动推断为对应 Pydantic 模型派生的 TS 类型；`socket.emit` 同理对 client→server 事件做编译期约束。
- **D-07** 认证传递（fallback 模式）：
  - 构造时可选传 `token`：`new BladeClient({ baseUrl, token?: 'sk-blade-xxx' })`；
  - REST 请求始终带 `credentials: 'include'`（cookie 自动携带）；若构造时提供了 `token`，额外加 `Authorization: Bearer <token>`，后端按现有逻辑优先识别 Bearer；
  - Socket.IO 连接：若有 `token` 则 `auth: { token }`，否则不传 auth，由 cookie 鉴权；
  - 同一 client 实例两种凭据共存时，由后端 `extract_socket_token` / API key middleware 已实现的"优先 Bearer，fallback cookie"决定。SDK 不做额外取舍。
- **D-08** 全栈 dogfooding：`apps/web` 业务代码（Stores / Hooks / 组件）尽可能改写为从 `@blade-hq/agent-kit/react` 导入；apps/web 直接调用后端 fetch / 原始 socket.io-client 的代码应迁移至 SDK。
- **D-09** 类型生成接入 CI：生成产物纳入版本控制，CI 增加"重新生成且 diff 为空"的校验，防止后端 schema 漂移而前端类型未更新。
- **D-10** 本期不发布 npm：不引入 changesets、不配置发布 CI；但 package.json 的 `exports` / `types` / `peerDependencies` 必须按可发布标准配置，确保下一期发布零额外工作。
- **D-11** Stores 归属：现有 Zustand stores（auth / chat / session / ui / runtime / background / task 等）放入 `react` 子模块（含 React hook 绑定）。第三方非 React 用户只用 `client` 子模块，自行管理状态。

## 需求

### 需求 1 - 包结构与发布表面

**用户故事：** 作为 SDK 维护者，我希望前端 SDK 整合为单一 npm 包并按子路径暴露 client 和 react 两个入口，以便未来一次发布即可服务 Vue/Node 和 React 两类用户。

#### 验收标准

1. 当开发者执行 `pnpm -F @blade-hq/agent-kit build` 时，构建产物应同时包含 `dist/client/index.{js,d.ts}` 和 `dist/react/index.{js,d.ts}` 两个入口。
2. 当下游项目 `import { BladeClient } from '@blade-hq/agent-kit/client'` 时，TypeScript 应只解析 client 子模块的类型，不应拉入任何 React 类型依赖。
3. 当下游项目 `import { ChatView } from '@blade-hq/agent-kit/react'` 时，应能正确解析到组件，且 React 列为 peerDependency。
4. 原有 `@bladeai/agent-core` 包应被删除或重定向，monorepo 内不再保留两个并行包名。

### 需求 2 - REST 类型自动生成

**用户故事：** 作为前端开发者，我希望调用 REST API 时拥有编译期类型提示，且类型来源是后端 Pydantic 模型而非手写。

#### 验收标准

1. 当后端启动时，`/openapi.json` 应可访问并返回完整 OpenAPI schema（无需修改后端，仅利用已有行为）。
2. 当执行 `pnpm -F @blade-hq/agent-kit gen:types` 时，应基于当前运行的后端（或预存的 openapi.json 快照）生成 `packages/agent-kit/src/client/types/rest.ts`。
3. 当 client 子模块调用如 `client.sessions.list()` 时，返回值类型应自动来自生成的 Schema。
4. 当后端 Pydantic 模型变更后未重新生成类型，CI 应失败（参见需求 5）。

### 需求 3 - Socket.IO 强类型化

**用户故事：** 作为前端开发者，我希望使用 Socket.IO 客户端时事件名、emit payload、on 回调 payload 全部有编译期约束，输错事件名或 payload 字段会立即报错。

#### 验收标准

1. 当开发者写 `socket.emit('chat:send', { ... })` 时，TypeScript 应根据 D-04 生成的事件表强制 payload 字段，缺失字段应报错。
2. 当开发者写 `socket.on('chat:end', (payload) => ...)` 时，payload 应被推断为对应 Pydantic schema 派生类型，无需手动类型断言。
3. 当事件名拼写错误（如 `chat:ned`）时，TypeScript 应在编译期报错。
4. 当事件属于 D-05 占位列表时，payload 类型应为 `unknown`，并在 SDK README/JSDoc 中标注"未类型化、待后续覆盖"。
5. 当后端新增/修改核心事件 schema 后未重新生成类型，CI 应失败。

### 需求 4 - 双模式认证

**用户故事：** 作为 SDK 用户，根据我是首方应用还是第三方应用，希望分别用 cookie 自动会话和 Bearer Token 接入。

#### 验收标准

1. 当构造 `new BladeClient({ baseUrl })`（不传 token）时，所有 REST 请求应带 `credentials: 'include'`，Socket.IO 连接应不传 auth payload，由浏览器 cookie 鉴权。
2. 当构造 `new BladeClient({ baseUrl, token: 'sk-blade-xxx' })` 时，REST 请求仍带 `credentials: 'include'`，但额外添加 `Authorization: Bearer sk-blade-xxx`；Socket.IO 连接传 `auth: { token: 'sk-blade-xxx' }`。
3. 当同时存在 token 和 cookie 时，由后端现有"优先 Bearer，fallback cookie"逻辑裁决，SDK 不主动二选一。
4. Bearer Token 应只能通过构造函数注入，不能在每次方法调用时传入。

### 需求 5 - 类型生成 CI 守护

**用户故事：** 作为 SDK 维护者，我希望任何后端 schema 改动若未同步生成前端类型，CI 立即失败，避免类型漂移。

#### 验收标准

1. 当 CI 运行 `pnpm -F @blade-hq/agent-kit gen:types` 后 `git diff --exit-code packages/agent-kit/src/client/types/` 不为空时，CI 应失败并提示开发者重新生成。
2. 当生成器自身报错（如 schema 不合法）时，CI 应失败。
3. 生成产物应纳入版本控制（committed），开发者本地无需启后端也能 `pnpm install` 后直接 `pnpm typecheck`。

### 需求 6 - apps/web 全栈 dogfooding

**用户故事：** 作为 blade-agent 内部开发者，我希望 apps/web 不再直接 `fetch` 后端 / 不再直接 import socket.io-client，全部通过 SDK，验证 SDK 的真实可用性。

#### 验收标准

1. 当在 `apps/web/` 下 grep `fetch(` 或 `from 'socket.io-client'` 时，业务代码应零匹配（仅允许 SDK 内部）。
2. 当 apps/web 调用任意后端 API 时，应通过 `@blade-hq/agent-kit/client` 或 `@blade-hq/agent-kit/react` 暴露的 API。
3. 当 SDK 缺失某项业务功能（例如某个尚未抽象的 REST 端点）时，应优先在 SDK 中补全而非在 apps/web 绕过。
4. 当 apps/web 完成迁移后，`pnpm -F @agent/web build` 应无类型错误。

### 需求 7 - 现有功能不回归

**用户故事：** 作为产品用户，我希望本次重构后 apps/web 的所有已有功能（聊天、会话、技能、计划、任务、ASR 等）行为不变。

#### 验收标准

1. 当用户在 apps/web 完成完整聊天流程（新建会话 → 发送消息 → 接收流式响应 → 结束）时，行为应与重构前一致。
2. 当用户使用计划模式、技能浏览、API Keys 管理等已有功能时，行为应不变。
3. 当后端 ASR / Vibe Logs / GIS 事件触发时，前端展示应不变（即便 payload 类型仍为 `unknown`）。
