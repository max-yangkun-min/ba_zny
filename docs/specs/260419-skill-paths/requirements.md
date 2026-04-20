# 需求文档 — SkillPaths 离线部署与 Session 自动注入

## 简介

为演示/离线部署场景提供一种零外部依赖的技能供给方式：

- 运维通过 `.env` 配置一组技能目录（`BLADE_SKILL_PATHS`）
- blade-agent 启动时扫描这些目录，注册为本地可用技能
- 每次创建新 Session 时，自动把这些技能快照拷贝到该 Session 的 skill 目录
- Session 运行期支持手动刷新，拉回源目录最新内容
- 不依赖 Casdoor、不依赖 Skill Registry 也能完整跑通（Web 与 TUI 两个入口一致）

目标用户：需要在客户侧私有网络演示产品的内部同事。

## 关键决策

- **D-01**：新增环境变量 `BLADE_SKILL_PATHS`，多个目录用 `os.pathsep`（Linux/Mac 为 `:`，Windows 为 `;`）分隔，优先从 `.env` 加载。
- **D-02**：多目录扫描出现同名 Skill（按 `SkillRegistry` 实际 alias 注册集判定，含 `skill_id`/`dir_name`/`display_name`/`_parsed_name`）时，**启动立即 fail-fast**，无论跨根还是同根。打印冲突来源目录对和 Skill 名，拒绝启动。
- **D-03**：合并 `skills_path` 与 `BLADE_SKILL_PATHS` 为单一模型 **`skill_source_paths: list[Path]`**。
  - TUI `--skills <dir>`、`.env` `BLADE_SKILL_PATHS`、Server `SKILLS_PATH`（向后兼容，映射为单元素列表）统一汇入此集合
  - Engine 构造函数由 `skills_path: Path` 改为 `skill_source_paths: Sequence[Path]`
  - Sandbox 挂载、SkillRegistry 扫描、Session 注入都从该集合派生
  - 不再为"下载缓存"保留专门字段；远程下载的技能直接写入第一个可写根
- **D-04**：Session 注入行为：
  - 新 Session 创建时，把 `skill_source_paths` 中 `SkillRegistry` 注册到的每个 `SkillMeta` 对应的源目录快照拷贝到 `SessionManager.skill_root(session_id)`（即 `workspace/{session_id}/workspace/.agent/skills/`）
  - 拷贝粒度按 `SkillMeta.source_root + dir_name` 决定，与注册规则严格一致，避免"拷了但没注册"或"注册了没拷"
  - resume 已有 Session **不**自动补齐
- **D-05**：新增 **手动刷新** 入口：
  - TUI 新增 `/skills resync`（当前 Session 作用域）
  - Web 在会话菜单新增「重新同步技能」按钮，调用 `POST /api/sessions/{id}/skills:resync`
  - 语义：按 D-04 规则对当前 Session 重新全量拷贝（先清空 `skill_root`，再拷）
- **D-06**：统一离线开关：
  - `SKILL_REGISTRY_URL` 默认值改为空字符串（去掉 `http://localhost:8010` 兜底），不显式配置即视为离线
  - 新增 `host/skills/registry_url.py` 的 `registry_enabled()` 与 `normalized_registry_url()` helper
  - 所有发起 Registry HTTP 的出口（`SkillRegistry`、`server/routes/registry.py`、`server/routes/skill_data.py`、`host/skills/info.py`）统一通过 helper 判断；离线时返回明确的 disabled 响应（`503 Service Unavailable` + `{"detail":"skill registry disabled"}`）或空结果
- **D-07**：Casdoor 维持现有降级路径（未配置时自动启用本地密码登录），本次不改。

## 需求

### 需求 1 — 统一的多目录技能源

**用户故事：** 作为运维，我希望 TUI 与 Web 用同一套技能源模型，不管是命令行参数还是 `.env`，配置的技能都会被正确加载。

#### 验收标准

