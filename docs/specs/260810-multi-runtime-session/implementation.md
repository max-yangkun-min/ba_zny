# 多运行时会话：当前实现说明

> 更新：2026-08-11
>
> 本文记录当前已经落地的 daemon/native runtime 链路。`design.md` 中关于跨设备
> artifact、`pull` / `push`、按能力调度的内容仍是后续设计，不代表当前产品已经提供。

## 当前运行时模型

用户可以在“设置 → 运行时”选择：

- `云电脑沙盒.BladeAgent`：原有默认模式，服务端运行 Blade Agent loop。
- `<电脑名>.BladeAgent`：通过 daemon 使用远程电脑上的 BladeAgent 模式。
- `<电脑名>.<智能体名>`：通过 daemon 直接使用远程电脑上报的 native provider，例如 Codex。

daemon 列表是运行时发现的唯一数据源。每个 daemon 上报：

- daemon 实例 ID、设备 ID、显示名称、工作目录和用户根目录；
- daemon 版本；没有版本的历史 daemon 统一标为 `legacy`；
- 可用的 agent runtime、provider、版本和状态。

前端设置页和 chat header 都消费这组数据。chat header 使用电脑图标 + 智能体图标，
并显示 `电脑名.agent名`，不会再把 native 会话回退显示成“Blade 沙盒”。

### Provider 探测与 PATH 刷新

daemon 的进程生命周期可能长于用户的登录 shell。用户安装 Codex 或修改
`~/.profile`、`~/.zprofile` 后，daemon 不能只依赖启动时继承的 PATH，否则新安装的
provider 要等到重启 daemon 才会出现。

每次自动上报（连接成功、定时上报）以及设置页点击“检测智能体”时，daemon 会：

1. 使用当前用户的登录 shell（`$SHELL`，未设置时 macOS 使用 `/bin/zsh`，其他系统使用
   `/bin/sh`）启动一次交互登录命令；
2. 以 daemon 解析出的用户 home 设置 `HOME`，读取 shell 配置并提取新的 PATH；
3. 更新 daemon 进程 PATH 后，再用 `LookPath` 和 provider 的版本命令探测 Codex；
4. 将最新 runtime inventory 上报 server，并返回给主动检测请求。

shell 配置加载有 3 秒超时；加载失败不会清空原 PATH，也不会让整个 daemon 下线，探测会
继续使用当前进程环境。主动检测只对在线电脑可用，离线电脑仍可在 tab 中查看但不会列出
智能体。

主动检测使用 `runtime_inventory_refresh` daemon RPC。旧 daemon 收到未知方法时，server
统一提示“当前 daemon 版本过低，请升级 daemon”，不会把底层 `unknown method` 直接暴露
给用户。

## 会话绑定与续接

创建 daemon/native 会话时，服务端在 `session_runtime` 中保存：

```text
session_id
runtime_type       sandbox | daemon | native
daemon_id
agent_runtime_id   native provider 的运行时 ID
provider_thread_id Codex app-server thread ID（native 会话）
blade_home         远程会话工作目录
```

`provider_thread_id` 是 Blade session 和 Codex thread 的映射，保存在 Blade 服务端的
session runtime 数据库中；Codex 自己的 rollout/history 仍保存在 daemon 所在机器。
续聊时 daemon 使用这个 thread ID 调用 `thread/resume`，随后向同一个 thread 发起新的
`turn/start`，不需要把 Codex 历史重新复制进 Blade history。

Blade 自己的消息历史仍是前端历史投影的来源。native provider 的消息会先被 daemon
归一化成 Blade 事件，再同时流式转发和写入 Blade history，保证刷新后的结果与实时流
一致。命令输出、思考、agent message、文件修改、MCP/工具调用和审批相关事件都不能
因为 provider item 类型不同而被丢弃。

## Native Codex app-server 链路

daemon 在远程电脑上启动：

```text
codex app-server --listen stdio://
```

Blade server 只通过 daemon WebSocket 转发用户文本和控制请求，用户输入不会再被包装
成 Blade prompt。Codex 的 app-server 事件由 daemon 映射为 Blade 事件：

