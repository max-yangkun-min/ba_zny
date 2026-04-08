# 实施计划

基于 [fix-plan.md](fix-plan.md) 拆分的具体任务。按 Phase 顺序执行，Phase 内按编号顺序。

---

## Phase 1 — 修复功能断裂

- [ ] 1. **[F1] Skill tool 接入 Docker 沙盒 — runner 执行路径改造**
  - 在 `LocalExecutionRuntime.run_skill_tool()` 中区分本地/Docker 模式
  - Docker 模式：通过 `sandbox.execute()` 在容器内运行 `python3 -m langchain_runner <request.json>`，不再用宿主 `sys.executable`
  - 本地模式：保持现有 `sys.executable` 行为不变
  - 继续保留 `langchain_runner.py` 作为 request/result 协议边界，禁止在 host 侧直接 import `tools.py`
  - 参考旧 `zt/sandbox` 分支的 `_run_runner()` 实现
  - _需求：F1_

- [ ] 2. **[F1] Skill tool 接入 Docker 沙盒 — 路径注入修正**
  - `session_dir` 注入改为 `sandbox.container_session_dir`（Docker: `/workspace`，本地: 宿主路径）
  - `_skill_tool_path()` 根据 `supports_deps_install()` 区分：Docker 用 `/opt/blade/skills/<name>/tools.py`，本地用宿主绝对路径
  - `_skill_dep_paths()` 同样区分容器内外路径
  - request/result 文件路径在 Docker 模式下必须使用容器可见路径
  - 禁止将宿主绝对路径注入 runner
  - _需求：F1_

- [ ] 3. **[F1] Skill tool 接入 Docker 沙盒 — 依赖安装接入**
  - skill 执行前调用 `sandbox.install_requirements(cache_key=..., sandbox_type=...)`
  - `sandbox_type` 从 `SkillMeta.sandbox_type` 获取，透传到 provider 的容器选择
  - `cache_key` 基于 `(source_root, dir_name)` 构建
  - 支持 `requirements.txt`、`pyproject.toml`、`inline_packages` 三种依赖声明
  - _需求：F1_

- [ ] 4. **[F1] Skill tool Docker 执行验证测试**
  - 新增集成测试：Docker 模式下 `RunSkillTool` 的解释器来自容器镜像
  - 新增集成测试：`sandbox_type: python-data` 的 skill 命中 `python-data` 容器
  - 新增集成测试：`requirements.txt` 在容器中安装成功
  - 新增单元测试：`session_dir` 在 Docker 模式下注入 `/workspace`，本地模式注入宿主路径
  - _需求：F1_

- [ ] 5. **[F4] 恢复 Engine.reap_sandbox_orphans() 实现**
  - `engine.py` 中 `reap_sandbox_orphans()` 从空实现改为：`sandbox_enabled=False` 时 no-op，`sandbox_enabled=True` 时委托到 `DockerSandboxProvider.reap_orphans(image_prefix=..., timeout_sec=...)`
  - 不依赖任何 session 级 sandbox 对象
  - Docker API 瞬态错误只记录日志，不阻塞启动
  - 确认 `server/app.py` 启动链路已经调用此方法（已有，无需改动）
  - 恢复后评估是否需要周期性 reap（可作为 follow-up）
  - _需求：F4_

- [ ] 6. **[F2] delete_session 加 sandbox.stop() — 异步边界统一**
  - 确定异步方案：将 `SessionExecutionRuntime.drop_session()` 改为 `async def`，或新增 `async def drop_session_async()`
  - 释放链路：先 `background_manager.stop_all()`，再 `await sandbox_manager.stop()`
  - `Engine.delete_session()` 通过上述方法触发完整清理
  - 消除"同步删除元数据、异步释放无人负责"的半截状态
  - _需求：F2_

- [ ] 7. **[F2] delete_session 容器清理验证测试**
  - 新增测试：删除 session 后 `docker ps --filter label=blade.session_id=<id>` 返回空
  - 新增测试：delete_session 调用 sandbox.stop()（mock 验证）
  - 新增测试：并发 delete 同一 session 不会异常
  - _需求：F2_

- [ ] 8. **[F3] 删除 Engine 中的死路径代码**
  - 删除 `Engine._sandboxes` 字典
  - 删除 `Engine._sandbox_creation_locks` 字典
  - 删除 `Engine._get_or_create_sandbox()` 方法
  - 删除 `Engine._sandbox_manager`（确认无全局职责后）
  - 清理相关 import 和初始化代码
  - 确认 `SessionExecutionRuntime` 为唯一 session sandbox 持有者
  - 确认删除后无引用残留（grep 验证）
  - _需求：F3_

---

## Phase 2 — 加固可靠性

