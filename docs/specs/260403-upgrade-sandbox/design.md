# 技术设计：Docker 沙盒统一到 SandboxProvider Protocol

## 背景

`zt/sandbox` 分支实现了 Docker 容器沙盒（`SandboxHandle` + `SandboxManager`），但它与 main 分支已有的 `SandboxProvider` Protocol 体系平行，导致：

- `tools.py` 膨胀：Bash 工具和 Skill 工具各有两套实现分支（`if sandbox_manager` → Docker 路径 / else → 本地路径）
- Engine 持有两套生命周期：`_sandboxes: dict[str, Sandbox]` + `_sandbox_manager: SandboxManager | None`
- 数据模型重复：`SandboxExecResult`（Docker）vs `ExecuteResult`（Protocol）
- Docker 独有功能（交互式 CLI、依赖安装、流式输出）无法通过统一接口暴露

## 设计目标

用 `DockerSandboxProvider`（实现 `SandboxProvider` Protocol）替换 Handle/Manager 体系：

1. **工具工厂只依赖 `Sandbox`** — 不直接依赖 Docker provider 类型，通过 capability 协议访问扩展能力
2. **Engine 只有一个沙盒入口** — `_sandboxes` + `_sandbox_provider_factory`，没有 `_sandbox_manager`
3. **Protocol 升级** — 在 `protocol.py` 中添加 capability 子协议，支持流式输出、交互式执行等扩展能力
4. **多 sandbox_type 支持** — `DockerSandboxProvider` 作为单 session 的 sandbox runtime manager，内部管理多个容器（按 `sandbox_type` 区分）
5. **保持懒创建语义** — `Sandbox.start()` / `Engine.create_session()` 只做 provider 级准备，不预创建任何容器；首次真正执行命令时才创建对应 `sandbox_type` 的容器

## 架构

```mermaid
graph TD
    Engine -->|sandbox_provider_factory| Factory["factory(root: Path)"]
    Factory -->|SANDBOX_ENABLED=true| Docker[DockerSandboxProvider]
    Factory -->|SANDBOX_ENABLED=false| Local[LocalSandboxProvider]
    Docker -->|实现| Protocol[SandboxProvider Protocol]
    Local -->|实现| Protocol
    Docker -.->|实现| StreamingCap[StreamingProvider]
    Docker -.->|实现| InteractiveCap[InteractiveProvider]

    Protocol --> Sandbox[Sandbox 包装层]
    Sandbox -->|传递| Tools[所有工具工厂]

    subgraph "Sandbox 包装层（共享逻辑）"
        Sandbox
        PathResolve[路径解析 + 越界校验]
        GrepGlob[grep/glob — 宿主侧]
        EditChecksum[edit + checksum 校验]
        ReadPagination[read 分页]
        StreamDelegate["execute_stream() — 委托 StreamingProvider"]
        InteractiveDelegate["exec_interactive() — 委托 InteractiveProvider"]
    end

    subgraph "DockerSandboxProvider 内部"
        ContainerPool["容器池: dict[sandbox_type, Container]"]
        BindMount[bind mount: workspace + skills]
        ExecCmd[execute_command → docker exec]
        FileIO[read/write/ls → 宿主侧 bind mount]
        StreamEvents[流式输出 + sandbox:exec:delta 事件]
        Interactive[exec_interactive — InteractiveProvider]
        InstallDeps[install_requirements — 依赖安装]
        ReapOrphans[reap_orphans — 静态方法]
    end
```

## 核心设计决策

### 1. Capability-based Protocol 扩展

不使用 `isinstance(provider, DockerSandboxProvider)` 检查，而是在 `protocol.py` 中定义 capability 子协议：

```python
# protocol.py 新增

@runtime_checkable
class StreamingProvider(Protocol):
    """支持流式命令输出的 provider。"""
    async def execute_stream(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]: ...

@runtime_checkable
class InteractiveProvider(Protocol):
    """支持交互式 CLI 会话的 provider。"""
    async def exec_interactive(
        self,
        command: str,
        *,
        cwd: str | None = None,
        timeout: float = 300,
    ) -> InteractiveSession: ...

@runtime_checkable
class DepsInstallProvider(Protocol):
    """支持容器内依赖安装的 provider。"""
    async def install_requirements(
        self,
        *,
        cache_key: str,
        sandbox_type: str = "default",
        requirements_path: str | None = None,
        pyproject_path: str | None = None,
        inline_packages: list[str] | None = None,
    ) -> None: ...
```

