# 技术设计：Blade CLI 会话测试

## 1. 架构概览

本功能在 Go CLI 中新增 `chat` 命令组，并扩展既有 `session` 命令。对话仍走 WebUI 使用的 Socket.IO 协议，资源和最终消息走现有 REST API。

```mermaid
flowchart LR
    C["Codex / Claude Code"] --> CLI["blade CLI"]
    CLI -->|"REST：创建 session、上传资源"| API["Blade Server REST"]
    CLI -->|"Socket.IO：subscribe / send / stop"| SIO["Blade Server Socket.IO"]
    SIO --> BA["ChatOrchestrator / Agent Loop"]
    BA -->|"持久化历史与投影"| STORE["Session History"]
    CLI -->|"REST：读取 /messages、ls、download"| API
    API --> STORE
```

CLI 不处理 `turn:patch` 或 token 增量。Socket.IO 连接只承担控制、接受确认和终止通知；最终展示统一来自服务端已经聚合的历史消息条目。

### 1.1 为什么不新增 REST chat 接口

当前 `chat:send` 已包含 session 归属路由、鉴权、license、模型校验、并发 claim、runtime env、replay/what-if 和 SocketBridge 装配。如果另建 REST 发送入口，必须长期保证两条入口行为一致。

CLI 直接复用 Socket.IO 后：

- WebUI 和 CLI 共享同一发送与停止语义；
- Server 不新增重复 handler；
- 后续 `chat:send` schema 变化只维护一套协议；
- CLI 在结束后读取服务端聚合历史，不复制前端的流式聚合逻辑。

代价是 Go CLI 需要新增真正的 Socket.IO 客户端能力。该工作属于 CLI 新能力，不应描述为已有 Go 客户端的简单复用。

### 1.2 为什么不使用 headless

本功能的目标是模拟 WebUI 用户，包括 Ask User Question 和多轮对话。发送时省略 `headless` 或显式使用 `false`。

已有 headless 模式会自动执行、移除等待用户输入的工具，并通过 `submit_result` 交付结构化结果，不适合覆盖普通 Web 对话场景。

## 2. 命令接口

### 2.1 命令总览

```text
blade chat run  <PROMPT> [flags]
blade chat send <SESSION_ID> <PROMPT> [flags]
blade chat wait <SESSION_ID> [flags]
blade chat stop <SESSION_ID> [flags]

blade session upload       <SESSION_ID> <LOCAL_PATH> [flags]
blade session upload-skill <SESSION_ID> <SKILL_PATH> [flags]
blade session tree         <SESSION_ID> [WORKSPACE_PATH] [-L N]
blade session copy-file    <SESSION_ID> <FILE_PATH> [--out PATH]
blade session copy-dir     <SESSION_ID> <DIR_PATH> [--out PATH]
```

不新增：

- `blade chat answer`：回答仍是 `chat send`。
- `blade chat result`：`chat wait` 已覆盖“等待后取最后一轮”；完整原始历史继续使用 `blade session history`。
- `blade session download`：保留既有 `copy-file`，目录使用对称的 `copy-dir`。

### 2.2 `blade chat run`

```bash
blade chat run <PROMPT> \
  [--solution <LOCAL_DIRECTORY> | --solution-id <ID>] \
  [--biz-role <ID>] \
  [--skill <LOCAL_DIRECTORY> ...] \
  [--file <LOCAL_PATH[=WORKSPACE_PATH]> ...] \
  [--model <MODEL>] \
  [--mode <planning|executing>] \
  [-d, --detach] \
  [--timeout <DURATION>] \
  [--json] [--jq <EXPRESSION>]
```

示例：

```bash
blade chat run "开发一个图书管理软件" \
  --solution ./solutions/app-dev \
  --biz-role product-manager \
  --skill ./skills/ui-review \
  --file ./fixtures/books.xlsx=data/books.xlsx
```

默认阻塞。`-d` 是 `--detach` 的短参数；两者都表示在确认运行已启动后断开 Socket 并返回。

### 2.3 `blade chat send`

```bash
blade chat send <SESSION_ID> <PROMPT> \
  [--file <LOCAL_PATH[=WORKSPACE_PATH]> ...] \
  [--model <MODEL>] \
  [--mode <planning|executing>] \
  [-d, --detach] \
  [--timeout <DURATION>] \
  [--json] [--jq <EXPRESSION>]
```

该命令覆盖普通追问、选择题回答、确认和纠正：

```bash
blade chat send sess_123 "选择 PostgreSQL，并继续实现"
```

不构造 `askuser_answer`，只发送 message 文本。

### 2.4 `blade chat wait`

