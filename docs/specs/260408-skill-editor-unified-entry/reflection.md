> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 实现反思

## 反思结论

本次实现整体方向正确，统一入口、统一 template、SKILL.md 写入校验和前后端链路已经成型，但在细节上存在三类问题：

1. 统一 template 已经落地，但代码里仍残留一批旧入口 prompt/template 常量和对外导出，增加了维护面，也弱化了“只剩一个 skill_editor template”的事实。
2. 新 session 仍然会回填一个伪造的 legacy `entry_type=skill_editor:create_from_scratch`，这会把统一入口重新伪装成旧入口，属于兼容层越界。
3. Built-in guide 虽然存在，但模板示例没有完整覆盖所有 section，`## 工具说明` 只在说明文字里出现，没有在示例里真正示范，D-07 没有完全做透。
4. Landing 页主体功能完整，但有两处和需求文案不完全对齐：支持格式说明放在上传框内部而不是下方，主按钮文案不是需求里的“开始创建 →”；同时拖拽高亮状态在子元素间移动时容易抖动。

以上问题已直接修复，并补充测试覆盖。

## 已修复问题

### 代码质量

- 删除 `skill_editor.py` 中已经失去业务意义的四套 legacy prompt/template 常量，只保留统一的 `SKILL_EDITOR_TEMPLATE`。
- 收缩 `templates/__init__.py` 的导出面，避免把废弃入口继续暴露给其他模块。
- 在 `file_ops.py` 中抽出 `_is_skill_md_path()`，去掉 Write/Edit 两处重复的路径判断。
- 调整 SKILL.md 写入校验顺序，先执行 planning mode 的路径限制，再执行 SKILL.md 规则校验，行为更一致。
- 修复 landing 页拖拽高亮状态在 `dragenter/dragleave` 交错时的闪烁问题。

### 架构合理性

- 停止为新的统一 `skill_editor` session 写入伪 legacy `entry_type`。
- `entry_type` 回填现在只对旧的四个 deprecated `template_id` 生效，并且保持原始旧入口语义，不再把所有历史都压成 `create_from_scratch`。
- 前端 `TemplateId` 类型收敛为 `default | skill_editor`，避免继续在 Web 层暴露已经合并掉的旧入口。

### D-01 到 D-07 核对

#### D-01 统一入口

- 现状：已实现三张信息卡、统一上传区、统一创建按钮、开发中技能列表。
- 修复：把“支持文件格式说明”移到上传区下方；主按钮文案改为“开始创建 →”；修复拖拽态抖动。

#### D-02 文件先暂存再创建 session

- 现状：已实现前端 `File[]` 暂存，创建 session 后再上传，跳转后由 `SkillCreatorPage` 自动发送“开始”。
- 结论：无 scope reduction。

#### D-03 SKILL.md 完整格式规范

- 现状：Write/Edit 校验覆盖 frontmatter、必选 section、Mermaid flowchart。
- 修复：Built-in guide 中补上完整模板示例，确保规范不是“只写规则，不给标准写法”。

#### D-04 写入校验

- 现状：Write/Edit 都会校验 `skill_data/SKILL.md`，失败会拒绝或回滚。
- 修复：补充“Mermaid 不在执行流程章节内”的测试；抽出路径 helper，降低两处逻辑漂移风险。

#### D-05 三张信息卡复用旧配图

- 现状：已使用 `import-deliverables.webp`、`import-document.webp`、`extract-history.webp`。
- 结论：无 scope reduction。

#### D-06 后端合并为单一 template

- 现状：运行时注册表只保留 `DEFAULT_TEMPLATE` 与 `SKILL_EDITOR_TEMPLATE`，旧值通过 `coerce_template_id()` 归一化。
- 修复：删除残留的旧入口 prompt/template 常量导出；修正新 session 仍写 legacy `entry_type` 的兼容层越界问题。

#### D-07 Built-in Skill 规范说明

- 现状：guide 已复制到 skill editor session 并通过 `skill_ids` 关联。
- 修复：补齐 `SKILL.md` 模板示例，完整覆盖 `何时使用 / 前置条件 / 执行流程 / 注意事项 / 工具说明 / 产物规范`；在完整示例里补上 `## 工具说明`，避免示例和规范不一致。

## 验证

- `uv run pytest tests/test_host_sessions.py tests/test_tool_providers.py -q`
- `cd web && pnpm --filter @agent/web typecheck`
- 后续已继续执行用户要求的全量 `pytest` 与前端类型检查
