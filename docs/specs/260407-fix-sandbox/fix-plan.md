# 沙盒修复计划（合并版）

> 综合 Claude 与 Codex 两份独立审查，经人工校正后合并。2026-04-07。

## 一、背景

当前 `host/` 下的新沙盒实现替代了旧 `zt/sandbox` 体系，但存在 **功能断裂、生命周期泄漏、实现层可靠性** 三类问题。其中功能断裂（skill tool 完全绕过 Docker）是最大的业务影响项，优先级高于所有容器泄漏和线程安全问题。

## 二、问题清单

| 编号 | 等级 | 问题 | 来源 |
|------|------|------|------|
| F1 | P0 | Skill tool 未进入 Docker 沙盒 | Codex |
| F2 | P0 | delete_session 不停止容器 → 泄漏 | 共识 |
| F3 | P0 | Engine._sandboxes 是死路径，应直接删除 | 共识+人工校正 |
| F4 | P0 | reap_orphans 调用链断裂（空实现） | Codex+人工校正 |
| F5 | P1 | 流式线程僵尸（阻塞读无法中断） | Claude |
| F6 | P1 | stop() 异常处理：先删再清 vs 先清再删 | Claude+人工校正 |
| F7 | P1 | 不健康容器移除失败被静默忽略 | Claude |
| F8 | P1 | 流式线程异常被吞没 | Claude |
| F9 | P1 | 路径驱动路由脆弱 | Codex |
| F10 | P1 | Skill session 覆盖逻辑绑定 context.cwd | Codex |
| F11 | P2 | runtime_for_session 竞态（无锁） | Claude |
| F12 | P2 | SandboxManager 透传冗余 | Claude |
| F13 | P2 | LocalSandboxProvider 50ms 轮询 | Claude |
| F14 | P2 | 依赖缓存不感知镜像更新 | Claude |
| F15 | P2 | container.reload() 无超时 | Claude |

---

## 三、P0 — 必须修复

### F1. Skill tool 实际没有进入 Docker 沙盒

**位置**:
- `host/src/blade_agent/host/execution/local.py:150` `run_skill_tool()`
- `host/src/blade_agent/host/tool_host/skill.py:210`

**现象**: `RunSkillTool` 的执行路径是：`SkillToolProvider` → `LangChainToolAdapter` → `SkillRunner` → `SessionExecutionRuntime.run_skill_tool()` → `LocalExecutionRuntime.run_skill_tool()`。最后一步直接用宿主 `sys.executable` 启动 `langchain_runner.py`，完全绕过了 `DockerSandboxProvider`。

**直接后果**:
- `SkillMeta.sandbox_type` 失效——声明 `python-data` 的 skill 并不会进入 `python-data` 容器
- `DockerSandboxProvider.install_requirements()` 无调用点——容器内依赖安装能力形同虚设
- `session_dir` 注入的是宿主路径，不是容器内路径
- Docker 模式下 skill tool 仍在宿主机执行，沙盒隔离的核心价值未生效

**修复方案**:
- 保留 `langchain_runner.py` 作为 runner 协议边界
- Docker 模式下，runner 进程改为在容器内启动：通过 `sandbox.execute()` 在容器中运行 `python3 -m langchain_runner <request.json>`（旧 `zt/sandbox` 分支已有此实现可参考）
- 明确要求继续保留 `langchain_runner.py` 作为 request/result 协议边界，不允许为了图快退回到 host 侧直接 import `tools.py` 执行业务逻辑
- skill 执行前调用 `sandbox.install_requirements(cache_key=..., sandbox_type=...)` 安装依赖
- `session_dir` 注入改为 `sandbox.container_session_dir`（Docker: `/workspace`，本地: 宿主路径）
- request/result 文件、`tools.py` 路径、依赖文件路径都必须使用容器可见路径；Docker 模式下禁止将宿主绝对路径直接注入 runner
- `tools.py`/`skill.py` 中的 `_skill_tool_path` 和 `_skill_dep_paths` 根据 `supports_deps_install()` 区分容器内外路径

