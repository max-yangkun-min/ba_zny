# 需求文档：复用 Skill Editor 的文本预览/编辑能力

## 简介

右侧 PreviewPanel 在展示文本类文件（`type: "file" | "markdown"`）时，目前仅用只读 `<pre>` 渲染。本次把 Skill Editor 使用的 `CollabEditor`（`@agent/collab-editor`）复用进来，让用户在普通文本文件预览里也能：

1. 在预览里就地编辑并写回工作区原文件；
2. 把整个文件或选中片段作为上下文引用，推入当前会话的 pending context；

同时顺手修复技能商店 Pill：未配置技能商店 URL 时整个 Pill 隐藏，不再显示"尚未登录技能商店 / 暂时不可用"。

## 关键决策

- **D-01 作用范围**：仅替换右侧 `PreviewPanel` 的文本类分支（`type: "file"` 与 `type: "markdown"`）。聊天中的 `FilePreviewDialog`（ship-attack）本次不动。
- **D-02 默认只读**：打开时进入 `readOnly` 预览模式；头部提供"编辑"按钮切换到可编辑状态。避免误修改工作区。
- **D-03 保存语义**：可编辑态下，用户显式触发保存（按钮 + `⌘/Ctrl+S`）才写回工作区原文件。未保存时 tab 标题显示 dirty 标记。
- **D-04 引用整文件**：提供"引用到对话"按钮，将当前文件作为一条 `PendingContextSignal` 推入 `ui-bridge-store.pendingContexts[sessionId]`，label 用文件名，content 用当前（可能已编辑未保存的）文本。
- **D-05 引用片段**：复用 `CollabEditor` 内建 `onQuote(QuotePayload)` 回调；用户在预览里选中文字后点"引用选中"，同样推入 pending context，label 形如 `文件名 · 选段`。
- **D-06 文件定位**：依赖 `PreviewTarget.key`（或 fallback 到 title）作为工作区文件路径，传给 `CollabEditor` 的 `filePath`。无 key 时禁用编辑/保存，仅支持引用。
- **D-07 技能商店 Pill 隐藏**：在后端 `SkillStats` 增加 `remote_configured: bool` 字段（根据技能商店 URL 是否配置），前端 `SkillStatusBar` 在 `remote_configured === false` 时从 items 中整项剔除（不占位、不显示"暂时不可用"类文案）。

## 需求

### 需求 1 — 文本文件预览可编辑

**用户故事：** 作为非技术用户，我想在右侧预览面板里直接编辑打开的文本文件，以便不用切到 Skill Editor 或外部工具。

#### 验收标准

1. 打开 `type: "file"` 或 `type: "markdown"` 的 artifact 时，内容由 `CollabEditor` 渲染，初始为 `readOnly`。
2. 当用户点击头部"编辑"按钮时，编辑器切换到可写模式；再次点击恢复只读。
3. 当用户在可编辑模式下修改内容时，tab 标题出现 dirty 标记（例如前缀 `•`）。
4. 当用户按 `⌘/Ctrl+S` 或点击"保存"时，系统应将当前内容写回 `PreviewTarget.key` 指向的工作区文件，成功后清除 dirty 标记。
5. 当 artifact 没有 `key`（无法定位文件）时，"编辑"按钮应禁用，并显示 tooltip 解释。

### 需求 2 — 引用文件/片段到对话

**用户故事：** 作为用户，我想把正在看的文本文件或其中一段作为上下文发给 Agent，而不用手动复制粘贴。

#### 验收标准

1. 预览头部应提供"引用到对话"按钮；点击时将当前文件的完整文本推入 `pendingContexts[activeSessionId]`，label 为文件名。
2. 当用户在预览中选中文字时，应出现"引用选中"浮窗（由 `CollabEditor` 的 selection quote 机制提供）；点击后将选中片段推入 pending context，label 形如 `文件名 · 选段`。
3. 推入成功后，`ChatInput` 下方的 context pills 应立即出现对应条目。
4. 引用动作不应修改工作区文件，也不依赖保存状态（允许引用用户刚编辑但未保存的文本）。

### 需求 3 — 技能商店 Pill 条件渲染

**用户故事：** 作为未部署技能商店的自托管用户，我不想在状态栏看到"技能商店暂时不可用 / 尚未登录技能商店"这种无用提示。

#### 验收标准

1. 后端 `SkillStats` 响应应包含 `remote_configured: boolean` 字段，当且仅当技能商店 URL/接入点已配置时为 `true`。
2. 当 `remote_configured === false` 时，`SkillStatusBar` 的"已安装 N 个技能 / 尚未登录技能商店"这项 Pill 不渲染。
3. 当 `remote_configured === true` 时，保持现有行为（显示已安装数或"尚未登录技能商店"）。
