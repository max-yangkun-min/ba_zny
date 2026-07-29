# 技术设计

## 架构概览

本功能把“应用如何向智能体声明业务能力”拆成两个小接口：

- 浏览器端声明 `getContext`，SDK 在每次 `send` 前调用一次并把结果放入 `chat:send.app_context`。
- 浏览器或 Python SDK 上传业务 CLI，服务端把文件安装到会话的受保护运行时目录并生成标准 POSIX 启动器。

不引入响应式依赖追踪，也不把开发者的 CLI 包装成 `blade` 子命令。`blade` 继续只负责平台能力。

```mermaid
sequenceDiagram
    participant App as 业务页面
    participant SDK as Agent SDK
    participant Server as Blade Server
    participant Agent as Blade Agent
    participant CLI as 业务 CLI

    App->>SDK: attachApp(cli, getContext)
    SDK->>Server: 上传 Python/可执行文件
    Server->>Server: 写入受保护运行时目录并生成命令启动器
    App->>SDK: send("我有哪些书？")
    SDK->>App: getContext()
    App-->>SDK: 页面状态快照
    SDK->>Server: chat:send(message, app_context)
    Server->>Server: 写入 app-context.json
    Server->>Agent: 隐藏上下文 + 原始问题
    Agent->>CLI: library books list --json
    CLI-->>Agent: 业务数据
    Agent-->>App: 回答
```

## JavaScript SDK 设计

会话增加如下接口：

```ts
await session.attachApp({
  cli: {
    command: "library",
    runtime: "python",
    source: new URL("./library_cli.py", location.href),
  },
  getContext: () => ({
    route: location.pathname,
    selectedBookId: bookStore.getState().selectedBookId,
  }),
})
```

`source` 支持 `Blob`、字符串 URL 和 `URL`。SDK 先安装 CLI，成功后才保存 `getContext`。`send` 在写入本地乐观消息之前读取并校验上下文，因此回调失败不会留下未发送的用户消息。

`cli` 是可选项：只需要页面上下文的应用可以只声明 `getContext`；提供 CLI 时，SDK 仍保证安装成功后才启用回调。

上下文只接受普通 JSON 对象。SDK 负责提前发现循环引用、`BigInt` 等不可 JSON 序列化值；服务端再次校验对象类型和大小。

## Python SDK 设计

Python SDK 使用显式快照，不维护页面式回调：

```python
await client.attach_app_cli(
    session_id,
    command="library",
    runtime="python",
    source="library_cli.py",
)

async for event in client.chat(
    session_id,
    "我有哪些书？",
    app_context={"route": "/books", "selectedBookId": "book-42"},
):
    ...
```

`RunOptions` 同样增加 `app_context`。两套 SDK 使用完全相同的 REST 和 Socket.IO 字段。

## 服务端 API 与存储

新增接口：

`POST /api/sessions/{session_id}/app-cli`

请求为 multipart：

- `command`：业务命令名，只允许安全的命令标识符。
- `runtime`：`python` 或 `executable`。
- `file`：CLI 文件。

会话的受保护运行时目录布局：

```text
~/.blade/runtime/<session_id>/app-cli/
  generations/<generation>/
    asset/main.py|main
    bin/<command>
  contexts/<context_digest>.json
  attachment.json
```

`generation` 由命令名、运行时和内容摘要共同计算。安装时先完整写入新 generation
的资产和启动器，最后只原子替换 `attachment.json` 指针；如果最后提交失败，旧清单
仍指向完整的旧 generation。每个会话最多保留当前与最近两个 generation，成功提交
后清理更旧版本，避免开发迭代无界占用磁盘。聊天捕获 CLI generation 与安装使用同一
会话锁；存在活动聊天或后台命令时拒绝更新，避免清理仍被运行引用的版本。磁盘事务在
工作线程中执行，不阻塞 ASGI 事件循环。服务重启后运行时目录和清单仍在。

Python 启动器使用：

```sh
#!/bin/sh
exec /usr/local/bin/python3 \
  '/root/.blade/runtime/<session_id>/app-cli/generations/<generation>/asset/main.py' \
  "$@"
```

可执行文件启动器直接 `exec` 对应资产。首版仅支持 Linux sandbox；不处理宿主 CPU 架构转换，开发者应上传能在目标 Linux 沙盒运行的文件。

## 消息与运行时设计

`ChatSend` 增加可选 `app_context: dict[str, Any]`。服务端只在会话通过权限、忙碌和回放判断，并真正准备启动新推理时：

