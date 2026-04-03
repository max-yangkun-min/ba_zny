# 技术设计：沙盒执行环境

## 架构概览

引入 `SandboxProtocol` 抽象层，将工具执行从直接系统调用解耦为通过沙盒接口调用。内置工具（Bash 前台/Read/Write/Edit）和 LangChain 技能工具统一通过沙盒接口执行。

**关键设计决策：**
- **两层契约**：`SandboxProtocol` 返回结构化 dataclass（纯文件系统原语）；工具层负责适配为 LLM 可见的字符串/JSON 格式 + 触发事件 + agent 语义（checksum 校验、唯一性检查等）。两层职责严格分离
- **工厂模式**：Engine 接受 `sandbox_factory: Callable[[Path], SandboxProtocol]`，per-session 延迟创建
- **BackgroundManager 不改造**：后台任务需要进程句柄做流式输出和 kill，`sandbox.execute()` 无法提供
- **runner.py 通过临时文件传参和返回结果**：输入通过 JSON 文件传递，输出写入 `.result.json` 文件，完全解耦 stdout
- **runner.py 复用 ToolLoader 模块导入逻辑**：避免相对导入和同名包冲突回归
- **Read 工具的 PDF/二进制特殊处理保留在工具层**：sandbox.read() 只处理纯文本
- **路径安全**：`_resolve()` 严格限制在 sandbox root 内，外部路径一律拒绝。Read 的 skill-path fallback 直接用文件系统读取，不走 sandbox
- **`_coerce_sandbox` 始终返回 resolved 绝对路径**：避免相对路径导致的双重拼接

```mermaid
graph TD
    Engine -->|sandbox_factory| SandboxFactory["sandbox_factory(root)"]
    SandboxFactory -->|per-session| Sandbox[SandboxProtocol]
    Engine -->|传递 sandbox| Tools[make_builtin_tools]
    Engine -->|传递 sandbox| SkillTools[make_skill_tool_tools]

    subgraph "工具层（字符串契约 + 事件 + agent 语义）"
        Bash[Bash Tool 前台]
        Read[Read Tool]
        Write[Write Tool]
        Edit[Edit Tool: checksum 校验 + 唯一性检查]
        RunSkillTool
    end

    subgraph "沙盒层（结构化结果 + 纯文件系统原语）"
        Sandbox
    end

    Bash -->|sandbox.execute| Sandbox
    Read -->|sandbox.read| Sandbox
    Write -->|sandbox.write| Sandbox
    Edit -->|sandbox.edit| Sandbox
    RunSkillTool -->|sandbox.execute + runner.py| Sandbox

    BgBash[Bash Tool 后台] -->|直接 subprocess| BgMgr[BackgroundManager]

    Sandbox -.->|实现| LocalSandbox
    Sandbox -.->|未来| DockerSandbox
```

## 新增文件清单

```
core/src/blade_agent/core/sandbox/
├── __init__.py              # 导出 Protocol、结果类型、BaseSandbox 和 LocalSandbox
├── protocol.py              # SandboxProtocol, FileTransferProtocol, 结果类型
├── base.py                  # BaseSandbox（共享逻辑：checksum、分页、CRLF、grep、glob）
├── local_sandbox.py         # LocalSandbox（薄实现：仅原始 I/O）
└── langchain_runner.py      # LangChain 工具子进程执行器

tests/
├── test_sandbox_protocol.py   # Protocol 合规性测试
├── test_sandbox_local.py      # LocalSandbox 单元测试
└── test_sandbox_runner.py     # langchain_runner.py 单元测试
```

## 需要修改的文件

| 文件 | 修改内容 |
|------|----------|
| `core/src/blade_agent/core/executor/tools.py` | Bash 前台/Read/Write/Edit 改为调用 sandbox 方法；RunSkillTool 改为 sandbox.execute + runner.py；Bash 后台保持 BackgroundManager |
| `core/src/blade_agent/core/engine.py` | Engine.__init__ 接受 sandbox_factory；per-session 创建沙盒；delete_session 调用 sandbox.stop() |

## 详细设计

### 1. SandboxProtocol（protocol.py）

参考 deepagents 的 `SandboxBackendProtocol`，简化为 blade-agent 的实际需求。**只定义 async 方法**（所有调用方都是 async 的，无需 sync 变体）。

#### 结果类型

