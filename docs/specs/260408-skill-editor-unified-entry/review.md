> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 设计审查

## 阻断问题

### 1. Built-in Skill 实际不会被限制在 `skill_editor` template 内，而且目录发现逻辑不够可靠

- 设计稿将 `builtin__skill_editor_guide` 视为仅供 `skill_editor` template 使用，并认为通过 `skill_ids` 关联即可生效（`docs/specs/260408-skill-editor-unified-entry/design.md:150-152`）。
- 现有实现里，`sync_builtin_skills()` 会把 `core/builtin_skills/` 下的所有目录复制到每一个 session 的 `.agent/skills/`（`host/src/blade_agent/host/_engine_helpers.py:51-64`），而 `ChatOrchestrator` 构建 prompt 时会直接把 session 下的全部 skills 注入 `<available_skills>`（`host/src/blade_agent/host/orchestrator/chat.py:431-449`，`host/src/blade_agent/host/skills/registry.py:494-529`）。
- 这意味着只要把 `builtin__skill_editor_guide` 放进 `core/builtin_skills/`，它就会出现在所有 session 的 prompt 里，不是设计稿描述的“仅 `skill_editor` session 引用”。
- 同时，`resolve_builtin_skills_dir()` 依赖向上找到 `.git` 再拼出 `core/builtin_skills`（`host/src/blade_agent/host/_engine_helpers.py:40-48`）。一旦运行环境不是仓库工作树，`sync_builtin_skills()` 会静默失效；随后 `engine.create_session()` 里的 `_sync_template_skills()` 会因为找不到模板预加载 skill 而直接失败（`host/src/blade_agent/host/engine.py:217-246`）。

**建议：**

- 不要把 template 专属引导 skill 放进“全局复制到所有 session”的 builtin 目录，除非同步改造 prompt 注入逻辑，只注入 `template.skill_ids` 白名单。
- 为 builtin skills 增加非 `.git` 场景下的定位方案或启动期自检，避免在打包、CI、容器环境里创建 session 失败。

### 2. “服务端强制校验 SKILL.md” 目前只覆盖工具链路，前端直接保存会绕过

- 设计稿把校验挂在 `file_ops.py` 的 Write / Edit 拦截点，并声明“SKILL.md 校验是服务端强制的，不依赖前端”（`docs/specs/260408-skill-editor-unified-entry/design.md:123-133,213`）。
- 但现有前端文本编辑器保存文件时走的是 REST `PUT /api/sessions/{session_id}/files/{file_path}`（`web/apps/web/src/components/editor/TextEditor.tsx:39-51`），而服务端该路由直接 `resolved.write_text(content)`，没有任何 `SKILL.md` 校验（`server/src/blade_agent/server/routes/sessions.py:454-484`）。
- 这会导致 agent 通过工具写入时被拒绝、人工在前端保存同一文件时却能落盘无效内容，规则无法真正“强制执行”。

**建议：**

- 把 `SKILL.md` 校验下沉到共享的服务端写文件入口，至少覆盖 tool host 和 REST `PUT /files/*` 两条路径。
- 如果暂时只校验 agent 写入，需要在设计稿里明确收窄范围，不能写成“服务端强制”。

## 高风险问题

### 3. Template 合并只写了 `_registry.py`，但缺少对“读路径”和“prefix 过滤”的完整兼容约束

- 设计稿要求旧四个 template id 全部 coerce 到 `skill_editor`，并取消旧 template 在 `TEMPLATES` 中的注册（`docs/specs/260408-skill-editor-unified-entry/design.md:67-69`）。
- 现有聊天链路并不会再次调用 `coerce_template_id()`，而是直接用 `session_info.template_id` 去索引 `TEMPLATES[TemplateId(...)]`（`host/src/blade_agent/host/orchestrator/chat.py:190-199`）。
- 当前之所以能兜住历史 session，是因为 `SessionIndex._row_to_info()` 在读库时先做了 `coerce_template_id(template_id).value`（`host/src/blade_agent/host/sessions/index.py:282-294`）。设计稿没有把这条读路径列为必须保留的兼容点；如果实现时只改 `_registry.py`、不保留读时归一化，历史 session 一进入 chat / resume 就会因为 `TEMPLATES` 中没有旧 template 而失败。
- 另一个遗漏是 prefix 过滤。`SessionIndex.list()` / `count()` 仍按数据库原始 `template_id LIKE ?` 过滤（`host/src/blade_agent/host/sessions/index.py:203-252`），`template_prefix_from_legacy("skill_editor:")` 当前也返回 `skill_editor_`（`host/src/blade_agent/host/sessions/templates/_registry.py:48-59`），前端 `SkillsPage` 仍在调用 `listSessions("skill_editor_")`（`web/apps/web/src/components/studio/skills/SkillsPage.tsx:116-120`）。如果 template 收敛成单值 `skill_editor`，新的 session 将不再命中这类旧前缀查询。

