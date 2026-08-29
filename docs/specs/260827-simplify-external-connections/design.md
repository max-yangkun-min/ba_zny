# 技术设计

## 架构概览

连接入口只负责平台选择和会话跳转；普通 Session、Socket 消息通道和 Agent 工具负责后续流程。

```mermaid
sequenceDiagram
    participant U as 用户
    participant W as Web 连接弹层
    participant S as Session API
    participant C as Chat 页面
    participant A as Agent
    participant CLI as gh / lark-cli

    U->>W: 点击 GitHub 或飞书
    W->>W: 同步打开新标签页占位
    W->>S: 创建普通聊天 Session
    S-->>W: session_id
    W->>C: 跳转 /chat/:sessionId?connect=provider
    C->>C: Socket 就绪后发送对应 Prompt
    C->>A: 发送连接引导 Prompt
    A->>CLI: status / login / 复检
    CLI-->>A: 状态、授权 URL、验证码
    A-->>U: 展示授权指引和最终结果
```

## 前端设计

### 连接弹层

重做 `web/apps/web/src/agent/components/chat/ConnectButton.tsx`：

- 删除 GitHub status/login/poll/logout 请求和对应 React 状态。
- 使用本地 SVG 或现有图标资源展示六个平台。
- GitHub、飞书使用可点击按钮；其他平台使用禁用的图标项。
- 使用 `title` 或 Radix Tooltip 提供悬停文案。
- 保留手机连接和电脑选择功能，不改变其行为。
- 浏览器扩展没有 Web 登录态交接，因此外部代码仓库和办公应用入口只在 Web 端展示。

### 会话启动

抽取连接会话启动函数，参数为 `provider: "github" | "feishu"`：

1. 在点击事件中同步调用 `window.open("", "_blank")`。
2. 通过现有 Session API 创建普通会话，使用通用聊天 Solution。daemon 和 sandbox 复用同一条流程，不增加 runtime 分支。
3. 将新标签页导航到 `/chat/:sessionId?connect=<provider>`。
4. 新会话根据 provider 取得固定 Prompt 并发送。
5. 如果创建失败，关闭占位标签页并在原页面显示错误提示。

`ChatRouteBridge` 在 Socket 就绪后读取 `connect` 并发送一次对应 Prompt，用会话级 in-flight 标记避免 Effect 重放时重复发送。Socket 接受消息后才清理 URL 参数；发送失败时保留参数，用户刷新即可重试。URL 只携带 provider 名称，不携带 Prompt、token 或 device code；device code 由 Agent 执行 CLI 后写入聊天消息，允许进入历史。无需新增后台任务、超时管理或连接状态存储。

## Prompt 设计

Prompt 模板放在前端连接功能的独立常量文件中，或放入后端统一模板模块，避免散落在 JSX。点击连接后，系统打开新标签页、创建新会话并自动发送对应 Prompt；新会话中的 Agent 先检查 CLI 登录状态，未登录时执行登录命令并在该会话中展示官方授权信息，完成后复检并说明结果。CLI 缺失时明确提示，不动态安装。

GitHub 核心命令：

```text
gh auth status
gh auth login --web
gh auth setup-git
```

飞书核心命令：

```text
lark-cli auth status
lark-cli config init --new
lark-cli auth login --recommend --no-wait --json
```

## 后端设计

旧的 `server/src/blade_agent/server/routes/connections.py` GitHub 状态机不再被新前端使用：

- 删除或标记废弃 `/api/connections/github/status`、`login/start`、`login/poll`、`logout`。
- 删除登录进程缓存、轮询、过期和 logout 逻辑。
- 不新增连接状态表、授权状态机或解绑 API。
- `/api/connections` 不再返回前端需要消费的 provider 状态。

若需要短期兼容旧客户端，旧接口可返回明确的迁移提示，但新代码不得依赖这些接口。

## CLI 和镜像

- 在产品运行镜像中预装 `gh` 和固定版本的 `lark-cli`，不在连接按钮点击时动态安装。
- 具体安装位置和镜像层沿用现有构建方式，实施时只需确保 Agent 执行环境可以直接调用两个命令。
- CLI 配置和凭据继续使用持久化 home / sandbox。

## Skill 调整

当前 `main` 分支不存在 `builtin/skills/github-connect/SKILL.md`，因此不新增该文件，也不安排删除不存在的路径。实施时只需全仓搜索并清理仍引用旧连接面板、`/api/connections/github/*` 或前端授权按钮的现有 Skill/Prompt 文案；保留 Agent 直接使用 `gh` / `gh api` / `git` 的通用约束。无需新增复杂的 GitHub 或飞书连接 Skill。

## 测试策略

### 前端

- 分组、六个图标和 hover 文案。
- 仅 GitHub/飞书可点击。
- 点击后创建 Session、打开新标签页并发送一次 Prompt。
- 刷新页面不会重复发送。
- 不再请求旧 connections API，不显示状态和解绑操作。

### 后端

- 删除旧状态机测试，保留普通 Session 和鉴权测试。
- 验证旧接口不会被新前端调用。
- 验证 CLI 缺失时 Agent 能获得明确错误。

### 镜像

- 构建产物中 `gh` 和 `lark-cli` 可执行且版本固定。
- 沙盒运行时 PATH 可发现两个 CLI。

## 安全与失败处理

- 新标签页必须在用户点击同步打开，避免异步创建导致浏览器拦截。
- 创建 Session 或导航失败时关闭占位页并提示用户重试。
- device code 和授权链接作为聊天内容展示并持久化；URL 仅携带固定连接 Prompt，不携带 token。