**Sandbox 包装层**在 `sandbox.py` 中添加对应的委托方法：

```python
class Sandbox:
    def supports_streaming(self) -> bool:
        return isinstance(self._provider, StreamingProvider)

    def supports_interactive(self) -> bool:
        return isinstance(self._provider, InteractiveProvider)

    def supports_deps_install(self) -> bool:
        return isinstance(self._provider, DepsInstallProvider)

    async def execute_stream(self, command, *, cwd, timeout, env=None,
                             sandbox_type="default"):
        """流式执行命令。不支持时 fallback 到 execute() 包装为单 chunk。"""
        if isinstance(self._provider, StreamingProvider):
            async for chunk in self._provider.execute_stream(
                command, cwd=cwd, timeout=timeout, env=env,
                sandbox_type=sandbox_type,
            ):
                yield chunk
        else:
            result = await self.execute(command, cwd=cwd, timeout=timeout, env=env,
                                        sandbox_type=sandbox_type)
            yield SandboxExecChunk(kind="stdout", data=result.output)
            yield SandboxExecChunk(kind="end", exit_code=result.exit_code, ...)

    async def exec_interactive(self, command, *, cwd=None, timeout=300):
        """交互式执行。不支持时抛出 NotImplementedError。"""
        if not isinstance(self._provider, InteractiveProvider):
            raise NotImplementedError("Provider does not support interactive execution")
        return await self._provider.exec_interactive(command, cwd=cwd, timeout=timeout)

    async def install_requirements(self, *, cache_key: str, sandbox_type="default", **kwargs):
        """依赖安装。不支持时抛出 NotImplementedError。"""
        if not isinstance(self._provider, DepsInstallProvider):
            raise NotImplementedError("Provider does not support dependency installation")
        return await self._provider.install_requirements(
            cache_key=cache_key,
            sandbox_type=sandbox_type,
            **kwargs,
        )
```

这样工具工厂只通过 `Sandbox` 暴露的能力方法做分派：

- `sandbox.supports_streaming()` + `sandbox.execute_stream()`
- `sandbox.supports_interactive()` + `sandbox.exec_interactive()`
- `sandbox.supports_deps_install()` + `sandbox.install_requirements()`

实现阶段禁止：

- `isinstance(provider, DockerSandboxProvider)` 这类具体类型判断
- 通过 `sandbox._provider` 访问 provider 私有能力

### 2. 多 sandbox_type 与容器池

`DockerSandboxProvider` 作为单 session 的 sandbox runtime manager，内部按 `sandbox_type` 管理多个容器：

```python
class DockerSandboxProvider:
    def __init__(self, root, *, image_prefix="blade-sandbox", ...):
        self._containers: dict[str, Container] = {}  # sandbox_type → Container
        self._container_locks: dict[str, asyncio.Lock] = {}
        self._container_ids: dict[str, str] = {}  # sandbox_type → 当前容器 id
        self._deps_installed: set[tuple[str, str, str]] = set()
        # (container_id, sandbox_type, dir_name)

    async def _ensure_container(self, sandbox_type: str = "default") -> Container:
        """获取或创建指定类型的容器。"""
        lock = self._container_locks.setdefault(sandbox_type, asyncio.Lock())
        async with lock:
            container = self._containers.get(sandbox_type)
            if container is None or not await self._is_healthy(container):
                container = await self._create_container(sandbox_type)
                self._containers[sandbox_type] = container
            container_id = container.id
            previous_id = self._container_ids.get(sandbox_type)
            if previous_id is not None and previous_id != container_id:
                # 容器代际变化，清除旧实例上的依赖缓存
                self._deps_installed = {
                    (cid, t, d)
                    for cid, t, d in self._deps_installed
                    if not (t == sandbox_type and cid != container_id)
                }
            self._container_ids[sandbox_type] = container_id
            return container
```

**execute_command 的 sandbox_type**：

`SandboxProvider` Protocol 的 `execute_command` 签名只有 `command, cwd, timeout, env`。为支持多类型容器，有两个选项：

- **方案 A**：在 `execute_command` 签名中添加 `sandbox_type` 参数（需改 Protocol）
- **方案 B**：默认类型走 `execute_command`，指定类型走扩展方法

