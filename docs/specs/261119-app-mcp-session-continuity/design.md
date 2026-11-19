# 应用 MCP 常驻连接与双端续聊简化设计

关联 Issue：[#4645](https://github.com/blade-hq/blade-agent/issues/4645)、[#4552](https://github.com/blade-hq/blade-agent/issues/4552)

设计基线：`d2d10fd50`（`v2612.0.0-beta.97`）

## 1. 背景与设计目标

此前 PA 等后端应用与 BA 的连接采用「按会话建立 `blade-rpc://<conversationId>` + 任务停止/结束即调用 `releaseProvider` 拔线 + 工具入口强校验 `executionId` 必须预先存在于本地 `activity_runs`」的严格方案。实际开发与运行中暴露出三个核心问题：

1. **双端协作断裂（#4645）**：开发或使用过程中，某个会话卡住或停止后，直接在 BA Web 打开该会话发消息排查/续跑是高频刚需。旧方案在任务停止/完成时释放了 Provider 导致工具离线，同时应用工具层拒绝一切未在本地 Outbox 预登记的调用。
2. **局域网连公网 BA 易闪断（#4552）**：开发者在本机/局域网启动应用进程出站连接公网 BA 时，现有 `/api/app-channels/connect` 与 `/api/app-tools/connect` 空闲期客户端无应用层数据帧上行，易被外层 L7 网关在 60~75 秒空闲后以 `1006` 断开；且 `apprpc.Gateway.Call` 在尚未投递请求时遇到短暂重连（如本地热重启 1~3 秒）即立刻对非幂等工具返回 `ErrOffline`。
3. **概念负担过重**：将 BA Runner 内部循环标识 `executionId` 当作全体工具的准入门禁，导致原生提问恢复、模型恢复和 BA Web 续聊均需层层打补丁。

### 本期核心目标

1. **BA Web 与 Application 双端自由续聊**：同一会话无论从应用发送消息，还是由会话所有者直接在 BA Web 发消息、补充输入（Steer）、回答提问或停止后续跑（含零 MCP 工具调用的纯文本/提问/失败轮次），应用工具与状态回流均正常工作。
2. **保留并加固局域网出站连公网能力**：应用无需暴露公网回调地址；通过物理连接级双向心跳与确知未投递时的短重连等待窗口，消除外层代理空闲断连与热重启闪断报错。
3. **严格守住跨实例、跨 Session 与本人授权隔离**：确保「同账号线上实例 vs 本地开发实例」「同一实例内 Main / Worker / 并发 Worker / 已重置旧会话」之间工具与数据 100% 不串，并保持敏感设置写入（`SETTINGS_WRITE_TOOLS`）的本人来源证明要求。
4. **做减法而非叠状态机**：复用现有 `SessionHub.watchStatus`、Redis 目录缓存与 `actionOrigins` 证明，不新增反向入账协议或双轨兼容状态机。

---

## 2. 架构设计

```mermaid
flowchart LR
  subgraph LocalOrCloud["开发者局域网本机 / 线上应用容器"]
    App["Application (PA 等)"]
    Store[("应用本地库<br/>持久化 provider_routes (owner -> provider_id, capability)")]
    App <--> Store
  end

  subgraph PublicBA["公网 / 部署端 BA"]
    GW["Go Gateway (socketiogateway + apprpc)"]
    MCP["sessionmcp.Dispatcher<br/>按 (userId, sessionId) 校验白名单"]
    Runner["BA Runner"]
    Web["BA Web (调试 / 直接发消息续聊)"]
    Web --> GW
    GW <--> Runner
    Runner --> MCP
    MCP --> GW
  end

  App ===|"单条常驻出站物理连接 blade-rpc://pa-<instanceId><br/>20s 物理帧 ping/pong + 8s 未投递重连等待"| GW
  GW -.->|"SessionHub.watchStatus 轻量状态事件 (含零工具轮次唤醒)"| App
```

### 2.1 连接与路由层（BA `apprpc` + `socketiogateway` + SDK）

1. **物理连接级双向文本心跳（修复 #4552 空闲 `1006` 断连）**
   - 仅在两条**物理 WebSocket 入口**发送每 **20 秒**一次的轻量应用层文本心跳：
     - 共享通道 `ApplicationChannel`（`web/packages/agent-client/src/application-client.ts`）发 `{"method":"ping"}`；`ba/internal/socketiogateway/application.go` 在 `receive` 校验 `frame.User` 之前直接刷新读超时并回复 `{"method":"pong"}`，客户端收到 `pong` 直接忽略。虚拟 `ApplicationProviderSocket` 不额外挂定时器，避免被包装为 `tool/result`。
     - 直连模式 `ToolProvider`（`web/packages/agent-client/src/tool-provider.ts`，仅当未使用 `applicationTransport` 时）发 `{"jsonrpc":"2.0","method":"ping"}`；`ba/internal/apprpc/channel.go` 经现有写锁回复 `{"jsonrpc":"2.0","method":"pong"}`，客户端在请求 ID 校验前消费 `pong`。
   - 未发送应用层 `ping` 的旧客户端继续由原有 WebSocket 控制帧保活，不引入版本校验。

2. **确知未投递时的重连等待窗口（Pre-delivery Grace Window）**
   - 保留现有 Redis `:catalog` 工具目录缓存机制（`tools/list` 命中缓存直接返回，无需改动 `app_tools.go` 签名）。
   - 在 `ba/internal/apprpc/channel.go` 中严格区分**「确知未投递」**与**「投递结果未知」**：
     - `callRoute` 将 Redis `Publish` 返回 `err == nil && count == 0`（无订阅者收到请求）显式标识为未投递离线（如 `errUndelivered`），而 `Publish` 本身网络报错（`err != nil`）按投递结果未知处理。
     - 当尚未发生任何实际投递（路由键不存在，或返回 `errUndelivered`）时，即使工具未声明 `idempotentHint`，也无重复执行风险：在最多 **8 秒**窗口内（受调用 `ctx` 约束，每 250ms 轮询）等待 Provider 重连注册后正常发起首次调用。
     - 一旦请求已投递给在线订阅者（或 `Publish` 网络报错结果未知），保持原语义：仅 `idempotentHint: true` 的工具可重试，非幂等工具绝不重发。

3. **可诊断的工具错误分层（回应 #4645）**
   - `web/packages/agent-client/src/tool-provider.ts`：业务 handler 抛错时透传脱敏截断后的真实错误信息（上限 500 字符），不再一律吞成 `"Application tool execution failed"`。
   - `ba/internal/apprpc/session.go` & `channel.go`：并发槽满使用独立错误码 `-32003`（不再混用 `-32002` 冒充离线）；离线返回包含目标 `provider` 标识的清晰提示，区分「应用工具服务未连接」与「应用工具业务拒绝」。

### 2.2 Session 隔离保证（四道边界，严防串工具与串数据）

1. **跨环境 / 多实例物理隔离（本地开发 vs 线上实例不互串）**
   - PA 在 `Store` 新增 `provider_routes(owner TEXT PRIMARY KEY REFERENCES users(id), provider_id TEXT UNIQUE NOT NULL, capability TEXT NOT NULL)`，为每个 `owner` 持久化当前 PA 数据目录独有的 `pa-<uuid>` 与加密 `capability`。
   - 同一账号在线上实例与本地局域网开发实例（或多个本地 worktree）连接同一公网 BA 时，`provider_id` 与密钥完全独立，互不抢路由、互不串调；PA 重启后复用同一 `provider_id` 立即恢复已有会话路由。

2. **跨角色工具可见性与目录纯净（Main vs Worker vs 普通会话）**
   - 普通 BA 会话无对应 `mcp-sources.json` 与 `capability`，`sessionmcp.Store.Admit` 直接拒绝。
   - PA 各会话按角色配置各自的 `include_tools`（`MAIN_TOOLS` / `WORKER_TOOLS` / `ASSISTANT_TOOLS`），BA `Dispatcher` 与 PA 工具入口双重校验角色白名单。
   - 清理 `apps/personal-agent/server/tools.ts` 中绑定外层 `conversation` 的闭包引用：`subscription_save.recipientConversationId` 改为可选并在运行期默认取本次解析出的 `current.id`；`mod_list` 使用统一描述并在运行期按 `current.role` 返回对应内容；`guard`、`execute`、附件上传下载与回执键全部显式消费当次请求解析出的 `current` 会话，彻底杜绝闭包串会话。

3. **并发会话数据隔离与旧会话拒绝**
   - 每次 `tools/call` 与 `context/read` 仅凭已绑定的 `owner` 和 BA 服务端注入的不可伪造 `context.sessionId` 查询 `conversations WHERE owner=? AND ba_id=? AND archived=0`。
   - 查无记录（已重置、已归档或非本实例会话）时直接返回明确报错 `"该会话在个人助手中不存在或已重置，无法调用助手工具"`，绝不按最近活跃会话猜测。
   - `tool_receipts` 继续以 `(conversation_id, receipt_id)` 隔离幂等回执。

### 2.3 PA 启动恢复、零工具轮次感知与精确自动认领

1. **启动即注册常驻 Provider + 存量空闲 Worker 配置升级**
   - `Engine.start()` 启动时遍历本地已有 `users`，立即注册各用户的常驻 `ToolProvider` 并挂载 `SessionHub.watchStatus`（无需等待用户先打开 PA 页面触发 `prepareMain`）。
   - `Engine.dispatch()` 检查 `needsConfigurationSync` 的范围从 `('main','assistant')` 扩展为未归档的 `('main','assistant','worker')`（`ba_id IS NOT NULL`），使存量已停止/已完成的空闲 Worker 自动通过既有 `syncConfiguration` 平滑切换至 `blade-rpc://pa-<providerId>`。任务 `stopping`、`stopped` 与 `reconcile` 结束时不再释放常驻 Provider。

2. **通过既有 `SessionHub.watchStatus` 感知 BA Web 零工具轮次**
   - 对每个有 `ba_id` 的未归档会话（`main`、`assistant`、`worker`），在 `BladeRuntime` 中登记轻量的 `client.hub.watchStatus(ba_id)`（不加载历史、不推流 token），监听 Hub 级 `runStarted` / `runEnded` / `runError` 事件。
   - 当已释放 `AgentSession` 的空闲/已停止 Worker 在 BA Web 收到新消息时，即使该轮次**零 MCP 工具调用**（直接回复文本、发起原生 `AskUserQuestion`、报错或再次被停止），`runStarted` / `runEnded` 也会立即唤醒 PA 将该会话纳入 `processConversation`：连接 `AgentSession`、同步 `QuestionBridge`、从持久历史认领实际已消费的外部输入并走同一 `settleLedger` + `reconcile` 路径更新任务状态与委派回执。PA 重启时同样对活跃或状态变化的观察会话执行一次对账，确保离线期间在 BA Web 完成的轮次不漏结算。

3. **按请求精确归属与自动认领（避免同执行内补充输入串活动、保留 BA Web 答问归属）**
   - 归属解析遵循以下确定性顺序（仅在本地 Outbox 未命中时按需读取本轮持久消息记录，不作为普通工具的阻断门禁）：
     1. **本地请求精确命中**：在当前 `conversation_id` 下查找 `request_id = context.requestId`（空 `requestId` 时查同会话已认领的 `execution_id`）。命中则直接绑定；**携带不同非空 `requestId` 时，绝不挂到已有其他 `request_id` 的同 `executionId` 行上**（防止同一物理执行内 PA 请求 A 与 BA Web 补充请求 B 串活动）。
     2. **同会话原生回答或恢复边继承**：本地未命中时，检查同会话持久记录中该 `requestId` / `executionId` 是否对应 `ask_user_answer`（携带 `tool_call_id`，包括 BA Web 发出的带新 `requestId` 的回答）或 `model_recovery_from` 恢复边。若命中，保留本轮 `requestId` 并沿原问题（复用 `questions.publicationSource`）或前驱执行继承原 `activityId`、`taskGeneration` 及根来源（`command_origins`）。
     3. **外部新输入自动认领**：不属于上述恢复关系时，为该 `(conversation_id, requestId, executionId)` 自动认领创建新运行记录（Worker 若处于 `stopped`/`succeeded`/`failed` 则恢复为 `running` 并关联当前任务代次，`stopping` 期间仍拒绝新副作用）。
   - 保留 `executionId` 供 PA 内部 `getRunResult` 结算终态与诊断日志使用，彻底移除“未预先登记即报错拒绝普通工具”的限制。

4. **保持本人设置授权边界与角色 Context 范围**
   - **设置修改授权（`SETTINGS_WRITE_TOOLS`）**：PA 本地本人输入继续使用既有 `ownerInput` 原文证据；对从 BA Web 直接发起的新输入或原生回答恢复，复用 `blade.executionOrigins(owner, sessionId, executionId)` **同时结合第 3 步继承的原问题/前驱根来源**：仅当当前执行的 BA 根来源全部为 `kind === 'owner'`，且（若属原生回答或恢复）所继承的原问题/前驱根来源也全部具有本人证明时，才放行 `SETTINGS_WRITE_TOOLS`；外部事件发起提问后再从 BA Web 回答、来源未知或无本人证明的输入继续拒绝修改设置，但**不阻断普通工具与 `send_user_message` 发布**。
   - **动态 Context 范围（`execution-context.ts`）**：有效 `commandId` 继续与当前会话及原请求核对以读取冻结界面选择；缺少本地预建 `command` 时保留各角色原有边界（`assistant` 返回空动态来源且不注入管家规则，`worker` 不注入管家记忆，`main` 仅提供本人通用记忆与规则上下文）。

---

## 3. 实施切片与验收矩阵

按同一分支两步原子提交推进，整体交付：

1. **Commit 1：`fix(apprpc): 支持应用通道双向心跳、未投递重连等待与错误透传`**
   - 改动范围：`ba/internal/apprpc/{channel,session}.go`、`ba/internal/socketiogateway/application.go`、`web/packages/agent-client/src/{tool-provider,application-client}.ts`、`web/packages/agent-client/README.md` 及对应 Go / SDK 测试。
   - 验证证据：
     - 共享通道与直连通道 20s 物理 `ping/pong` 读写保活测试（虚拟 Provider 连接不重复发心跳）；
     - 未投递离线（无路由或 `Publish` 0 订阅者）下非幂等工具在 8s 窗口内重连成功并只执行一次；
     - 已投递后断线或 `Publish` 网络报错时，非幂等工具绝不重发；
     - handler 异常消息脱敏透传且并发槽满（`-32003`）与离线（`-32002`）明确区分。

2. **Commit 2：`feat(pa): 切换实例级常驻工具路由并支持 BA Web 双端无缝续聊`**
   - 改动范围：`apps/personal-agent/server/{store,blade,tools,ledger,engine,execution-context,action-origins}.ts` 及 PA 单测与真实链路集成测试。
   - 必测组合验收表（穿过真实 Go gateway、runner、Redis 与 PA SQLite）：
     - **存量与停止续聊**：Worker 停止后（含模拟旧单会话路由升级后），分别从 PA 与直接从 BA Web 发送续聊消息，工具成功回调、消息进入 PA 时间线、结果正确结算且只消费一次；
     - **零工具轮次回流**：已释放 `AgentSession` 的空闲/已停止 Worker 在 BA Web 发起一次不调用任何 PA MCP 工具的纯文本回复（及 PA 重启恢复查看），PA 任务状态与委派回执准确同步；
     - **同执行补充与提问恢复不串活动**：PA 输入运行中从 BA Web 发送补充输入（共用同一 `executionId` 但不同 `requestId`）各自独立归属；原生提问恢复继续关联原问题与原活动；
     - **跨实例与跨会话严防串工具**：同账号两个独立 PA 数据目录同时连接同一 BA 互不抢路由、互不串调；并发 Worker 与 Main 角色权限/数据严格隔离；已重置旧会话在 BA Web 调用工具明确拒绝；
     - **本人设置授权边界**：可信本人 Web 输入可修改规则，外部事件（含恢复/追加后）及无本人证明输入调用 `SETTINGS_WRITE_TOOLS` 被拒绝但普通发布正常。

### 2026-11-19 验收记录

应用通道提交 `9b83569f3` 通过 Go 竞态检查和 SDK 构建、类型检查、公共 API 校验。SDK 单测 736 通过、3 跳过。PA 的实现和验收夹具随本记录一起提交。PA 前后端构建通过，605 个单测通过，既有 PA 链路回归 11 个用例通过。

本次验收覆盖 I1–I5。入口是 PA 和 BA Web 使用的公开 SDK，断言读取 BA 的持久请求与执行日志，以及 PA SQLite 中的活动、发布和委派回执。重启用例关闭 PA Engine 和 SQLite，在 BA 单独完成一轮后从同一个 PA 数据目录重新启动 Engine。Worker 沿用委派者负责提问的角色约定，原生答问走 Main。

真实 Redis 矩阵通过 `tests/test_pa_wait_real_path.py::test_pa_session_continuity_real_path` 运行，退出码 0。测试启动 Go gateway、runner、Python 准备服务，以及两个独立 PA 实例。

| 组合 | 持久证据 |
| --- | --- |
| 存量与停止续聊 | 配置 API 将存量 Worker 由旧单会话路由改为实例路由。PA 追加和 BA Web 续聊各消费一次并发布，主动停止有对应执行的 `interrupted` 记录。 |
| 零工具回流 | Worker 在释放完整会话观察后从 BA Web 取得纯文本终态。PA 停机期间完成的下一轮在重启后正确结算并回发委派回执。 |
| 补充输入与原生回答 | PA 输入和 BA Web 补充共用执行 ID，各自保留请求和活动。BA Web 回答用新请求 ID，沿持久提问归属原活动。 |
| 实例、角色与重置隔离 | 同账号的两个 PA 数据目录并行收发。Worker 的规则工具调用被当前角色拒绝，普通发布成功。重置后旧会话明确拒绝调用，新会话能继续发布。 |
| 本人授权 | BA Web 本人的新输入及回答本人提问可以写规则。未核验输入、外部事件及其后由本人提交的原生回答都被拒绝写规则，且普通发布成功。 |

Go 测试在 `ba` 执行 `go test -race ./internal/apprpc ./internal/socketiogateway ./internal/server`。PA 构建在 `apps/personal-agent` 执行本地 `tsc --noEmit`、`vite build` 与 `esbuild server/index.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/server/index.js`，单测执行 `node_modules/.bin/tsx --test tests/*.test.ts`。真实链路在仓库根执行 `BLADE_TEST_REDIS_URL=<独立 Redis 地址> python -m pytest --run-process -q -s tests/test_pa_wait_real_path.py::test_pa_session_continuity_real_path`。既有 11 个用例执行 `python -m pytest --run-process -q tests/test_pa_wait_real_path.py -k 'not session_continuity'`，使用各用例独立的 Redis 测试实例。以上命令均退出 0。

矩阵用固定模型回复及测试账号凭据，验证公开 SDK 的 Web 输入路径。浏览器界面操作、外部模型和生产跨机沙盒未纳入本次测试。
