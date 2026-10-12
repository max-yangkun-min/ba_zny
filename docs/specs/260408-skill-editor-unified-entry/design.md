> 会话模板机制及旧字段已退出；本文相关描述仅为历史设计，当前身份与升级方案见 [退出设计](../261012-remove-session-template-fields/design.md)。

# 技术设计：Skill Editor 统一入口 + SKILL.md 格式规范

## 架构概览

```
┌─────────────────────────────────────────────────────────┐
│  SkillsPage (Landing)                                    │
│  ┌───────┐ ┌───────┐ ┌───────┐                          │
│  │业务文档│ │流程文档│ │参考案例│  ← 信息展示卡片         │
│  └───────┘ └───────┘ └───────┘                          │
│  ┌─────────── Upload Zone ───────────┐                   │
│  │  拖拽/点击上传 → File[] 暂存       │                   │
│  └───────────────────────────────────┘                   │
│  [ 开始创建 → ]                                          │
│    ↓ click                                               │
│    1. createSession(template_id="skill_editor")          │
│    2. uploadFiles(sessionId, ".", pendingFiles)           │
│    3. navigate → /studio/skill-editor/{sessionId}        │
└─────────────────────────────────────────────────────────┘
         ↓
┌─────────────────────────────────────────────────────────┐
│  SkillCreatorPage                                        │
│    auto-send "开始" → agent 读取上传文件开始工作          │
│    agent 使用 Write 写入 SKILL.md → 触发格式校验         │
└─────────────────────────────────────────────────────────┘
```

## 改动清单

### 1. 后端：Template 合并

**文件：`host/src/blade_agent/host/sessions/templates/_types.py`**

新增 TemplateId：

```python
class TemplateId(StrEnum):
    DEFAULT = "default"
    SKILL_EDITOR = "skill_editor"  # 新增统一入口
    # 保留旧值——coerce_template_id() 会归一化到 SKILL_EDITOR
    SKILL_EDITOR_IMPORT_DELIVERABLES = "skill_editor_import_deliverables"
    SKILL_EDITOR_IMPORT_DOCUMENT = "skill_editor_import_document"
    SKILL_EDITOR_EXTRACT_HISTORY = "skill_editor_extract_history"
    SKILL_EDITOR_CREATE_SCRATCH = "skill_editor_create_scratch"
```

**文件：`host/src/blade_agent/host/sessions/templates/skill_editor.py`**

- 删除四个独立 prompt，写一个统一 prompt（覆盖所有场景）
- 新增 `SKILL_EDITOR_TEMPLATE`：
  ```python
  SKILL_EDITOR_TEMPLATE = SessionTemplate(
      id=TemplateId.SKILL_EDITOR,
      title="技能编辑",
      default_mode=ModeId.EXECUTING,
      skill_ids=("builtin/skill_editor_guide",),
      extra_tools=frozenset({"builtin:ListSessions", "builtin:GetSessionHistory"}),
      prompt=SKILL_EDITOR_PROMPT,
      init_session=init_skill_editor_workspace,
  )
  ```
- `init_skill_editor_workspace()` 改造：初始 SKILL.md 改为最小合法模板（包含 YAML frontmatter + `## 何时使用` + `## 执行流程` + 占位 mermaid 块），确保脚手架本身通过校验，agent 可安全做增量 Edit
- 保留旧四个 Template 常量（指向旧 TemplateId）用于测试向后兼容，但不注册到 TEMPLATES

**文件：`host/src/blade_agent/host/sessions/templates/_registry.py`**

- `TEMPLATES` dict 只注册 `DEFAULT_TEMPLATE` + `SKILL_EDITOR_TEMPLATE`
- `LEGACY_ENTRY_TYPE_TO_TEMPLATE_ID`：旧四个 entry type 全部映射到 `TemplateId.SKILL_EDITOR`
- `coerce_template_id()`：旧四个 TemplateId 值（`skill_editor_import_deliverables` 等）也归一化到 `SKILL_EDITOR`
- **关键兼容点**：`SessionIndex._row_to_info()` 读库时已有 `coerce_template_id()` 归一化，必须保留。历史 session 的旧 template_id 在读出时自动归一化为 `skill_editor`，chat/resume 时从 `TEMPLATES` 能正常查到
- `template_prefix_from_legacy()`：`"skill_editor:"` 前缀映射改为返回 `"skill_editor"`（精确匹配 + LIKE `skill_editor%`），使新旧 session 都能被查到