**验证**:
- Docker 模式下 `RunSkillTool` 的 Python 解释器来自容器镜像
- `sandbox_type: python-data` 的 skill 命中 `python-data` 容器
- `requirements.txt` 在容器中安装成功
- `session_dir` 在容器内拿到 `/workspace` 而非宿主路径

---

### F2. delete_session 不停止容器 → 泄漏

**位置**: `engine.py` `delete_session()`

**现象**: 删除 session 时只 pop 内存索引，不调用 sandbox/provider 的 `stop()`。容器继续运行。

**修复方案**:
- 明确异步边界，二选一后统一实现：
  - 方案 A：将 `SessionExecutionRuntime.drop_session()` 改为异步 `async def`
  - 方案 B：保留同步 `drop_session()`，新增 `async def close_session(...)` / `drop_session_async(...)` 承担资源释放
- 真正的释放链路必须做到：先 `background_manager.stop_all()`，再 `await sandbox_manager.stop()`
- `Engine.delete_session()` 通过 `drop_session()` 触发完整清理链
- 不允许继续保留“同步删除 session 元数据，但异步容器释放无人负责”的半截状态

**验证**: 删除 session 后 `docker ps --filter label=blade.session_id=<id>` 返回空。

---

### F3. Engine._sandboxes 是死路径，应直接删除

**位置**:
- `engine.py:295` `_get_or_create_sandbox()`（无调用点）
- `engine.py:138` `_sandboxes` 字典
- `engine.py:139` `_sandbox_creation_locks` 字典

**现象**: `Engine._get_or_create_sandbox()` 当前没有任何调用点。真正创建 session 级 sandbox 的是 `SessionExecutionRuntime.runtime_for_session()`（`session_runtime.py:48`）。Engine 侧的 `_sandboxes`、`_sandbox_creation_locks`、`_sandbox_manager` 都是残留代码，不承载真实执行。

**修复方案**（不是"A/B 二选一"，而是直接清理）:
1. 删除 `Engine._sandboxes`、`_sandbox_creation_locks`
2. 删除 `Engine._get_or_create_sandbox()`
3. 删除 `Engine._sandbox_manager`（当前它不承载真实执行，也不承载必须保留的全局职责）
4. 明确 `SessionExecutionRuntime` 为唯一 session sandbox 持有者
5. Engine 只保留 provider factory 和 `reap_sandbox_orphans()` 全局入口

**验证**: session 级 sandbox 只在一个地方创建、一个地方停止。

---

### F4. reap_orphans 调用链断裂

**位置**:
- `server/src/blade_agent/server/app.py:112` — 启动时调用 `get_engine().reap_sandbox_orphans()`
- `host/src/blade_agent/host/engine.py:691` — `reap_sandbox_orphans()` 直接 `return None`

**现象**: Server 启动链路已经会调用 `Engine.reap_sandbox_orphans()`，**问题不在"没有调用"，而在调用链被打成了空实现**。`engine.py:691` 直接 return None，导致 `DockerSandboxProvider.reap_orphans()` 永远不会被触发。

**修复方案**:
1. 恢复 `Engine.reap_sandbox_orphans()` 的实现：`sandbox_enabled=False` 时 no-op，`sandbox_enabled=True` 时委托到 `DockerSandboxProvider.reap_orphans(image_prefix=..., timeout_sec=...)`
2. 该方法不应依赖任何 session 级 sandbox 对象是否已创建
3. 恢复后再评估是否需要周期性 reap（当前启动时一次可能就够）

**验证**:
- 服务重启后超时 orphan 容器在启动阶段被回收
- Docker API 瞬态错误只记录日志，不阻塞启动

---

## 四、P1 — 应当修复

### F5. 流式线程僵尸

**位置**: `docker.py` `_exec_stream_internal()` 的 `_consume_stream` 线程