**选择方案 A**：在 Protocol 的 `execute_command` 中添加 `sandbox_type: str = "default"` 可选参数。对 `LocalSandboxProvider` 来说此参数被忽略（本地无容器概念）。这比方案 B 更简洁，避免工具工厂需要区分两条执行路径。

```python
# protocol.py 修改
class SandboxProvider(Protocol):
    async def execute_command(
        self,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",  # 新增
    ) -> ExecuteResult: ...
```

相应地，`Sandbox` 包装层的 `execute()` 方法也透传 `sandbox_type`：

```python
# sandbox.py 修改
class Sandbox:
    async def execute(self, command, *, cwd=".", timeout=120, env=None,
                      sandbox_type: str = "default") -> ExecuteResult:
        resolved_cwd = self.resolve_path(cwd)
        return await self._provider.execute_command(
            command, cwd=str(resolved_cwd), timeout=timeout, env=env,
            sandbox_type=sandbox_type,
        )
```

### 3. 文件 I/O 走宿主侧

`read_file`、`write_file`、`list_directory` 通过 bind mount 在宿主侧直接操作（与 `LocalSandboxProvider` 相同）。理由：

- `Sandbox` 包装层的 `grep`/`glob` 已在宿主侧执行
- 避免为文件操作走 `docker exec`，减少延迟
- 代码复用：直接委托给 `LocalSandboxProvider` 实例

### 4. `execute_command` 内部流式 + 事件旁路

`execute_command()` 满足 Protocol 契约（返回完整 `ExecuteResult`），同时在执行过程中通过 `event_handler` emit `sandbox:exec:delta` 事件，供 TUI/Web 实时展示：

```python
async def execute_command(self, command, *, cwd, timeout, env=None,
                          sandbox_type="default") -> ExecuteResult:
    container = await self._ensure_container(sandbox_type)
    container_cwd = f"/workspace/{cwd}" if cwd != "." else "/workspace"
    output_parts = []

    async for chunk in self._exec_stream_internal(container, command, cwd=container_cwd, ...):
        if chunk.kind in ("stdout", "stderr"):
            output_parts.append(chunk.data)
            emit(
                self._event_handler,
                "sandbox:exec:delta",
                self._session_id,
                data=chunk.data,
                stream=chunk.kind,
                loop_name=loop_name,
                tool_call_id=tool_call_id,
            )
        elif chunk.kind == "end":
            exit_code, timed_out = chunk.exit_code, chunk.timed_out

    output = "".join(output_parts)
    truncated = len(output.encode()) > self._max_output_bytes
    if truncated:
        output = output[:self._max_output_bytes] + "\n... (truncated)"

    # exec 完成且成功与容器通信后写入持久化心跳
    asyncio.create_task(self._persist_heartbeat(container))

    return ExecuteResult(output=output, exit_code=exit_code,
                         truncated=truncated, timed_out=timed_out)
```

### 5. 工厂闭包传递 Docker 配置

`SandboxProviderFactory = Callable[[Path], SandboxProvider]` 签名只接受 `root: Path`。Docker 的额外配置通过闭包捕获：

```python
# Engine.__init__
if config.sandbox_enabled:
    engine_ref = self
    def _docker_factory(root: Path) -> DockerSandboxProvider:
        return DockerSandboxProvider(
            root=root,
            image_prefix=config.sandbox_image_prefix,
            event_handler=engine_ref._event_handler,
            session_id="",  # 由 _get_or_create_sandbox 设置
            skills_root=engine_ref._skills_path,
            config=SandboxConfig(...),
        )
    self._sandbox_provider_factory = _docker_factory
```

`event_handler` 通过 `engine_ref` 间接引用，确保 `set_event_handler()` 后新的 handler 被使用。对已创建的 provider 实例，遍历 `_sandboxes` 更新 `event_handler` 属性。

这里的关键约束不是“只有 `ensure_container()` 才会写心跳”，而是**每次 exec 完成且成功与容器通信后都要持久化 heartbeat**。这样即使：

- 命令退出码非 0
- 调用路径走 provider 内部的 cached 快路径
- 用户正在反复调试失败命令

orphan 回收仍然能看到最新活动时间。

对交互式 CLI，会话存活期间也需要周期性或按输入/输出事件刷新 heartbeat，不能只在会话结束时一次性写回。

### 6. 每个 Provider 实例管理一个 session 的多个容器

不再有 `SandboxManager` 的全局缓存。每个 `DockerSandboxProvider` 实例对应一个 session，内部维护 `dict[str, Container]`（sandbox_type → container）。Engine 已有的 `_sandboxes: dict[str, Sandbox]` 提供 per-session 缓存。

