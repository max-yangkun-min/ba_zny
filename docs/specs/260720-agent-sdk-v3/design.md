# 技术设计：Agent SDK v3（极小公共面 + 全框架 UI + 单 PR 多 commit 落地）

## 与 PR #1293 的关系

PR #1293（agent-client / agent-react 拆包）方向正确但体量过大：一个 PR 同时做了拆包、状态机重写、弹窗授权、页面协作改名、apps/web 全量迁移、文档三轮 review。本方案继承其正确结论，放弃其落地方式：

**继承**：AgentSession 会话状态机（状态归属实例、废除全局 store）、REST 瘦身、「SDK 每个 export 必须出现在第三方文档里」的判据、弹窗授权登录（main 上 #1327 已合入后端部分）。#1293 的 `client.api` 通用逃生舱不再保留——长尾接口直接看 Swagger 用原生 fetch，SDK 不掺和（见下）。

**新增**：纯静态 HTML 支持（IIFE 产物 + `<blade-chat>` Web Component），这是 #1293 没有覆盖的目标。

**放弃**：Vue 单独出 composable 参考实现（Web Component 直接覆盖 Vue 场景，成本更低）。

## 现状规模（统计口径）

以下数字均可由脚本复核，作为迁移规模判断依据：

- client 端 `src/client/resources/` 16 个 resource 模块；react 端 `src/react/api/` 21 个 API 模块。
- `src/react/stores/` 13 个 `*-store.ts` 模块级全局 store（`bootstrap.ts` 装配 13 个；`index.ts`、`client-aware.ts` 非 store）。
- `react/index.ts` 128 条 export；package.json 公开 11 个 subpath（`/chat`、`/plan`、`/session`、`/workspace`、`/connection`、`/api/*`、`/cards/*`、`/devtools/*` 等）。
- apps/web 约 **194 个源码文件**直接引用 `@blade-hq/agent-kit`，且大量使用上述 subpath——这是迁移风险的真实量纲，远比入口 export 行数重要。

## 架构概览

```mermaid
graph TD
    core["@blade-hq/agent-client<br/>框架无关核心（仅依赖 socket.io-client）<br/>BladeClient / AgentSession"]
    react["@blade-hq/agent-react<br/>Provider + hooks + ChatView<br/>构建产物之一：blade-agent.js（IIFE，含 &lt;blade-chat&gt;）"]
    core --> react
    apps["apps/web（第一方产品）"] --> react
    html["纯 HTML / Vue / 任意页面"] -->|script 标签| react
    vue["有专业前端的 Vue 团队"] --> core
```

**两个发布包 + 一个静态产物**（采纳评审意见，不为 embed 单独立包，减少版本联动与发布治理成本）：

| 交付物 | 定位 | 依赖 | 使用者 |
| --- | --- | --- | --- |
| `agent-client`（npm 包） | 连接、登录、会话状态机 | socket.io-client | 自建 UI 的团队、agent-react |
| `agent-react`（npm 包） | React 绑定 + ChatView UI | agent-client, React 18/19 | React 接入方、apps/web |
| `blade-agent.js`（agent-react 的 IIFE 构建产物） | `<blade-chat>` Web Component + 全局 `BladeAgent` 对象 | 构建期内联全部依赖 | 纯 HTML、Vue、低代码页面，由后端托管 |

关键取舍：**UI 只维护一份（React 实现）**，IIFE 产物内嵌 React 运行时把 ChatView 包成 `<blade-chat>`。用体积换维护成本——为 HTML/Vue 重写一套 UI 是不可接受的长期成本。体积不做拍脑袋估算：spike 阶段产出实测 raw/gzip 数字并写入本文档（见「实施前置 spike」），离线内网场景对体积不敏感是接受该方案的前提而非借口。

## 公共 API 面（完整清单，即第三方文档目录）

公共面的精确契约以按包提交的 API report（API Extractor 生成，含完整声明签名）为准；下面是其语义清单。

### agent-client

