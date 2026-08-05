# 技术设计

## 概览

补齐 daemon 运行时的两条技能落地链路，使其与沙盒对齐：

1. **全局 builtin provisioning**：daemon 连接握手后，服务端按内容指纹一次性把 builtin 技能推到 daemon 的 `<blade_home>/.agents/skills/`，并让 daemon 会话提示词以 daemon 原生路径引用它们。
2. **会话安装技能同步**：接线一直空置的 `set_session_skill_sync` 回调，使运行中 `blade hub skill install/use` 后，会话 skill_root 增量推送到 daemon。

两条链路都复用现有 daemon 文件 RPC（`create_directory`/`write_file`/`path_info`/`read_file`），不新增协议、不新增环境变量、不引入版本兼容校验。

```mermaid
flowchart TB
    subgraph Server[Blade Agent Server]
        BF[builtin 技能源\nbuiltin-skills/] --> FP[计算内容指纹]
        H[daemon 握手 handler] -->|背景 task| PROV[provision_builtin_skills]
        FP --> PROV
        ENG[Engine._prompt_builtin_skills_for_session]
        SUS[SkillUseService.set_session_skill_sync]
    end
    subgraph Daemon[用户机器 blade daemon]
        G[<blade_home>/.agents/skills/]
        M[.agents/skills/.provisioned]
        S[<home>/.blade/runtime/<sid>/skills/]
    end
    PROV -->|path_info/read .provisioned| M
    PROV -->|create_directory/write_file| G
    ENG -->|md_path 改写为 daemon 路径| G
    SUS -->|install/use 后增量推送| S
```

## 现状锚点（改动落点）

| 落点 | 文件:符号 | 现状 |
|---|---|---|
| builtin 全局源 | `host/_engine_helpers.py:prepare_builtin_skill_mount` | 沙盒用：copytree 到宿主 `.builtin-skills` 再 bind-mount 进容器 |
| daemon 握手 | `server/socketio_daemon.py:daemon_websocket_handler` | 注册连接后 `create_task(_recover_daemon_task_runs)`；接收循环在其后 |
| daemon 连接对象 | `server/daemon_registry.py:DaemonConnection` | 持有 `blade_home`/`user_home`/`daemon_id`；`send_request(method, params)` |
| 目录推送逻辑 | `server/routes/_daemon_session_assets.py:_sync_directory` | 已实现「删除→建目录→逐文件 write_file」，含单文件大小上限 |
| builtin 提示词注入 | `host/engine.py:_prompt_builtin_skills_for_session` | daemon 分支 `return []` |
| builtin 路径渲染 | `host/orchestrator/prompt.py:589-599` | `source_kind=="container"` 时 `md_path` 原样输出容器路径 |
| 会话技能提示词路径 | `host/engine.py:_session_skill_display_root` | daemon 已返回 `<user_home>/.blade/runtime/<sid>/skills` |
| 安装技能同步钩子 | `host/skills/use_service.py:_sync_materialized_skills` + `set_session_skill_sync` | 回调从未接线，恒 `None` |
| 引擎装配 daemon 依赖 | `host/engine.py:set_daemon_deps` | server 注入 `daemon_registry`/`daemon_store`/`session_runtime_index` |
| 技能服务 accessor | `host/engine.py:skill_use_service` | 已暴露 `SkillUseService` |

## 一、全局 builtin provisioning

### 触发时机

在 `daemon_websocket_handler` 注册连接、发送 `connected` 之后，与 `_recover_daemon_task_runs` 并列 `asyncio.create_task(provision_builtin_skills(daemon_id))`。

- 必须是**背景 task**：provisioning 要发 RPC 并等 daemon 响应，而响应由握手函数后半段的接收循环 `resolve_pending` 派发；同步 await 会死锁。
- provisioning task 全程 try/except 包裹，失败只 `logger.warning`，不影响连接与其它会话（需求 1.4/1.5）。

### 落地路径

- 目标目录：`daemon_native_path(blade_home, ".agents", "skills")`。`blade_home` 取自 `DaemonConnection.blade_home`（握手 query 参数，形如 `~/.blade` 展开后的绝对路径）。
- 用 `daemon_native_path`（`host/sandbox/daemon_provider.py`）拼接，保证 Windows/POSIX 分隔符正确、不在 server 端用 `Path()` 误解析（沿用 daemon「路径透传」约定）。
- 该路径在 daemon 默认 `allowed_paths=["~/"]` 白名单内（`~/.blade/.agents/...` 属用户 home 子路径），无需放宽白名单。

### 内容指纹与去重

**builtin 源直接复用已铺好的宿主目录**（复核后优化）：`engine.py:191` 启动时 `prepare_builtin_skill_mount` 已把 6 个 builtin 拍平到宿主目录 `workspace/.builtin-skills/`（即喂给沙盒 bind-mount 的同一份）。provisioning 与指纹都以这个目录为源，避免再遍历各 `source_dir`，也保证与沙盒同源一致。为此在 `Engine` 上暴露只读 accessor `builtin_skills_mount_root` 与缓存的 `builtin_skills_fingerprint()`。

