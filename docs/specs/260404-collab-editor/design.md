# 技术设计：通用协同编辑模块（v2 — 整合 Codex 审查修复）

## 架构概览

```
┌─────────────────────────────────────────────────────────┐
│  web/packages/collab-editor (@agent/collab-editor)      │
│  ┌───────────────┐ ┌──────────────┐ ┌───────────────┐  │
│  │ CollabEditor   │ │ SelectionQuote│ │ DiffAttachment│  │
│  │ (TipTap+MD /  │ │ Button       │ │ 组件          │  │
│  │  textarea回退) │ └──────┬───────┘ └───────┬───────┘  │
│  └───────┬───────┘        │                  │          │
│  ┌───────┴────────────────┴──────────────────┴───────┐  │
│  │ useCoEdit hook（纯 diff 计算，不持有状态）          │  │
│  └───────────────────────┬───────────────────────────┘  │
│                          │ props/callbacks               │
└──────────────────────────┼──────────────────────────────┘
                           │
            ┌──────────────┼──────────────┐
            │     需修改的现有组件         │
            │  editor-store (baseline)    │
            │  ChatInput (attachments slot)│
            │  ChatView (传递 props)      │
            └──────────────────────────────┘
```

## 审查问题修复总结

| # | 审查问题 | 修复方案 |
|---|---------|---------|
| 1.1 | Baseline 在空串占位时初始化 | Baseline 在 `syncFileContent`（异步加载完成）后才初始化 |
| 1.2 | isDirty 文件外部更新被跳过 | 新增 `conflictBaseline` 字段，脏文件外部更新时记录"后台 baseline"，保存时三方 diff |
| 1.3 | 发送失败时 diff 被清空 | Pending diff 在 `chat:end` 确认后才清空，发送时仅标记为 `sending` |
| 1.4 | 直接 PUT 路径未纳入 baseline | 所有 `syncFileContent` 调用统一触发 baseline 更新 |
| 1.5 | 关闭文件/切换会话无清理 | 定义完整清理策略（见下文） |
| 1.6 | 选区行号在富文本下不稳定 | 简化为仅传递选中文本 + 文件路径，不做行号映射 |
| 2.1 | SkillCreatorPage 拿不到 ChatInput | 通过 Zustand store（coEditStore）跨组件通信 |
| 2.2 | "不修改 ChatInput"与需求矛盾 | **承认需要修改 ChatInput**，新增 `attachments` 渲染插槽 |
| 2.3 | 非 Markdown 文件进入 TipTap | 文件类型分流：`.md` 用 TipTap，其他保持 textarea |
| 2.4 | useCoEdit 和 editor-store 双中心 | Baseline 统一在 editor-store，useCoEdit 无状态 |
| 2.5 | 未复用 rewindDrafts | 引用注入复用 `setRewindDraft` 机制 |
| 2.6 | 前端 baseline 快照不可靠 | baseline 与 `syncFileContent` 绑定，每次外部同步都更新 |
| 3.1 | MessageContent 类型不兼容 | Diff 作为额外的 text part 注入 MessageContentPart[] |
| 3.2 | Markdown round-trip 改写内容 | 提供「源码/WYSIWYG」双模式切换 |
| 3.3 | tiptap-markdown 版本未验证 | 任务 1 先做版本兼容性 PoC |
| 3.4 | 引用在 ChatInput 序列化后变形 | 引用不注入 ChatInput TipTap，而是作为独立附件发送 |
| 3.5 | 大文件进入 TipTap 的性能 | 超 200KB 回退 textarea，超 1MB 跳过 diff |

## 技术栈与选型

| 组件 | 选型 | 理由 |
|------|------|------|
| WYSIWYG 编辑器 | TipTap + `tiptap-markdown` | ChatInput 已用 TipTap，复用生态 |
| 纯文本回退 | 原生 `<textarea>` | 非 Markdown 文件和大文件的回退方案 |
| Diff 生成 | `diff` npm 包 | 轻量，structured line diff |
| 选区检测 | 原生 `Selection` API | writer 项目验证过可行 |
| 跨组件通信 | Zustand store (coEditStore) | 与项目现有模式一致 |