**多 sandbox_type 调用链路**：
1. Skill 的 `SkillMeta.sandbox_type` 从 SKILL.md frontmatter 解析
2. skill 解析顺序为：`session_dir/.agent/skills/<dir_name>` 优先，其次才是共享 `skills_path/<dir_name>`；session copy 必须覆盖 builtin 版本
3. `RunSkillTool_impl` 中取得 `sandbox_type`，传给 `sandbox.execute(command, sandbox_type=sandbox_type)`
4. `Sandbox.execute()` 透传 `sandbox_type` 给 `provider.execute_command()`
5. `DockerSandboxProvider.execute_command()` 调用 `_ensure_container(sandbox_type)` 获取对应容器
6. Bash 工具始终使用默认的 `sandbox_type="default"`

### 7. 心跳与 Orphan 回收

- **心跳写入**：每次成功执行命令后都写入容器内 `/tmp/.blade_last_active`；cached 快路径不能绕过持久化心跳
- **Orphan 扫描**：`DockerSandboxProvider.reap_orphans()` 静态方法，按 `blade.session_id` label 扫描
- **分层判断**：心跳文件 → label 时间戳 → 保护窗口（创建后 5 分钟内不回收 running 容器）
- **降级策略**：
  - 瞬态 `reload()` / `exec_run()` 失败不能立即把活容器判定为已死
  - `running` 容器心跳文件缺失时不能直接视为“刚活跃”，避免 orphan 永久泄漏
  - `running` 容器心跳文件缺失时也不能直接按旧 label 立刻回收，必须叠加保护窗口
- **Session 删除**：`Engine.delete_session()` 已有 `sandbox.stop()` 调用，`stop()` 内部遍历所有容器执行 `container.remove(force=True)`

### 8. 依赖安装记忆

`DockerSandboxProvider` 实例上维护依赖安装记忆，但缓存键必须同时绑定容器身份和 skill 身份，而不是只看 `sandbox_type`：

- 正确形式：`(container_id, sandbox_type, cache_key)`
- 错误形式：仅 `(sandbox_type, dir_name)` 或仅 `(container_id, sandbox_type)`

其中 `cache_key` 必须由上层显式传入，而不是由 provider 猜测。推荐形态：

- builtin skill：`builtin:<dir_name>`
- session skill：`session:<dir_name>`
- 非 skill 的 inline packages：调用方自定义稳定 key

这样当容器在 turn 之间被重建时，新容器不会误命中旧依赖缓存；当 session skill 与 builtin skill 同名时，也不会串缓存。容器代际变化由 `_container_ids[sandbox_type]` 检测，并在 `_ensure_container()` 中同步清理旧实例缓存。

## `DockerSandboxProvider` 类定义

```python
class DockerSandboxProvider:
    """Docker 容器沙盒，实现 SandboxProvider + StreamingProvider + InteractiveProvider + DepsInstallProvider。
    
    每个实例对应一个 session，内部按 sandbox_type 管理多个容器。
    """

    def __init__(
        self,
        root: Path,                                  # 宿主 workspace（bind mount 到 /workspace）
        *,
        image_prefix: str = "blade-sandbox",         # 镜像前缀，实际镜像为 {prefix}:{sandbox_type}
        event_handler: EventHandler | None = None,
        session_id: str = "",
        skills_root: Path | None = None,             # 只读挂载到 /opt/blade/skills
        max_output_bytes: int = 100 * 1024,
        config: SandboxConfig | None = None,         # 环境变量透传前缀等
    ) -> None: ...

    # ---- SandboxProvider Protocol ----
    @property
    def id(self) -> str: ...                         # 首个容器的 short_id 或 UUID
    @property
    def root(self) -> Path: ...

    async def execute_command(self, command, *, cwd, timeout, env=None,
                              sandbox_type="default") -> ExecuteResult: ...
    async def read_file(self, path) -> str: ...      # 委托 LocalSandboxProvider
    async def write_file(self, path, content) -> None: ...
    async def list_directory(self, path=".") -> list[LsEntry]: ...
    async def start(self) -> None: ...               # 只做 provider 级准备，不预创建容器
    async def stop(self) -> None: ...                # 移除所有容器

    # ---- StreamingProvider ----
    async def execute_stream(self, command, *, cwd, timeout, env=None,
                             sandbox_type="default") -> AsyncIterator[SandboxExecChunk]: ...

    # ---- InteractiveProvider ----
    async def exec_interactive(self, command, *, cwd=None, timeout=300) -> InteractiveSession: ...

    # ---- DepsInstallProvider ----
    async def install_requirements(self, *, cache_key: str, sandbox_type="default", ...) -> None: ...

    # ---- 内部方法 ----
    async def _ensure_container(self, sandbox_type="default") -> Container: ...
    async def _create_container(self, sandbox_type: str) -> Container: ...
    async def _exec_stream_internal(self, container, command, ...) -> AsyncIterator[SandboxExecChunk]: ...
    async def _persist_heartbeat(self, container) -> None: ...
    async def _is_healthy(self, container) -> bool: ...

    # ---- 类级别 ----
    @staticmethod
    async def reap_orphans(*, timeout_sec=1800, grace_period_sec=300) -> None: ...
```