不使用 `server_version()`：本地开发恒为 `development`，改了 builtin 内容也不会变，会导致「改了不推」。改用**内容指纹**：

```
fingerprint = sha256(
    for path in sorted(<builtin mount root> 下所有文件的相对路径):
        update(相对路径 + b"\0" + 文件字节 + b"\0")
).hexdigest()
```

- 指纹在服务端启动后对 `builtin_skills_mount_root` 计算一次并缓存（mount root 在进程内不可变）。
- daemon 侧存一个标记文件 `<blade_home>/.agents/skills/.provisioned`，内容即指纹字符串。
- provisioning 流程：
  1. `path_info` + `read_file` 读 `.provisioned`；
  2. 若读到的指纹 == 当前指纹 → 跳过（需求 1.2）；
  3. 否则 `_sync_directory(builtin mount root → 目标目录)` 全量重铺，再 `write_file` 写入新指纹（需求 1.3）。
- 标记文件放 daemon 侧而非 server 表：技能文件实际在 daemon 上，指纹与文件同处一地最真实（用户删了 `~/.blade`、或 daemon 改连到别的 server 版本，都能自然触发重推），也避免给 `daemon_instances` 表加列。

> 复用性：`_sync_directory` 目前在 server routes，provisioning 与 skill-sync 回调都在 server 层，原地复用即可。为让全量重铺不误删 `.provisioned`，把「写指纹」放在 `_sync_directory` 之后单独 `write_file`（`_sync_directory` 会先清空目标目录，因此顺序是：先 sync 覆盖技能内容，再写 `.provisioned`）。

### `_sync_directory` 复用改造（复核后优化）

`_sync_directory` 现在超限时 `raise HTTPException(413,…)`，只在建会话（请求上下文）里正确。provisioning 跑在 daemon 握手背景 task、skill-sync 回调跑在 agent loop，都**非请求上下文**，`HTTPException` 语义错误且不会被转成 413。改为抛普通领域异常 `DaemonAssetTooLargeError`，由各调用方自行映射：

- 现有 `materialize_daemon_session_assets` 的 route 调用处 → catch 后转 413（保持既有行为）；
- provisioning → `try/except` + `logger.warning`；
- skill-sync 回调 → 已由 `SkillUseService._sync_materialized_skills` 包成 `SkillExecutionError`。

`_sync_directory` 保持在 server 层即可，无需挪出、host 不新增依赖。

### 并发与幂等

- 同一 daemon 短时间重复连接（断线重连）可能并发跑两次 provisioning。`_sync_directory` 的「删目录→建目录→逐文件写」不是原子的，两次并发会互相打架。用 `daemon_id` 粒度的 `asyncio.Lock`（进程内 `dict[str, Lock]`）串行化同一 daemon 的 provisioning。
- 指纹一致时的快速跳过路径无写操作，天然幂等。

## 二、daemon 会话 builtin 提示词注入

### `_prompt_builtin_skills_for_session` 改造

当前：

```python
if binding.runtime_type == "daemon":
    return []
```

改为：daemon 会话也返回 builtin 列表，但把每个 meta 的 `md_path` 从容器路径改写为 daemon 原生路径：

```python
if binding.runtime_type == "daemon":
    blade_home = <从 daemon_registry.get(binding.daemon_id).blade_home>
    if not blade_home:              # 离线/拿不到 → 安全降级
        return []
    return [meta.with_daemon_md_path(blade_home) for meta in self._builtin_skills]
return list(self._builtin_skills)
```

- 改写规则：`md_path = daemon_native_path(blade_home, ".agents", "skills", meta.dir_name, "SKILL.md")`，与 provisioning 落地路径同源（需求 2.4）。
- `SkillMeta` 是不可变数据类，用 `dataclasses.replace` 生成带新 `md_path` 的副本，`source_kind` 仍为 `container`，让 `prompt.py:596` 的 container 分支原样输出这个 daemon 路径（需求 2.2）。
- `blade_home` 取不到（daemon 离线）→ 返回 `[]`，不抛异常（需求 2.3）。

### prompt.py 无需改

`prompt.py` 的 container 分支已是「`md_path` 原样作为 path 输出」。只要上游把 `md_path` 换成 daemon 路径，渲染层零改动。保持沙盒路径不变（沙盒会话仍走 `return list(self._builtin_skills)`，`md_path` 还是 `/root/.agents/skills/...`）。

## 三、安装技能同步（接线 set_session_skill_sync）

### 回调实现与接线位置

在 server 装配处（engine 构造 + `set_daemon_deps` 之后，即 `deps.py` 内）调用：

```python
engine.skill_use_service.set_session_skill_sync(_sync_session_skills_to_daemon)
```

回调 `_sync_session_skills_to_daemon(session_id)`：