## 详细设计

### 1. editor-store 扩展 — Baseline 管理

Baseline 统一在 `editor-store` 中管理，与文件生命周期绑定。

```typescript
interface OpenedFile {
  path: string
  content: string
  isDirty: boolean
  isLoading: boolean
  // ── 新增 ──
  baseline: string | null        // Agent 已知版本（syncFileContent 时设置）
  conflictBaseline: string | null // isDirty 期间收到的外部更新
}
```

**Baseline 生命周期规则**：

| 事件 | baseline 操作 | 说明 |
|------|-------------|------|
| `openFile(sid, path, content)` | `baseline = null` | 占位空串，不初始化 |
| `syncFileContent(sid, path, content)` | `baseline = content` | 异步加载完成 / Agent 更新后 |
| `refreshFiles` 成功 | 通过 `syncFileContent` 更新 | 自动跟随 |
| `refreshFiles` 跳过（isDirty） | `conflictBaseline = content` | 记录后台版本，不覆盖编辑器 |
| `notifyFileSaved` 后 | `baseline = savedContent` | 用户保存 + diff 生成后更新 |
| `clearDiffs`（chat:end 后） | `baseline = currentContent` | 发送成功，重置基线 |
| `closeFile` | baseline 和 conflictBaseline 一并清除 | |
| 直接 PUT（资源添加/删除） | 通过 `syncFileContent` 更新 | 所有外部写入统一走 syncFileContent |

**isDirty 文件的冲突处理**：
当 `conflictBaseline` 存在时（Agent 改了文件但用户有未保存编辑），diff 计算使用 `conflictBaseline` 作为基线而非 `baseline`，这样 diff 只包含用户的增量编辑，不混入 Agent 改动。

### 2. coEditStore — 跨组件通信

解决 SkillCreatorPage 拿不到 ChatInput 实例的问题。使用轻量 Zustand store 做跨组件通信。

```typescript
// web/packages/collab-editor/src/stores/co-edit-store.ts

interface CoEditState {
  // ── Diff 附件 ──
  pendingDiffs: Record<string, FileDiff>  // filePath → diff
  diffStatus: "idle" | "sending"          // 发送状态

  // ── 选区引用 ──
  pendingQuote: QuotePayload | null       // 待注入的引用

  // ── Actions ──
  upsertDiff: (diff: FileDiff) => void
  removeDiff: (filePath: string) => void
  clearDiffs: () => void
  markSending: () => void
  setQuote: (quote: QuotePayload | null) => void
  serializeDiffsForAgent: () => string
}
```

**数据流**：
```
TextEditor (保存) → editor-store.notifyFileSaved → diff 计算 → coEditStore.upsertDiff
                                                                          ↓
ChatInput (读取 coEditStore.pendingDiffs) → 渲染 DiffAttachment
                                                                          ↓
ChatInput (发送) → coEditStore.markSending → 消息附加 diff 文本
                                                                          ↓
Socket "chat:end" → coEditStore.clearDiffs + editor-store baseline 更新
```

### 3. CollabEditor 组件

**文件类型分流策略**：
- `.md` / `.markdown` 文件 → TipTap WYSIWYG（带源码模式切换）
- 所有其他文件 → 原生 `<textarea>`（与当前行为一致）
- 任何文件 > 200KB → 强制 `<textarea>`（TipTap 性能保护）

```typescript
interface CollabEditorProps {
  content: string
  onChange: (text: string) => void
  filePath: string          // 用于判断文件类型
  readOnly?: boolean
  isLoading?: boolean
  placeholder?: string
  /** 选区引用回调 */
  onQuote?: (payload: QuotePayload) => void
}
```

