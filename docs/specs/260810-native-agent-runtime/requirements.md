# Native Agent Runtime 需求文档

> 状态：草案 / 待评审 · 2026-08-10
>
> 关联设计：`docs/specs/260810-multi-runtime-session/design.md`

## 简介

当前 daemon 是远程执行环境：它连接用户电脑或服务器，为 Blade Agent 的
agent-loop 提供文件、目录和命令执行能力。聊天本身仍由 Blade Agent 的
agent-loop 驱动。

本需求将 daemon 扩展为“执行节点”。一台节点可以报告多个 Agent Runtime，
例如 Codex、Claude Code 或其它支持交互协议的智能体。用户选择某个 Runtime
后，当前会话可以直接把请求交给该 Runtime，由 daemon 在目标机器上启动并维护
对应协议进程；该路径不经过 Blade Agent 的 agent-loop。

Blade Agent 模式必须继续保留，并作为没有选择 Native Runtime 时的默认路径。
第一阶段只实现 Codex App Server，架构为其它协议预留扩展点。

## 术语

| 术语 | 含义 |
|---|---|
| 执行节点 | 一台运行 daemon 的电脑或服务器 |
| daemon | 连接执行节点、维护 WebSocket、提供基础 RPC 和 Runtime 进程管理的客户端 |
| Agent Runtime | 节点上可被选择的具体智能体，例如 Codex |
| Runtime Protocol | Runtime 的交互协议，例如 `codex-app-server` |
| Blade Agent 模式 | 现有 `server → host engine → agent-loop → Blade LLM` 路径 |
| Native Agent 模式 | `server → daemon → Agent Runtime` 路径，不经过 BA agent-loop |
| 会话 Home | 当前会话持久文件、工作目录和状态的唯一真相源 |

## 设计原则

1. daemon 仍然是轻量连接代理。Runtime 适配器按需运行，不能让 daemon 空闲时
   启动模型或长期驻留多个 Agent 进程。
2. Runtime 是可选能力。老 daemon 不报告 Runtime 时，服务端继续按基础 daemon
   处理，不拒绝连接。
3. Native Agent 模式只在用户明确选择 Runtime 后启用。默认仍是 Blade Agent
   模式。
4. 一个会话固定一个 Home。第一阶段 Native Runtime 必须是会话 Home，不能把
   Codex 作为透明附加环境，让它直接读取另一个 Home 的裸路径。
5. Native Agent 的原始协议只在 daemon 与 Runtime 之间使用。服务端、SDK 和 Web
   只消费 Blade 统一事件。
6. 流式输出与历史加载必须从同一份规范化事件 / 会话记录投影。

## 需求 1 - Runtime 发现与展示

**用户故事：** 作为用户，我想知道一台已连接电脑上有哪些可用智能体，以便选择
适合当前工作的智能体。

### 验收标准

1. 当新 daemon 连接且检测到 Codex 时，服务端应记录一个属于该 daemon 的 Runtime，
   展示名称、提供方、协议、版本、在线状态和能力。
2. 当 daemon 没有检测到 Native Runtime 时，服务端仍应展示在线执行节点，并允许
   现有 Blade Agent 模式使用它。
3. 当 Runtime 的可执行文件被删除或不可启动时，Runtime 应变为不可用，但 daemon
   主连接不得断开。
4. 当老 daemon 没有上报 Runtime 字段时，服务端应解释为“基础 daemon 能力”，
   不得拒绝 WebSocket 连接。

## 需求 2 - Native Agent 会话

**用户故事：** 作为用户，我想选择电脑上的 Codex 直接处理当前请求，以便使用
本机已有的 Codex 登录态、配置、模型和项目上下文。

### 验收标准

1. 当用户选择在线 Codex Runtime 创建会话时，服务端应绑定 Runtime、daemon、工作
   目录和 Native Agent 模式。
2. 当 Native Agent 会话收到消息时，服务端不得调用现有 BA agent-loop，而应通过
   daemon 转交给 Codex Adapter。
3. 当 Codex 产生文本、思考、工具调用、工具结果、状态或错误事件时，Web 和 SDK
   应能看到对应的规范化结果。
4. 当 Codex 请求审批时，服务端应产生审批事件；用户作出决定前，Runtime 会话应
   保持等待，而不是被当作失败。
5. 当用户停止会话时，服务端应向 daemon 发送取消请求，并最终产生唯一终止事件。

## 需求 3 - 会话与文件边界

