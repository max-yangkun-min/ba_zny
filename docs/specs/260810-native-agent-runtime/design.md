# Native Agent Runtime 技术设计

> 状态：草案 / 待评审 · 2026-08-10
>
> 需求：[requirements.md](requirements.md)
>
> 关联设计：[多运行时会话执行模型](../260810-multi-runtime-session/design.md)

## 1. 设计结论

把当前 daemon 从“远程文件 / 命令执行器”扩展成“执行节点”，但不把 BA
agent-loop 搬进 daemon，也不把 daemon 变成常驻 Agent 平台。

```text
Execution Node
└── blade daemon
    ├── 基础能力：文件、目录、命令、路径授权
    └── Agent Runtime 能力
        ├── Codex Runtime
        │   └── Codex App Server（按会话按需启动）
        └── 未来的 ACP / 其它协议 Runtime
```

服务端负责用户鉴权、会话归属、Runtime 选择校验、历史持久化、Socket.IO / REST /
SDK 投影和停止恢复。智能体的思考、工具执行和本机登录态由 daemon 上的 Native
Runtime 负责。

## 2. 当前实现基线

现有链路是：

```text
Web / SDK
  ↓ Socket.IO chat:send
server socketio_handlers
  ↓ engine.chat
host ChatOrchestrator
  ↓ agent_loop
Blade LLM + Tool Host
  ↓ runtime binding
daemon RPC（可选）
  ↓
用户电脑的文件 / 命令
```

现有 daemon 连接由 `/ws/daemon` 处理，使用用户 daemon key 鉴权，按机器指纹注册
实例，再通过 JSON WebSocket 承载 RPC。当前 `ProjectRuntime` 只区分 `sandbox` 与
`daemon`；daemon 代表文件系统和命令环境，不代表某个智能体。

Native Runtime 不复用 `daemon_execute_command` 作为长期协议通道。一次性命令无法
表达 provider session、流式事件、审批、resume、双向取消和进程回收，因此需要独立
的 Native Agent 通道，基础 daemon RPC 保持不变。

## 3. 对象模型

### 3.1 Execution Node

Execution Node 复用现有 daemon instance 和 `dmi_...` 身份，不新造机器实体：

```text
DaemonInstance
├── id / user_id / machine_id
├── label / hostname / os / arch
├── workspace / allowed_paths
├── online / last_seen_at
└── agent_runtimes（新增投影，不建议塞进固定机器字段）
```

### 3.2 Agent Runtime

建议新增独立 Runtime 记录。初期可以落 SQLite；后续需要按 Runtime 查询、会话绑定
和审计时使用独立表。

```text
AgentRuntime
├── id                    rt_...
├── daemon_id             dmi_...
├── provider              codex
├── protocol              codex-app-server
├── display_name          Codex
├── executable            仅诊断，不接受用户覆盖
├── version
├── status                ready | unavailable | starting | offline
├── capabilities          JSON
├── models                可选的本机模型摘要
├── last_seen_at
└── diagnostic            截断后的非敏感诊断
```

能力示例：

```json
{
  "streaming": true,
  "resume": true,
  "approval": true,
  "thinking": true,
  "tool_events": true,
  "usage": true,
  "native_workspace": true
}
```

`executable`、`models` 和 `diagnostic` 不得包含 API Key、环境变量值或完整敏感路径。
用户选择 `runtime.id`，不是命令字符串。

### 3.3 Session Runtime Binding

现有会话运行时绑定扩展为：

```text
SessionRuntimeBinding
├── session_id
├── execution_home_type    sandbox | daemon
├── daemon_id              可空
├── runtime_mode           blade_agent | native_agent
├── runtime_id             Native Agent 必填
├── provider / protocol
├── cwd
├── provider_session_id    Codex thread id
├── status
└── continuity             resume 失败等标记
```

兼容规则：