**双模式切换（仅 Markdown 文件）**：
- 默认 WYSIWYG 模式：TipTap 渲染
- 可切换「源码模式」：退回 `<textarea>`，解决 Markdown round-trip 问题
- 模式切换时，WYSIWYG → 源码 通过 `editor.storage.markdown.getMarkdown()` 导出
- 源码 → WYSIWYG 通过 `editor.commands.setContent(markdownToHtml(content))` 导入

**TipTap 配置**：
```typescript
const editor = useEditor({
  extensions: [
    StarterKit,
    Markdown.configure({
      html: false,           // 禁止 HTML 解析，避免 round-trip 问题
      transformPastedText: true,
      transformCopiedText: true,
    }),
    Placeholder.configure({ placeholder }),
  ],
  content: markdownContent,
  editable: !readOnly,
  onUpdate: ({ editor }) => {
    onChange(editor.storage.markdown.getMarkdown())
  },
})
```

**Toolbar**：标题（H1-H3）、加粗、斜体、删除线、行内代码、无序列表、有序列表、引用块、水平线、撤销/重做。仅在 WYSIWYG 模式显示。

### 4. SelectionQuoteButton 组件

简化设计：不做行号映射（TipTap 渲染后行号不稳定），只传递选中文本和文件路径。

```typescript
interface QuotePayload {
  text: string
  filePath: string
}

interface SelectionQuoteButtonProps {
  containerRef: React.RefObject<HTMLElement>
  filePath: string
  onQuote: (payload: QuotePayload) => void
}
```

**交互流程**：
1. 监听 `selectionchange`，检测选区是否在 `containerRef` 内
2. 选区非空时，在选区右上角显示浮动引用按钮
3. 点击 → 调用 `onQuote({ text: selectedText, filePath })`
4. → `coEditStore.setQuote(payload)`
5. ChatInput 检测到 `pendingQuote` → 通过现有 `setRewindDraft` 注入引用文本

**引用格式**（注入到 ChatInput 的文本）：
```
> [SKILL.md]
> 被引用的文本内容

```

之所以不做行号：WYSIWYG 渲染后 DOM 文本与 Markdown 源文件的行号映射不可靠。文件路径 + 引用文本已足够 Agent 定位上下文。

### 5. DiffAttachment 组件

```typescript
interface FileDiff {
  filePath: string
  summary: string        // "+3 行, -1 行"
  diff: string           // unified diff 字符串
}

interface DiffAttachmentProps {
  diffs: FileDiff[]
  onRemove: (filePath: string) => void
  isSending?: boolean
}
```

**UI**：
- 每个 diff 显示为 pill：`📝 SKILL.md (+3, -1)` + X 关闭按钮
- 点击 pill 展开/折叠完整 diff
- `isSending` 状态时禁用关闭按钮，显示发送中状态

### 6. ChatInput 修改 — attachments 插槽

**修改范围最小化**：ChatInput 新增一个 `renderAttachments` 渲染插槽 prop。

```typescript
interface ChatInputProps {
  // ... 现有 props ...
  /** 附件渲染插槽，在图片预览区域下方 */
  renderAttachments?: () => React.ReactNode
  /** 发送前钩子，可以修改消息内容 */
  onBeforeSend?: (content: MessageContent) => MessageContent
}
```

**`renderAttachments`**：在 ChatInput 的图片预览区域下方渲染，消费者传入 `<DiffAttachment />`。

**`onBeforeSend`**：在消息发送前调用，消费者用来注入 diff 文本。处理 `MessageContent` 类型兼容：

```typescript
// 在消费者中
const onBeforeSend = (content: MessageContent): MessageContent => {
  const diffText = coEditStore.getState().serializeDiffsForAgent()
  if (!diffText) return content

  if (typeof content === "string") {
    return `${content}\n\n${diffText}`
  }
  // MessageContentPart[] — 找到最后一个 text part 追加，或新增一个
  const parts = [...content]
  const lastTextIdx = parts.findLastIndex(p => p.type === "text")
  if (lastTextIdx >= 0) {
    parts[lastTextIdx] = { ...parts[lastTextIdx], text: `${parts[lastTextIdx].text}\n\n${diffText}` }
  } else {
    parts.push({ type: "text", text: diffText })
  }
  return parts
}
```