| Codex item / notification | Blade 事件方向 |
| --- | --- |
| agent message delta | `llm:content:delta` |
| reasoning summary delta | `llm:thinking:delta` |
| command execution / file change / MCP tool | `llm:tool_call:created` |
| tool output delta | `tool:result:delta` |
| tool completed | `tool:result:done` |
| turn completed/interrupted/failed | `llm:response:done` + `chat:end` |
| provider server request | `tool:approval:required` 或对应提问事件 |

### Provider 适配层

daemon 不再把 Codex session 当作唯一的 native session 类型。统一的
`nativeSession` 接口负责初始化/续接、发送消息、审批回复、取消和 thread/session ID；
每个 provider 只实现自己的启动方式、输入输出协议和事件解析。当前已提供 Codex、
Claude Code、Pi 和 OpenCode 四个 adapter，复用同一条 server RPC 与历史投影链路。

Provider 的差异保持在 adapter 内：Claude Code 的 `stream-json`、Pi 的 RPC JSONL 和
OpenCode 的 JSON stream 都由 daemon 适配器解析；daemon 主循环不感知这些传输差异，
也不直接把 provider 原始消息交给 server。探测结果中的 `provider`、`protocol`、版本和
能力会随 runtime inventory 上报，设置页据此列出可选智能体。OpenCode 的 CLI stream
适配器会在首次输出 session ID 后复用该 ID；如果本机 OpenCode 版本不支持 resume，
daemon 会保留 Blade 会话但由 provider 自己返回不可续接错误，不影响其他 provider。

OpenCode `opencode run --format json` 的事件不能把每个 `step_finish` 都当作整轮结束：

- `text` → `llm:content:delta`
- `reasoning` → `llm:thinking:delta`
- `tool_use` → `llm:tool_call:created`；当 `part.state.status` 为 `completed` 或
  `error` 时，同时发送 `tool:result:done`；工具结果不是 native turn 的终态，后续文本仍归入同一轮
- `step_finish(reason=tool-calls)` 只表示当前步骤等待工具后继续，不能结束 Blade turn
- `step_finish(reason=stop)` 才映射为 `llm:response:done`
- `error` → `system:error` + 失败的 `llm:response:done`

OpenCode 的 JSON CLI 输出是“完成的 part”事件，不是 token 级 delta；适配器仍使用 Blade
的 delta 事件形状，以便实时和历史投影复用同一条链路。daemon 启动 CLI 时显式传入
`--thinking`，否则 OpenCode 默认过滤 reasoning part。工具输出同样只在工具 part 完成后
通过 `tool_use` 提供；如果需要工具 stdout 的增量流，需要改接 OpenCode SDK 的事件订阅，
不能继续依赖 `run --format json`。工具参数统一保持 JSON 可序列化，避免结构化参数被转换
成 `[object Object]`。

## Codex 权限策略

当前策略是自动执行，不向用户弹审批：

- `approvalPolicy` 使用 `never`；
- `thread/start` 和 `thread/resume` 使用当前 Codex 版本兼容的
  `sandbox: "workspace-write"`；
- `turn/start` 使用 `sandboxPolicy.type: "workspaceWrite"`；
- `writableRoots` 包含当前会话目录和 daemon 用户根目录。

因此，Codex 可以自动修改会话目录和用户根目录中的文件；访问范围之外的路径会被
直接拒绝，不会再次弹出审批。这里要区分两个概念：`approvalPolicy` 控制是否询问
用户，sandbox policy 控制文件系统访问范围。

不同版本的 app-server 对两个字段使用了不同命名形式：线程级 legacy 字段是
`workspace-write`，结构化 turn policy 的 type 是 `workspaceWrite`。不要把两者混用。

## 版本与兼容性

- daemon 会在注册和实例列表中上报自己的版本。
- 没有版本的历史 daemon 按 `legacy` 展示。
- Server 不新增版本相等校验或握手拒绝；版本信息用于展示、诊断和后续升级提示。
- native app-server 的权限字段必须保持错误码驱动的兼容处理，不能假设所有 Codex
  版本都支持同一组字段。

## 当前不在范围内

- 多台设备之间的 artifact handle、`pull` / `push` 和跨设备数据平面；
- 通用的按能力自动调度；
- 在远程电脑上暴露无约束的裸 shell；
- 把 Codex rollout 历史作为 Blade 前端历史的第二数据源。