1. 当 `.env` 中设置 `BLADE_SKILL_PATHS=/a/skills:/b/skills` 启动 Web server 时，`Engine.skill_registry.all_unique()` 应同时返回两个目录下的全部 Skill。
2. 当以 `python -m blade_agent.tui --skills /a/skills` 启动 TUI 且同时设置 `BLADE_SKILL_PATHS=/b/skills` 时，两个来源的技能应同时生效（`--skills` 追加到 `skill_source_paths` 前部）。
3. 当任一目录不存在或不可读时，系统应启动失败并打印具体的目录路径。
4. 当 `BLADE_SKILL_PATHS` 未设置且 `--skills` 未给出时，系统行为与当前发布版等价（向后兼容：`SKILLS_PATH` env 或仓库默认 `agent_env/skills` 作为单一来源）。
5. 多目录扫描中出现 `SkillRegistry` 实际 alias 冲突（`skill_id`/`dir_name`/`display_name`/`_parsed_name` 任一相同且来源不同）时，系统应打印冲突来源的两个目录和冲突名，然后启动失败。

### 需求 2 — Session 创建时自动注入

**用户故事：** 作为演示用户，我希望新建会话后就能直接在 Agent 里看到运维预置的行业技能，无需手动安装。

#### 验收标准

1. 当用户在 Web 或 TUI 上创建一个新 Session 时，`SessionManager.skill_root(session_id)` 下应出现 `skill_source_paths` 中所有被 `SkillRegistry` 注册过的 Skill 的副本（内容与源目录一致）。
2. 当源目录中存在不含 `SKILL.md` / 不含 frontmatter 的子目录时，这些目录既不应被注册也不应被拷贝。
3. 当用户 resume 一个旧 Session 时，`skill_root` 不应发生任何覆盖或补齐。
4. 当 `skill_source_paths` 为空（所有入口都没配置）时，Session 创建行为与当前发布版一致（仅内置技能）。

### 需求 3 — 运行期手动刷新

**用户故事：** 作为演示人员，我在演示途中修了 skill 源目录的某个 bug，我希望当前 Session 能立刻看到最新内容，不必新建会话。

#### 验收标准

1. 在 TUI 中执行 `/skills resync` 后，当前 Session 的 `skill_root` 被清空并按 D-04 规则重新全量拷贝；原先会话历史不受影响。
2. 在 Web 会话菜单点击「重新同步技能」后，后端 `POST /api/sessions/{id}/skills:resync` 返回 `200` 且 `skill_root` 行为同上；前端刷新技能面板。
3. 刷新后 Agent 的下一次对话能立即读到最新 skill 内容。
4. 当 `skill_source_paths` 为空时，刷新应无异常，等效 no-op，但应返回明确提示文本（`"no skill source configured"`）。

### 需求 4 — 完全离线部署

**用户故事：** 作为运维，我希望在客户内网、无 Casdoor 无 Skill Registry 的条件下，blade-agent 以本地密码登录 + 本地技能方式完整运行，且不会有任何意外的外部 HTTP 请求。

#### 验收标准

1. 当未配置任何 Casdoor 环境变量时，Web 登录页展示本地密码登录表单（现有降级路径）。
2. 当 `SKILL_REGISTRY_URL` 未设置或显式为空字符串，且 `skill_source_paths` 指向有效目录时，创建 Session → 对话 → 调用本地 Skill 的完整流程应可用。
3. 在离线模式下，所有涉及 Registry 的 HTTP 出口应通过统一 helper 判断并短路：
   - `SkillRegistry.search()` / `fetch_remote_content()` / `download_skill()` 不发起 HTTP
   - `server/routes/registry.py` 的代理路由返回 `503`
   - `server/routes/skill_data.py` 的上传/资源拉取返回 `503`
   - `host/skills/info.py` 的资源详情拉取直接返回 None 且不发请求
4. 离线测试（monkeypatch `httpx`）应断言整个离线流程中 `httpx.Client`/`AsyncClient` 的 `send`/`request` 永不被调用。

## 附录：方案 2（弱需求）可行性结论

> 「保留 Skill Registry、去掉 Casdoor」的可行性写在 design.md 的附录章节，不进入本次验收范围。
