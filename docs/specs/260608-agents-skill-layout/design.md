# 技术设计文档（最终版）

> 经三轮 Codex 审查与多轮需求澄清收口。核心架构：**本地 skill 的唯一真源是 sandbox 内 `.agents/skills`；host 一律从沙盒读（Docker API / bind），不在容器外维护任何用于解析的副本。** 历史评审见 review.md（v1/v2/v3）。

## 1. 社区事实标准（调研结论）

四方（codex / pi-mono / Claude Code / vercel-labs skills CLI）收敛：skill 中立权威目录是复数 **`.agents/skills/<name>/`**；两级作用域 = 全局 `~/.agents/skills`（跨会话、`npx skills add -g` 落点）+ 会话级 `<workspace>/.agents/skills`（`GetSkillContent` 下载落点、会话内安装）。上下文文件统一 `AGENTS.md`，skill 单元 = 目录 + `SKILL.md`（frontmatter name+description）。

## 2. 核心原则：容器为真源 + 一条统一的 skill 内容访问接口

- **本地 skill 的真源 = sandbox 内 `~/.agents/skills`**（每用户容器各自一份，天然多用户隔离；builtin 建容器时预装、`npx -g` 运行时安装，都落这里）。host **不**保留 `core/builtin_skills` 作为运行期解析源（仅用于「建容器时铺设」这一次性写入）。
- **统一访问接口**：`SkillMeta` 增 `source_kind` ∈ {`host`（宿主路径，会话/registry 下载/旧逻辑）, `container`（纯容器路径，全局）}。新增统一异步访问器（建议挂在执行 runtime 上）：
  - `async read_skill_md(meta) -> str`、`async read_skill_file(meta, rel) -> bytes`、`async skill_has_tools(meta) -> bool`。
  - `host` → `Path.read_text`（同步快路径包一层）；`container` → Docker API（`get_archive`/`cat`）。
- **改造全部 ~12 处 `Path(meta.md_path)` 读取点走这个接口**（一次到位，不留两套语义）：`tool_host/skill.py`(262/292/340/438/528/534/712)、`tool_host/mcp.py`(288/347)、`skills/registry.py`(485)、`_engine_skills.py`(207)、`_engine_fork_helper.py`(111)、`orchestrator/prompt.py`(404)。这些点所在路径按需 async 化（调用上界 `call_tool`/prompt 构建/fork/chat 均已 async）。
- **执行映射**：`container_skill_location`（execution/local.py）对 `container` 返回 `~/.agents/skills/<name>`、对 `host` 维持现有会话/`/opt/blade/skills` 逻辑；返回结构按需扩展。
- **可发现性 = prompt 注入**：列举全局 + 会话 skill 的 `skill_id + description` 注入 `<available_skills>`。新装全局 skill 下一轮自动出现。
- **SearchSkills 只打远程 registry**，不枚举沙盒 skill。

## 3. 三类 skill

| 类别 | 怎么进 sandbox | 容器内位置 | host 解析方式 |
|---|---|---|---|
| **全局-内置** blade-cli / skill-registry / mcp2cli / 资源调度入口 | 建容器后 host `put_archive` 预装 | `~/.agents/skills/<name>` | 沙盒读取器（与下同一条链） |
| **全局-运行时安装** `npx skills add -g` | 智能体在沙盒里装 | `~/.agents/skills/<name>` | 沙盒读取器经 Docker API 现读 |
| **会话级** GetSkillContent 下载 / solution / 会话内安装 | host 写 bind 工作区 / 智能体写 | `<ws>/.agents/skills/<name>` | 沙盒读取器（bind 可直接读） |

`GetSkillContent` 语义不变：把远程 registry 的 skill **下载落到会话 `.agents/skills`**（等价 npx 装到会话），落地后即成为「会话级」本地 skill，走同一条解析链。

## 4. AGENTS.md（沙盒环境描述）

