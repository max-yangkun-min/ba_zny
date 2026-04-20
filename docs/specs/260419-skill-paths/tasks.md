# 实施计划 — SkillPaths

按垂直切片拆成 4 个任务，每个任务自带测试、独立可验证、可原子 commit。

---

- [ ] 1. 基础设施：路径解析 + 离线开关 helper + HTTP 出口接入
  - 新建 `host/src/blade_agent/host/skills/source_paths.py`：`SkillSourceConfig` dataclass + `resolve_skill_source_paths()`（含 `BLADE_SKILL_DOWNLOAD_CACHE` 支持）
  - 新建 `host/src/blade_agent/host/skills/registry_url.py`：`normalized_registry_url()` + `registry_enabled()`
  - 改 `host/src/blade_agent/host/skills/registry.py`：模块级默认 `SKILL_REGISTRY_URL` 去掉 `http://localhost:8010` 回退，改为空串；`search` / `fetch_remote_content` / `download_skill` 等所有 HTTP 分支套 `registry_enabled()`，禁用时返回空结果不发请求
  - 改 `host/src/blade_agent/host/skills/info.py`：资源详情拉取套 `registry_enabled()`，禁用时返回 `None`
  - 改 `server/src/blade_agent/server/routes/registry.py`：所有路由加 `if not registry_enabled(): raise HTTPException(503, "skill registry disabled")`
  - 改 `server/src/blade_agent/server/routes/skill_data.py`：上传、资源拉取同上 503 分支
  - 新建 `tests/test_offline_registry.py`：monkeypatch `httpx.Client.send`/`AsyncClient.send` 抛错，断言 `SkillRegistry.search()`、`fetch_remote_content`、`info.fetch_*` 在 `SKILL_REGISTRY_URL=""` 下不触发 send
  - 新建 `tests/test_server_routes_offline.py`：FastAPI TestClient 在 `SKILL_REGISTRY_URL=""` 下 `/api/registry/*`、`/api/skills/*`（写类路由）返回 503
  - 扩展 `tests/test_skill_paths.py`：`resolve_skill_source_paths` 各入参组合（全空 / 仅 env_multi / 仅 cli / env+cli 合并 / 不存在目录 / download_cache 选第一个可写根 / 显式 env_download_cache 覆盖）
  - 验证：`uv run pytest tests/test_offline_registry.py tests/test_server_routes_offline.py tests/test_skill_paths.py` 全绿；`uv run ruff check host/src server/src tests`
  - _需求：D-01, D-06, 需求 4_

- [ ] 2. SkillRegistry 多根扫描 + Engine 重构 + Session 注入 + 所有 wiring
  - 改 `host/src/blade_agent/host/skills/registry.py`：`__init__` 改 `source_paths: Sequence[Path] = ()` + `download_cache_path: Path | None = None`；`skills_path` 参数保留为 deprecated 别名（带 DeprecationWarning）；`SkillMeta` 新增 `source_root: Path` / `source_dir: Path`；`_scan` 遍历所有根；alias 注册改为 "alias 已被另一 `source_dir` 占用即 raise `SkillPathConflictError`"（统一覆盖跨根/同根）；`download_skill` 在 `download_cache_path is None` 时抛明确错误
  - 改 `host/src/blade_agent/host/engine.py`：`__init__` 签名 `skill_source_paths: Sequence[Path]` + `download_cache_path: Path | None = None`；`create_session()` 追加 `sync_session_skills(user_workspace, self._skill_registry)` 并写入 `.sources.json`；`skills_root=` 的 sandbox 挂载改为挂载 `skill_source_paths` 全部
  - 改 `host/src/blade_agent/host/_engine_helpers.py`：新增 `sync_session_skills(user_workspace, registry) -> list[str]` 按 `SkillMeta.source_dir` 拷贝；`sync_builtin_skills` 不动
  - 改 `server/src/blade_agent/server/app.py`：调 `resolve_skill_source_paths`，改 `init_deps(workspace, config)`
  - 改 `server/src/blade_agent/server/deps.py`：签名改 `init_deps(workspace, skill_config: SkillSourceConfig)`，内部解包传 Engine
  - 改 `tui/src/blade_agent/tui/cli.py`：`--skills` argparse 默认值从 `"./agent_env/skills"` 改为 `None`；调 `resolve_skill_source_paths`；`Engine(...)` 按新签名
  - 改 `host/src/blade_agent/host/autotune.py`：同步适配 Engine 新签名
  - 扩展 `tests/test_host_skills.py`、`tests/test_skill_tree.py`：多根扫描返回并集；跨根同名抛 `SkillPathConflictError`；同根同名也抛（验证修正后的判定逻辑）
  - 扩展 `tests/test_host_sessions.py`：`Engine.create_session()` 后 `SessionManager.skill_root(session_id)` 内容 = 注册 SkillMeta 并集；`.sources.json` 写入正确
  - 向后兼容回归：不设任何 env + 无 `--skills` 时，旧测试全绿（`SKILLS_PATH` env 或仓库默认继续生效）
  - 验证：`uv run pytest tests/`（完整套件）全绿；`uv run ruff check`
  - _需求：D-02, D-03, D-04, 需求 1, 需求 2_

