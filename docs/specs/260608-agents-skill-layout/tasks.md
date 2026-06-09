# 实施计划

垂直切片，逐片验证 + 原子 commit。切片 1 独立、立即交付原始诉求（AGENTS.md 修复 + mcp2cli）。

- [ ] 1. AGENTS.md 遮蔽修复 + mcp2cli vendor
  - **文件**: `docker/sandbox-images/default/Dockerfile`、`docker/.../AGENTS.md.tmpl`、`host/.../sandbox/docker.py`、`host/.../orchestrator/prompt.py`、新增 `core/builtin_skills/builtin/mcp2cli/SKILL.md`
  - **做什么**: 镜像把 AGENTS.md 烘焙到非遮蔽 `/opt/blade/sandbox-meta/AGENTS.md`；`BAKED_AGENTS_MD_PATH` 指向它；`read_baked_agents_md` 缺失时记录明确错误（不静默空）；prompt fallback `.blade`→`.agents`；curl 拉 mcp2cli SKILL.md 落 `builtin/mcp2cli/`
  - **完成标准**: ruff/pytest 通过；沙盒镜像构建后 `cat /opt/blade/sandbox-meta/AGENTS.md` 有内容（构建另说，先保证代码/路径一致）
  - **关联决策**: D-03, D-05, Codex #3/#7

- [ ] 2. 集中常量 + 会话级 `.agent/skills`→`.agents/skills` + 去 builtin 层
  - **文件**: `host/.../container_paths.py`、新增 `host/.../skills/builtin_source.py`、`host/.../_engine_helpers.py`、`_engine_session_create.py`、`_engine_bound_skill.py`、`_engine_primary_skill.py`、`engine.py`、`sessions/manager.py`、`solutions/skill_sync.py`、`solutions/init_runner.py`、`skills/installer.py`、`skills/info.py`、`tool_host/mcp.py`、`execution/local.py`
  - **做什么**: 集中 `.agents` 常量；`iter_builtin_skill_dirs()`；所有 skill 源路径 `.agent/skills`→`.agents/skills`；`_skill_state_dir`→`.agent/skill-state`；停用 `sync_builtin_skills` 并移除调用；`.agent/runner` 等内部目录不动
  - **完成标准**: 全仓「skill 源路径」零残留（`rg ".agent/skills"` 为空）；ruff/pytest 通过
  - **关联决策**: D-01, D-02, D-06, Codex #5/#6

- [ ] 3. 全局 home 铺设
  - **文件**: 新增 `host/.../sandbox/_docker_agent_home.py`、`host/.../sandbox/docker.py`
  - **做什么**: 建容器后 `mkdir ~/.agents/skills`、`cp /opt/blade/sandbox-meta/AGENTS.md ~/.agents/AGENTS.md`、`iter_builtin_skill_dirs()` 每个 `put_archive` 到 `~/.agents/skills`（tar 顶层 `<name>/`，对已存在父目录写）
  - **完成标准**: 单测解 tar 验证落 `~/.agents/skills/<name>/SKILL.md`、不出现 `<name>/<name>`；ruff/pytest 通过
  - **关联决策**: D-04, D-05, Codex #6

- [ ] 4. 统一 skill 内容访问接口 + container source_kind + 全局解析/执行映射
  - **文件**: `host/.../skills/registry.py`(SkillMeta.source_kind)、执行 runtime（read_skill_md/file/has_tools）、新增 `host/.../skills/container_skill_source.py`、`tool_host/skill.py`、`tool_host/mcp.py`、`_engine_skills.py`、`_engine_fork_helper.py`、`orchestrator/prompt.py`、`execution/local.py`
  - **做什么**: SkillMeta 增 `source_kind`；统一异步访问接口；改造 12 处 `Path(meta.md_path)` 读取走接口、按需 async 化；`_resolve_local_skill` 回退查全局；`container_skill_location` 对 `container` 映射 `~/.agents/skills/<name>`
  - **完成标准**: container 全局 skill 的 GetSkillContent/ListSkillTools/RunSkillTool 通；host skill 行为不变；ruff/pytest 通过
  - **关联决策**: D-04, 核心原则

- [ ] 5. prompt 注入全局可发现 + server 访问控制
  - **文件**: `orchestrator/chat.py`、`orchestrator/prompt.py`、`server/.../routes/skill_data.py`、`server/.../routes/_session_file_helpers.py`
  - **做什么**: prompt 构建列举全局+会话 skill 进 `<available_skills>`；server `.blade`→`.agents`、放行 `.agents/skills` 保护内部快照
  - **完成标准**: 新装全局 skill 下一轮出现在 `<available_skills>`（单测）；ruff/pytest 通过
  - **关联决策**: Codex v3 #1, Codex v2 #4