### 2. 后端：统一 Prompt

合并后的 prompt 覆盖所有场景：
- 用户上传了文件 → 分析文件内容提取流程
- 用户没上传文件 → 通过对话引导创建
- 用户提到历史协作 → 用 ListSessions/GetSessionHistory 提取

prompt 中引用 Built-in Skill（`builtin/skill_editor_guide`），要求 agent 先读取该 skill 了解 SKILL.md 格式规范后再写入。

### 3. 后端：SKILL.md 校验（file_ops.py）

**文件：`host/src/blade_agent/host/tool_host/file_ops.py`**

参照 `_normalize_plan_yaml()` 模式，新增 `_validate_skill_md(content: str) -> tuple[str | None, str | None]`。

**校验规则（整合 review 反馈后）：**
1. **YAML frontmatter**：用 `yaml.safe_load()` 解析 frontmatter 块，校验 `name` 和 `description` 为非空字符串（不是空引号）
2. **必选 section**：`## 何时使用` 和 `## 执行流程` 必须存在
3. **Mermaid flowchart**：先切出 `## 执行流程` section 的内容，再在其中查找 ` ```mermaid ` 代码块，要求以 `flowchart` 关键字开头（不限方向，TD/LR/TB/RL 均可）
4. **路径匹配**：用 `Path(resolved_path).parts` 精确匹配，要求最后两段为 `("skill_data", "SKILL.md")`，避免子串误判

**Write 拦截点**：在 Write handler 中，写入前校验，不通过则 `_json_error()` 拒绝

**Edit 拦截点**：编辑后读取完整内容校验，不通过则回滚到编辑前版本（与 PLAN.yaml Edit 逻辑一致）

**scope 限定**：本次仅校验 agent 通过 tool 写入的路径。REST `PUT /files/*` 路由暂不加校验（前端文本编辑器是高级用户用的，允许手动编辑不合规内容）。后续如有需要再扩展。

### 4. 后端：Built-in Skill

**方案调整（整合 review #1 反馈）：**

不放入 `core/builtin_skills/`（那里的 skill 会被复制到所有 session），而是放在 `host/src/blade_agent/host/sessions/templates/` 目录下作为嵌入资源：

```
host/src/blade_agent/host/sessions/templates/
├── _skill_editor_guide/
│   └── SKILL.md        ← Built-in Skill 内容
├── skill_editor.py     ← init_session 时复制到 session 的 .agent/skills/
└── ...
```

`init_skill_editor_workspace()` 负责把 `_skill_editor_guide/` 复制到 session 的 `.agent/skills/builtin/skill_editor_guide/`。这样：
- 只有 `skill_editor` template 的 session 才有这个 skill
- 不依赖 `.git` 目录发现机制
- 不污染其他 template 的 session

Built-in Skill 内容：
- SKILL.md 完整格式模板
- 每个 section（何时使用/前置条件/执行流程/注意事项/工具说明/产物规范）的写作要求
- Mermaid flowchart 语法指南（条件分支 `{}`、并行、子图 `subgraph`）
- 一个完整的示例 SKILL.md

### 5. 前端：Landing 页面改造

**文件：`web/apps/web/src/components/studio/skills/SkillsPage.tsx`**

**改动：**
- 删除 `ENTRY_CARDS` 四卡片数组和 2x2 grid
- 新增三张信息卡定义（业务文档/流程文档/参考案例），仅作展示，不可点击
- 新增上传区域组件（拖拽 + 点击），暂存 `File[]` 到 `useState`
- 新增已选文件列表展示（文件名 + 大小 + 删除按钮）
- 修改 `handleCreateSession()`：
  1. 调用 `sessionsApi.createSession("技能编辑", "skill_editor")`
  2. 如果有 pendingFiles，`await sessionsApi.uploadFiles(sessionId, ".", pendingFiles)`
  3. 检查 upload 结果：`failed.length > 0` 时 toast 提示哪些文件失败，但仍继续跳转（session 已创建，不回滚）
  4. 跳转到 `/studio/skill-editor/${sessionId}`

**配图选择**（从现有 4 张选 3 张）：
- 业务文档 → `import-deliverables.webp`
- 流程文档 → `import-document.webp`
- 参考案例 → `extract-history.webp`

**文件暂存方案**：`useState<File[]>` — 上传在 landing 页完成，跳转前已上传完毕，不需要跨路由传递。

### 6. 前端：类型收敛

**文件：`web/packages/core/src/schemas/session.ts`**

```typescript
export type TemplateId =
  | "default"
  | "skill_editor"  // 新增
  // 保留旧值用于向后兼容（历史 session 的 template_id 可能是旧值）
  | "skill_editor_import_deliverables"
  | "skill_editor_import_document"
  | "skill_editor_extract_history"
  | "skill_editor_create_scratch"

export type SkillEditorTemplateId = "skill_editor"
```

**跨层 checklist（整合 review #7 反馈）：**

| 层 | 文件 | 改动 |
|----|------|------|
| host enum | `_types.py` | 新增 `SKILL_EDITOR` |
| host registry | `_registry.py` | TEMPLATES 只注册新值，coerce 映射旧值 |
| host skill_editor | `skill_editor.py` | 统一 prompt + template + init 改造 |
| host file_ops | `file_ops.py` | SKILL.md 校验 |
| server schema | `routes/sessions.py` | 无需改动（`template_id` 是 `str`） |
| web schema | `session.ts` | 新增 `skill_editor` 类型 |
| web SkillsPage | `SkillsPage.tsx` | 重写 landing 页 |
| web 查询 | `SkillsPage.tsx` | prefix 查询改为 `"skill_editor"` |
| tests | `test_host_sessions.py` 等 | 更新断言，新增向后兼容测试 |

**API 返回值策略**：历史 session 的 `template_id` 经过 `_row_to_info()` 归一化，API 返回的已经是 `"skill_editor"`。前端不需要处理旧值。

### 7. 前端：SkillCreatorPage 适配

**文件：`web/apps/web/src/pages/SkillCreatorPage.tsx`**

- auto-start 逻辑不变（`isFreshSession` → send "开始"）
- 文件已在 landing 页上传完毕，不需要额外处理

## 需要修改/新建的文件

### 后端（host）
1. `host/src/blade_agent/host/sessions/templates/_types.py` — 新增 TemplateId
2. `host/src/blade_agent/host/sessions/templates/skill_editor.py` — 统一 prompt + template + init 改造
3. `host/src/blade_agent/host/sessions/templates/_registry.py` — 注册表 + coerce 映射
4. `host/src/blade_agent/host/sessions/templates/__init__.py` — 导出更新
5. `host/src/blade_agent/host/sessions/templates/_skill_editor_guide/SKILL.md` — 新建 Built-in Skill
6. `host/src/blade_agent/host/tool_host/file_ops.py` — SKILL.md 校验
7. `host/src/blade_agent/host/orchestrator/prompt.py` — 删除旧 `_SKILL_EDITOR_PROMPTS`（已迁移到 template.prompt）

### 前端（web）
8. `web/packages/core/src/schemas/session.ts` — 类型更新
9. `web/apps/web/src/components/studio/skills/SkillsPage.tsx` — 重写 landing 页

### 测试
10. `tests/test_host_sessions.py` — 更新 template 断言
11. 新增 SKILL.md 校验单测

## 测试策略

1. **SKILL.md 校验单测**：合法/不合法输入覆盖（缺 frontmatter、空 name、缺 section、缺 mermaid、mermaid 不在执行流程内等）
2. **Template coerce 测试**：旧四个 TemplateId 正确映射到 `skill_editor`
3. **向后兼容集成测试**：数据库存旧 template_id 的 session 能正常 list / get / chat / resume
4. **prefix 查询测试**：`template_id_prefix="skill_editor"` 同时命中新旧 session
5. **前端手动测试**：
   - Landing 页展示、拖拽上传、文件列表管理、开始创建完整流程
   - 无文件情况下创建
   - 上传部分失败时的提示和继续跳转
   - 开发中技能列表 resume 功能
   - 历史 session（旧 template_id）正确展示

## 安全考虑

- 文件上传大小限制由现有 upload API 的 413 处理机制保障
- SKILL.md 校验限于 agent tool 写入路径；前端文本编辑器（高级用户）不受限制
- `_validate_skill_md()` 的 YAML 解析使用 `yaml.safe_load()`，无代码执行风险