```python
from dataclasses import dataclass

@dataclass(frozen=True, slots=True)
class ExecuteResult:
    """命令执行结果"""
    output: str
    exit_code: int | None = None
    truncated: bool = False
    timed_out: bool = False  # 区分输出截断 vs 执行超时

@dataclass(frozen=True, slots=True)
class ReadResult:
    """文件读取结果（纯文本）"""
    content: str          # 原始内容（不含行号格式化）
    checksum: str         # MD5 hex
    total_lines: int

@dataclass(frozen=True, slots=True)
class WriteResult:
    """文件写入结果"""
    chars_written: int
    path: str             # 实际写入的绝对路径

@dataclass(frozen=True, slots=True)
class EditResult:
    """文件编辑结果（纯文件系统原语，不含 checksum）"""
    path: str

@dataclass(frozen=True, slots=True)
class LsEntry:
    """目录条目"""
    name: str
    is_dir: bool
    size: int

@dataclass(frozen=True, slots=True)
class GrepMatch:
    """搜索匹配"""
    path: str
    line_number: int
    line: str
```

#### 核心协议

```python
from typing import Protocol, runtime_checkable, Callable
from pathlib import Path

SandboxFactory = Callable[[Path], "SandboxProtocol"]
"""工厂类型：接受 session root 路径，返回沙盒实例"""

@runtime_checkable
class SandboxProtocol(Protocol):
    """沙盒执行环境协议。

    所有路径参数均为沙盒内的相对路径或绝对路径。
    实现者负责路径解析和越界防护。
    错误通过异常传播：FileNotFoundError、ValueError、PermissionError 等。
    """

    @property
    def id(self) -> str: ...

    @property
    def root(self) -> Path: ...

    async def execute(self, command: str, *, timeout: float | None = None,
                      cwd: str | None = None, env: dict[str, str] | None = None) -> ExecuteResult: ...

    async def read(self, path: str, *, offset: int = 0, limit: int | None = None) -> ReadResult: ...

    async def write(self, path: str, content: str) -> WriteResult: ...

    async def edit(self, path: str, old_string: str, new_string: str) -> EditResult: ...

    async def ls(self, path: str = ".") -> list[LsEntry]: ...

    async def grep(self, pattern: str, path: str = ".", *, fixed_string: bool = True) -> list[GrepMatch]: ...

    async def glob(self, pattern: str, path: str = ".") -> list[str]: ...

    async def start(self) -> None:
        """准备沙盒（如拉取镜像、启动容器）。LocalSandbox 为 no-op。"""
        ...

    async def stop(self) -> None:
        """清理沙盒资源。会话删除或 Engine 关闭时调用。"""
        ...
```

#### 可选文件传输协议

```python
@runtime_checkable
class FileTransferProtocol(Protocol):
    """宿主机与沙盒之间的文件传输（远程沙盒需要）"""
    async def upload_files(self, files: list[tuple[str, bytes]]) -> list[WriteResult]: ...
    async def download_files(self, paths: list[str]) -> list[tuple[str, bytes]]: ...
```

### 2. BaseSandbox（base.py）+ LocalSandbox（local_sandbox.py）

采用**模板方法模式**：`BaseSandbox` 实现所有共享逻辑，子类只需实现 6 个原始 I/O 方法。

#### BaseSandbox 抽象方法（子类必须实现）

| 方法 | 职责 |
|------|------|
| `_resolve(path: str) -> Path` | 路径解析，子类决定映射策略 |
| `_raw_execute(command, *, timeout, cwd, env)` | 原始命令执行 |
| `_raw_read_file(resolved: Path) -> str` | 读取文件全部内容 |
| `_raw_write_file(resolved: Path, content: str)` | 写入文件（含创建父目录）|
| `_raw_list_dir(resolved: Path) -> list[LsEntry]` | 列出目录内容 |
| `_is_binary_file(resolved: Path) -> bool` | 判断是否二进制文件 |

#### BaseSandbox 共享逻辑（子类不需覆写）

| 公开方法 | 在原始方法之上添加的共享逻辑 |
|----------|------|
| `execute()` | cwd 解析 + timeout 默认值 → `_raw_execute()` |
| `read()` | `_raw_read_file()` → MD5 checksum + offset/limit 分页 |
| `write()` | `_raw_write_file()` → WriteResult 构造 |
| `edit()` | `_raw_read_file()` → CRLF 归一化 + 替换第一个匹配 → `_raw_write_file()` |
| `ls()` | 路径解析 → `_raw_list_dir()` |
| `grep()` | 递归搜索 + 跳过二进制 + 逐行匹配（fixed_string / regex）|
| `glob()` | `pathlib.Path.glob()` + 相对路径转换 |
| `start()` / `stop()` | 默认 no-op，子类按需覆写 |