**为什么必须改 ChatInput**：
- Diff 附件需要在输入框上方渲染（与图片附件平行）
- 发送消息时需要注入 diff 文本到消息体
- 无法通过外部包装实现（ChatInput 控制着发送流程）

### 7. ChatView 修改

ChatView 作为中间层传递新 props：

```typescript
// ChatView.tsx
<ChatInput
  {...existingProps}
  renderAttachments={renderAttachments}
  onBeforeSend={onBeforeSend}
/>
```

SkillCreatorPage / CenterPanel 传递这些 props 给 ChatView。

### 8. 发送失败保护

```
发送流程：
1. 用户按 Enter → coEditStore.markSending() → diffStatus = "sending"
2. ChatInput.onBeforeSend() → 注入 diff 文本到消息
3. socket.send(message) → fire-and-forget
4. 等待 socket "chat:end" 事件
5a. chat:end(status=completed) → coEditStore.clearDiffs() + baseline 更新
5b. chat:end(status=failed/interrupted) → coEditStore diffStatus 回退为 "idle"，pending diff 保留
5c. 连接断开/页面刷新 → pending diff 丢失（可接受，因为消息也没成功发送）
```

### 9. 状态清理策略

| 场景 | 处理 |
|------|------|
| 关闭含 pending diff 的文件 | diff 保留在 coEditStore，下次打开同文件时仍可见 |
| 切换到另一个 session | coEditStore 按 sessionId 隔离（或直接清空，因为 session 切换场景少） |
| 用户移除 diff 后继续编辑 | baseline 不变，下次保存重新计算 diff |
| 重新打开同路径文件 | 检查 coEditStore 是否有该文件的 pending diff，有则恢复展示 |

### 10. Diff 序列化格式

```markdown
<user_edits>
用户在以下文件中进行了手工编辑：

## SKILL.md (+3 行, -1 行)
```diff
@@ -5,3 +5,5 @@
 原有内容
-被删除的行
+新增的行 1
+新增的行 2
+新增的行 3
```

</user_edits>
```

## 需要修改的文件清单

### 新增文件

| 文件 | 功能 |
|------|------|
| `web/packages/collab-editor/package.json` | 子包配置 |
| `web/packages/collab-editor/tsconfig.json` | TypeScript 配置 |
| `web/packages/collab-editor/src/index.ts` | 主入口导出 |
| `web/packages/collab-editor/src/components/CollabEditor.tsx` | TipTap WYSIWYG + textarea 分流编辑器 |
| `web/packages/collab-editor/src/components/EditorToolbar.tsx` | Markdown 格式化工具栏 |
| `web/packages/collab-editor/src/components/DiffAttachment.tsx` | Diff 附件展示组件 |
| `web/packages/collab-editor/src/components/SelectionQuoteButton.tsx` | 选区引用浮动按钮 |
| `web/packages/collab-editor/src/stores/co-edit-store.ts` | 跨组件通信 store（diff + 引用） |
| `web/packages/collab-editor/src/hooks/useCoEdit.ts` | Diff 计算 hook（无状态，纯计算） |
| `web/packages/collab-editor/src/utils/diff.ts` | Diff 计算和格式化工具 |

### 修改文件

| 文件 | 修改内容 |
|------|---------|
| `web/apps/web/package.json` | 添加 `@agent/collab-editor` 依赖 |
| `web/apps/web/src/stores/editor-store.ts` | OpenedFile 新增 `baseline` + `conflictBaseline` 字段，`syncFileContent` 同时更新 baseline |
| `web/apps/web/src/components/editor/TextEditor.tsx` | `<textarea>` → `<CollabEditor>` + `<SelectionQuoteButton>`；保存后调用 coEditStore |
| `web/apps/web/src/pages/SkillCreatorPage.tsx` | 集成 coEditStore，传递 `renderAttachments` 和 `onBeforeSend` 到 CenterPanel |
| `web/apps/web/src/components/layout/CenterPanel.tsx` | 透传 `renderAttachments` 和 `onBeforeSend` 到 ChatView |
| `web/packages/core/src/components/chat/ChatInput.tsx` | 新增 `renderAttachments` 插槽 + `onBeforeSend` 钩子 |
| `web/packages/core/src/components/chat/ChatView.tsx` | 透传新 props 到 ChatInput |