```bash
blade chat wait <SESSION_ID> \
  [--timeout <DURATION>] \
  [--json] [--jq <EXPRESSION>]
```

语义是“等待当前轮次（如果有），然后读取服务端聚合后的最后一轮”。如果 session 已完成或正在等待输入，立即返回。如果 session 为 `created` 且没有历史，返回输入错误。

### 2.5 `blade chat stop`

```bash
blade chat stop <SESSION_ID> \
  [--wait] \
  [--timeout <DURATION>] \
  [--json] [--jq <EXPRESSION>]
```

默认等待 `chat:stop` ack 后返回。`--wait` 额外等待 session 进入终态。

### 2.6 资源与 workspace

```bash
blade session upload <SESSION_ID> <LOCAL_PATH> [--to <WORKSPACE_PATH>]
blade session upload-skill <SESSION_ID> <SKILL_DIRECTORY>
blade session tree <SESSION_ID> [WORKSPACE_PATH] [-L, --level <N>]
blade session copy-file <SESSION_ID> <FILE_PATH> [--out <LOCAL_PATH>]
blade session copy-dir <SESSION_ID> <DIR_PATH> [--out <LOCAL_PATH>]
```

`session tree` 模仿常见 `tree` 命令：从 workspace 根目录或给定起始路径递归列出内容，文本输出树，JSON 输出扁平条目数组。`-L, --level` 默认 `4`，`0` 表示不限制。现有服务端会过滤平台内部文件，因此不提供无法兑现的 `--all`。既有 `session files` 继续用于单层列表，不改变行为。

### 2.7 连接环境变量

所有需要访问后端的命令直接读取：

```bash
export BLADE_API_URL=https://blade.example.com
export BLADE_API_TOKEN='your-PAT'
```

`BLADE_API_URL` 是不带 `/api` 的 Blade Server 服务根地址，`BLADE_API_TOKEN` 是调用方已经持有的 PAT。CLI 不负责获取、保存或刷新这两个值。

任一变量缺失时，命令在创建 HTTP 或 Socket.IO 连接前返回配置错误，并明确列出缺失的变量名。不得在错误信息、日志或正常输出中回显 token。

## 3. 运行行为

### 3.1 `chat run` 时序

```mermaid
sequenceDiagram
    participant CLI
    participant REST
    participant Socket
    participant Agent

    CLI->>CLI: 校验本地路径和文本资源
    opt 本地 Solution
        CLI->>REST: POST /api/session-assets/solutions
        REST-->>CLI: asset_id
    end
    CLI->>REST: POST /api/sessions
    REST-->>CLI: session_id
    loop 每个本地 Skill
        CLI->>REST: POST /api/sessions/{id}/skills:upload
    end
    loop 每个 workspace 文件
        CLI->>REST: POST /api/sessions/{id}/upload/{path}
    end
    CLI->>Socket: connect(auth)
    CLI->>Socket: session:subscribe
    Socket-->>CLI: subscribe ack
    CLI->>REST: GET /api/sessions/{id}/messages
    Note over CLI: 记录发送前历史条目数量
    CLI->>Socket: chat:send
    Socket->>Agent: 启动普通交互轮次
    Agent-->>CLI: chat:start
    alt --detach
        CLI-->>CLI: 输出 session_id + running
    else 默认阻塞
        Agent-->>CLI: chat:end
        CLI->>REST: GET /api/sessions/{id}/messages
        REST-->>CLI: 聚合后的历史消息条目
        CLI-->>CLI: 渲染目标轮次 Markdown
    end
```

资源准备完成前不得发送 prompt。session 创建后若 Skill 或文件上传失败：

- 返回非零；
- 输出已经创建的完整 `session_id`；
- 不自动删除 session；
- 不发送 prompt，调用方可修复后使用 `chat send` 继续。

### 3.2 接受确认

`chat:send` 当前没有 ack。CLI 不能在 `Emit()` 返回后立即声称运行已经启动。

后台模式同时监听：

- `chat:start`：视为运行已启动；
- `chat:end`：可能在调用方观察到 `chat:start` 前就失败，直接按终态处理；
- `chat:error`：兼容现有 legacy 错误路径；
- `system:error`：发送校验、鉴权或并发失败。

若 Socket 在确认前断开，CLI 查询 REST session 状态：

- `running`：视为已启动；
- 已进入终态：读取结果或返回错误；
- 状态未变化：按退避策略重连/轮询，直到超时。

CLI 断开 Socket 不会取消服务端后台 chat。用户需要取消时必须显式执行 `chat stop`。

### 3.3 阻塞等待

