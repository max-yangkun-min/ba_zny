# 技术设计：复用 Skill Editor 的文本预览/编辑能力

## 架构概览

```
PreviewPanel
 └─ PreviewContent(target)
      ├─ type=file / markdown  ──▶  TextArtifactView（新）
      │                                ├─ Header: [编辑][保存][引用到对话]
      │                                └─ CollabEditor
      │                                     ├─ readOnly 受 TextArtifactView 控制
      │                                     ├─ onChange → 本地 dirty 状态
      │                                     ├─ onQuote  → pushPendingContext
      │                                     └─ 文件保存 → file API
      └─ 其他 type 不变
```

数据流：
- 入口仍是 `useUiStore.pushArtifact({type:"file"|"markdown", content, key: filePath, title})`。
- 编辑内存态放在 `TextArtifactView` 本地 state（按 `key` 区分），不污染 `useUiStore`。保存成功后用 `useUiStore.upsertArtifact` 同步 `content`。
- 引用写入 `useUiBridgeStore.pushPendingContext(sessionId, {label, content})`；sessionId 读自现有 active session store（复用 `ChatInput` 当前拿 `activeSessionId` 的同一来源）。
- 保存走后端文件写 API：沿用 Skill Editor 现有保存路径（见文件清单），由 Codex 阅读实现细节后决定具体端点 / 客户端函数。

## 文件清单

**新增**
- `web/apps/web/src/components/preview/TextArtifactView.tsx`
  - 包装 `CollabEditor`，处理 readOnly 切换、dirty 状态、保存、引用按钮。
  - Props: `{ target: PreviewTarget }`。

**修改**
- `web/apps/web/src/components/preview/PreviewPanel.tsx`
  - `PreviewContent`：`case "file"` 与 `case "markdown"` 改为渲染 `TextArtifactView`，不再用 `FilePreview` / `MarkdownPreview`。
  - 若 `FilePreview.tsx` / `MarkdownPreview.tsx` 之后无其他引用，保留（可能有被其它入口使用，不要删）。
- `web/packages/core/src/components/chat/SkillStatusBar.tsx`
  - `items` 数组改为过滤：当 `skillStats.remote_configured === false` 时去掉 "total" 项。
- `web/packages/core/src/schemas/skill.ts`
  - `SkillStats` 增加 `remote_configured: boolean`。
- `web/packages/core/src/hooks/use-skill-stats.ts` & `use-global-skill-stats.ts`
  - `EMPTY_SKILL_STATS` 增加 `remote_configured: false`。
- `host/src/blade_agent/host/_engine_skills.py`（以及 server 暴露 stats 的路由）
  - `skill_stats()` 返回体补上 `remote_configured`，依据技能商店 URL 是否配置判断。具体字段名 Codex 阅读现有 skill 配置实现后决定（检查 `SkillRegistry` / `ClawHub` 的配置读取）。
- `tests/test_orchestrator_engine.py`（以及其它断言 skill stats 的测试）
  - 更新断言，加入 `remote_configured` 字段。

## 关键决策细节

### D-02 / D-03 编辑态与保存
- `TextArtifactView` 本地维护 `isEditing` 和 `draftContent`。未编辑时 `CollabEditor.content = target.content`；进入编辑模式时切换为 `draftContent`。
- 保存链路：**Codex 需要阅读 Skill Editor 现有保存代码**（起点 `web/apps/web/src/stores/editor-store.ts` 及其 save 调用），复用相同的后端写文件 API。不为本需求新增端点；若发现没有可用通用 API，退回为新增一个 `saveFile(path, content)` helper 并记录在 `apps/web/src/api/` 下。
- 保存失败用现有 toast 机制提示（在 apps/web 里找一处既有 toast 用法）。

### D-04 / D-05 引用机制
- "引用整文件" 按钮 →  `useUiBridgeStore.pushPendingContext(sessionId, { label: title ?? key, content: currentContent })`。
- 选中片段 →  `CollabEditor` 已内建 selection 浮窗；把 `onQuote` 绑到 `(payload) => pushPendingContext(sessionId, { label: "${fileName} · 选段", content: payload.text })`。
- 无 active session 时按钮禁用。

### D-07 技能商店 Pill
- 判断依据：技能商店 URL 是否已配置（例如 `BLADE_SKILL_STORE_URL` / `ClawHub` endpoint 配置；具体以项目现有实现为准）。
- 前端 `items` 里 "total" 项用 filter 方式剔除，不要仅仅清空文本；否则仍会渲染空 Pill 占位。

## 测试策略

- 手动：
  - 点击工具结果里的文件路径 → 右侧出现新预览 → 默认只读 → 点"编辑"→ 修改 → 保存 → 刷新后内容已更新。
  - 选中一段文本 → "引用选中" → ChatInput 下方出现对应 context pill。
  - 本地未配置技能商店 URL 时，状态栏不再显示"尚未登录技能商店" Pill。
- 单元/集成：
  - 更新 `test_orchestrator_engine.py` 断言新字段。
  - 前端 `MessageContextPills` 测试若存在，补一个"从预览引用"注入链路的断言（Codex 自行判断是否值得加）。

## 边界与非目标

- 不改 `FilePreviewDialog`（ship-attack）。
- 不改 `DiffPreview` / `HtmlPreview` / 其它非文本类型分支。
- 不为 `key` 缺失的 artifact 新造文件存储机制——直接禁用保存。
- 不实现跨 tab 共享草稿；切换 tab 草稿仍保留在 `TextArtifactView` 组件 state 中（按 key 区分），关闭 tab 即丢弃。
