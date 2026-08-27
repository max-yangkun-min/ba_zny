# 实施计划

一个 PR，按下面的顺序分多次提交。每个任务对应一次 commit。

注册项总数按阶段推进，用来自查有没有漏注册：

| 阶段 | 注册的 User Context 总数 | 本阶段名单 |
| --- | --- | --- |
| 改动前 | 5 | agent-instructions、skill-catalog、platform-services、runtime-context、workspace-context |
| 任务 1 后 | 10 | `runtime-context` 1 项拆成 network-reach、online-services、web-capabilities 3 项；`workspace-context` 1 项拆成 working-directory、directory-tree、environment-variables、today 4 项；platform-endpoints、skill-catalog、agent-instructions 三项暂不动 |
| 任务 3 后 | 11 | 增加 sandbox-description |
| 任务 5 后 | 13 | agent-instructions 由 1 拆成 solution / home / workspace |

- [x] 1. 拆分运行环境与平台服务原子
  - `builtin/runtime.py`：`build_runtime_context()` 拆成 `build_network_reach()`、`build_web_capabilities()`、`build_online_services()`
  - `builtin/runtime.py`：`_render_workspace_snapshot()` 拆成工作目录、目录树、环境变量、日期四个 renderer
  - `builtin/platform.py`：接管 `network-reach` 与 `online-services` 两个原子的注册
  - 注册项从 3 个变成 9 个，order 按号段分配
  - _需求：1、4_

- [x] 2. 修复工作区目录树往返
  - 删除 `chat.py` 的 `_workspace_tree_injected_sessions` 与 `_maybe_build_workspace_tree()`
  - 两个调用点改为直接 `build_workspace_tree()`
  - `cleanup_session()` 里对应的 discard 一并删除
  - _需求：2_

- [x] 3. 沙盒说明独立成原子
  - 新增 `builtin/sandbox_description.py`
  - **在 `prompting/bootstrap.py::build_prompt_registry()` 里接线新 registrar**——所有内置 Context 都必须显式注册，漏了不会报错，只是这个原子永远不出现
  - `AssembleContext` 增加 `sandbox_agents_md` 字段
  - 删除 `orchestrator/prompt.py` 里把 `sandbox_agents_md` 塞进 `inline_instructions` 的分支
  - 删除 `instructions/prompt_contribution.py` 的 `sandbox_agents_instruction()` 与 `BAKED_AGENTS_VISIBLE_PATH`
  - 加一条 freeze 后注册表包含 `sandbox-description` 的断言
  - _需求：3_

- [x] 4. 沙盒 HOME 初始化改写
  - `_docker_agent_home.py`：写 `/root/.blade/SANDBOX_DESC.md`，不再写 `/root/.agents/AGENTS.md`
  - 加逐字节相同才删的一次性清理，注明何时可移除
  - 更新 `tests/test_docker_agent_home.py`
  - _需求：3_

- [x] 5. agent-instructions 按 scope 拆三个原子
  - `instructions/renderer.py`：新增 `render_instruction_blocks()` 与 `wrap_instruction_blocks()`，`render_agent_instructions()` 改为在其上拼装
  - `prompting/types.py`：`AssembleContext` 增加 `shared: dict`
  - `instructions/prompt_contribution.py`：管线结果按 scope 分组，三个薄 renderer 共享同一个 Task
  - `_uncovered_transient_failure()` 改为按 scope 返回错误码，单文件失败只影响所属 scope 的原子
  - _需求：1、4、7_

- [x] 6. 前端连续 Context 折叠
  - `agent-client`：新增 `groupAdjacentContextRuns()` 与 `getContextGroupDisplayState()`，同步 `public-api.md`
  - `apps/web`：`DeveloperMessageList` 与 `message-list-blocks` 消费分组
  - `agent-react`：新增导出 `ContextGroupCard`
  - 不改各展示面展开后的内容契约；ship-attack 的 6 个调用点不动（理由见 design.md 第 12 节 R3、R4）
  - _需求：5_

- [x] 7. 测试与既有断言更新
  - 新增原子隔离测试、目录树往返测试、order 分组不变量断言
  - 新增 `groupAdjacentContextRuns` 前端单测
  - 更新 `test_fork_pause_resume.py`、`test_orchestrator_prompt.py`、`test_projection_context.py`、前端两个测试文件
  - _需求：1、2、6_

- [x] 8. 验证
  - `uv run pytest` 全量回归：4443 passed，5 failed
  - `pnpm lint` / `pnpm typecheck` / `pnpm test`：全部通过
  - 首轮全量注入、第二轮 0 条、只改一处只重发一处，由
    `host/tests/test_builtin_prompt_contexts.py::test_one_change_publishes_only_its_own_atom`
    覆盖；跨会话恢复无重复由 `test_prompt_context_legacy_fixtures.py` 覆盖
  - _需求：全部_

## 已知的既有失败（与本次改动无关）

下面这些在 `main`（ca907c943）上就已经失败，本次没有修，也没有让它们变多：

- `tests/test_flexible_workspace.py`（2 个）
- `tests/test_appmirrord_ensure.py::test_restart_command_does_not_kill_its_own_invoking_shell`
- `tests/test_windows_compat.py::test_resolve_path_unix_absolute_outside_root_is_preserved`
- `tests/test_browserd_binary_restart.py::test_restart_command_does_not_kill_its_own_invoking_shell`
- `web/apps/web/src/components/ship-attack/context-rendering.test.tsx`（2 个）——
  这个文件不在 `pnpm test` 的清单里，所以一直没人发现