默认阻塞的 `run/send` 使用发起请求时的同一 Socket 连接等待 `chat:end`。

独立 `chat wait` 使用以下防竞态流程：

1. REST 查询 session 状态和聚合历史；
2. 如果已经是终态，直接读取最后一轮；
3. 如果是 `running`，连接 Socket.IO；
4. 发送 `session:subscribe` 并等待 ack；
5. 订阅完成后再次查询 REST 状态；
6. 若仍为 `running`，等待 `chat:end`；
7. Socket 断开则降级为 REST 状态轮询；
8. 进入终态后读取 `/messages`。

第 5 步用于避免运行恰好在首次查询和订阅之间结束，导致 CLI 永远收不到终止事件。

### 3.4 消息一致性

CLI 不使用收到的 patch 构建结果。发送前记录 `/messages` 的历史条目数量；收到终止信号后重新获取 `/messages`，选取该边界之后的 assistant 消息。独立 `wait` 则以最后一条 user 消息为边界。

如果终止事件已到达但 REST 历史尚未可见，CLI 进行少量有上限重试。重试只解决持久化可见性，不拼接任何本地事件。

### 3.5 Backend URL 与 PAT

Blade Server 向沙盒注入：

```text
BLADE_API_URL
BLADE_API_TOKEN
```

智能体直接运行 `blade`，不需要先执行登录或配置命令。本机或 CI 调用者也使用相同变量；如何取得 URL 和 PAT 属于调用环境职责，不在 CLI 接口范围内。

CLI 初始化后端客户端时一次性校验两个变量。若有缺失，合并输出所有缺失项，例如：

```text
configuration error: BLADE_API_URL and BLADE_API_TOKEN are required
```

校验发生在任何 HTTP、Socket.IO、本地资源上传或 session 创建之前。

## 4. Socket.IO 客户端设计

### 4.1 新模块

```text
cli/internal/socketio/
├── client.go       # Engine.IO v4 / Socket.IO connect、emit、ack、ping/pong
├── events.go       # chat:start/end/error/system:error payload
└── client_test.go
```

事件过滤、超时和 REST 断线兜底由 `cmd/chat.go` 负责。

上层命令只依赖窄接口：

```go
type ChatSocket interface {
    Connect(ctx context.Context) error
    Subscribe(ctx context.Context, sessionID string) error
    Send(sessionID string, payload ChatSendPayload) error
    Stop(ctx context.Context, sessionID string) (StopAck, error)
    Events() <-chan ChatEvent
    Close() error
}
```

### 4.2 握手

Socket.IO handshake auth 至少包含：

```json
{
  "token": "<BLADE_API_TOKEN>",
  "sdk": "blade-cli",
  "sdk_version": "<blade CLI version>"
}
```

CLI 使用与 REST 相同的 `BLADE_API_URL` 和 `BLADE_API_TOKEN`。

### 4.3 依赖选型结果

Socket.IO 不是裸 WebSocket。实现必须支持：

- Engine.IO v4；
- Socket.IO 事件编码；
- handshake auth；
- event listener；
- ack callback；
- WebSocket transport；
- Go 1.22；
- Linux amd64/arm64 单二进制构建。

兼容性 spike 评估了现代 Go Socket.IO 客户端：

- `karagenc/socket.io-go` 支持所需协议，但会为 CLI 引入 QUIC、WebTransport、替代 JSON 实现等大量无关依赖；
- `maldikhan/go.socket.io` 依赖较少且支持 Engine.IO v4、auth 和 ack，但其维护者仍将版本标为 preview，不建议用于生产；
- 旧客户端实现不支持 Engine.IO v4。

最终在 `internal/socketio` 实现受限协议子集，只支持 Blade CLI 实际需要的 WebSocket transport、Engine.IO v4 open/ping/pong、Socket.IO connect/auth、event 和 ack。底层复用现有 `gorilla/websocket`，不实现 polling、namespace、binary event 或重连；断线后的等待由 REST 状态轮询兜底。

该实现已同时通过协议级单元测试、race detector 和真实 Blade Server 的 connect、subscribe、send、stop ack 验证。

### 4.4 事件过滤

所有事件按 `session_id` 过滤，避免同一连接上的无关事件污染结果。当前 session 同时只允许一个活动 chat，因此首版不要求新增服务端 run ID。

`client_request_id` 使用随机 UUID，并随 `chat:send` 发送，供现有取消与诊断链路使用；该字段不进入用户可见输出。

## 5. REST 能力映射

