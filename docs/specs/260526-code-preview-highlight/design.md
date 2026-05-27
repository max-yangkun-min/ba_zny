# 技术设计

## 架构概览

右侧预览链路保持不变：工作区文件或对话中的文件引用通过 `resolveSessionFilePreviewTarget` 生成 `PreviewTarget`，`PreviewPanel` 将文本类文件交给 `TextArtifactView`，再由 `CollabEditor` 渲染预览/源码/编辑模式。

本次改动在 `CollabEditor` 增加一个可选的代码预览渲染插槽，由业务侧 `TextArtifactView` 注入。这样 `collab-editor` 不直接依赖 Shiki，也不新增依赖；高亮仍复用 `@blade-hq/agent-kit/react` 里聊天代码块已有的 Shiki 工具。

```mermaid
flowchart LR
  A[文件点击] --> B[resolveSessionFilePreviewTarget]
  B --> C[PreviewPanel]
  C --> D[TextArtifactView]
  D --> E[CollabEditor]
  D --> F[CodeArtifactPreview]
  E -->|预览模式 + 非 Markdown| F
  F --> G[useHighlightedCodeHtml]
```

## 技术栈与选型

- 语法高亮：复用现有 `useHighlightedCodeHtml`，内部基于 Shiki。
- 语言识别：在 `code-highlight` 中提供统一的 `getCodeLanguageFromFilename`，按扩展名映射到已支持语言。
- 预览集成：`CollabEditorProps.renderCodePreview` 只负责只读预览；源码/编辑模式仍用原逻辑。

## API 设计

### `@agent/collab-editor`

新增可选属性：

```ts
renderCodePreview?: (input: {
  content: string
  filePath: string
  placeholder: string
}) => ReactNode
```

仅在非 Markdown 文件的预览模式调用。未提供该属性时继续使用原纯文本 `<pre>`。

### `@blade-hq/agent-kit/react`

新增导出：

```ts
getCodeLanguageFromFilename(filePath?: string | null): SupportedCodeLanguage | null
```

用于统一文件扩展名到 Shiki 语言的映射。

## 测试策略

- `cd web && pnpm typecheck` 验证 TypeScript 类型。
- `cd web && pnpm lint` 验证 Biome 规范。
- 手工验证路径：右侧预览 `.ts/.tsx/.py/.json/.md/.txt` 文件；代码类文件高亮，Markdown 仍用原 Markdown 预览，未知文本仍纯文本显示。

## 安全考虑

高亮 HTML 由本地 Shiki 生成，并沿用现有聊天代码块的 `dangerouslySetInnerHTML` 安全边界；加载失败时回退到 React 文本渲染，避免展示中断。