```ts
const client = new BladeClient({ baseUrl, token? })

// 授权（复用 #1327 已合入的 /api/auth/sdk/* 后端）
await client.auth.login()          // 弹窗授权，PAT 自动回传热挂载
client.auth.state                  // "anonymous" | "authenticated"

// 会话
await client.sessions.create(opts?)          // → AgentSession
await client.sessions.connect(sessionId)     // → AgentSession
await client.sessions.list(params?)

// AgentSession（协议复杂度全部封在内部）
chat.getState()        // 不可变快照：messages / isStreaming / status / mode / connection
chat.subscribe(fn)     // useSyncExternalStore / Vue shallowRef 直接可接
await chat.send(text, opts?)
chat.stop()
chat.on(event, fn)     // 语义事件：toolCall / turnEnd / error …
chat.onCommand(action, fn)   // 智能体 → 页面（缓冲补投，注册晚不漏）
chat.attach(label, data)     // 页面 → 输入框附件
chat.dispose()

// Headless（既有跨端约定）
await client.headless.run(prompt, schema?)

// 长尾接口：SDK 不封装，暴露 token 供自行调用
client.token               // 登录后可读的 PAT
```

现有 client 端 16 个 resource 中，仅 `sessions`、`auth`、`headless` 进入类型化公共面；其余（skills、memories、models、gis、scenarios、env-buckets…）SDK 一律不封装——后端 Swagger 页面（`/docs`）是这些接口的唯一文档和入口，接入方用原生 `fetch` 自行调用：

```ts
fetch(`${baseUrl}/api/memories/search?q=xxx`, {
  headers: { Authorization: `Bearer ${client.token}` },
})
```

不做通用 `client.api.*` 包装的理由：它唯一的增值是自动带 token，代价是要补齐 PATCH/query/FormData/AbortSignal 等完整 HTTP 语义（否则不够用），且 SDK 隐式携带凭据存在误把 PAT 发往第三方域的风险；显式暴露 `client.token` 让责任边界回到标准 fetch，两个问题都不存在。（CLAUDE.md「前端禁止裸 fetch」约束的是第一方 apps/web 的 token/cookie 用户不一致问题，第三方接入方只有 token 无 cookie，不适用。）文档示例明确 token 只应发往 `baseUrl` 同源接口。

### agent-react

```tsx
<BladeProvider client={client}>       // 只管 client 级共享，不含全局 store
  <ChatView sessionId? createOptions? commands? classNames? />
</BladeProvider>

useAgentSession(sessionId?)   // → { state, session }，内部 useSyncExternalStore
useBladeClient()
```

不传 `sessionId` 自动建会话（语义见「关键设计决策 2」）；未登录时 ChatView 内部渲染登录引导（调 `client.auth.login()`）。

### blade-agent.js（IIFE 产物）

```html
<script src="https://blade.example.com/sdk/blade-agent.js"></script>
<blade-chat base-url="https://blade.example.com"></blade-chat>

<script>
  // 页面协作与高级用法走全局对象
  const chat = await BladeAgent.getChat(document.querySelector("blade-chat"))
  chat.onCommand("map.highlight", (data) => map.highlight(data))
</script>
```

- IIFE 单文件（JS 内联 CSS，Shadow DOM 隔离样式），构建产物放入 server 静态目录由后端托管：文件名带内容 hash + 强缓存，同时提供稳定别名路径 `/sdk/blade-agent.js`（短缓存）；URL 推导兼容反向代理子路径（从 `<script>` 自身 src 推导资源基址，不硬编码绝对路径）。满足离线断网约束（禁外部 CDN）。
- `BladeAgent` 全局对象同时导出 `BladeClient` 全量能力——纯 HTML 用户也能不用组件、只用状态机自绘 UI。
- Vue 用户两条路：简单场景直接 `<blade-chat>`（Vue 对 Web Component 原生友好）；专业团队用 `agent-client` + `shallowRef` 自建（文档给 30 行示例，不出包）。

## 关键设计决策

### 1. AgentSession：状态归属实例

沿用 #1293 已验证的设计：Socket.IO 事件流与 REST 历史在会话实例内合流为同一 reducer，`getState()` 返回不可变快照。彻底废除 `bootstrapBladeClient` + 13 个模块级全局 store。流式/历史双通道等价性用契约测试锁死（CLAUDE.md 既有约定）。#1293 中的 61 个单元用例（reducer、双通道等价、指令缓冲补投、多实例隔离、socket 替换重绑）可直接移植——这是该 PR 最有复用价值的资产。

**生命周期语义**（实现前在本节补齐状态转换表，验收测试逐条对应）：