1. 查 `session_runtime_index.get(session_id)`；非 daemon → 直接 return（无副作用，需求 3.2）。
2. daemon → 构造 `ProjectRuntime`（复用 `_agent_board_runtime_binding._daemon_runtime`），调用 `_sync_directory(engine.session_manager.sandbox_skill_root(session_id) → daemon_native_path(home, ".blade","runtime",session_id,"skills"))`。
   - 这与建会话时的 `materialize_daemon_session_assets` 用的是同一套 `_sync_directory` + 同一目标路径（需求 3.4）。

- 失败时 `_sync_materialized_skills` 已把异常包成 `SkillExecutionError("同步 Skill 到 daemon 失败：…")`（需求 3.3），回调内不吞异常，向上抛即可。
- 该回调放 server 层：`_sync_directory`/`daemon_request`/`_daemon_runtime` 都在 server，且 daemon 是 server 概念；host 只暴露 `skill_use_service` 供接线，符合分层。

### 触发点已就绪

`SkillUseService.install`(`:403`) 与 `use`(`:341`) 完成后已 `await self._sync_materialized_skills(session_id)`；接线后即生效，无需改 SkillUseService 逻辑。

## 路径体系（daemon 侧最终形态）

| 用途 | daemon 路径 | 由谁写 | 提示词由谁给 |
|---|---|---|---|
| builtin 全局技能 | `<blade_home>/.agents/skills/<name>/` | provision_builtin_skills（握手背景 task） | `_prompt_builtin_skills_for_session`（改写 md_path） |
| builtin 指纹标记 | `<blade_home>/.agents/skills/.provisioned` | provision（sync 之后 write_file） | —（内部去重用） |
| 会话/安装技能 | `<user_home>/.blade/runtime/<sid>/skills/` | 建会话 materialize + install/use 回调 | `_session_skill_display_root`（已实现） |

> 注意 `blade_home` 与 `user_home` 是握手两个独立参数；builtin 用 `blade_home`，会话技能沿用 `user_home`。二者在典型部署下同源（`~/.blade` 在 `~` 下），路径互不覆盖。

## 测试策略

- **单元（host）**：`_prompt_builtin_skills_for_session` 对 daemon 会话返回非空且 `md_path` 为 `<blade_home>/.agents/skills/...`；`blade_home` 缺失时返回 `[]`；沙盒会话行为不变。用 fake `session_runtime_index` + fake `daemon_registry`，无需真 daemon。
- **单元（server）**：provisioning 去重逻辑——mock daemon RPC，`.provisioned` 命中指纹时不触发 `write_file`/`create_directory`；指纹不一致时触发全量 sync + 写新指纹；RPC 抛错时不冒泡、连接存活。用 fake registry（内存 dict + 可编排的 `send_request` 桩）。
- **单元（server）**：`_sync_session_skills_to_daemon` 对沙盒会话空操作；对 daemon 会话调用 `_sync_directory` 到正确路径；失败抛 `SkillExecutionError`。
- **指纹稳定性**：同一 builtin 源两次计算指纹相等；改一个字节即变化。
- **并发**：同一 `daemon_id` 并发两次 provisioning 被 Lock 串行化，不产生半写目录（可用注入的可控 RPC 桩断言调用序）。
- 全部离线、`loadfile` 并行安全，文件用 `tmp_path`；不加 marker、不写仓库 workspace。
- **不新增** e2e/docker/process 慢测试；真实 daemon 端到端属手工验证，不纳入默认集。

## 安全考虑

- 复用 `_sync_directory` 既有单文件大小上限（`daemon_rpc_file_size_limit`）；builtin 技能都是小文本，正常不触发。
- 写入目标限定在 daemon `allowed_paths` 白名单内（`~/` 覆盖 `~/.blade`），越界由 daemon 侧 `resolvePath` 拦截。
- 指纹只用于去重，不作任何信任判定；不引入版本兼容/握手协议校验（遵守项目版本兼容红线）。
- provisioning 是可信协作者语义下的能力铺设（把平台内置技能放进用户已授权的本机运行时），非对抗边界；失败降级不影响隔离与鉴权。

## 覆盖面自查（coverage-scan 要点）

- **builtin 路径消费方**：`prompt.py` container 分支（本设计的唯一渲染依赖，已对齐）；`host/execution/local.py:359/444` 硬编码 `/root/.agents/skills` 仅用于**沙盒** LocalExecutionRuntime 的路径归类，daemon 走 `DaemonSandboxProvider` 不经过该逻辑——需在实现时确认 daemon Read 路径解析不误用这些容器常量。
- **技能 id/name 边界**：目录名用 `meta.dir_name`（展示用），身份仍用 `skill_id`，与 `list_session_skills` 一致；改写 md_path 不影响 `skill_id`。
- **会话恢复/重连**：daemon 重连触发新一轮 provisioning（指纹去重兜底）；已存在 daemon 会话下次构建提示词即走新 `_prompt_builtin_skills_for_session`，无需迁移历史数据。

## 非目标（本设计不做）

- 不保证 builtin 技能的运行时依赖（`mcp2cli` 二进制、浏览器等）在任意 daemon 机器已安装；只保证文件存在 + 提示词正确引用。
- 不改沙盒挂载方式、不做历史会话追溯修复、不加环境变量开关、不加版本兼容校验。