**建议：**

- 在设计稿里显式要求保留 `SessionIndex._row_to_info()` 的读时归一化，并增加“历史 session 能直接 resume/chat”的回归测试。
- 把所有 skill editor session 的 canonical prefix 统一成 `skill_editor`，并同步更新 `template_prefix_from_legacy()`、前端查询和相关测试。

### 4. `_validate_skill_md()` 的示例规则比需求更宽松，而且会出现误判

- 设计稿给出的校验实现完全基于正则（`docs/specs/260408-skill-editor-unified-entry/design.md:86-120`），但与需求本身并不一致：
  - `re.search(r"^name:\\s*.+", yaml_block, re.M)` / `description` 这一写法会把 `name: ""`、`description: ""` 判定为合法，和“非空字段”的需求冲突。
  - `content.find("---", 3)` 没有限定 frontmatter 结束分隔符必须独占一行，YAML 里只要出现 `---` 就可能提前截断。
  - `re.search(r"```mermaid\\s*\\n(.*?)```", content, re.S)` 会在整个文档范围找第一个 mermaid 块，无法保证它位于 `## 执行流程` section 内。
  - `re.search(r"^\\s*flowchart\\s", mermaid_match.group(1), re.M)` 允许 `flowchart TB`、`flowchart RL` 等方向，和需求写的 `TD / LR` 不一致。
- 路径拦截条件 `Path(file_path).name == "SKILL.md" and "skill_data" in file_path` 也很脆弱（`docs/specs/260408-skill-editor-unified-entry/design.md:125-131`）：它会误伤包含 `skill_data` 子串的其他路径，也可能漏掉等价但字符串形式不同的路径。

**建议：**

- frontmatter 先按边界切片，再用 YAML 解析后做“非空字符串”校验。
- 先切出 `## 执行流程` section，再校验 mermaid block 和允许的 flowchart 方向。
- 用 sandbox 相对路径或 `Path.parts` 做精确匹配，只拦截 `skill_data/SKILL.md`。

### 5. 设计要求“保留 `init_skill_editor_workspace()` 不变”，但当前脚手架天然不满足新校验

- 当前初始化出来的 `skill_data/SKILL.md` 只有 frontmatter 和一个一级标题（`host/src/blade_agent/host/sessions/templates/skill_editor.py:12-32`），没有 `## 何时使用`、`## 执行流程`，也没有 mermaid flowchart。
- 设计稿同时要求 Edit 路径也触发整文件校验并在失败时回滚（`docs/specs/260408-skill-editor-unified-entry/design.md:49,133`）。
- 这意味着新 session 刚创建出来就是“非法基线”。只要 agent 或用户走的是增量 Edit，而不是一次性 full Write，把文件一步改到完全合法之前，所有编辑都会被回滚。

**建议：**

- 要么把初始脚手架改成最小合法模板。
- 要么在设计上明确首轮只能用 full Write 覆盖，不能从无效脚手架做增量 Edit。

## 中风险问题

### 6. `createSession -> uploadFiles -> navigate -> auto-start` 没有直接竞态，但缺少 partial failure / 回滚策略

- 设计稿的顺序本身是串行的（`docs/specs/260408-skill-editor-unified-entry/design.md:16-24,163-166,196-197`），`SkillCreatorPage` 的 auto-start 也确实发生在新页面 mount 之后（`web/apps/web/src/pages/SkillCreatorPage.tsx:165-177`），因此不存在“消息先于上传完成发送”的直接竞态。
- 但现有 `uploadFiles()` 在 HTTP 413 时会直接返回 `{uploaded, failed}`，不会抛错（`web/packages/core/src/api/sessions.ts:174-217`）。如果 landing 页按设计简单 `await uploadFiles()` 后立刻跳转，agent 可能会在只拿到部分文件的情况下自动开始。
- 此外，`createSession()` 成功、上传失败时，如果前端已经把该 session 标记成 fresh / optimistic session，就会留下一个“已创建但未按预期初始化”的悬空会话。

**建议：**

- 把 `failed.length > 0` 视为显式分支处理，而不是默认继续跳转。
- 明确上传失败后的回滚策略：删除刚创建的 session，或至少清理 fresh 状态并提示用户重试。