- 没有 `runtime_mode` 的旧记录解释为 `blade_agent`；
- 没有 `runtime_id` 的旧记录保持现有 sandbox / daemon 语义；
- `native_agent` 必须同时有 daemon、Runtime 和 cwd；
- 普通聊天轮次不得修改 Home 或 Runtime；
- 切换 Runtime 必须创建新分支或新会话，不能覆盖原绑定。

Native Runtime 如果是当前会话的执行主体，就是该会话的 Home。不会让 Codex 直接
把另一个 Home 的路径当作本地路径使用。这与关联的多运行时会话设计一致。

## 4. Runtime 发现与兼容握手

### 4.1 兼容原则

不引入强制 daemon/server 版本校验，也不因为新字段缺失拒绝老 daemon。能力通过可选
信息表达：

```text
老 daemon：connected + 基础 RPC
新 daemon：connected + 基础 RPC + agent_runtimes
```

老 daemon 默认解释为：

```json
{
  "file_rpc": true,
  "command_rpc": true,
  "agent_runtimes": false
}
```

服务端只有在明确看到 Runtime 能力后，才允许 Native Agent 请求。

### 4.2 发现时机

新 daemon：

1. 启动时扫描内置 Runtime 适配器；
2. 通过 `PATH` 查找 `codex`；
3. 获取可安全展示的版本和启动能力；
4. 建立 `/ws/daemon` 后，在 `connected` 中携带清单；
5. 后台定期重新探测，安装、卸载或版本变化时发送更新；
6. 探测失败只标记该 Runtime 不可用，不影响 daemon 主连接。

老 daemon 没有清单时，服务端不创建 Runtime 记录，但保留 daemon instance。

### 4.3 `connected` 消息

在现有消息上增加可选字段：

```json
{
  "type": "connected",
  "daemon_id": "dmi_123",
  "user_id": "user_123",
  "label": "我的 MacBook",
  "allowed_paths": ["/Users/alice"],
  "capabilities": {
    "file_rpc": true,
    "command_rpc": true,
    "agent_runtimes": true
  },
  "agent_runtimes": [
    {
      "id": "rt_codex_123",
      "provider": "codex",
      "protocol": "codex-app-server",
      "display_name": "Codex",
      "version": "0.144.4",
      "status": "ready",
      "capabilities": {
        "streaming": true,
        "resume": true,
        "approval": true,
        "thinking": true,
        "tool_events": true,
        "usage": true
      }
    }
  ]
}
```

不根据版本号做最低版本拦截。需要特定 provider 行为时，由 Runtime 报告能力；
服务端在能力不存在时禁用对应操作。

## 5. Native Agent 协议

### 5.1 责任分配

服务端使用统一 Native Agent RPC，daemon 内部 `RuntimeAdapter` 负责 provider
协议：

```text
Blade Server
  └── Native Agent RPC
      └── blade daemon
          └── RuntimeAdapter(codex)
              └── codex app-server JSON-RPC
```

Codex 进程必须和本机项目、凭据、HOME 在同一台机器；provider 的进程管理和平台差异
也不应污染 Blade Server。

### 5.2 Server → daemon 请求

沿用现有 JSON WebSocket request / response 形状：

```json
{
  "id": "rpc_123",
  "method": "native_session_start",
  "params": {
    "invocation_id": "inv_123",
    "session_id": "ses_123",
    "runtime_id": "rt_codex_123",
    "cwd": "/Users/alice/project-a",
    "prompt": "检查这个项目并告诉我有哪些问题",
    "model": null,
    "resume_session_id": null,
    "approval_policy": "user_confirm",
    "context": {
      "continuity_notice": null
    }
  }
}
```

控制消息：

```text
native_session_input       追加用户输入
native_session_cancel      取消当前 turn / session
native_session_approval    回复 provider 审批请求
native_session_resume      可选，恢复 provider session
native_session_close       释放 provider 进程和资源
```