- 所有权：一个 `BladeClient` 持有一条 Socket.IO 连接，多个 AgentSession 复用该连接、按 sessionId 订阅隔离。
- 同一 sessionId 重复 `connect()` 返回同一实例（引用计数），`dispose()` 减引用、归零时退订并释放；`dispose()` 后实例不再触发任何回调。
- 历史加载与实时事件并发到达：以事件序号/turn id 为去重键合流，加载期间到达的流式事件缓冲后按序应用。
- `token` / `baseUrl` 热更新：由 client 统一处理重连与重订阅（#1293 修复的 `setBaseUrl` 重绑 bug 与 `asr:audio` 类型问题在此语义下自然消解，保留其回归测试）。
- `status` / `mode` / `connection` 的枚举值在 API report 中固定。

### 2. 自动建会话语义

产品已进入 Solution 架构（SessionTemplate 已废弃）。`ChatView` / `sessions.create()` 不传配置时，默认创建后端「默认对话」形态的会话（不依赖任何 SessionTemplate 新条目）；需要特定 Solution 时通过 `createOptions` 显式传入。优先级：`sessionId`（连接既有会话）> `createOptions`（按配置新建）> 默认新建。组件重复挂载不重复建会话：自动创建的 sessionId 由调用方通过受控 prop 或 `onSessionCreated` 回调持有，ChatView 卸载重挂时复用。

### 3. ChatView：收敛而非照搬（实施前置 spike）

现有 ChatView 与 SDK 目标形态差距大：直接依赖 `useChat` 与模块级 store、`sessionId` 必填、props 携带大量第一方需求（附件、分享、技能同步、规划模式、滚动定位、renderers/components 注入）。「同一份 UI」**不是**指 apps/web 与第三方共用现在这个 ChatView，而是：

- **共享层**：会话状态机（agent-client）+ 基础消息渲染组件（Markdown、代码高亮、工具卡片、附件展示）+ 输入框。这些进 SDK。
- **第一方层**：分享、技能同步、规划模式、活动日志、模型选择等，通过 SDK ChatView 的有限扩展点（slot/renderers）在 apps/web 内实现，不进公共面。
- 公共 props 清单与扩展点边界在实施前列入 tasks.md 评审，不留到实现中临场裁决。

**Spike 实测结论（已完成，方案可行）**：SDK 版 ChatView 按共享层收敛后不含 Portal/弹层（复制按钮、折叠均为内联交互），Shadow DOM 内渲染无障碍；样式以 `.blade-chat-*` 前缀普通 CSS 内联注入（无 Tailwind 的宿主也开箱可用），CSS 变量支持整体换肤与暗色；多实例挂载/卸载/重挂载与 Vue v-if 场景经 Playwright 验证无泄漏无报错。**IIFE 产物实测 1011KB raw / 303KB gzip**（大头是 streamdown 及其语法高亮，React 运行时占比不足 15%）——离线内网场景可接受；若未来对公网体积敏感，可再出一个不含 Markdown 渲染的轻量变体。

### 4. REST 瘦身：删除而非搬家

react 端 21 个 `api/*` 模块与第一方业务件（cards、devtools、studio schemas、scheduled-tasks、prod-solution 等）迁入 `apps/web/src/agent/`，从 SDK 消失。SDK 内不保留任何「第一方专用但暂放这里」的目录——判据唯一：**export 出现在第三方文档里，否则不属于 SDK**。

实施前产出**迁移清单**（tasks.md 的一部分）：agent-kit 的 11 个 subpath、13 个 store、21 个 API 模块、各组件目录逐项标注目标归属（进 SDK / 迁 apps/web / 删除）与消费文件数，作为 commit 4 的评审依据。

### 5. 跨域嵌入全链路

脚本能加载 ≠ 链路能通。不同源页面接入涉及：

- REST 与 Socket.IO：**实施时核实的现实**——main 上 CORS（`allow_origins=["*"]`）与 Socket.IO（`cors_allowed_origins="*"`）已全开，不存在需要对齐的白名单；跨域安全边界由鉴权（bearer token）而非 origin 承担，SDK 授权弹窗的 PAT 投递已按 opener origin 定向。因此本项无需后端改动。
- 部署：反向代理子路径下脚本与资源 URL 的推导规则（见 IIFE 产物一节）。

验收：Playwright 起两个不同 origin 的服务，跑通授权弹窗 → PAT 投递 → 建会话 → Socket 订阅 → 发送全链路。**e2e 采用协议级 mock server**（Node 实现 `/api/version`、会话 REST、Socket.IO 流式事件、授权弹窗的最小契约，见 `web/e2e-sdk/`）：CI 无法起真实 LLM，真实后端链路由 Factory V3 人工回归覆盖（PR 合并 gate）。

