> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 实施计划

- [x] 1. 后端：Template 合并 + Built-in Skill + SKILL.md 校验
  - **文件**: `host/src/blade_agent/host/sessions/templates/_types.py`, `skill_editor.py`, `_registry.py`, `__init__.py`, `_skill_editor_guide/SKILL.md`(新建), `host/src/blade_agent/host/tool_host/file_ops.py`, `host/src/blade_agent/host/orchestrator/prompt.py`
  - **做什么**:
    - `_types.py`: 新增 `TemplateId.SKILL_EDITOR = "skill_editor"`
    - `skill_editor.py`: 合并四 prompt 为统一 prompt；新增 `SKILL_EDITOR_TEMPLATE`；改造 `init_skill_editor_workspace()` 生成最小合法 SKILL.md 脚手架 + 复制 guide skill
    - `_registry.py`: TEMPLATES 只注册新 template；旧四值 coerce 到 `SKILL_EDITOR`；更新 `template_prefix_from_legacy()`
    - `__init__.py`: 更新导出
    - `_skill_editor_guide/SKILL.md`: 新建 Built-in Skill（格式规范 + mermaid 语法指南 + 示例）
    - `file_ops.py`: 新增 `_validate_skill_md()` + Write/Edit 拦截点
    - `prompt.py`: 删除旧 `_SKILL_EDITOR_PROMPTS` dict 和 `build_skill_editor_guidance()` 方法
  - **完成标准**:
    - `uv run pytest tests/` 全部通过
    - `uv run ruff check core/src/ host/src/ server/src/` 无错误
    - 新建 session 的 `skill_data/SKILL.md` 是合法脚手架，通过 `_validate_skill_md()` 校验
    - 旧 template_id 的 session 能正常 coerce 到 `skill_editor`
  - **测试**: 新增 `_validate_skill_md()` 单测；更新现有 template 相关测试断言
  - _关联决策: D-03, D-04, D-06, D-07_

- [x] 2. 前端：统一入口 Landing 页 + 类型收敛
  - **文件**: `web/packages/core/src/schemas/session.ts`, `web/apps/web/src/components/studio/skills/SkillsPage.tsx`
  - **做什么**:
    - `session.ts`: 新增 `"skill_editor"` 到 TemplateId，SkillEditorTemplateId 收敛为 `"skill_editor"`
    - `SkillsPage.tsx`: 重写 landing 页：三信息卡（复用现有配图）+ 上传区域 + 已选文件列表 + 统一"开始创建"按钮 + 开发中技能列表保留；handleCreateSession 改为：createSession → uploadFiles → 检查 failed → navigate
    - Pencil 设计稿节点 `g43XK` 为 UI 参考，Codex 用 Pencil MCP 工具截图对照
  - **完成标准**:
    - `cd web && pnpm typecheck` 无错误
    - `cd web && pnpm lint` 无错误
    - Landing 页 UI 与 Pencil 设计稿 `g43XK` 一致：标题、三信息卡（含配图）、上传区域、开始创建按钮
    - 点击"开始创建"能正常创建 session 并跳转
    - 上传文件后创建 session，文件出现在 session sandbox 中
    - 无文件时也能正常创建
    - 开发中技能列表（resume）正常工作
  - **测试**: `pnpm typecheck` + `pnpm lint` 通过即可（UI 胶水代码，由端到端测试覆盖）
  - _关联决策: D-01, D-02, D-05_