服务端不把用户提供的 `executable`、`argv` 或任意环境变量放入消息。Runtime ID、
provider 和协议由已注册清单解析，daemon 再做一次本地校验。

### 5.3 daemon → Server 事件

事件使用单向 WebSocket 消息，与基础 RPC response 区分：

```json
{
  "type": "native_agent_event",
  "invocation_id": "inv_123",
  "session_id": "ses_123",
  "runtime_id": "rt_codex_123",
  "seq": 17,
  "event": {
    "type": "assistant_text_delta",
    "text": "我先检查项目结构。"
  }
}
```

事件必须有 `invocation_id`、`session_id`、`runtime_id`、单调 `seq` 和规范化负载。
终止事件只能有一个，并且包含 provider session ID 和可用 usage：

```json
{
  "type": "native_agent_event",
  "invocation_id": "inv_123",
  "session_id": "ses_123",
  "seq": 42,
  "event": {
    "type": "agent_session_completed",
    "status": "completed",
    "provider_session_id": "thread_abc",
    "usage": {
      "input_tokens": 1200,
      "output_tokens": 340
    }
  }
}
```

### 5.4 Codex Adapter

第一版 Adapter 生命周期：

```text
spawn codex app-server --listen stdio://
  ↓ initialize
  ↓ thread/start 或 thread/resume
  ↓ turn/start
  ↓ item / turn / approval / usage 事件
  ↓ turn/completed
  ↓ 保存 provider_session_id，释放或等待下一轮
```

第一阶段建议先采用“一次用户轮次一个 app-server 进程”，优先保证进程隔离和回收；
是否跨轮次复用长连接，等 resume、断线和资源测试完成后再决定。

Adapter 必须处理：

- initialize / thread start 超时；
- thread resume 失败；
- 首轮无进展；
- 进程退出；
- stdout / stderr 有界读取；
- 取消时的进程组回收；
- provider session ID 提取和持久化；
- 审批请求转发；
- provider 事件规范化。

### 5.5 统一事件

最小事件集合：

```text
agent_session_started
agent_status_changed
assistant_text_delta
assistant_thinking_delta
tool_call_started
tool_call_output
approval_requested
approval_resolved
assistant_message_completed
usage_reported
agent_session_completed
agent_session_failed
agent_session_cancelled
```

Codex 原始 JSON 不直接写入前端专用字段。可以复用现有 runtime entry；如果现有
entry 无法无损承载，则新增规范化记录：

```text
NativeAgentEntry
├── session_id / invocation_id / seq
├── event_type / payload_json
├── provider / provider_session_id
├── created_at
└── redaction_status
```

## 6. 服务端接入

### 6.1 `chat:send` 分流

`chat:send` 仍是 Web / SDK 入口，先读取会话绑定：

```text
binding.runtime_mode == native_agent
        ├── 是：NativeAgentCoordinator
        └── 否：现有 engine.chat / BA agent-loop
```

Native 路径只复用公共能力：权限、停止、订阅、历史、事件桥和观测；不调用
`engine.chat()` 后再用 flag 跳过 loop。两条路径在进入 orchestrator 前明确分流，
避免 BA prompt、Tool Host、compaction 和 retry 污染 Native Agent。

### 6.2 并发

同一 Native 会话同时只允许一个 active invocation：

- 运行中收到新消息：第一阶段拒绝并返回明确状态；
- 等待审批时收到新消息：不得绕过审批；
- 已终止后才允许下一轮；
- daemon 离线时返回可恢复错误，不创建假运行状态。

### 6.3 停止

```text
Web / SDK stop
  ↓ session owner + invocation token 校验
server 标记 cancelling
  ↓ native_session_cancel
daemon 取消 turn、关闭 stdin、回收进程组
  ↓ native_agent_event(agent_session_cancelled)
server 持久化并广播 chat:end
```