| CLI 行为 | 现有服务端能力 | 是否改 Server |
|---|---|---|
| 创建 session | `POST /api/sessions` | 否 |
| 上传本地 Solution | `POST /api/session-assets/solutions` | 否 |
| 上传本地 Skill | `POST /api/sessions/{id}/skills:upload` | 否 |
| 上传 workspace 文件 | `POST /api/sessions/{id}/upload/{path}` | 否 |
| 获取 session 状态 | `GET /api/sessions/{id}` | 否 |
| 获取聚合消息 | `GET /api/sessions/{id}/messages` | 否 |
| 单层列目录与递归 tree | `GET /api/sessions/{id}/ls/{path}` | 否 |
| 下载文件 | `GET /api/sessions/{id}/files/{path}` | 否 |
| 下载目录 | `GET /api/sessions/{id}/download-dir/{path}` | 否 |

### 5.1 本地 Solution

`--solution` 指向目录。CLI：

1. 递归枚举文件；
2. 拒绝越出根目录的 symlink；
3. 校验文件为 UTF-8 文本；
4. 构造临时 Solution asset 请求；
5. 创建 session 时传 `session_solution_asset_id`；
6. 如提供 `--biz-role`，同时传 `biz_role_id`。

`--solution-id` 直接传服务端已有 ID，不做本地上传。

### 5.2 本地 Skill

Skill 目录递归转换为现有 `path + content` 文本文件列表。成功结果按服务端真实字段输出：

```json
{
  "name": "ui-review",
  "skill_dir": "...",
  "file_count": 4,
  "overwritten": false
}
```

### 5.3 workspace 上传冲突

现有接口冲突时自动重命名，例如 `books.xlsx` 变为 `books_1.xlsx`。首版不提供 `--overwrite`，而是输出服务端返回的实际路径。

如果未来必须精确覆盖，应先扩展服务端 upload API；CLI 不通过“先删除后上传”模拟覆盖，以免产生不可恢复的数据窗口。

### 5.4 workspace tree

`session tree` 在客户端递归调用 `ls`。为避免大 workspace 无界请求：

- 默认 `--level 4`；
- `--level 0` 表示不限制；
- 请求按目录顺序执行，首版不并发轰炸 Server；
- 文本输出 tree，JSON 输出 `{path,name,is_dir,...}` 数组；
- 服务端隐藏的条目不会出现在结果中。

## 6. 状态模型

Socket.IO 与 REST 使用不同词表，CLI 必须显式映射。

| 来源 | 原始状态 | CLI 规范化状态 | 命令结果 |
|---|---|---|---|
| `chat:end` | `completed` | `completed` | 成功 |
| `chat:end` | `paused` | `waiting_for_input` | 成功 |
| `chat:end` | `failed` | `failed` | 服务错误 |
| `chat:end` | `interrupted` | `interrupted` | 非预期时失败 |
| REST session | `running` | `running` | 继续等待 |
| REST session | `waiting_for_input` | `waiting_for_input` | 成功 |
| REST session | `completed` | `completed` | 成功 |
| REST session | `failed` | `failed` | 服务错误 |
| REST session | `interrupted` | `interrupted` | 非预期时失败 |
| REST session | `created` | `created` | 没有活动轮次 |

不得等待不存在的 `stop` 状态。

## 7. 输出设计

### 7.1 默认文本

后台启动：

```text
session_id: sess_123
status: running
```

阻塞完成：

```markdown
session_id: sess_123
status: waiting_for_input

tool call: 检查项目目录结构

请选择数据库：

- SQLite
- PostgreSQL
- MySQL
```

渲染规则：

- 只读取服务端聚合历史消息；
- 按历史顺序输出目标轮次的 assistant message；
- 工具调用输出 `tool call: <description>`；
- 缺少 description 时退化为稳定的工具显示名，不输出完整参数；
- 普通文本保持 Markdown；
- 选择题转为 Markdown 列表。

### 7.2 JSON

```json
{
  "session_id": "sess_123",
  "status": "waiting_for_input",
  "turn": {
    "messages": [],
    "markdown": "..."
  }
}
```

后台模式：

```json
{
  "session_id": "sess_123",
  "status": "running"
}
```

`--jq` 在 CLI 内对 JSON 结果裁剪。例如：

```bash
blade chat run "创建图书管理系统" -d --json --jq '.session_id'
```

### 7.3 stdout 与 stderr

- 正常结果只写 stdout；
- 错误与 hint 写 stderr；
- 若 session 已创建后资源准备失败，stderr 说明失败原因，stdout 的 JSON/文本仍包含 session ID；
- 不把调试日志和 Socket 原始帧写入默认输出。

## 8. 超时、信号与退出码