- [ ] 3. Resync：Engine 方法 + Server 路由 + TUI 命令 + Web 按钮
  - 改 `host/src/blade_agent/host/engine.py`：新增 `resync_session_skills(session_id) -> dict` 实现双目录切换（`skill_root.new` → rename 原 `skill_root` 为 `.old` → rename `.new` 为 `skill_root` → rmtree `.old`）；读 `.sources.json` 决定 preserved 集合
  - 新建 `server/src/blade_agent/server/routes/skills.py`：`POST /api/sessions/{id}/skills:resync`（`skill_source_paths` 为空时返回 `200 {"detail":"no skill source configured","copied":0}`）
  - 改 `server/src/blade_agent/server/app.py`：挂载新路由
  - 新建/改 `tui/src/blade_agent/tui/commands/skills.py`：`/skills resync` 命令调 `engine.resync_session_skills(session_id)`
  - 改 `web/apps/web/src/features/session/SessionSidebar.tsx`（或实际存在的技能面板组件）：加刷新按钮；新增 `apiClient.sessions.resyncSkills(sessionId)`；成功后 `queryClient.invalidateQueries({ queryKey: ["session-skills", sessionId] })`；toast 三种文案
  - 改 `web/packages/core/src/components/chat/extensions/skill-mention.ts`：suggestion items 改为联合类型（skill | command）；新增 `COMMANDS` 常量（当前只有 `resync`）；分两组渲染；命令项选中时不插 pill，调外部 `onCommand` 回调
  - 改 `web/packages/core/src/components/chat/ChatInput.tsx`：接入 `onCommand` prop，`resync` 映射到按钮同款 action（复用 API + toast 逻辑）
  - 新建 `web/packages/core/src/components/chat/__tests__/skill-mention-commands.test.ts`（或就近测试文件）：验证 `/res` 同时匹配命令和技能；选中命令不插 pill；选中命令触发 onCommand
  - 新建 `tests/test_skill_resync.py`：
    - happy path：resync 前后 skill_root 内容反映源目录更新
    - 保留 partner install：session 里先放一个不在 `synced_from_sources` 的目录，resync 后仍在
    - 保留内置：`.agent/skills/` 内置子目录在 resync 后仍在
    - 原子性：模拟 `copytree` 中途失败，skill_root 维持旧状态（pytest monkeypatch 注入）
    - 空源：`skill_source_paths=()` 时 resync 返回 no-op 文案
  - 验证：`uv run pytest tests/test_skill_resync.py` 全绿；手动端到端试 TUI `/skills resync` 与 Web 按钮
  - _需求：D-05, 需求 3_

- [ ] 4. 文档 + 配置示例
  - 新建 `docs/DEPLOYMENT-offline.md`：离线部署手册（Casdoor 不配即降级 + `SKILL_REGISTRY_URL=""` + `BLADE_SKILL_PATHS=...` + 可选 `BLADE_SKILL_DOWNLOAD_CACHE`；附完整 `.env` 示例；附"修 skill 后用 resync"的运维说明）
  - 改 `.env.example`：新增 `BLADE_SKILL_PATHS=`、`BLADE_SKILL_DOWNLOAD_CACHE=`、`SKILL_REGISTRY_URL=`（默认空）三行带注释
  - 改 `CLAUDE.md`：更新 TUI 启动示例（`--skills` 不再是必需）；"关键约定"新增一条：`skill_source_paths` 是统一技能源模型，`BLADE_SKILL_PATHS` 走 `.env`
  - 改 `docs/specs/260419-skill-paths/reflection.md`（本任务结束时新增，Codex 自行填写）
  - 验证：人工通读；`ls docs/` 确认文件到位
  - _需求：D-06（附录文档）、整体交付_

---

## 执行顺序

严格按编号顺序。任务 1 完成后 commit；任务 2 依赖任务 1 的 helper；任务 3 依赖任务 2 的 Engine 签名；任务 4 收尾文档。

每个任务完成后：

1. 运行对应的验证命令
2. `git diff` 检查
3. 原子 commit（消息格式见 CLAUDE.md，中文正文 + 英文前缀）
4. 回到本文件勾上 `[x]`