必须有服务端超时兜底：daemon 或 Codex 不响应时，最终标记 failed / cancelled，
清理 pending request，不能永久占用会话锁。

## 7. 前端、SDK 与历史投影

Native 事件经过服务端后进入统一聊天事件层。不得让内置 Web 消费一套 Codex 专属
事件、SDK 消费另一套事件。新增共享能力先进入 `agent-client` / `agent-react`，
再由内置 Web 使用；两份聊天 UI 的状态判断必须共享或保持同名同签名。

前端至少区分：

```text
runtime_discovering
runtime_offline
native_starting
native_running
native_waiting_approval
native_cancelling
native_completed
native_failed
native_cancelled
```

“daemon 在线”不等于“Codex 可用”，“Runtime 在线”也不等于“会话运行中”。

历史加载从规范化事件重建文本、工具卡片、审批卡片、provider session ID、失败、
取消和连续性提示。流式路径与 REST 历史路径必须用同一套状态判断。

## 8. API 设计

### 8.1 Runtime 列表

扩展现有 `GET /api/daemon/instances` 响应，增加可选 `agent_runtimes`：

```json
{
  "id": "dmi_123",
  "label": "我的 MacBook",
  "online": true,
  "agent_runtimes": [
    {
      "id": "rt_codex_123",
      "provider": "codex",
      "protocol": "codex-app-server",
      "display_name": "Codex",
      "version": "0.144.4",
      "status": "ready",
      "capabilities": {
        "streaming": true,
        "resume": true,
        "approval": true
      }
    }
  ]
}
```

生成 REST 类型后必须检查 `agent-client` 类型和 `agent-kit-python` payload。

### 8.2 创建 Native 会话

复用现有创建会话接口，增加显式字段：

```json
{
  "runtime_mode": "native_agent",
  "daemon_id": "dmi_123",
  "runtime_id": "rt_codex_123",
  "cwd": "/Users/alice/project-a"
}
```

服务端校验 daemon 所属用户、在线状态、Runtime 所属关系、Runtime ready 状态、cwd
授权、项目访问权限和字段组合合法性。

Codex 的 `thread/start`、`turn/start`、`thread/resume` 不暴露给 Web、SDK 或业务
路由，它们是 daemon Adapter 的实现细节。

## 9. 状态、持久化与恢复

Runtime 状态：

```text
unknown → discovering → ready
                    ├→ unavailable
                    └→ offline
ready → starting → busy → ready
                    ├→ waiting_approval
                    ├→ failed
                    └→ offline
```

Native invocation 状态：

```text
accepted → starting → running
                     ↕ waiting_approval
                     → completed | failed | cancelled
```

状态转移必须幂等。重复 `seq` 或终止事件不能产生两条助手消息或两个 `chat:end`。

服务端重启时，不能仅凭数据库中的 active 标志假定 provider 仍在运行；daemon 重
连后上报 Runtime 和 provider session 状态，由服务端决定恢复、失败或要求重试。
无法确认 provider 是否已执行的轮次不得自动重复发送 prompt。

daemon 重启时清理未确认托管的 Runtime 子进程，重新发现 Runtime，不自动重放上一
轮 prompt。

## 10. 安全设计

Native 请求必须通过完整链路：

```text
当前登录用户
  → session owner
  → daemon owner
  → runtime belongs to daemon
  → cwd in allowed paths
  → invocation belongs to session
```

Codex 登录态保留在 daemon 机器：不上传认证文件，不把 provider token 放进 WebSocket
payload，不把环境变量整体传给服务端。服务端和 daemon 日志只记录 provider、Runtime
ID、状态和脱敏诊断。

第一阶段默认审批策略为 `user_confirm`。Native Agent 的本机代码执行能力必须在产
品中显示执行设备、Runtime、工作目录和审批策略，不能伪装成普通 Blade 工具调用。

## 11. 兼容性