### 6. 版本握手：破坏性升级的防呆边界

agent-kit 有仓库外使用者，本次是**一次性破坏性升级**：不做兼容导出，用双向版本校验把「新旧组合失配」从静默异常变成明确指引。版本分界：Server `1.1.1` 起为新协议（含版本 API 与新 SDK 后端能力），旧 agent-kit 停留在 `1.1.0`，新 SDK 从 `2.0.0` 起版本号。

**Server 版本 API**：`GET /api/version`（无需鉴权）返回 `{ version: "1.1.1", min_sdk: "2.0.0" }`。`min_sdk` 字段为未来预留：再出现协议不兼容时，Server 只需抬高 `min_sdk`，SDK 侧无需改判断逻辑——这是「避免下一次破坏性升级再痛一遍」的关键。

**Client → Server 校验**：新 SDK 在首次连接前请求版本 API——404/不可达（旧 Server）或正式版版本号 < `1.1.1` 时，拒绝继续连接并抛出 `VersionMismatchError`，文案建议「此 Server 请使用 @blade-hq/agent-kit 1.1.0 接入」；自身版本低于 `min_sdk` 时提示升级 SDK。预发布/开发版（如 `1.1.1-dev.x`、本地无 tag 构建）不拦截，避免卡住开发环境。结果缓存于 client 实例，不逐请求重复探测。

**Server → Client 校验（只放 Socket.IO 握手，REST 不校验）**：新 SDK 在 Socket.IO 握手 auth 中声明自身名称与版本（`sdk` / `sdk_version`）。Server 只在**握手**校验：声明为旧 agent-kit、或版本过低的，以带原因的连接拒绝返回结构化错误 `{ code: "sdk_version_mismatch", server_version, hint }`。

**REST 接口一律不校验版本**：长尾接口设计上就让第三方用原生 `fetch` + `client.token` 直接调（不带 SDK 标头），curl 与 Swagger 同理，都是合法的「未声明」请求；REST 上校验只会误伤它们或形同虚设。握手是受控通道、连它的只有聊天客户端，是唯一适合把关的地方，也已覆盖「旧客户端连新 Server」的主要风险（握手即拦，不必等协议崩）。因此不再引入 `X-Blade-SDK` 请求头，也不在 REST 中间件做校验。

**「未声明即拒绝」的时序约束**：旧 agent-kit 的唯一特征是握手不声明版本（沉默）；但本 PR 合并前 apps/web 仍在用 agent-kit、握手同样沉默，两者不可区分。因此 commit 1 的握手校验只拦**已声明**为旧包名/低版本的客户端，**未声明一律放行**。等 commit 4 apps/web 切到新 SDK、开始声明身份后，才把「未声明即拒绝」打开（届时旧包靠缺字段被拦、apps/web 靠声明达标放行）。「第一方 apps/web 走自己的装配层不受影响」这一豁免要到 commit 4 才成立。详见 [known-issues.md](known-issues.md)。

两端报错都必须包含：双方版本号、建议动作（用哪个版本 / 升级哪端）。`<blade-chat>` 与 ChatView 把 `VersionMismatchError` 渲染为界面提示而非空白。

### 7. 文档与公共面防膨胀

- 每个包提交 API Extractor 生成的 API report（完整公共声明签名，含类方法、props、事件名），CI 校验构建产物与 report 一致——比 `d.ts` 顶层 export diff 更细，能拦截「新增一个实例方法但没写文档」。
- 机器可读 manifest 把每个公共声明映射到 README 章节 anchor，CI 校验 anchor 存在；README 代码示例逐块过 `tsc`（沿用 #1293 经验）。
- package.json `exports` map 纳入校验，防止内部子路径意外公开。
- Swagger 页面在文档中作为长尾接口的一等引用。

## 测试策略