- 镜像把 `AGENTS.md.tmpl` 烘焙到**不被遮蔽**的 `/opt/blade/sandbox-meta/AGENTS.md`。
- host `read_baked_agents_md` 读这条非遮蔽路径并注入（逻辑不变，仅路径常量改）；**缺失时记录明确错误事件（fail-fast 语义），不静默注入空**。
- 额外 `put_archive` 一份到 `~/.agents/AGENTS.md` 满足社区约定（非功能必需）。
- 后端读取路径与镜像烘焙路径须同版本上线（本 PR 同改 Dockerfile）。

## 5. Scope：只动 skill 语义路径

`.agent/` 是 blade 内部元目录（含 `runner/`、bg、history、compaction、skill-state 等）；社区 `.agents` 专指 skills home。**只迁 skill 源路径**：
- ✅ 改：会话 skill 根 `<ws>/.agent/skills` → `<ws>/.agents/skills`；新增全局 `~/.agents/skills`。
- ❌ 不改：`.agent/runner`（`_skill_sandbox_tools.py` 的 LangChain runner 临时目录）、bg、history、compaction archive；`_skill_state_dir`（工具运行时**状态**目录）迁到内部 `.agent/skill-state/<skill>`，**不放进** `.agents/skills`。
- 审计目标：**「skill 源路径」零残留**（不含 runner/state/bg 等内部目录）。

## 6. 详细文件清单

### 6.1 集中常量 `host/.../container_paths.py`
`AGENTS_DIR_NAME=".agents"`、`CONTAINER_GLOBAL_AGENTS_DIR="/root/.agents"`、`CONTAINER_GLOBAL_SKILLS_DIR`、`CONTAINER_GLOBAL_AGENTS_MD`、`session_agents_skills_dir(ws)`、`container_session_skills_dir(sid)`。所有 skill 路径引用此处。

### 6.2 Dockerfile `docker/sandbox-images/default/`
`Dockerfile` L155 去掉 `/root/.blade`；L158 `COPY AGENTS.md.tmpl` → `/opt/blade/sandbox-meta/AGENTS.md`。镜像 tag bump 由发版流程处理（注明须同版本上线）。

### 6.3 内置 skill 条目级 helper
新 `host/.../skills/builtin_source.py`：`iter_builtin_skill_dirs() -> list[Path]` 返回 `core/builtin_skills/builtin/*` 中含 `SKILL.md` 的目录（过滤 `_common`/隐藏目录）。仅供「建容器时铺设」用。停用 `sync_builtin_skills`，移除 `_engine_session_create.py:111` 调用。

### 6.4 全局 home 铺设 `host/.../sandbox/_docker_agent_home.py`（新模块，控行数）
建容器后（紧跟 `_install_blade_cli_binary`）：
- `mkdir -p ~/.agents/skills`
- `cp /opt/blade/sandbox-meta/AGENTS.md ~/.agents/AGENTS.md`（缺失 warning）
- 把 `iter_builtin_skill_dirs()` 每个 skill `put_archive` 到**已存在父目录** `~/.agents/skills`，tar 顶层 entry 为 `<name>/...`（落地为 `~/.agents/skills/<name>/SKILL.md`，单测解 tar 验证不出现 `<name>/<name>`）。
`docker.py` 仅加一行调用 + `BAKED_AGENTS_MD_PATH` 常量改 `/opt/blade/sandbox-meta/AGENTS.md`。

### 6.5 沙盒全局 skill 源 `host/.../skills/container_skill_source.py`（新模块）
列举 + 读取容器 `~/.agents/skills` 下的全局 skill：
- `async list_global_skills(runtime, session_id) -> list[SkillMeta]`：`exec ls ~/.agents/skills` 取含 `SKILL.md` 的目录，`cat` 每个 frontmatter 构造 `SkillMeta(source_kind="container", md_path="~/.agents/skills/<name>/SKILL.md", ...)`。
- 读取统一走 6.2 接口；容器不可达时返回空 + log，不抛。
- **不缓存**（每次现读，反映 npx 安装/删除）；同一次 prompt 构建内可复用一次结果。

