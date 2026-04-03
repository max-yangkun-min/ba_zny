# 需求文档：沙盒执行环境

## 简介

为 blade-agent 的工具执行层引入沙盒抽象，让所有工具（内置工具 Read/Write/Edit/Bash、LangChain 技能工具）在可替换的沙盒环境中运行。本地实现提供路径限制 + 子进程隔离；接口设计支持未来 Docker、远程沙盒等实现。

参考项目：[deepagents](https://github.com/langchain-ai/deepagents) 的 `backends/` 沙盒架构。

## 需求

### 需求 1 - 沙盒协议（核心接口）

**用户故事：** 作为沙盒实现者，我想要一套清晰的协议接口，以便能在不修改上层代码的前提下替换底层执行环境。

#### 验收标准

1. 系统应定义 `SandboxProtocol`，包含以下方法：`execute(command, timeout)`, `read(path, offset, limit)`, `write(path, content)`, `edit(path, old_string, new_string)`, `ls(path)`, `grep(pattern, path)`, `glob(pattern, path)`
2. 每个方法应有对应的 async 变体（`aexecute`, `aread` 等）
3. `execute()` 应返回结构化结果，包含 `output`（str）、`exit_code`（int | None）、`truncated`（bool）
4. 文件操作方法应返回结构化结果，包含操作状态和错误信息
5. `SandboxProtocol` 应定义 `id` 属性用于唯一标识沙盒实例

### 需求 2 - 可选文件传输接口

**用户故事：** 作为远程沙盒实现者，我想要文件传输能力，以便在宿主机与沙盒之间传递文件。

#### 验收标准

1. 系统应定义独立的 `FileTransferProtocol`，包含 `upload_files()` 和 `download_files()` 方法
2. `FileTransferProtocol` 不应是 `SandboxProtocol` 的必须部分，实现者可选择是否实现
3. 本地沙盒实现不需要实现 `FileTransferProtocol`（因为共享文件系统）

### 需求 3 - 本地沙盒实现

**用户故事：** 作为开发者，我想要一个开箱即用的本地沙盒实现，以便在不配置 Docker 的情况下运行智能体。

#### 验收标准

1. 系统应提供 `LocalSandbox` 实现 `SandboxProtocol`
2. `LocalSandbox` 的 `execute()` 应通过 `subprocess` 在限定 `cwd` 下执行命令
3. `LocalSandbox` 的文件操作应直接操作本机文件系统，通过路径限制（sandbox root）防止越界访问
4. `LocalSandbox` 应支持配置 `timeout`（默认 120s）和 `max_output_bytes`（默认 100KB）
5. `LocalSandbox` 的生命周期应为 per-session：Engine 创建时实例化，会话结束时清理

### 需求 4 - 内置工具沙盒化

**用户故事：** 作为智能体用户，我希望内置工具（Read/Write/Edit/Bash）在沙盒环境中运行，以便获得一致的隔离保障。

#### 验收标准

1. 内置工具 `Bash` 应通过 `sandbox.execute()` 执行命令，而非直接调用 `asyncio.create_subprocess_shell`
2. 内置工具 `Read` 应通过 `sandbox.read()` 读取文件
3. 内置工具 `Write` 应通过 `sandbox.write()` 写入文件
4. 内置工具 `Edit` 应通过 `sandbox.edit()` 编辑文件
5. 当沙盒实现更换时（如从 Local 切换到 Docker），内置工具的行为应自动适配，无需修改工具代码

### 需求 5 - LangChain 技能工具沙盒化

**用户故事：** 作为智能体用户，我希望第三方技能工具在隔离环境中运行，以便技能的依赖不污染主项目、技能崩溃不影响主进程。

#### 验收标准

1. LangChain 技能工具应通过 `sandbox.execute()` 在独立子进程中执行，而非当前的 `ainvoke()` 进程内执行
2. 系统应提供通用的 `runner.py` 脚本，接收工具路径和参数，动态导入并执行工具，通过 stdout/JSON 返回结果
3. 技能工具的 Python 依赖应在沙盒环境中独立安装，不影响主项目的依赖
4. 如果技能工具执行崩溃（异常、超时、OOM），主进程应能捕获错误并继续运行
5. 技能工具的执行结果应与当前 `ainvoke()` 返回格式兼容，上层不感知执行方式的变化

### 需求 6 - Engine 集成

**用户故事：** 作为开发者，我想要通过 Engine 统一管理沙盒生命周期，以便沙盒的创建、使用和销毁有清晰的归属。

#### 验收标准

1. `Engine.__init__()` 应接受可选的 `sandbox` 参数（`SandboxProtocol` 实例）
2. 如果未传入 `sandbox`，Engine 应默认创建 `LocalSandbox` 实例
3. Engine 应将 `sandbox` 传递给所有工具构造函数
4. Engine 的 `cleanup()` 方法应负责沙盒资源的清理
5. 沙盒的 `sandbox_root` 应与当前的 session workspace 目录对齐（`workspace/{session_id}/`）