**现象**: 后台线程读取 Docker generator 时如果 generator 阻塞在网络 I/O 上，`cancelled` 标志无法中断阻塞的 `next(generator)` 调用。Finally 块中 5 秒等待超时后线程被放弃但仍在运行。

**修复方案**: 组合两个手段：
1. 已有的 server-side `timeout` 命令确保容器侧进程会终止
2. `_close_docker_stream()` 中关闭底层 response 连接，强制中断阻塞的 generator

```python
def _close_docker_stream(stream: Any) -> None:
    try:
        if hasattr(stream, '_response'):
            stream._response.close()
        stream.close()
    except Exception:
        pass
```

**验证**: 超时命令在 timeout 后线程应在 2 秒内退出。

---

### F6. stop() 异常处理顺序

**位置**: `docker.py` `stop()`

**现象**: 如果 `container.remove(force=True)` 抛异常，容器状态如何处理需要仔细考虑。

**正确顺序**（此前 Claude 计划的建议方向有误，此处纠正）:
- **先尝试删容器，删除成功后再清状态**
- **删除失败则保留状态**，交给后续 `reap_orphans()` 或显式重试处理
- 不能先 pop 再 remove——否则 remove 失败后 provider 丢失对泄漏容器的跟踪

```python
for sandbox_type in list(self._containers):
    container = self._containers[sandbox_type]
    try:
        await _to_thread(container.remove, force=True)
    except Exception as exc:
        logger.warning("移除容器失败 %s: %s，保留跟踪等待 reap", sandbox_type, exc)
        continue  # 保留在 _containers 中，不清状态
    # 只有 remove 成功才清理
    del self._containers[sandbox_type]
    self._deps_installed = {t for t in self._deps_installed if t[1] != sandbox_type}
```

---

### F7. 不健康容器移除失败被静默忽略

**位置**: `docker.py` `_ensure_container()` 健康检查分支

**现象**: 健康检查发现容器不健康后尝试移除，如果移除失败（`except Exception: pass`），容器既存在于 Docker 又不存在于 `_containers` 字典，成为"幽灵容器"。只有 reap_orphans 能清理，但前提是 F4 先修好。

**修复**:
- 移除失败时必须 `log warning` 并记录 container id 以便诊断
- 删除失败时必须保留 provider 内状态，不得提前清理：
  - `_containers`
  - `_container_ids`
  - `_deps_installed` 中对应该容器的条目
- 后续由 `reap_orphans()` 或显式重试处理，不能把失败容器变成“未跟踪但仍存在”的幽灵容器

---

### F8. 流式线程异常被吞没

**位置**: `docker.py` `_consume_stream` 线程

**现象**: 后台线程中的异常仅 log warning，不传递给调用方。调用方认为流正常结束。

**修复**: 线程异常时向 queue 推送 error chunk：
```python
except Exception as exc:
    logger.warning("读取流失败: %s", exc)
    loop.call_soon_threadsafe(
        queue.put_nowait,
        SandboxExecChunk(kind="stderr", data=f"Stream error: {exc}")
    )
```

---

### F9. 路径驱动路由脆弱

**位置**: `session_runtime.py` `_session_id_from_path()` / `_runtime_for_path()`

**现象**: `SessionExecutionRuntime` 用 `cwd/path/session_dir` 反推 session id，而不是显式按 session_id 路由。工具调用是否命中正确 runtime 完全依赖路径规范化是否正确。

**修复方案**:
- `ExecutionRuntime` 的 host 侧接口显式传入 `session_id`
- `runtime_for_session(session_id)` 成为主入口
- `_session_id_from_path()` / `_runtime_for_path()` 退化为兼容方法或删除

---

### F10. Skill session 覆盖逻辑绑定 context.cwd

**位置**: `tool_host/skill.py` `SkillToolProvider`

