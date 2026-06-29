---
name: bladehub_importer
description: "把 BladeHub 技能商店里已安装的 skill 导入到当前 Solution 的 solution_name/skills/ 目录"
summary: "从 BladeHub 导入技能"
---

## 何时使用

当用户在 Solution 编辑界面的「技能管理 → BladeHub」Tab 里点某个 skill 的「导入」按钮时，触发后端流程 `POST /api/sessions/{session_id}/solution-import-skill`。

> 说明：`init-skill-from-registry` 用于 Studio 技能编辑场景；**Solution 制作**走 `solution-import-skill`，目标目录为 `solution_name/skills/`。

## 工作流程

```mermaid
flowchart TD
    A[用户在 BladeHub Tab 点导入] --> B[前端二次确认]
    B --> C[POST solution-import-skill]
    C --> D[从 registry 下载到 .tmp_skills]
    D --> E[规范化 BladeHub 格式]
    E --> F[docker exec 搬到 solution_name/skills]
    F --> G[写入 .skill_id 并返回报告]
```

1. 前端 `BladeHubTab` 列出当前用户已安装的 skill（`/api/skills/installed`）。
2. 用户点「导入」→ 弹确认框（含 skill 中文名和来源 org）。
3. 用户确认 → `POST /api/sessions/{session_id}/solution-import-skill`，Body：`{ "skill_id": "<hub 上的 id>" }`。
4. 后端从 skill registry 解析并下载到 `<sandbox>/.tmp_skills/<dir_name>/`。
5. 调用 `_register_bladehub_skill()` 做格式转换（见下文「规范化步骤」）。
6. 在运行中的会话容器内以 root 身份执行 `mv` 到 `solution_name/skills/<display_name>/`，并写入 `.skill_id`。
7. 前端收到响应后刷新技能列表；可向用户展示 `normalizations` 与 `warnings`。

## 输入要求

- 用户已在 BladeHub 安装（star/install）目标 skill。
- 当前会话沙盒容器已启动（需先发过至少一条消息让 docker 容器起来）。
- 请求 Body 必须包含 `skill_id`（hub 上的完整 id，如 `local/blade-gis-ops`）。

## 规范化步骤（当前实现）

导入时 `_register_bladehub_skill()` 会执行以下操作（以代码为准）：

1. **提起 `versions/` 最新版本内容**：若存在 `versions/<ver>/`，将其中的文件移到 skill 根目录（根目录已有同名文件则保留根目录版本）。
2. **删除 `versions/` 目录**：Solution 不需要 BladeHub 的多版本快照结构。
3. **删除 `metadata.json`**：Solution 不使用 BladeHub 的 metadata 文件。
4. **删除 `__pycache__/`**：清理 Python 缓存。

以下内容**原样保留**（若 BladeHub skill 自带）：`SKILL.md`、`tools.py`、`references/`、`scripts/`、`data/`、`resource/` 等。

> 文档曾描述的 frontmatter 补全、`data→resource` 迁移、`_import_report.json` 等步骤**尚未在当前 `_register_bladehub_skill` 中实现**；若导入后格式不合 Solution 规范，需引导用户在对话中手工调整或重新生成 SKILL.md。

## 输出要求

成功时返回（字段以实际响应为准）：

```
POST /api/sessions/{session_id}/solution-import-skill
Body: { "skill_id": "local/blade-gis-ops" }
→ 200 {
    success: true,
    skill_id: "local/blade-gis-ops",
    display_name: "Blade-agent网页手册",
    dir_name: "Blade-agent网页手册",
    target_path: "solution_name/skills/Blade-agent网页手册",
    description: "...",
    normalizations: ["提起 versions/1.0.0/SKILL.md → SKILL.md", "删除 versions/ 目录", ...],
    warnings: [],
    preserved_extras: [],
    source_version: "",
    report_path: "solution_name/skills/.../_import_report.json",
    registration_path: "solution_name/skills/.../registration.json"
  }
→ 400 skill_id required
→ 404 Skill '<id>' not found
→ 500 容器未启动或 mv 失败
```

> `report_path` / `registration_path` 为 API 响应中的路径字段；当前 `_register_bladehub_skill` 未必在磁盘写入对应文件，以 `normalizations` / `warnings` 为准。

- 目标文件夹名优先用 `display_name`（中文名，与 BladeHub 列表一致），便于用户在文件树中辨认。
- 在 `solution_name/skills/<folder>/.skill_id` 写入原始 hub skill id，便于反查来源。

## 注意事项

- 导入是单向：BladeHub → Solution，不会自动 publish 回商店，也不会 unstar 原 skill。
- 目标目录已存在时会先删除再覆盖，避免半新半旧。
- 不会在 `solution.yaml` 里自动写入 `imported_skills`；若要在关系图谱中显式标记角色使用的导入技能，需在 `roles/<id>/role.yaml` 的 `imported_skills` 中声明。
- 导入失败会返回 HTTP 错误，前端应 alert 给用户，不会留下半成品目录。