复用 CLI 既有退出码：

| 退出码 | 含义 |
|---|---|
| `0` | 成功，包括 `completed` 和 `waiting_for_input` |
| `2` | 参数、路径、session 状态或服务端 4xx 输入错误 |
| `4` | 鉴权或 CLI 配置错误 |
| `5` | 服务端运行失败 |
| `6` | 网络或 Socket 连接错误 |
| `124` | 本地等待超时，服务端可能仍在运行 |
| `130` | 用户中断 CLI |

默认超时建议为 `30m`。Ctrl-C 和 timeout 均只结束本地等待，不自动发送 `chat:stop`，避免测试驱动进程被终止时误杀后台任务。

## 9. 文件改动范围

### CLI

```text
cli/internal/cmd/chat.go                 # chat run/send/wait/stop
cli/internal/cmd/chat_test.go
cli/internal/cmd/chat_resources.go       # Solution/Skill/workspace 本地资源
cli/internal/cmd/session.go
cli/internal/cmd/session_transfer.go     # upload/upload-skill/tree/copy-dir
cli/internal/cmd/session_transfer_test.go
cli/internal/client/client.go            # multipart/目录下载所需扩展
cli/internal/socketio/client.go
cli/internal/socketio/events.go
cli/internal/socketio/*_test.go
cli/testdata/chat/                       # 验收夹具
scripts/test_blade_chat_cli.sh           # 端到端验收脚本
```

### Server

首版无计划改动。实现过程中如果发现现有接口无法满足已确认需求，应先更新设计并确认边界，不在 CLI 中复制服务端业务逻辑。

## 10. 测试策略

### 10.1 Go 单元测试

- Cobra 参数、互斥 flag、重复 `--skill/--file`；
- `LOCAL=WORKSPACE_PATH` 解析，包括 Windows 盘符路径；
- Solution/Skill UTF-8 校验和 symlink 边界；
- Socket 事件反序列化与 session 过滤；
- `paused → waiting_for_input` 状态映射；
- `chat:error/system:error/chat:end` 的早期失败；
- subscribe 前后 REST 双查竞态；
- timeout/Ctrl-C 不发送 stop；
- 聚合历史消息的 Markdown 渲染；
- 上传自动去重后的实际路径输出；
- tree 层级限制和目录下载；
- 两个连接环境变量分别缺失和同时缺失时，在联网前返回配置错误；
- 默认输出和错误均不泄漏 PAT。

### 10.2 协议兼容测试

针对真实 Python Socket.IO Server 验证：

1. handshake token + `sdk=blade-cli` + `sdk_version`；
2. `session:subscribe` ack；
3. `chat:send` 后收到 `chat:start` 和 `chat:end`；
4. 参数错误收到 `system:error`；
5. legacy 错误路径收到 `chat:error/chat:end`；
6. `chat:stop` ack；
7. CLI 断开后服务端运行继续；
8. Socket 断线后 REST 轮询可收敛。

### 10.3 端到端场景

- 测试环境预先注入 URL 和 PAT，CLI 直接读取环境变量；
- 普通 session：run → completed；
- Ask User Question：run → waiting_for_input → send 文字 → completed；
- 本地 Solution + BizRole；
- 多个本地 Skill；
- 二进制 workspace 文件；
- 后台 run → wait；
- 运行中 stop；
- session tree → copy-file/copy-dir；
- `--json --jq '.session_id'` 用于脚本串联。
- 需求文档“必须跑通的验收命令”中的 A-G 场景全部通过，包括真实生成并下载可打开的 `.pptx`。

## 11. 安全考虑

- 所有 REST 和 Socket 操作使用同一用户 token，服务端继续负责 session 所有权和租户隔离。
- 本地目录遍历不得跟随越出根目录的 symlink。
- workspace 目标路径必须拒绝绝对路径和 `..` 越界。
- 下载默认不覆盖本地文件。
- Socket 原始 payload、token 和 runtime env 不得出现在日志。
- CLI 不获取或持久化 PAT，只从 `BLADE_API_TOKEN` 读取。
- 配置错误、日志和正常输出均不得回显 PAT。
- CLI 不实现“先删后传”的覆盖模拟，避免不可恢复的数据损坏。

## 12. 不在首版范围

- 新增 REST chat/send/stop 接口；
- CLI 本地流式渲染或 patch 聚合；
- `answer` 命令或专用回答 payload；
- headless `output_schema`；
- replay、what-if、checkpoint、rewind；
- session 分享、置顶、导入导出和删除；
- Solution/Skill 二进制 archive 上传；
- 显示服务端隐藏的 workspace 内部文件。