- [ ] 9. **[F5] 修复流式线程僵尸**
  - `_close_docker_stream()` 中增加关闭底层 `_response` 连接的逻辑，强制中断阻塞的 generator
  - 确认 server-side `timeout` 命令覆盖所有执行路径
  - 验证：超时命令后线程在 2 秒内退出
  - _需求：F5_

- [ ] 10. **[F6] 修正 stop() 异常处理顺序**
  - 改为"先尝试删容器，成功后再清状态；失败则保留状态等待 reap"
  - 遍历 `list(self._containers)` 时不提前 pop
  - remove 成功后才 `del self._containers[sandbox_type]` 和清理 `_deps_installed`
  - remove 失败时 log warning 并 continue
  - _需求：F6_

- [ ] 11. **[F7] 修复不健康容器移除失败处理**
  - `_ensure_container()` 健康检查分支中，移除失败时 log warning 并记录 container id
  - 失败时保留 `_containers`、`_container_ids`、`_deps_installed` 中的条目
  - 不得将失败容器变成"未跟踪但仍存在"的幽灵容器
  - _需求：F7_

- [ ] 12. **[F8] 流式线程异常传递**
  - `_consume_stream` 线程 catch Exception 时，向 queue 推送 `SandboxExecChunk(kind="stderr", data=f"Stream error: {exc}")`
  - 使用 `loop.call_soon_threadsafe(queue.put_nowait, ...)` 安全跨线程投递
  - 验证：流式读取中途异常，调用方收到 error chunk 而非静默结束
  - _需求：F8_

- [ ] 13. **[F9] 路径驱动改 session_id 驱动**
  - `ExecutionRuntime` host 侧接口显式传入 `session_id`
  - `runtime_for_session(session_id)` 成为主入口
  - `_session_id_from_path()` / `_runtime_for_path()` 退化为兼容方法或删除
  - 逐步替换所有调用点
  - _需求：F9_

- [ ] 14. **[F10] Skill session 覆盖解耦 cwd**
  - `ToolCallContext` 中显式传入 session 根目录或 session_id
  - `_find_session_skill()` 基于 session 根目录查找 `.agent/skills`，不再依赖 `context.cwd`
  - `cwd` 只表示工具执行工作目录
  - _需求：F10_

- [ ] 15. **Phase 2 回归测试**
  - 验证 `stop()` 失败后容器仍被跟踪
  - 验证不健康容器移除失败后状态保留
  - 验证 session skill 覆盖 builtin skill（不依赖 cwd）
  - 验证不同 session 的同名 skill 不串
  - _需求：F5-F10_

---

## Phase 3 — 优化

- [ ] 16. **[F11] runtime_for_session 加 per-session 锁**
  - 添加 `_runtime_locks: dict[str, asyncio.Lock]`，在 `runtime_for_session()` 中 check-then-act 前获取锁
  - 验证：并发创建同一 session 的 runtime 不会产生重复实例
  - _需求：F11_

- [ ] 17. **[F12] 合并 SandboxManager 到 LocalExecutionRuntime**
  - 删除 `execution/sandbox_mgr.py`
  - `LocalExecutionRuntime` 直接持有 `Sandbox` 实例
  - 更新所有引用
  - _需求：F12_

- [ ] 18. **[F13] 消除 LocalSandboxProvider 50ms 轮询**
  - 改用 `asyncio.Event` 信号机制替代固定 timeout 轮询
  - _需求：F13_

- [ ] 19. **[F14] 依赖缓存纳入镜像 digest**
  - 缓存 key 从 `(container_id, sandbox_type, cache_key)` 扩展为 `(container_id, image_digest, sandbox_type, cache_key)`
  - _需求：F14_

- [ ] 20. **[F15] container.reload() 加超时保护**
  - `_is_healthy()` 中的 `container.reload()` 包装为 `asyncio.wait_for(_to_thread(container.reload), timeout=10)`
  - _需求：F15_

- [ ] 21. **后续问题：builtin skill 只读挂载下的本地源码依赖安装**
  - 处理 builtin skill 的 `requirements.txt` / 本地源码依赖路径场景
  - 当前如果 `requirements.txt` 引用 `/opt/blade/skills/<skill>/...` 下的本地包，`pip` 可能在构建阶段尝试写回 `egg-info`，因只读挂载失败
  - 评估方案：
    - 安装前复制源码依赖到容器可写路径（如 `/tmp/...`）后再安装
    - 或识别本地路径依赖并自动改写到 workspace/临时目录副本
  - 至少补一条真实 Docker 集成测试覆盖该场景
  - _需求：F1（follow-up）_

---

## 测试开发任务