### 7. 前端类型收敛不只改 `SkillEditorTemplateId`，还需要同步更新 prefix 查询、旧常量和测试断言

- 设计稿只列了 `web/packages/core/src/schemas/session.ts` 的类型收敛（`docs/specs/260408-skill-editor-unified-entry/design.md:175-190`），但现有调用点不止这里：
  - `SkillsPage` 仍有旧四入口的 `ENTRY_CARDS`、`creatingTemplateId`、`handleCreateSession(templateId)` 和 `listSessions("skill_editor_")`（`web/apps/web/src/components/studio/skills/SkillsPage.tsx:116-177`）。
  - `sessionsApi.createSession()` 的参数类型也要和后端 `CreateSessionRequest.template_id`、宿主侧 `TemplateId` 枚举一起收敛（`web/packages/core/src/api/sessions.ts:77-84`，`server/src/blade_agent/server/routes/sessions.py:50-55,109-125`）。
  - 现有测试大量直接断言旧 template id 和旧 prompt/template 常量，例如 `tests/test_host_sessions.py`、`tests/test_server_e2e.py`、`tests/test_orchestrator_prompt.py`。
- 如果只改前端类型定义，不同步处理这些调用点和测试，改动会停留在编译通过但行为不完整的状态。

**建议：**

- 在设计稿里补一份跨层 checklist：host enum、server schema、web schema、SkillsPage 查询逻辑、测试断言一起迁移。
- 明确 API 对历史 session 的 `template_id` 返回值是“保留旧值”还是“统一归一化成 `skill_editor`”，否则前后端很难写出一致逻辑。

## 建议补充测试

- 历史 session 数据库存的是旧四个 `template_id` 时，`get_session` / `list_sessions` / `chat` / `resume` 都能落到统一 template。
- `template_id_prefix="skill_editor"` 时，新旧 session 都能被查到；旧的 `"skill_editor_"` 查询是否还要兼容，需要有明确断言。
- 通过 tool Write、tool Edit、REST `PUT /files/skill_data/SKILL.md` 三条路径分别验证 `SKILL.md` 校验。
- 验证初始脚手架下的第一次增量 Edit 是否会被回滚；如果会，需确认这是设计接受的行为。
- 上传出现 `413` 且 `failed` 非空时，页面是否阻止 auto-start，是否正确提示用户哪些文件未上传。
- 在没有 `.git` 的运行环境中创建 `skill_editor` session，确认 builtin guide 能被发现，或在启动时给出明确错误。

## 本轮复审（2026-04-08）

### 已修复

1. `SessionIndex` 的 `template_id_prefix` 过滤仍然直接拼 `LIKE '{prefix}%'`，没有复用 `template_prefix_from_legacy()`，而且 `_` / `%` 没有转义。结果是旧前缀 `skill_editor:` / `skill_editor_` 无法稳定落到统一入口，`skill_editor` 这类带下划线的 canonical prefix 也会被 SQLite 当成通配模式处理，产生误匹配。现已在 [`host/src/blade_agent/host/sessions/index.py`](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/lazy-wibbling-toucan/host/src/blade_agent/host/sessions/index.py) 中统一做 legacy prefix 归一化，并用 `ESCAPE '\'` 对 `LIKE` 前缀进行转义；同时在 [`host/src/blade_agent/host/sessions/templates/_registry.py`](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/lazy-wibbling-toucan/host/src/blade_agent/host/sessions/templates/_registry.py) 兼容了旧的 `"skill_editor_"` 前缀。
2. `_validate_skill_md()` 之前只要 Mermaid 首行以 `flowchart` 开头就放行，`flowchart foo` 这类非法方向也会被误判为合法，和需求里的“必须是合法 flowchart”不一致。现已在 [`host/src/blade_agent/host/tool_host/file_ops.py`](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/lazy-wibbling-toucan/host/src/blade_agent/host/tool_host/file_ops.py) 收紧为仅接受合法方向（`TD` / `LR` / `TB` / `RL` / `BT`），并补了对应回归测试。
3. 内置 guide 虽然被复制到了 session，但其自身内容缺少 `## 执行流程`，不利于 agent 直接把它当作标准技能示例理解。现已在 [`host/src/blade_agent/host/sessions/templates/_skill_editor_guide/SKILL.md`](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/lazy-wibbling-toucan/host/src/blade_agent/host/sessions/templates/_skill_editor_guide/SKILL.md) 补上最小合法流程图章节，使其更贴近最终产物格式。

### 验证

- `uv run pytest tests/ -x -q` 通过
- `cd web && pnpm --filter @agent/web typecheck` 通过