| 层 | 内容 |
| --- | --- |
| agent-client 单测 | 移植 #1293 的 61 用例：reducer、流式/历史等价契约、指令缓冲、多实例隔离、socket 重绑；新增生命周期用例（重复 connect、dispose 后无回调、token/baseUrl 热更新、加载期流式事件去重） |
| agent-react | ChatView 渲染冒烟 + React 18/19 matrix（CI gate） |
| blade-agent.js | Playwright：IIFE 加载、`<blade-chat>` 渲染、多实例隔离、挂载/卸载资源释放、attribute 更新、登录取消/弹窗拦截/token 过期的界面反馈、XSS 消毒用例、**跨域全链路**（见设计决策 5）；React 与 embed 共用行为契约测试集 + 最小 Vue fixture |
| 版本握手 | 新 SDK × 旧 Server（404 / <1.1.1）报 VersionMismatchError；旧 agent-kit × 新 Server 收到结构化错误；预发布版不拦截；min_sdk 抬高触发升级提示 |
| 公共面 | API report 一致性 + manifest↔README anchor + 示例过 tsc + exports map 校验 |
| 人工回归 | Factory V3 主链路（流式 + 历史两通道），PR 合并前必做 |

## 落地计划：单 PR，6 个结构化 commit

一个 PR 落地，避免多 PR 迁移期新旧 SDK 并存；commit 边界即评审边界。**每个 commit 通过全量 `pnpm typecheck` / `pnpm lint` / `pnpm test`**，不只是可构建：

0. 前置（不占 commit）：完成设计决策 3 的 spike 与设计决策 4 的迁移清单，结论回填本文档与 tasks.md 后再动工。
1. **`feat(sdk): 新增 agent-client 核心包与版本握手`** —— BladeClient / AgentSession / auth.login()（对接 #1327 后端）+ Server 版本 API（`GET /api/version`）与双向版本校验（设计决策 6），含移植与新增的单元测试。不动 agent-kit，不动 apps/web。
2. **`feat(sdk): 新增 agent-react 绑定与 ChatView`** —— Provider / hooks / 按设计决策 3 的共享层重建 ChatView，React matrix 进 CI。（注意：这是重构耦合组件，非零风险，评审重点之一。）
3. **`feat(sdk): 新增 blade-agent.js 静态产物`** —— `<blade-chat>` + IIFE 构建 + 后端静态托管路由 + CORS/Socket origin 白名单对齐 + Playwright 用例。（涉及后端改动，非零风险。）
4. **`refactor(web): apps/web 切换至新 SDK`** —— 按迁移清单执行：聊天/会话/socket 改吃 agent-react，装配层 `apps/web/src/agent/app-socket.ts` 镜像状态到第一方 store，21 个 API 模块与第一方业务件迁入 `apps/web/src/agent/`，11 个 subpath 的消费方逐一改址。约 194 个文件受影响，是体量与风险最大的 commit。
5. **`docs(sdk): SDK 文档与公共面校验`** —— 两包 README + API report + manifest 校验进 gate，public-skills 配套更新。
6. **`chore(sdk): 删除 agent-kit`** —— 一次性破坏性升级（已与维护者确认）：不做兼容导出，旧接入方按版本握手指引选择停留在 agent-kit 1.1.0 + 旧 Server，或升级新 SDK + 新 Server。

已知约束与风险：

- 本仓库 squash merge，commit 边界合并后不保留——单 PR 多 commit 的价值定位于**评审期**分段阅读与逐 commit 验证，不用于合并后追溯。
- commit 2、3 并非零风险（重构耦合组件、动后端），风险峰值在 commit 4；三处都以「全量测试逐 commit 过」+ 迁移清单为 gate。
- 若评审中体量仍不可接受，commit 1–3（新增为主）可拆出先行合并，不影响后续结构。

## 安全考虑

- 弹窗授权沿用 #1327 已合入的 origin 白名单、code 一次性、PAT postMessage 定向投递机制；跨域 CORS/Socket origin 复用同一白名单配置，SDK 侧不新增鉴权面、不新增环境变量。
- IIFE 产物由本后端托管，不引入外部 CDN；Shadow DOM 防样式互扰但不作为安全边界；智能体消息渲染统一消毒（XSS 用例进 CI）。
- 长尾接口调用由接入方显式携带 `client.token`，SDK 不隐式向任意 URL 附加凭据；文档示例明确 token 只应发往 `baseUrl` 同源接口。

## 已知取舍与遗留

- IIFE 产物内嵌 React 运行时，体积以 spike 实测为准；接受体积换 UI 单一实现。
- public-skills `references/` 与 `integration/` 双副本漂移问题不在本轮解决，沿 #1293 建议后续构建期生成。
- 「绝大多数接口用不上」的判断在迁移清单阶段用 apps/web 引用统计与已知第三方场景复核；若发现高频第三方接口，可在后续版本按需提升为类型化 API，不影响本轮结构。