**用户故事：** 作为用户，我希望智能体明确知道自己在哪台电脑、哪个目录工作，
以免出现远程路径不存在的静默错误。

### 验收标准

1. Native Agent 会话创建时应固定会话 Home，普通聊天轮次不得切换节点或 Runtime。
2. Codex 工作目录必须是 daemon 已授权路径下的真实目录，并在绑定时校验。
3. 绑定离线 daemon、未授权目录或不存在的 Runtime 时，服务端应返回明确的可恢复错误。
4. 第一阶段不得让 Native Agent 透明读取另一个 sandbox 或 daemon Home 的裸路径；
   跨环境文件必须通过显式导入 / 导出处理。

## 需求 4 - 历史、流式与恢复

**用户故事：** 作为用户，我希望刷新页面、重新连接或重新打开会话后，Native
Agent 的历史和状态与实时看到的内容一致。

### 验收标准

1. Native Agent 事件应写入规范化会话记录，并从同一记录向实时订阅者投影。
2. 历史接口应产生与流式消费等价的消息、工具调用、审批和终止状态。
3. daemon 中断时，服务端应将会话标记为可恢复、失败或取消之一，不得无限显示运行中。
4. Runtime 支持恢复且存在 provider session ID 时，服务端应尝试恢复；恢复失败必须
   产生连续性提示，不得静默伪装成同一上下文。

## 需求 5 - 老版本兼容

**用户故事：** 作为已有 daemon 用户，我不希望升级服务端后原来的默认 Blade Agent
模式失效。

### 验收标准

1. 新服务端接收老 daemon 的现有连接、鉴权、心跳、文件 RPC、命令 RPC 和配置更新时，
   行为保持不变。
2. 老 daemon 不支持 Runtime 发现时，新服务端隐藏 Native Runtime 选择，但仍允许
   默认 Blade Agent 模式。
3. 新 daemon 连接老服务端时，继续使用旧基础 RPC；Native 能力不启用。
4. Native 新消息不得成为 daemon 建连或基础 RPC 成功的前置条件。
5. 兼容判断基于可选能力和实际响应，不新增 daemon/server 版本相等、最低版本或独立
   握手版本校验。

## 需求 6 - 资源与进程管理

**用户故事：** 作为平台维护者，我希望增加 Native Runtime 后 daemon 空闲时仍然轻量，
并且异常进程能被回收。

### 验收标准

1. daemon 空闲时不得启动 Codex App Server。
2. Native 会话对应的 Runtime 进程退出、取消或断线后必须可确认回收。
3. daemon 重启后不得自动重复执行一个无法确认是否已提交的用户轮次。
4. Runtime 探测失败不得导致 daemon 主连接退出。

## 需求 7 - 安全与授权

**用户故事：** 作为用户，我希望 Native Agent 只能访问我授权的电脑、目录和 Runtime。

### 验收标准

1. 服务端只能向当前用户拥有的 daemon 发送 Native 请求。
2. 服务端只能使用 daemon 已报告、且当前用户已授权的 Runtime ID 和工作目录。
3. Codex 登录态、API Key 和本机环境变量不得上传到服务端或进入聊天历史。
4. 服务端不得接受用户输入的任意可执行文件路径作为 Runtime。
5. 审批、取消、重连和错误日志不得泄露密钥、环境变量或未授权路径。

## 非目标

第一阶段不包含：

- Native Agent 与 BA agent-loop 自动混合一轮；
- 任意 shell 命令作为用户自定义 Runtime；
- Native Runtime 之间的自动协作和编排；
- 跨 Runtime 自动迁移上下文；
- 自动把 Blade Skill 转换成 Codex MCP；
- 将远程电脑全部文件同步回服务端；
- Native Runtime 作为会话附加环境、同时直接操作另一个 Home；
- 除 Codex App Server 之外的 provider 实现。

## 待确认问题

1. Native Agent 是否只作为新建会话时的选择，还是允许从现有 Blade 会话创建 Native
   分支？建议第一阶段支持新建会话和显式分支。
2. UI 是否使用“Blade Agent / 本机智能体”两种执行模式？建议不要把 Codex 放进
   Blade LLM 模型选择器。
3. Codex 审批是否默认需要 Web 确认？建议默认需要。
4. 项目是否同时绑定多个 Runtime？建议项目绑定执行节点，会话绑定具体 Runtime。
5. Native Agent 是否读取本机 `AGENTS.md` / `CLAUDE.md`？建议第一阶段尊重 Codex
   本地规则，不由 BA 重写。