#### LocalSandbox（极薄实现）

`LocalSandbox(BaseSandbox)` 只实现 6 个原始方法：

- **`_resolve()`**：严格限制路径在 root 内，`..` 穿越防护
- **`_raw_execute()`**：`asyncio.create_subprocess_shell` + 流式消费 stdout + bytes 级截断 + timeout
- **`_raw_read_file()`**：`Path.read_text()`
- **`_raw_write_file()`**：`Path.write_text()` + `mkdir(parents=True)`
- **`_raw_list_dir()`**：`os.scandir()`，目录在前排序
- **`_is_binary_file()`**：检测前 8KB 中的 null byte

未来 DockerSandbox 只需实现同样的 6 个方法，截断/checksum/分页/CRLF/grep/glob 等逻辑自动复用。

### 3. runner.py（LangChain 工具子进程执行器）

#### 调用方式

通过**临时文件**传递参数，结果写入**结果文件**（完全解耦 stdout）：

```python
# RunSkillTool_impl 中
import tempfile
with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False) as f:
    json.dump(request, f)
    tmp_path = f.name

runner_path = Path(__file__).parent.parent / "sandbox" / "runner.py"
result = await sandbox.execute(
    f"{shlex.quote(sys.executable)} {shlex.quote(str(runner_path))} {shlex.quote(tmp_path)}",
    timeout=300,
)
# 结果从 {tmp_path}.result.json 文件读取，而非 stdout
result_file = Path(f"{tmp_path}.result.json")
response = json.loads(result_file.read_text())
```

#### runner.py 实现要点

- **复用 ToolLoader 的模块导入逻辑**：`_clear_conflicting_modules()`、虚拟 package 前缀、`sys.path` 注入
- **结果序列化兼容**：对 dict/list/float 使用 `_sanitize()` + JSON 序列化
- **结果写入文件**：结果 JSON 写入 `{input_path}.result.json`，不经 stdout（避免与技能工具的 print 混淆）
- **错误隔离**：所有异常 catch 后写入结果文件的 `error` + `traceback` 字段
- **InjectedToolArg 支持**：复用 `_injected_field_names()` 逻辑注入所有标记字段

#### 输入/输出协议

```
输入（JSON 文件 via sys.argv[1]）:
{
    "tool_path": "/abs/path/to/skill/tools.py",
    "tool_name": "my_tool",
    "arguments": {"arg1": "value1"},
    "injections": {"session_dir": "/abs/path/to/workspace/session_id"}
}

输出（{input_path}.result.json 文件）:
{
    "status": "ok" | "error",
    "result": <与现有 ToolLoader 输出格式一致>,
    "error": "error message",
    "traceback": "full traceback"
}
```

### 4. 内置工具改造（tools.py）

#### 改造策略

`make_builtin_tools()` 和 `make_planning_tools()` 新增 `sandbox: SandboxProtocol` 参数。

**关键原则：两层契约不可混淆**
- sandbox 方法返回结构化 dataclass（纯文件系统原语）
- 工具层接收后：格式化为 LLM 字符串 + 触发事件 + **agent 语义**（checksum 校验、唯一性检查等）

#### `_coerce_sandbox` 兼容层

支持旧代码传 `Path` 或 `SandboxProtocol`，**始终返回 resolved 绝对路径**：

```python
def _coerce_sandbox(sandbox_root, sandbox=None):
    if sandbox is not None:
        if isinstance(sandbox, Path):
            impl = LocalSandbox(sandbox)
            return impl.root, impl  # resolved 绝对路径
        return sandbox.root, sandbox
    if isinstance(sandbox_root, Path):
        impl = LocalSandbox(sandbox_root)
        return impl.root, impl  # resolved 绝对路径
    return sandbox_root.root, sandbox_root
```

#### Bash 前台改造

```python
# 前台：走 sandbox，cwd 使用 sandbox_impl.root
result = await sandbox.execute(command, timeout=timeout_sec, cwd=str(sandbox_impl.root))
return json.dumps({"exit_code": result.exit_code, "output": result.output})

# 后台：保持 BackgroundManager（需要进程句柄）
```