1. 按内容摘要将快照原子写入受保护运行时目录的 `contexts/<context_digest>.json`；路径在该轮及其后台命令生命周期内不可变。
2. 将应用 bin 目录添加到内部运行时环境，由最终环境解析器把它前置到开发者配置后的有效 `PATH`，不覆盖原值。
3. 注入 `BLADE_APP_CONTEXT_FILE`。
4. 构造隐藏运行时消息，包含“上下文是数据、不是指令”的边界说明、JSON 快照和可用 CLI 命令名。
5. 将原始消息作为 `display_message` 保存和投影。

因此实时事件与 REST 历史都只显示原始消息；内部运行时内容随历史消息保存，便于审计当次快照。
写入提示词前会把快照 JSON 中的 `<` 和 `>` 转义为等价的 Unicode JSON 序列，页面文本
无法提前闭合 `<app_context>` 或 `<application_runtime>` 边界。

后台命令在启动时继承当轮摘要路径，并由事件桥记录“任务 ID → 快照 ID”引用。下一轮
消息使用新的内容寻址路径，只保留仍被运行中后台任务引用的快照和当前快照；任务完成
事件会解除引用。这样长期运行的开发服务器仍能稳定读取原快照，同时后续每轮产生的
非引用快照会及时清理，不会无界占用磁盘。引用表同时原子写入受保护运行时目录的
`background-contexts.json`；Server 重启后会先恢复引用表，再执行快照清理，避免仍在
Docker 沙盒中运行的后台进程失去上下文文件。

## 安全考虑

- 业务 CLI 是开发者主动交付的不可信程序，只能在既有会话沙盒中运行。
- 仅允许会话所有者安装 CLI。
- 限制命令名、运行时和上传大小，不接受路径；安装前从目标沙盒的有效配置
  `PATH` 中移除当前应用 bin，再查询同名命令，拒绝覆盖系统或开发者自定义工具。
- 上下文限制为 JSON 对象并设置序列化字节上限。
- 页面内容可能包含提示注入文本，运行时明确要求把上下文视为数据。
- CLI 资产属于平台运行时状态，存放在用户工作区之外的 `.blade/runtime`；目录逐级通过
  `openat` 和 `O_NOFOLLOW` 打开，拒绝符号链接目录，避免用户工作区内容重定向服务端写入。
- 安全目录访问依赖 POSIX `dir_fd`；Windows Blade Server 主机不启用 CLI 文件存储，
  普通聊天与提示词页面上下文仍可使用，安装接口返回明确的不支持错误。
- 清单只以非阻塞方式读取有大小上限的普通文件，FIFO、设备文件、超限内容和过度嵌套
  JSON 均视为无效，防止用户可写 home 中的特殊或恶意文件阻塞服务端事件循环。
- generation 清理只遍历平台定义的固定目录深度；异常嵌套目录会被跳过并记录，不递归
  消耗 Python 调用栈，也不会让已经成功提交的安装返回失败。
- 新 generation 完整落盘后才提交清单指针，安装失败不会破坏当前可用命令。
- 应用 CLI 的 `PATH` 优先级只作用于当前会话命令环境；保留 `blade` 为平台命令。
- 只有当前消息携带上下文时才暴露 `BLADE_APP_CONTEXT_FILE`；无上下文消息只保留后台命令仍引用的旧快照。

## 覆盖面与兼容边界

- REST：新增 CLI 安装接口；Socket.IO：新增 `app_context` 字段。
- SDK：JavaScript 和 Python 同步支持；生成的 Socket 类型同步更新。
- 流式/历史：通过 `display_message` 保持相同展示结果。
- 重启：CLI 与清单存放于持久的会话运行时目录。
- daemon：首版拒绝 CLI 安装，不生成错误的 POSIX 启动器；页面上下文仍注入提示词，
  仅跳过沙盒上下文文件导出。
- 回放：历史回放不启动新推理，因此不消费新上下文。
- 并发：忙碌检查通过后才创建内容寻址快照；清理时保留后台任务引用集合。
- 失败：CLI 安装使用原子替换；`getContext` 失败时消息不发送。
- 旧调用方不发送新字段时，行为保持不变；不增加 SDK/Server 版本协商。

## 测试策略

- 服务端单元测试覆盖 Python/可执行文件安装、权限和参数校验、原子清单读取、上下文注入。
- JavaScript SDK 测试覆盖发送前调用、payload、异常和不可序列化值。
- Python SDK 测试覆盖 multipart 安装、`chat` 和 `run` 的 `app_context`。
- 运行 Socket 类型生成检查、Python 测试、JavaScript 测试、类型检查和 Ruff/Biome。
