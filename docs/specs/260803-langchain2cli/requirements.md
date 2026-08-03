# 需求文档

## 简介

普通 LangChain `tools.py` 只声明 `BaseTool`，不是 MCP Server，不能直接交给
`mcp2cli --mcp-stdio`。本功能新增沙盒内置 CLI `langchain2cli`，让智能体直接发现和
调用任意本地 Python 文件导出的 LangChain Tool。

CLI 必须把公开 JSON 协议与工具的普通输出隔离。工具打印日志、启动后台线程、异步任务
或普通子进程时，不得污染结果通道，也不得在主调用已经完成后阻止 CLI 返回。

## 需求

### 需求 1 - 发现 LangChain Tool

**用户故事：** 作为沙盒中的智能体，我想查看 Python 文件导出的 LangChain Tool，
以便在调用前获得准确的名称、说明和输入结构。

#### 验收标准

1. 当执行 `langchain2cli ./tools.py --list` 时，CLI 应输出 JSON 工具列表。
2. 当模块定义 `TOOLS` 时，CLI 应只读取 `TOOLS`；否则依次读取 `__all__` 和模块全局 `BaseTool`。
3. 当 Tool 使用字典形式 JSON Schema 时，CLI 应保留完整 schema。
4. 当文件、依赖、导出或工具定义无效时，CLI 应向 stderr 输出结构化错误并以状态 1 退出。

### 需求 2 - 调用 LangChain Tool

**用户故事：** 作为沙盒中的智能体，我想用 JSON 参数调用 Tool，
以便无需创建 MCP Server 或 Skill。

#### 验收标准

1. CLI 应支持 `--args`、`--args-file <path>` 和 `--args-file -`，默认参数为 `{}`。
2. CLI 应透明支持同步和异步 LangChain Tool。
3. 成功时 stdout 应只包含 `{"result": ...}` JSON；Tool 的普通输出不得进入 stdout。
4. Tool 不存在、参数校验失败、执行取消、`SystemExit`、普通异常或结果序列化失败时，CLI 应返回结构化错误。
5. 当 Tool 使用 `InjectedToolArg` 时，CLI 应明确报告不支持。

### 需求 3 - 输出与退出边界

**用户故事：** 作为 CLI 调用方，我想可靠地收到一次调用结果，
以便工具遗留的运行状态不会破坏命令协议。

#### 验收标准

1. CLI 应保留只用于最终 JSON 的协议输出描述符，Tool 不应通过正常 stdout/stderr 获得该描述符。
2. Tool 的 stdout/stderr 应写入私有临时文件，普通 exec 子进程不得继承调用方管道。
3. CLI 写出结果后应立即退出，不等待 Tool 遗留的非 daemon 线程或异步任务。
4. Tool 启动长寿命普通子进程后返回时，CLI 应立即返回，不等待该子进程关闭输出描述符。
5. 本能力不作为对抗性安全边界，不防御可信 Tool 主动查找内部 fd、裸 `fork` 或终止 CLI 进程。

### 需求 4 - 独立能力边界

**用户故事：** 作为维护者，我想让 `langchain2cli` 保持独立，
以便它不会与 Skill 生命周期或 MCP 客户端耦合。

#### 验收标准

1. CLI 不应调用 Blade API、Skill Registry 或 mcp2cli。
2. CLI 不应要求 `SKILL.md`、skill ID 或会话 ID。
3. CLI 不应自动安装依赖，不新增环境变量、超时配置或服务端协议。

### 需求 5 - 随沙盒生命周期交付

**用户故事：** 作为 Blade Agent 使用者，我想在新建和已有持久沙盒中获得当前应用版本的 CLI，
以便无需重建沙盒基础镜像。

#### 验收标准

1. 开发镜像和正式镜像都应包含 `/app/builtin/cli/langchain2cli.py`。
2. 新建沙盒时，系统应安装 `/usr/local/bin/langchain2cli` 并赋予可执行权限。
3. 后端重启后复用已有持久沙盒时，系统应重新安装当前应用版本携带的 CLI。
4. 当 Go `blade` 二进制不可用时，Python Built-in CLI 仍应安装。
5. Built-in CLI 缺失或注入失败时，沙盒准备应明确失败。

### 需求 6 - 本次范围

**用户故事：** 作为代码审查者，我想让本次改动保持聚焦，以便独立评估新 CLI。

#### 验收标准

1. 本次不移动 `builtin-skills/`，不修改现有 Skill 与 legacy LangChain 执行链。
2. 本次不包装或修改 mcp2cli，不增加动态 LLM Tool 注入。
3. 本次不把 `langchain2cli` 发布为独立软件包或公共仓库。