### 不修改的文件

| 文件 | 原因 |
|------|------|
| `server/src/blade_agent/server/bridge.py` | 复用现有 `workspace:changed` |
| `core/src/blade_agent/core/events.py` | 事件类型无需扩展 |
| `host/src/blade_agent/host/` | 后端无需新模块（diff 前端计算，baseline 前端维护） |

## Mermaid 流程图

### 完整的编辑 → Agent 感知流程

```mermaid
sequenceDiagram
    participant U as 用户
    participant E as CollabEditor
    participant ES as editor-store
    participant CS as coEditStore
    participant CI as ChatInput
    participant S as Socket

    U->>E: 编辑文件
    E->>ES: updateContent(path, md) → isDirty=true
    U->>E: Ctrl+S 保存
    E->>ES: PUT /api/.../files → clearDirty
    E->>CS: 计算 diff(baseline, content)
    CS-->>CS: upsertDiff({filePath, summary, diff})
    CI-->>CI: 渲染 DiffAttachment（读取 CS）
    U->>CI: 输入消息并按 Enter
    CI->>CI: onBeforeSend → 注入 diff 文本
    CI->>S: socket.send(message + diffText)
    CS-->>CS: markSending()
    S-->>S: chat:end
    S->>CS: clearDiffs()
    CS->>ES: baseline = currentContent
```

### 选区引用流程

```mermaid
sequenceDiagram
    participant U as 用户
    participant E as CollabEditor
    participant Q as SelectionQuoteButton
    participant CS as coEditStore
    participant CI as ChatInput

    U->>E: 选中文本
    E-->>Q: selectionchange
    Q->>U: 显示浮动引用按钮
    U->>Q: 点击引用
    Q->>CS: setQuote({text, filePath})
    CI-->>CI: 检测到 pendingQuote
    CI->>CI: 通过 setRewindDraft 注入引用文本
    CS->>CS: setQuote(null)
```

## 测试策略

| 层级 | 测试内容 | 方法 |
|------|---------|------|
| 单元测试 | diff 计算、序列化、文件类型分流 | Vitest |
| 单元测试 | coEditStore 状态流转 | Vitest |
| 单元测试 | editor-store baseline 生命周期 | Vitest |
| 组件测试 | CollabEditor 双模式切换 | React Testing Library |
| 组件测试 | DiffAttachment 展示/删除 | React Testing Library |
| 兼容性 | tiptap-markdown + TipTap 3 + React 19 | PoC 验证（任务 1） |
| E2E | 编辑 → 保存 → diff 附件 → 发送 → Agent 收到 | Browser automation |

## 安全考虑

1. **路径遍历**：已由后端 `resolved.relative_to(sandbox)` 覆盖
2. **XSS**：TipTap 配置 `html: false` 禁止 HTML 解析；diff 用 `<pre>` 渲染
3. **大文件保护**：
   - 200KB 以上：强制 textarea，不进入 TipTap
   - 1MB 以上：跳过 diff 计算，提示用户
4. **Markdown round-trip**：提供源码模式切换作为安全网

## 风险与回退

| 风险 | 概率 | 回退方案 |
|------|------|---------|
| `tiptap-markdown` 与 TipTap 3 不兼容 | 中 | 放弃 WYSIWYG，改用 CodeMirror 纯 Markdown 编辑器 |
| Markdown round-trip 在特定文件上严重失真 | 中 | 默认源码模式，WYSIWYG 作为可选 |
| coEditStore 内存泄漏（diff 未清理） | 低 | 会话切换时全量清空 |