| 服务端 | daemon | 结果 |
|---|---|---|
| 新 | 老 | 只使用基础 daemon RPC，默认 Blade Agent |
| 新 | 新 | 可选择 Blade Agent 或 Native Runtime |
| 老 | 新 | 新 daemon 保持旧连接和基础 RPC，Native 能力不启用 |
| 老 | 老 | 现有行为 |

保持不变：`/ws/daemon`、daemon key、`connected` 基础字段、ping/pong、response、
config_update、文件 / 目录 / 命令 RPC、`init_session` 和现有资产流程。

新增内容全部可选：`connected.capabilities`、`connected.agent_runtimes`、
`native_*` RPC、`native_agent_event`。

老 daemon 不理解的新消息不会被发送给它。旧 session binding 没有 `runtime_mode`
时解释为 Blade Agent，不能默认转换成 Codex 会话。

## 12. 资源与性能

daemon 空闲时只增加 Runtime 探测、清单缓存和 RPC 路由，不增加常驻 Codex 进程、
Node/Python 解释器、Blade LLM 客户端、服务端上下文或全量文件索引。

Native 会话由 daemon 负责限制并发、启动超时、无进展超时、stdout/stderr buffer、
事件队列和进程回收。第一阶段建议单 daemon 只允许一个 Native Agent 会话，完成恢复、
审批和取消后再开放并发配置。

## 13. 测试策略

### daemon 单元测试

- 老服务端 / 老响应下仍能建立基础连接；
- Codex 不存在或版本探测失败不影响 daemon；
- Runtime 新增、删除、不可启动状态；
- 只允许已注册 Runtime；
- Codex initialize、thread/start、thread/resume、turn/start；
- 文本、思考、工具、审批、usage、终止事件转换；
- cancel 进程组回收和终止幂等；
- stdout / stderr 上限、进程提前退出、pending RPC 清理。

### 服务端单元测试

- 老 connected 消息兼容；
- Runtime 所属 daemon / 用户 / cwd 校验；
- Native chat:send 不调用 `engine.chat`；
- Blade chat:send 行为不变；
- 同会话并发、seq 重复 / 乱序、终止幂等；
- daemon 离线、Runtime unavailable、审批超时；
- 旧 binding 回退到 Blade Agent。

### 流式与历史测试

对同一规范化事件分别走实时 WebSocket、REST 历史、agent-client、agent-react 和
内置 Web，断言文本、工具、审批、终止状态和连续性提示一致。

### 集成测试

使用 fake Codex App Server，不依赖真实网络或登录态，覆盖新旧 daemon、老服务端基础
连接、三方重启、多用户隔离、Windows / Unix 路径和大消息。真实 Codex 测试单独标记，
不进入默认离线回归。

## 14. 分阶段发布

### 阶段 A：发现

daemon 上报 Codex 清单，服务端存储和展示 Runtime；暂不启动 Native 会话。

### 阶段 B：最小闭环

实现 Codex Adapter、新建 Native 会话、文本流、完成 / 失败 / 取消和历史持久化。

### 阶段 C：完整交互

加入工具事件、审批、provider session resume、重启恢复、usage 和诊断。

### 阶段 D：其它 Runtime

抽象 ACP Adapter，再逐个评估 Claude Code、OpenCode 等协议。

## 15. 不采用的方案

### 服务端直接启动 Codex

不采用。服务端无法自然访问用户电脑上的 Codex 登录态、代码目录和本机环境。

### 只调用 `run_command(codex ...)`

不采用。无法可靠处理双向事件、审批、resume、取消和 provider session。

### 把 Codex 当作 Blade LLM Provider

不采用。Codex 拥有自己的工具、上下文、登录态和协议，不是单次文本 LLM Provider。

### 透明多文件系统

不采用。Native Runtime 必须有明确 Home 和工作目录；跨环境文件使用显式导入 / 导出
或 artifact handle，不让模型看到看似本地、实际远程的路径。