- [ ] 22. **新增/整理 Docker 集成测试文件**
  - 以 `tests/test_sandbox_docker_integration.py` 作为真实 Docker 集成测试主文件
  - 补齐以下场景：
    - `RunSkillTool` 在 Docker 模式下实际运行于容器内
    - `sandbox_type: python-data` 命中 `python-data` 容器
    - `requirements.txt` / `pyproject.toml` 在容器中安装成功
    - 删除 session 后容器立即消失
    - 服务重启后 orphan 容器在启动阶段被回收
    - `session_dir` 注入在容器内为 `/workspace`
  - 所有真实容器测试统一使用 `@pytest.mark.docker`
  - _需求：F1、F2、F4_

- [ ] 23. **新增 skill tool 与沙盒集成测试文件**
  - 新建 `tests/test_skill_tool_sandbox_integration.py`
  - 覆盖：
    - skill 执行前会调用 `sandbox.install_requirements(...)`
    - `sandbox_type` 从 `SkillMeta` 正确透传到 provider
    - session skill 覆盖 builtin skill
    - skill 查找不依赖 `context.cwd` 偶然正确
    - 不同 session 的同名 skill 不串
    - 本地模式与 Docker 模式下 `session_dir` 注入值分别正确
  - _需求：F1、F9、F10_

- [ ] 24. **新增 engine 生命周期测试文件**
  - 新建 `tests/test_sandbox_engine.py`
  - 覆盖：
    - `Engine.reap_sandbox_orphans()` 在 `sandbox_enabled=True` 时委托到 `DockerSandboxProvider.reap_orphans()`
    - `sandbox_enabled=False` 时该方法为 no-op
    - `delete_session()` 会触发 sandbox/runtime 释放
    - 删除 `Engine._sandboxes` / `_get_or_create_sandbox()` 后无行为回归
    - 并发 delete 同一 session 不抛异常
  - _需求：F2、F3、F4_

- [ ] 25. **补强 runner 协议边界测试**
  - 在 `tests/test_langchain_runner.py` 中补充：
    - 保留 request/result JSON 协议边界，不回退到 host 侧直接 import `tools.py`
    - Docker 模式下 runner 使用容器可见路径
    - 本地模式下 runner 继续使用宿主可见路径
  - _需求：F1_

- [ ] 26. **补强本地 provider 与运行时测试**
  - 在 `tests/test_sandbox_local.py` 中补充：
    - 本地模式下 `RunSkillTool` 仍使用宿主解释器
    - `session_dir` 注入为宿主路径
    - `runtime_for_session()` 并发访问在加锁后不会产生重复实例
  - _需求：F1、F11_

---

## 分阶段校验

### Phase 1 完成后的校验

- [ ] `uv run pytest tests/test_sandbox_docker_integration.py -q -k 'skill or orphan or delete_session'` 通过
- [ ] `uv run pytest tests/test_skill_tool_sandbox_integration.py -q` 通过
- [ ] `uv run pytest tests/test_sandbox_engine.py -q` 通过
- [ ] Docker 模式下执行一个声明 `sandbox.type: python-data` 的 skill，容器标签 `blade.sandbox_type=python-data` 可见
- [ ] 删除 session 后，`docker ps --filter label=blade.session_id=<id>` 返回空
- [ ] 服务重启后，超时 orphan 容器在启动阶段被回收

### Phase 2 完成后的校验

- [ ] `uv run pytest tests/test_sandbox_docker_integration.py -q -k 'stream or stop or unhealthy'` 通过
- [ ] `uv run pytest tests/test_skill_tool_sandbox_integration.py -q -k 'session skill or builtin'` 通过
- [ ] 流式超时命令结束后，线程在 2 秒内退出
- [ ] `stop()` 失败后容器仍保留在 provider 跟踪状态中
- [ ] 不健康容器移除失败后，不会变成“未跟踪但仍存在”的幽灵容器
- [ ] skill 查找不再依赖 `context.cwd` 偶然正确

### Phase 3 完成后的校验

- [ ] `uv run pytest tests/test_sandbox_local.py tests/test_sandbox_engine.py tests/test_skill_tool_sandbox_integration.py -q` 通过
- [ ] `runtime_for_session()` 并发访问不会创建重复 runtime
- [ ] 删除 `execution/sandbox_mgr.py` 后所有引用清理完成
- [ ] `container.reload()` 超时保护生效，daemon 慢响应时不会长期阻塞

### 最终总校验

- [ ] `uv run pytest tests/test_sandbox_local.py tests/test_sandbox_docker_integration.py tests/test_sandbox_engine.py tests/test_skill_tool_sandbox_integration.py tests/test_langchain_runner.py -q` 全通过
- [ ] `uv run ruff check host/src/blade_agent/host/ tests/` 全通过
- [ ] `grep -R \"_get_or_create_sandbox\\|_sandboxes\\|_sandbox_creation_locks\" host/src/blade_agent/host/engine.py` 无残留业务引用
- [ ] Docker 模式下 `Bash` 与 `RunSkillTool` 都真正运行在容器中