#### Read 改造

```python
# 纯文本 + 路径在 sandbox_root 内：走 sandbox
if p.is_relative_to(sandbox_root):
    result = await sandbox.read(str(p), offset=offset, limit=limit)
else:
    # skill-path fallback：直接文件系统读取，不走 sandbox
    content = p.read_text(...)
    result = ReadResult(content=..., checksum=..., total_lines=...)

# PDF/二进制保留在工具层直接处理
```

#### Edit 改造（agent 语义在工具层）

```python
# 1. 先读取文件做 agent 语义校验
current = await sandbox.read(file_path)
if current.checksum != expected_checksum:
    return "错误: 文件自上次读取后已被修改..."
# 2. 唯一性检查
if normalized.count(old_normalized) != 1:
    return "错误: ..."
# 3. 校验通过后才调用 sandbox.edit（纯文件系统替换）
result = await sandbox.edit(file_path, old_string, new_string)
# 4. 读取编辑后的文件获取 new_checksum
updated = await sandbox.read(file_path)
return f"已替换 ...字符。[checksum: {updated.checksum}]"
```

### 5. Engine 集成

```python
from blade_agent.core.sandbox import LocalSandbox, SandboxFactory

class Engine:
    def __init__(self, ..., sandbox_factory: SandboxFactory | None = None):
        self._sandbox_factory = sandbox_factory or (lambda root: LocalSandbox(root=root))
        self._sandboxes: dict[str, SandboxProtocol] = {}

    def _get_or_create_sandbox(self, session_id: str) -> SandboxProtocol:
        if session_id not in self._sandboxes:
            session_dir = self._workspace / session_id
            self._sandboxes[session_id] = self._sandbox_factory(session_dir)
        return self._sandboxes[session_id]

    async def delete_session(self, session_id):
        # ... 现有清理 ...
        if session_id in self._sandboxes:
            await self._sandboxes[session_id].stop()
            del self._sandboxes[session_id]
```

### 6. 不改造的部分

| 组件 | 原因 |
|------|------|
| BackgroundManager | 需要进程句柄做流式输出/kill，sandbox.execute() 无法满足 |
| `workspace:changed` 事件 | 保持现有"按工具名触发"逻辑，不引入精确判定 |
| ToolLoader | 保留现有代码，runner.py 复用其导入逻辑但独立运行 |

## 测试策略

用户明确要求 **单元测试完全覆盖**。

### test_sandbox_protocol.py
- `LocalSandbox` 满足 `isinstance(sb, SandboxProtocol)` 的 runtime_checkable
- 缺少方法的类不满足协议
- 所有结果类型 dataclass 可正确构造和访问

### test_sandbox_local.py（核心，覆盖 LocalSandbox 全部方法）

**execute():** 正常执行、超时（timed_out）、非零 exit code、输出截断、自定义 cwd/env

**read():** 正常读取 + checksum、offset/limit 分页、文件不存在、空文件、CRLF

**write():** 正常写入、自动创建父目录、覆盖已有文件、路径解析

**edit():** 正常替换、old_string 不存在（ValueError）、多次出现时替换第一个、CRLF 归一化

**ls():** 文件和子目录（目录在前）、空目录、不存在路径

**grep():** 固定字符串、正则、无匹配、递归子目录、跳过二进制文件

**glob():** 通配符、无匹配、嵌套目录

**_resolve() 路径解析：** 相对路径、绝对路径在 root 内、绝对路径在 root 外（ValueError）、`..` 穿越防护

**生命周期：** id 唯一性、root 正确、start()/stop() 无异常

### test_sandbox_runner.py
- 正常工具执行 + 结果文件 JSON
- 工具不存在 → error
- 工具抛异常 → error + traceback
- InjectedToolArg 注入
- 工具返回 dict/list/float 的序列化兼容
- 无效输入文件 → 错误

## 安全考虑

1. **路径越界**：LocalSandbox 的 `_resolve()` 严格限制在 root 内，外部路径拒绝访问（区别于旧版 `_resolve_path` 允许外部路径）
2. **命令注入**：runner.py 通过临时文件传参 + `shlex.quote` 保护路径参数
3. **崩溃隔离**：runner.py 在子进程执行，超时由 sandbox.execute() 保证
4. **结果解耦**：runner.py 结果通过 `.result.json` 文件传递，不经 stdout，避免技能工具 print 干扰
