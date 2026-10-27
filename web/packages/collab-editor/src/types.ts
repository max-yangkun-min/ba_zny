import type { Editor } from "@tiptap/react"
import type { ReactNode, RefObject } from "react"

export type CollabEditorMode = "preview" | "source" | "wysiwyg"
export type CoEditDiffStatus = "idle" | "sending"

export interface QuotePayload {
  text: string
  filePath: string
}

export interface FileDiff {
  filePath: string
  summary: string
  diff: string
}

export interface CollabEditorProps {
  content: string
  onChange: (text: string) => void
  filePath: string
  readOnly?: boolean
  isLoading?: boolean
  placeholder?: string
  onQuote?: (payload: QuotePayload) => void
  /** WYSIWYG 初始化完成后回调，传出规范化内容和对应的原始内容。 */
  onBaselineNormalized?: (normalizedContent: string, sourceContent: string) => void
  /** 受控的预览/源码模式；传入时由外部（如文件区顶栏）接管切换，内置切换器隐藏 */
  mode?: CollabEditorMode
  onModeChange?: (mode: CollabEditorMode) => void
  /** 额外放入内置 header 右侧的操作按钮 */
  headerActions?: ReactNode
  /** 额外放入内置 header 左侧（文件路径旁）的状态标签 */
  headerStatus?: ReactNode
  /** 不渲染内置 header(路径/模式切换/按钮全交给外部);一般配合受控 mode 用 */
  hideHeader?: boolean
  /** 预览模式下解析 Markdown 资源地址（如图片） */
  resolvePreviewAssetUrl?: (assetUrl: string, filePath: string) => string
  /** 预览模式下渲染代码类文件；未提供时使用纯文本预览 */
  renderCodePreview?: (input: {
    content: string
    filePath: string
    placeholder: string
  }) => ReactNode
}

export interface EditorToolbarProps {
  editor: Editor | null
}

export interface DiffAttachmentProps {
  diffs: FileDiff[]
  onRemove: (filePath: string) => void
  isSending?: boolean
}

export interface QuoteAttachmentProps {
  quotes: QuotePayload[]
  onRemove: (index: number) => void
}

export interface SelectionQuoteButtonProps {
  containerRef: RefObject<HTMLElement | null>
  filePath: string
  onQuote: (payload: QuotePayload) => void
}

export interface CoEditStoreState {
  pendingDiffs: Record<string, FileDiff>
  diffStatus: CoEditDiffStatus
  sendingDiffs: Record<string, FileDiff>
  pendingQuotes: QuotePayload[]
  sendingQuotes: QuotePayload[]
  upsertDiff: (diff: FileDiff) => void
  removeDiff: (filePath: string) => void
  clearDiffs: () => void
  markSending: () => void
  finalizeSentDiffs: () => void
  finalizeSentQuotes: () => void
  resetDiffStatus: () => void
  addQuote: (quote: QuotePayload) => void
  removeQuote: (index: number) => void
  clearQuotes: () => void
  serializeDiffsForAgent: () => string
  serializeQuotesForAgent: () => string
}
