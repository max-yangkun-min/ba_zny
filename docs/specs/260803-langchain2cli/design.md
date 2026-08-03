# 技术设计

## 架构概览

新增顶级资产 `builtin/cli/langchain2cli.py`。它是沙盒内独立的短生命周期进程，直接导入
并调用可信的本地 LangChain Tool，同时把普通输出与最终 JSON 协议隔离。

```mermaid
flowchart LR
    A[智能体] -->|CLI 参数| C[langchain2cli]
    C --> T[导入并调用 LangChain Tool]
    T -->|普通 stdout/stderr| L[私有临时日志文件]
    T -->|调用结果| C
    C -->|专用协议 fd| A
```

### 文件描述符边界

- CLI 解析完参数后复制调用方 stdout/stderr，得到只用于最终 JSON 的协议 fd。
- 协议 fd 设为不可被 exec 子进程继承；正常 fd 1/2 随后指向私有临时文件。
- 模块导入、Tool 调用及结果序列化全程处于隔离状态。
- 成功时把日志快照回放到协议 stderr，再把结果 JSON 写到协议 stdout。
- 失败时只向协议 stderr 写结构化错误 JSON。
- 写入完成后使用 `os._exit()`，不等待 Tool 遗留的线程或异步任务。

普通 `subprocess.Popen()` 会 exec 新程序，不能继承不可继承的协议 fd，只能继承指向临时
文件的 fd 1/2；因此其生命周期不会阻止调用方收到 EOF。

## CLI 契约

```bash
langchain2cli ./tools.py --list
langchain2cli ./tools.py add_numbers --args '{"a":2,"b":3}'
langchain2cli ./tools.py add_numbers --args-file request.json
printf '%s' '{"a":2,"b":3}' | langchain2cli ./tools.py add_numbers --args-file -
```

成功时 stdout 为单个 JSON 文档。工具成功时产生的普通输出回放到 stderr；失败时 stderr
只输出结构化错误 JSON，避免日志破坏错误协议。命令用法错误返回状态 2，其余预期错误返回
状态 1。

## Tool 发现与调用

发现顺序为 `TOOLS`、`__all__`、模块全局 `BaseTool`。目标文件目录在模块加载、发现和调用的
整个期间位于 `sys.path`，支持函数体内延迟导入同目录模块。调用统一使用 `ainvoke()`；专用
event loop 只等待主协程，不执行会等待遗留任务的 shutdown。

结果序列化支持容器、Pydantic `model_dump()`、非有限浮点转 `null`，其余对象使用字符串。
Tool 抛出的 `BaseException` 统一转换为 `TOOL_ERROR`，参数校验仍使用 `VALIDATION_ERROR`，
序列化失败返回 `SERIALIZATION_ERROR`。

## 沙盒交付

应用镜像显式复制 `builtin/`。沙盒创建或后端重启后重新接管持久容器时，现有 CLI 注入逻辑
将 `langchain2cli.py` 与可选 Go `blade` 二进制一起打包，通过 Docker `put_archive` 写入
`/usr/local/bin`。它不是 bind mount，因此不依赖 Docker 宿主存在应用容器内的源码路径。

## 测试策略

- 黑盒测试覆盖发现顺序、schema、同步/异步调用、三种参数输入和结构化错误。
- 进程矩阵覆盖 Python/fd 输出、非 daemon 线程、拒绝取消的异步任务、长寿命子进程、
  `CancelledError`、`SystemExit` 和序列化失败。
- 注入测试覆盖新建沙盒、后端重启后复用、Go CLI 缺失和注入重试。
- 构建测试覆盖开发及正式镜像资产。

## 安全与边界

Tool 是用户沙盒内的可信代码。文件描述符隔离只处理常见库行为和误用，不是针对恶意代码的
安全边界；裸 `os.fork()` 后主动持有内部 fd、关闭协议 fd、终止 CLI、永不返回或耗尽资源
均不属于本次保证范围。CLI 不接受远程 URL，不处理 Blade 凭据。

## 明确不做

- 不迁移 `builtin-skills/`。
- 不修改 `mcp2cli`、`legacy_skill_mcp.py` 或 `langchain_runner.py`。
- 不自动安装依赖，不新增超时和环境变量。
- 不增加内部 worker 模式或第二套进程通信协议。