## 文件变更清单

### 新建

| 文件 | 说明 |
|------|------|
| `core/src/blade_agent/core/sandbox/docker_sandbox.py` | `DockerSandboxProvider` 实现 |

### 修改

| 文件 | 变更 |
|------|------|
| `core/src/blade_agent/core/sandbox/protocol.py` | 添加 `StreamingProvider`、`InteractiveProvider`、`DepsInstallProvider` 子协议；`execute_command` 添加 `sandbox_type` 参数 |
| `core/src/blade_agent/core/sandbox/sandbox.py` | 添加 `execute_stream()`、`exec_interactive()`、`install_requirements()`、`supports_*()` 委托方法；`execute()` 透传 `sandbox_type` |
| `core/src/blade_agent/core/sandbox/local_sandbox.py` | `execute_command` 签名添加 `sandbox_type` 参数（忽略） |
| `core/src/blade_agent/core/sandbox/__init__.py` | 导出 `DockerSandboxProvider` 和新协议类型 |
| `core/src/blade_agent/core/sandbox/models.py` | 移除 `SandboxExecResult`（改用 `ExecuteResult`），保留其余类型 |
| `core/src/blade_agent/core/config.py` | 添加 `sandbox_enabled: bool`、`sandbox_image_prefix: str` 字段 |
| `core/src/blade_agent/core/engine.py` | 工厂选择、`set_event_handler` 传播、`reap_sandbox_orphans()` 方法 |
| `core/src/blade_agent/core/executor/tools.py` | InteractiveBash 条件注册（`sandbox.supports_interactive()`）；skill deps 安装钩子（`sandbox.supports_deps_install()`）；`sandbox.execute()` 传递 `sandbox_type` |
| `server/src/blade_agent/server/app.py` | `_lifespan` 中调用 `reap_sandbox_orphans` |

### 保留不变

| 文件 | 理由 |
|------|------|
| `langchain_runner.py` | skill 执行器不改 |

## 与现有方案的对比

| 维度 | Handle/Manager（zt/sandbox 分支） | DockerSandboxProvider（本方案） |
|------|-----------------------------------|-------------------------------|
| 工具工厂改动 | 所有工厂都有 `if sandbox_manager` 分支 | 只依赖 `Sandbox`，通过 capability 判断 |
| Engine 复杂度 | 双重生命周期（_sandboxes + _sandbox_manager） | 单一 `_sandboxes` |
| 数据模型 | 新增 `SandboxExecResult` | 复用 `ExecuteResult` |
| 文件 I/O | docker exec | 宿主侧 bind mount |
| 流式输出 | 工具层单独实现 `_bash_in_sandbox_stream` | Protocol 层 `StreamingProvider` |
| 交互式执行 | 工具层直接调用 Handle | Protocol 层 `InteractiveProvider` |
| 多容器类型 | Manager 全局缓存 `(session_id, type)` | Provider 实例内部管理 `dict[type, Container]` |
| Deps 缓存 | 全局 dict，需手动按 session 分桶 | provider 实例内维护，并绑定容器身份 |

## 安全考虑

- 容器内命令通过 `docker exec` 执行，与宿主进程隔离
- bind mount 限制为 workspace 目录（读写）和 skills 目录（只读）
- 环境变量透传使用白名单前缀，不透传 API key / token / secret
- 路径越界由 `Sandbox` 包装层的 `resolve_path()` 统一防护
- 拒绝 symlink 挂载点，防止容器逃逸