### 6.6 统一 skill 内容访问接口（core 原则 §2 的落地）
- `SkillMeta` 增 `source_kind`（默认 `host`，向后兼容现有扫描结果）。
- runtime 上加 `read_skill_md/read_skill_file/skill_has_tools`（host 同步包装 / container 走 Docker API）。
- 改造 §2 列出的 12 处读取点；`registry.get_content`(485)、`_engine_skills`(207)、`mcp.py`(288/347) 等同步点按需 async 化或在 async 上界预读内容传入。
- `tool_host/skill.py` 的 `_resolve_local_skill` 在会话/registry 解析不到时，回退查 6.5 的全局列表。

### 6.7 prompt 注入 + 执行映射
- `orchestrator/chat.py`/`prompt.py`：prompt 构建（async）时把 6.5 全局 skill 连同会话 skill 喂给 `<available_skills>`；`SearchSkills`/token 计数不变。
- `execution/local.py` `container_skill_location`：`container` → `~/.agents/skills/<name>`；`host` → 现有逻辑；`deps_cache_key` 对 `container` 用容器目录指纹。

### 6.8 会话级路径复数化（仅 skill 源）
逐处 `.agent/skills` → `.agents/skills`（引用 6.1 常量）：`sessions/manager.py`、`_engine_helpers.py`（sync_session_skills/`.sources.json`/resync/prepare_sandbox_skill_mount）、`_engine_session_create.py`、`_engine_bound_skill.py`、`engine.py`、`solutions/skill_sync.py`、`solutions/init_runner.py`、`skills/installer.py`、`skills/info.py`、`tool_host/mcp.py`。`_skill_sandbox_tools.py` 的 `.agent/runner` 不改。

### 6.9 提示词 fallback `orchestrator/prompt.py`
`_build_agents_md` 两 fallback `~/.blade/AGENTS.md`、`<ws>/.blade/AGENTS.md` → `.agents`。

### 6.10 server
- `routes/skill_data.py`（L52/54）`.blade` → `.agents`。
- `routes/_session_file_helpers.py`（L125/148-153）：不整体禁 `.agents`，继续保护内部快照、显式放行 `.agents/skills`。

### 6.11 mcp2cli vendor
`core/builtin_skills/builtin/mcp2cli/SKILL.md`：`curl` 拉 `https://raw.githubusercontent.com/knowsuchagency/mcp2cli/main/skills/mcp2cli/SKILL.md` 落盘（单文件自包含）。pip 包已在 requirements-ai.txt。

## 7. 测试策略
- 单测：`iter_builtin_skill_dirs` 过滤；`_docker_agent_home` put_archive 平铺 + 解 tar 验证层级（不出现 `<name>/<name>`）；`container_skill_source` list/read（mock exec/get_archive）；统一访问接口 host/container 两路；`_resolve_local_skill` 回退到全局；prompt `<available_skills>` 含全局新装 skill；`container_skill_location` 对 `container` → `~/.agents/skills/<name>`；`.agent/skills`→`.agents/skills` 夹具；`.blade/AGENTS.md`→`/opt/blade/sandbox-meta`。
- CI 行数：新逻辑落 `_docker_agent_home.py` / `container_skill_source.py` / `builtin_source.py`，不撑大 docker.py(1021)/registry.py(1024)/chat.py(1021)/skill.py(896)。
- `uv run ruff check core/src host/src server/src tests` + `uv run pytest`。
- 服务器端到端：`ls ~/.agents/skills`、`cat ~/.agents/AGENTS.md`、`blade`/mcp2cli 出现在 `<available_skills>`、沙盒内装一个 skill 后下一轮提示词出现它。

## 8. 风险与回滚
- 全局 skill 每次 prompt 构建 / 工具调用经 Docker API 现读，单次 `exec`/`get_archive` 延迟可接受（构建/调用本就涉沙盒）；不缓存换一致性。如 prompt 每轮列举过频，可在单次构建内复用一次结果（不跨轮缓存）。
- 漏改 skill 源路径致读不到 → 6.1 集中常量 + 「skill 源路径」零残留审计 + 单测。
- 不发布、不兼容旧会话，旧 `.agent/skills/builtin` 直接弃用，无迁移回滚负担。