**现象**: session skill 查找通过 `Path(context.cwd)` 定位 session 根目录，再回退到全局 registry。如果 `context.cwd` 变化，session skill 优先级可能静默失效。

**修复方案**:
- 在 `ToolCallContext` 中显式传入 session 根目录或 session_id
- `_find_session_skill()` 基于 session 根目录查找 `.agent/skills`
- `cwd` 只表示工具执行工作目录，不承担 skill 覆盖解析职责

---

## 五、P2 — 建议优化

### F11. runtime_for_session 竞态

**位置**: `session_runtime.py:48`

**现象**: `_runtimes` 字典的 check-then-act 没有锁保护。两个并发请求可能为同一 session 创建两个 runtime。

**修复**: 添加 per-session asyncio.Lock。

> 注：此问题确实存在，但业务影响低于 F1-F4。放在 P2 而非 P1。

---

### F12. SandboxManager 透传冗余

104 行代码全部是委托方法，没有独立逻辑。建议合并到 `LocalExecutionRuntime`，直接持有 `Sandbox` 实例。

### F13. LocalSandboxProvider 50ms 轮询

`asyncio.wait_for(queue.get(), timeout=0.05)` 每秒 20 次空循环。建议改用 `asyncio.Event` 信号机制。

### F14. 依赖缓存不感知镜像更新

缓存 key `(container_id, sandbox_type, cache_key)` 不含镜像 digest。镜像重建后旧缓存不失效。

### F15. container.reload() 无超时

Docker daemon 响应慢时可能长时间阻塞。建议包装为 `asyncio.wait_for(..., timeout=10)`。

---

## 六、实施顺序

```
Phase 1 — 修复功能断裂（最高优先级）
├── F1. Skill tool 接入 Docker 沙盒
├── F4. 恢复 Engine.reap_sandbox_orphans() 实现
├── F2. delete_session 加 sandbox.stop()
└── F3. 删除 Engine._sandboxes 死路径，统一生命周期

Phase 2 — 加固可靠性
├── F5. 流式线程僵尸修复
├── F6. stop() 异常处理顺序修正
├── F7. 不健康容器移除失败处理
├── F8. 流式线程异常传递
├── F9. 路径驱动改 session_id 驱动
└── F10. Skill session 覆盖解耦 cwd

Phase 3 — 优化
├── F11. runtime_for_session 加锁
├── F12. 合并 SandboxManager
├── F13. 消除轮询
├── F14. 镜像 digest 缓存
└── F15. reload 超时保护
```

---

## 七、验证清单

### 功能闭环
- [ ] Docker 模式下 `RunSkillTool` 的 Python 解释器来自容器镜像
- [ ] `sandbox_type: python-data` 的 skill 命中 `python-data` 容器
- [ ] `requirements.txt` 在容器中安装成功
- [ ] `session_dir` 在容器内拿到 `/workspace` 而非宿主路径

### 生命周期
- [ ] 删除 session 后 `docker ps --filter label=blade.session_id=<id>` 返回空
- [ ] 服务重启后超时 orphan 容器在启动阶段被回收
- [ ] 同一 session 全生命周期只创建一个 Sandbox 实例
- [ ] `Engine._sandboxes` / `_get_or_create_sandbox()` 已删除

### 可靠性
- [ ] 超时命令后线程在 2 秒内退出
- [ ] `stop()` 失败后容器仍被跟踪，等待 reap
- [ ] 流式读取中途异常，调用方收到 error chunk
- [ ] 并发创建同一 session 的 runtime 不会产生重复实例

### 路由正确性
- [ ] session skill 覆盖 builtin skill
- [ ] 不同 session 的同名 skill 不串
- [ ] skill 查找不依赖 cwd 偶然正确

## 八、不在本轮处理

- 重新引入交互式 CLI 工具
- 新增更多 sandbox_type 镜像
- Docker provider 性能优化（如异步 docker-py）
- 前端沙盒状态 UI 可视化

这些在核心功能闭环和生命周期修好之后再考虑。
