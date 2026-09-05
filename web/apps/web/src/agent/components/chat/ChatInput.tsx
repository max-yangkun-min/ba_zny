import { EditorContent, type Editor as TiptapEditor, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import {
  type SuggestionKeyDownProps,
  type SuggestionProps,
  exitSuggestion,
} from "@tiptap/suggestion"
import { Popover as PopoverPrimitive } from "radix-ui"
import {
  Archive,
  ChevronDown,
  File,
  FileCode2,
  FileText,
  Film,
  FolderUp,
  Download,
  FlaskConical,
  Import,
  ListPlus,
  Loader2,
  Mic,
  MicOff,
  Music,
  Paperclip,
  Play,
  Plus,
  Rocket,
  RotateCcw,
  Scissors,
  Send,
  Sparkles,
  Share2,
  Square,
  X,
} from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import {
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import { createRoot } from "react-dom/client"
import { toast } from "sonner"
import { useTiptapVoiceInput } from "../../asr/use-tiptap-voice-input"
import type { VoiceInputError } from "../../asr/voice-input-support"
import { VoiceWaveform } from "../../asr/VoiceWaveform"
import { ModelSelector } from "../model/ModelSelector"
import { useRuntimeFeaturesStore } from "../../stores/runtime-features-store"
import { getAuthedUrl } from "../../api/client"
import { getSessionTurns, listSessions, uploadFiles, writeFile } from "../../api/sessions"
import { getSlashSuggestions } from "../../lib/skill-suggestions"
import {
  buildEditorDocumentWithKbMentions,
  collectKbMentions,
  findLeadingSkillMention,
  serializeEditorContent,
  type KbMentionRef,
} from "../../lib/composer-content"
import {
  toKbSuggestionItems,
  withKbSuggestionTimeout,
  notifyWhenKbSuggestionsArriveLate,
} from "../../lib/kb-suggestions"
import { fetchKnowledgeBases } from "../../hooks/use-registry"
import { useInputHistory } from "../../hooks/use-input-history"
import {
  usePreferredModel,
  useModelConfig,
  useReasoningLevelPreference,
} from "../../hooks/use-model-preferences"
import {
  resolveComposerModel,
  useResolvedModel,
  type ExplicitModelSelection,
} from "../../hooks/use-resolved-model"
import {
  ATTACHMENT_SIZE_LIMIT_BYTES,
  splitFilesBySize,
  type OversizedFileInfo,
} from "../../lib/attachment-upload"
import { buildMessageContent, transformSlashCommand } from "../../lib/chat"
import {
  getUnsupportedImageFiles,
  IMAGE_INPUT_UNSUPPORTED_MESSAGE,
  isImageFile,
} from "../../lib/image-input-availability"
import type { MessageContent, MessageContentPart } from "../../schemas/message"
import { skillDisplayName } from "../../schemas/skill"
import { useConnectionStore } from "../../stores/connection-store"
import type { SessionMode } from "../../stores/session-store"
import { useSessionStore } from "../../stores/session-store"
import { useUiBridgeStore } from "../../stores/ui-bridge-store"
import {
  FileCompletionMenu,
  installSuggestionOutsideDismiss,
  type FileCompletionMenuProps,
  type FileCompletionMenuRef,
  type MentionSuggestionItem,
  getFileSuggestionItems,
} from "./FileCompletionMenu"
import {
  SkillCompletionMenu,
  type SkillCompletionMenuRef,
} from "./SkillCompletionMenu"
import { BackgroundTasksPill } from "./BackgroundTasksPill"
import { FileSizeLimitDialog } from "./FileSizeLimitDialog"
import { SkillStatusBar } from "./SkillStatusBar"
import type { SkillStatusBarComponentProps } from "./customization"
import {
  FileMention,
  fileMentionSuggestionKey,
} from "./extensions/file-mention"
import { KbMention, isKbSuggestionItem, type KbSuggestionItem } from "./extensions/kb-mention"
import {
  COMMANDS,
  SkillMention,
  type SkillSuggestionItem,
  skillMentionSuggestionKey,
  workflowParamsTail,
} from "./extensions/skill-mention"
import { WorkflowMention } from "./extensions/workflow-mention"
import { ReasoningModeSelect } from "./ReasoningModeSelect"
import { PlanningToggle } from "./PlanningToggle"
// 有意不进 agent-react：引导下载的是 Blade 官方 App，第三方接入方嵌入时不该出现。
import { ConnectButton } from "./ConnectButton"
import {
  isImeCompositionKey,
  shouldHandleHistoryKey,
  shouldSubmitChatInput,
} from "./input-keyboard"
import { ComposerAttachmentViewport } from "./ComposerAttachmentViewport"

/** Max gap between the two Escape presses that open the rewind gesture. */
const DOUBLE_ESCAPE_MS = 450

export interface ChatSendOptions {
  targetSessionId?: string
  model?: string | null
  thinkingOverride?: boolean
  reasoningLevel?: string
  /** 正文里 @ 的知识库 id（按出现顺序去重）。 */
  kbIds?: number[]
}

export interface EnsureSessionResult {
  sessionId: string
  pendingFilesHandled?: boolean
}

interface Props {
  onSend: (message: MessageContent, options?: ChatSendOptions) => boolean | Promise<boolean>
  onAppend?: (message: string) => void
  onStop: () => void | Promise<void>
  isStreaming: boolean
  isCompacting?: boolean
  isStopping?: boolean
  mode?: SessionMode
  onToggleMode?: () => void
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent | Promise<MessageContent>
  /**
   * Creates (or returns) a session to upload pending attachments into when
   * the composer has files but no active session yet. The returned id is
   * used for the upload, and is also passed back to `onSend` so the send
   * path reaches exactly the session the files landed in — independent of
   * whatever the global activeSessionId is at that moment.
   */
  ensureSession?: (
    draftText: string,
    options?: Pick<ChatSendOptions, "model" | "thinkingOverride" | "reasoningLevel">,
  ) => Promise<string | EnsureSessionResult>
  onCommand?: (commandId: string) => void | Promise<void>
  canShareSession?: boolean
  /**
   * Optional slot rendered directly above the textarea (below any file-pill
   * bar). ship-attack uses this to mount QuoteChipList for R4.
   */
  slotAboveTextarea?: ReactNode
  /** Optional business context rendered immediately before the send button. */
  slotBeforeSend?: ReactNode
  /**
   * Optional task progress panel rendered at the top of the composer frame
   * (below the border, above any file-pill bar), so it shares the same
   * rounded border as the input box. It is rendered as-is: the panel itself
   * must render nothing when there is no progress to show, and owns its own
   * padding and bottom divider.
   */
  planPanel?: ReactNode
  /**
   * Optional external draft channel. When provided, the composer initializes
   * from `value` on mount and mirrors every internal `setInput` call into
   * `setValue`. Intended for ship-attack's cross-view draft sharing (R3.8),
   * not full controlled-input semantics — the tiptap editor remains the
   * source of truth, this is a persistence side-channel.
   */
  externalDraft?: {
    value: string
    setValue: (v: string) => void
  }
  /**
   * Optional external attachments channel. Same mirror semantics as
   * externalDraft. Upload state (pending/uploading/...) is carried on
   * `FileComposerAttachment.status`, so sharing the array is enough.
   */
  externalAttachments?: {
    value: FileComposerAttachment[]
    setValue: (a: FileComposerAttachment[]) => void
  }
  /** Tailwind class for the inner max-width wrapper. Defaults to `max-w-3xl`. */
  maxWidthClassName?: string
  className?: string
  innerClassName?: string
  SkillStatusBarComponent?: ComponentType<SkillStatusBarComponentProps>
  skillStatusBarClassName?: string
  skillStatusBarInnerClassName?: string
  onResyncSkills?: () => void
  isResyncingSkills?: boolean
  inputLabel?: string
  placeholderText?: string
  /** 首屏打字机效果：占位符挂载后逐字打出一遍，只在真正的"首页入口"用（比如软件工厂
   * 首页），不要在会话内的常规输入框打开——那种场景每次清空重新打一遍会很烦人。 */
  typewriterPlaceholder?: boolean
  /**
   * Opt-in: invoked when the user presses Escape twice quickly on the composer,
   * and by the "回到之前的某一步" item in the composer menu. Undefined for
   * consumers that do not offer rewind, so the shared composer behaves as
   * before. The composer's bounding rect is passed so the caller can anchor a
   * popover.
   */
  onDoubleEscape?: (anchorRect: DOMRect | null) => void
  /** Opt-in faint hint shown over the empty composer (e.g. the Esc-Esc tip). */
  composerHint?: ReactNode
  /** Optional compact status rendered beside the background-task pill. */
  statusBarAddon?: ReactNode
  /** Optional one-shot draft text used when the composer first mounts. */
  initialDraft?: string
  initialDraftKey?: string
  /** 精简附加控件，但保留语音、上传、@ 和 / 输入能力。 */
  lite?: boolean
  /**
   * 宿主是否真的接住了「创建后台任务」这个动作。
   *
   * 不能拿"有没有 onCommand"当判据：EmbedView 也传 onCommand，但它只处理
   * `resync`，其余一律丢掉——菜单项会显示出来，点了什么都不发生。
   */
  canCreateBoardTask?: boolean
}

export type FileComposerAttachment = {
  id: string
  kind: "file"
  name: string
  size: number
  mimeType: string
  status: "pending" | "uploading" | "uploaded" | "failed"
  file?: File
  uploadedPath?: string
  textContent?: string | null
  uploadProgress?: number | null
}

export type ComposerAttachment = FileComposerAttachment

function getEditorText(editor: TiptapEditor | null) {
  return editor?.getText({ blockSeparator: "\n" }) ?? ""
}

function replaceEditorText(
  editor: TiptapEditor | null,
  text: string,
  kbMentions: KbMentionRef[] = [],
) {
  if (!editor) {
    return
  }

  if (!text) {
    editor.commands.clearContent()
    editor.commands.focus("end")
    return
  }

  editor.commands.setContent(buildEditorDocumentWithKbMentions(text, kbMentions))
  editor.commands.focus("end")
}

function getFileCardIcon(attachment: FileComposerAttachment) {
  const lowerName = attachment.name.toLowerCase()

  if (attachment.mimeType.startsWith("audio/")) {
    return Music
  }
  if (attachment.mimeType.startsWith("video/")) {
    return Film
  }
  if (/\.(zip|rar|7z|tar|gz|bz2|xz)$/.test(lowerName)) {
    return Archive
  }
  if (/\.(ts|tsx|js|jsx|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|css|scss|html|json|yaml|yml|toml|md)$/.test(lowerName)) {
    return FileCode2
  }
  if (attachment.mimeType.startsWith("text/") || /\.(txt|pdf|doc|docx|rtf|odt)$/.test(lowerName)) {
    return FileText
  }
  return File
}

async function hashFileContent(file: File): Promise<string> {
  const buffer = await file.arrayBuffer()
  const subtle = typeof crypto !== "undefined" ? crypto.subtle : undefined
  if (subtle && typeof subtle.digest === "function") {
    const hashBuffer = await subtle.digest("SHA-256", buffer)
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
      .slice(0, 12)
  }
  // Web Crypto is unavailable in some HTTP/embedded contexts. Keep pasted-file
  // names deterministic without making clipboard uploads fail altogether.
  // Keep the insecure-context fallback bounded: pasted files may be large and
  // hashing every byte synchronously would freeze the chat main thread.
  const allBytes = new Uint8Array(buffer)
  const sampleSize = 32 * 1024
  const bytes =
    allBytes.length <= sampleSize * 2
      ? allBytes
      : new Uint8Array([...allBytes.slice(0, sampleSize), ...allBytes.slice(-sampleSize)])
  let hash = 2166136261
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619)
  hash = Math.imul(hash ^ allBytes.length, 16777619)
  return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 12)
}

function getFileExtension(file: File): string {
  const name = file.name || ""
  const dotIndex = name.lastIndexOf(".")
  return dotIndex >= 0 ? name.slice(dotIndex) : ""
}

function isClipboardPastedFile(file: File): boolean {
  // Browsers assign generic names like "image.png" for pasted clipboard images
  return /^image\.\w+$/.test(file.name)
}

async function getUploadFileName(file: File): Promise<string> {
  if (file.webkitRelativePath) return file.webkitRelativePath
  if (isClipboardPastedFile(file)) {
    const hash = await hashFileContent(file)
    return `paste_${hash}${getFileExtension(file)}`
  }
  return file.name || "未命名文件"
}

// 从操作系统拖入时，dataTransfer.files 不包含文件夹内容。改用 webkitGetAsEntry 递归
// 读取目录，把相对路径写进 File.name（如 "myfolder/sub/a.txt"），上传时据此重建目录结构。
async function collectDroppedFiles(dataTransfer: DataTransfer): Promise<File[]> {
  const entries = Array.from(dataTransfer.items)
    .map((item) => item.webkitGetAsEntry())
    .filter((entry): entry is FileSystemEntry => Boolean(entry))
  if (entries.length === 0) return Array.from(dataTransfer.files)
  const nested = await Promise.all(entries.map((entry) => readDroppedEntry(entry)))
  return nested.flat()
}

async function readDroppedEntry(entry: FileSystemEntry, parentPath = ""): Promise<File[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    )
    const relativeName = parentPath ? `${parentPath}/${file.name}` : file.name
    // globalThis.File：本文件从 lucide 导入了同名 File 图标，会遮蔽 DOM 的 File 构造函数
    return [new globalThis.File([file], relativeName, { type: file.type, lastModified: file.lastModified })]
  }
  if (!entry.isDirectory) return []
  const directoryPath = parentPath ? `${parentPath}/${entry.name}` : entry.name
  const children = await readDroppedDirectory(entry as FileSystemDirectoryEntry)
  const nested = await Promise.all(children.map((child) => readDroppedEntry(child, directoryPath)))
  return nested.flat()
}

function readDroppedDirectory(entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = entry.createReader()
  const collected: FileSystemEntry[] = []
  return new Promise((resolve, reject) => {
    const readNextBatch = () => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(collected)
          return
        }
        collected.push(...batch)
        readNextBatch()
      }, reject)
    }
    readNextBatch()
  })
}

function getImagePreviewUrl(
  attachment: FileComposerAttachment,
  sessionId: string | null,
  localImageUrls: Record<string, string>,
): string | undefined {
  if (attachment.status === "uploaded" && sessionId && attachment.uploadedPath) {
    return getAuthedUrl(
      `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(attachment.uploadedPath)}`,
    )
  }
  return localImageUrls[attachment.id]
}

function isMessageContentEmpty(content: MessageContent) {
  if (typeof content === "string") {
    return !content.trim()
  }

  return content.length === 0 || content.every((part) => part.type === "text" && !part.text.trim())
}

function isImageAttachment(
  attachment: ComposerAttachment,
): attachment is FileComposerAttachment {
  return (
    attachment.kind === "file" &&
    isImageFile({ type: attachment.mimeType, name: attachment.name })
  )
}

export async function buildSubmitPayload(
  text: string,
  attachments: ComposerAttachment[],
  pendingContexts: { label: string; content: string; imageUrl?: string }[],
  onBeforeSend?: (content: MessageContent) => MessageContent | Promise<MessageContent>,
) {
  const validAttachments = attachments.filter((attachment) => attachment.status !== "failed")
  const payload = buildMessageContent(text, validAttachments)
  const contextParts: MessageContentPart[] = pendingContexts.flatMap((context) => {
    const parts: MessageContentPart[] = [
      {
        type: "text",
        text: `[上下文: ${context.label}]\n${context.content}`,
      },
    ]

    if (context.imageUrl) {
      parts.push({
        type: "image_url",
        image_url: { url: context.imageUrl },
      })
    }

    return parts
  })

  const mergedPayload =
    contextParts.length === 0
      ? payload
      : typeof payload === "string"
        ? payload.trim()
          ? [...contextParts, { type: "text" as const, text: payload }]
          : contextParts
        : [...contextParts, ...payload]

  return onBeforeSend ? await onBeforeSend(mergedPayload) : mergedPayload
}

export function buildAppendPayload(
  text: string,
  attachments: ComposerAttachment[],
): string {
  const validAttachments = attachments.filter((attachment) => attachment.status !== "failed")
  const payload = buildMessageContent(text, validAttachments)
  if (typeof payload !== "string") {
    throw new Error("Steer message payload must be text")
  }
  return payload
}

export function isSubmittedComposerStillCurrent(
  submittedSessionId: string | null,
  currentSessionId: string | null,
  submittedEditorJson: unknown,
  currentEditorJson: unknown,
  submittedAttachmentIds: string[],
  currentAttachmentIds: string[],
): boolean {
  return (
    submittedSessionId === currentSessionId &&
    JSON.stringify(submittedEditorJson ?? null) === JSON.stringify(currentEditorJson ?? null) &&
    submittedAttachmentIds.length === currentAttachmentIds.length &&
    submittedAttachmentIds.every((id, index) => id === currentAttachmentIds[index])
  )
}

export function mergeSubmittedAttachmentUpdates(
  current: ComposerAttachment[],
  updated: ComposerAttachment[],
  submittedAttachmentIds: string[],
): ComposerAttachment[] {
  const submittedIds = new Set(submittedAttachmentIds)
  const updatedById = new Map(updated.map((attachment) => [attachment.id, attachment]))
  return current.map((attachment) =>
    submittedIds.has(attachment.id)
      ? (updatedById.get(attachment.id) ?? attachment)
      : attachment,
  )
}

function estimateTokenCount(text: string): number {
  const cjkCount = (text.match(/[\u3400-\u9FFF]/g) ?? []).length
  const visibleCount = text.replace(/\s/g, "").length
  const otherCount = Math.max(0, visibleCount - cjkCount)
  return Math.max(0, Math.round(cjkCount * 1.2 + otherCount / 4))
}

function formatTokenK(text: string): string {
  const tokenCount = estimateTokenCount(text)
  const tokenK = tokenCount / 1000
  if (tokenK >= 10) {
    return `约 ${tokenK.toFixed(1)}k`
  }
  return `约 ${tokenK.toFixed(2)}k`
}

function ComposerFilePill({
  attachment,
  onRemove,
}: {
  attachment: ComposerAttachment
  onRemove: (id: string) => void
}) {
  const Icon = getFileCardIcon(attachment)
  const isFile = attachment.kind === "file"
  const isFailed = isFile && attachment.status === "failed"
  const isUploading = isFile && attachment.status === "uploading"
  const uploadPercent =
    isUploading && typeof attachment.uploadProgress === "number"
      ? Math.max(0, Math.min(100, Math.round(attachment.uploadProgress * 100)))
      : null

  return (
    <div
      className={`relative flex shrink-0 items-center gap-1.5 overflow-hidden rounded-full border px-2.5 py-1 text-[11px] ${
        isFailed
          ? "border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]"
          : "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--foreground))]"
      }`}
    >
      {uploadPercent !== null ? (
        <span
          className="absolute inset-y-0 left-0 bg-[hsl(var(--primary))]/10 transition-[width]"
          style={{ width: `${uploadPercent}%` }}
        />
      ) : null}
      {isUploading ? (
        <Loader2
          size={12}
          className="relative z-10 shrink-0 animate-spin text-[hsl(var(--muted-foreground))]"
        />
      ) : (
        <Icon size={12} className="relative z-10 shrink-0 text-[hsl(var(--muted-foreground))]" />
      )}
      <span className="relative z-10 max-w-32 truncate">{attachment.name}</span>
      {uploadPercent !== null ? (
        <span className="relative z-10 font-mono text-[10px] tabular-nums text-[hsl(var(--muted-foreground))]">
          {uploadPercent}%
        </span>
      ) : null}
      <button
        type="button"
        onClick={() => onRemove(attachment.id)}
        aria-label={`移除 ${attachment.name}`}
        title="移除"
        className="relative z-10 ml-0.5 inline-flex shrink-0 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition hover:text-[hsl(var(--swf-danger))]"
      >
        <X size={10} />
      </button>
    </div>
  )
}

function AddContextDialog({
  sessionId,
  onClose,
  onAdd,
}: {
  sessionId: string
  onClose: () => void
  onAdd: (label: string, content: string) => void
}) {
  const CONTEXT_INLINE_THRESHOLD = 200
  const [label, setLabel] = useState("")
  const [content, setContent] = useState("")
  const [showSessionPicker, setShowSessionPicker] = useState(false)
  const [sessions, setSessions] = useState<{ id: string; intent: string }[]>([])
  const [loadingSessions, setLoadingSessions] = useState(false)
  const [importingId, setImportingId] = useState<string | null>(null)
  const [isImportProcessing, setIsImportProcessing] = useState(false)

  const sanitizeContextFolderName = (raw: string) => {
    const normalized = raw.trim().toLowerCase()
    const safe = normalized.replace(/[^\w\-.\u4e00-\u9fa5]+/g, "_").replace(/^_+|_+$/g, "")
    return safe || "untitled"
  }

  const uploadContextSnippet = async (
    folder: string,
    fileName: string,
    fileContent: string,
  ): Promise<string> => {
    const filePath = `context/${folder}/${fileName}`
    await writeFile(sessionId, filePath, fileContent)
    return filePath
  }

  const handleLoadSessions = async () => {
    if (showSessionPicker) {
      setShowSessionPicker(false)
      return
    }
    setLoadingSessions(true)
    setShowSessionPicker(true)
    try {
      const list = await listSessions()
      setSessions(
        list
          .filter((s) => s.id !== sessionId)
          .map((s) => ({ id: s.id, intent: s.intent || s.id })),
      )
    } catch {
      setSessions([])
    } finally {
      setLoadingSessions(false)
    }
  }

  const handleImportSession = async (sid: string) => {
    setImportingId(sid)
    setIsImportProcessing(false)
    try {
      const turns = await getSessionTurns(sid)
      const session = sessions.find((s) => s.id === sid)
      const nextLabel = session?.intent || "导入的会话"
      const folder = sanitizeContextFolderName(nextLabel)
      let contextFileIndex = 1

      const pendingUploads: Array<{
        pendingText: string
        finalText: string
        fallbackPrefix: string
        fileName: string
        rawResultStr: string
      }> = []
      const segments: string[] = []
      for (const turn of turns.filter((t) => t.role === "user" || t.role === "assistant")) {
        const textParts = turn.blocks
          .filter((b) => b.type === "text")
          .map((b) => (typeof b.content === "string" ? b.content : ""))
          .filter(Boolean)
        const toolParts: string[] = []
        for (const tc of (turn.tool_calls ?? []).filter((item) => item.status === "done")) {
          const rawResultStr =
            typeof tc.result === "string"
              ? tc.result
              : tc.result != null
                ? JSON.stringify(tc.result, null, 2)
                : ""

          const hasLongResult = rawResultStr.length > CONTEXT_INLINE_THRESHOLD
          const toolName = (tc.tool_name || "").toLowerCase()
          const looksLikeReadFile = toolName.includes("read") || toolName.includes("file")

          let resultText = rawResultStr
          if (hasLongResult || (looksLikeReadFile && rawResultStr.length > CONTEXT_INLINE_THRESHOLD)) {
            const fileName = `tool-result-${String(contextFileIndex).padStart(3, "0")}.txt`
            contextFileIndex += 1
            const filePath = `context/${folder}/${fileName}`
            const pendingText = `[处理中: 将转存到工作区文件 ${filePath}]`
            pendingUploads.push({
              pendingText,
              finalText: `[内容已转存到工作区文件: ${filePath}]`,
              fallbackPrefix: "[转存失败，保留原文片段]",
              fileName,
              rawResultStr,
            })
            resultText = pendingText
          }

          toolParts.push(
            `[工具调用: ${tc.display_name || tc.tool_name}]\n参数: ${tc.arguments}\n结果: ${resultText}`,
          )
        }
        segments.push(`[${turn.role}]: ${[...textParts, ...toolParts].join("\n\n")}`)
      }
      const resolvedText = segments.join("\n\n")

      setLabel(nextLabel)
      setContent(resolvedText)
      setShowSessionPicker(false)

      if (pendingUploads.length > 0) {
        setIsImportProcessing(true)
        let finalText = resolvedText
        for (const upload of pendingUploads) {
          try {
            await uploadContextSnippet(folder, upload.fileName, upload.rawResultStr)
            finalText = finalText.split(upload.pendingText).join(upload.finalText)
          } catch (error) {
            const reason = error instanceof Error ? error.message : "unknown error"
            finalText = finalText.split(upload.pendingText).join(
              `${upload.fallbackPrefix}\n原因: ${reason}\n${upload.rawResultStr.slice(0, CONTEXT_INLINE_THRESHOLD)}...`,
            )
          }
          setContent(finalText)
        }
        setIsImportProcessing(false)
      }
    } catch {
      // ignore
    } finally {
      setIsImportProcessing(false)
      setImportingId(null)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-4"
      onClick={onClose}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose()
      }}
    >
      <div
        className="w-full max-w-lg flex flex-col rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-5 py-3">
          <h4 className="text-sm font-semibold text-[hsl(var(--foreground))]">添加上下文</h4>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <X size={14} />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3">
          {/* 操作按钮行 */}
          <div className="relative">
            <button
              type="button"
              onClick={handleLoadSessions}
              className="inline-flex items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-2.5 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
            >
              <Import size={12} />
              从其他会话导入
              <ChevronDown size={10} className={`transition-transform ${showSessionPicker ? "rotate-180" : ""}`} />
            </button>
            {showSessionPicker && (
              <div className="absolute left-0 top-full z-10 mt-1 max-h-48 w-full overflow-y-auto rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]">
                {loadingSessions ? (
                  <div className="flex items-center gap-2 px-3 py-2.5 text-xs text-[hsl(var(--muted-foreground))]">
                    <Loader2 size={12} className="animate-spin" />
                    加载会话列表…
                  </div>
                ) : sessions.length === 0 ? (
                  <div className="px-3 py-2.5 text-xs text-[hsl(var(--muted-foreground))]">
                    暂无其他会话
                  </div>
                ) : (
                  sessions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      disabled={importingId === s.id}
                      onClick={() => handleImportSession(s.id)}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
                    >
                      {importingId === s.id && <Loader2 size={10} className="shrink-0 animate-spin" />}
                      <span className="truncate">{s.intent}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          {/* 标签 */}
          <div>
            <label htmlFor="ctx-label" className="block text-xs font-medium text-[hsl(var(--foreground))] mb-1">
              标签
            </label>
            <input
              id="ctx-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="例如：参考对话、背景资料…"
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))]"
            />
          </div>

          {/* 内容 */}
          <div>
            <label htmlFor="ctx-content" className="block text-xs font-medium text-[hsl(var(--foreground))] mb-1">
              内容
            </label>
            {isImportProcessing && (
              <div className="mb-1.5 flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
                <Loader2 size={12} className="animate-spin" />
                正在处理导入内容并写入 workspace/context，完成后可点击“确定”
              </div>
            )}
            <textarea
              id="ctx-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="输入或从其他会话导入上下文内容…"
              rows={6}
              className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 font-mono text-[11px] leading-[1.6] text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] outline-none focus-visible:border-[hsl(var(--ring))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] resize-y"
            />
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => {
              if (label.trim() && content.trim()) {
                onAdd(label.trim(), content.trim())
                onClose()
              }
            }}
            disabled={isImportProcessing || !label.trim() || !content.trim()}
            className="rounded-[8px] bg-[hsl(var(--primary))] px-3 py-1.5 text-xs text-[hsl(var(--primary-foreground))] transition-colors hover:bg-[hsl(var(--swf-primary-hover))] disabled:opacity-50"
          >
            确定
          </button>
        </div>
      </div>
    </div>
  )
}

function ComposerContextPill({
  id,
  label,
  content,
  imageUrl,
  onRemove,
}: {
  id: string
  label: string
  content: string
  imageUrl?: string
  onRemove: (id: string) => void
}) {
  const [showDetail, setShowDetail] = useState(false)
  const tokenK = formatTokenK(content)

  return (
    <>
      <div className="flex shrink-0 items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--accent))] px-2.5 py-1 text-[11px] text-[hsl(var(--foreground))]">
        {imageUrl ? (
          <button
            type="button"
            onClick={() => setShowDetail(true)}
            className="h-6 w-6 overflow-hidden rounded-md border border-[hsl(var(--border))] bg-white"
            title="查看选中区域截图"
          >
            <img src={imageUrl} alt="选中区域截图" className="h-full w-full object-cover" />
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => setShowDetail(true)}
          className="max-w-40 truncate transition-colors hover:text-[hsl(var(--foreground))]"
          title="点击查看完整内容"
        >
          {label}
        </button>
        <span
          className="shrink-0 rounded bg-[hsl(var(--background))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]"
          title="上下文内容 token 估算值"
        >
          {tokenK}
        </span>
        <button
          type="button"
          onClick={() => onRemove(id)}
          aria-label={`移除上下文 ${label}`}
          title="移除"
          className="ml-0.5 inline-flex shrink-0 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition hover:text-[hsl(var(--swf-danger))]"
        >
          <X size={10} />
        </button>
      </div>
      {showDetail && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 p-6"
          onClick={() => setShowDetail(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setShowDetail(false)
          }}
        >
          <div
            className="w-full max-w-4xl max-h-[85vh] flex flex-col rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--swf-shadow-overlay)]"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-6 py-3">
              <div className="min-w-0">
                <h4 className="truncate text-xs font-semibold text-[hsl(var(--foreground))]">{label}</h4>
                {imageUrl ? (
                  <p className="mt-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
                    已附加选中区域截图，非多模态模型会自动忽略图片。
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setShowDetail(false)}
                className="rounded-md p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              >
                <X size={14} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
              {imageUrl ? (
                <div className="mb-4 rounded-xl border border-[hsl(var(--border))] bg-white p-2">
                  <img src={imageUrl} alt="选中区域截图" className="max-h-72 max-w-full rounded-lg object-contain" />
                </div>
              ) : null}
              <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-[1.6] text-[hsl(var(--foreground)/0.85)]">
                {content}
              </pre>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function updateSuggestionPosition(
  element: HTMLDivElement,
  clientRect?: (() => DOMRect | null) | null,
) {
  const rect = clientRect?.()
  if (!rect) {
    element.style.display = "none"
    return
  }

  const width = Math.min(420, window.innerWidth - 16)
  const left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8)
  // Always place above the cursor, anchored to bottom
  const bottom = window.innerHeight - rect.top + 4

  element.style.display = "block"
  element.style.position = "fixed"
  element.style.left = `${left}px`
  element.style.top = ""
  element.style.bottom = `${bottom}px`
  element.style.maxHeight = `${rect.top - 16}px`
  element.style.width = `${width}px`
  element.style.zIndex = "60"
}

function showVoiceInputErrorToast(error: VoiceInputError) {
  toast.error(error.title, {
    description: error.description,
    duration: error.description ? 15000 : undefined,
  })
}

export function ChatInput({
  onSend,
  onAppend,
  onStop,
  isStreaming,
  isCompacting = false,
  isStopping = false,
  mode = "executing",
  onToggleMode,
  renderAttachments,
  onBeforeSend,
  ensureSession,
  onCommand,
  canShareSession = false,
  slotAboveTextarea,
  slotBeforeSend,
  planPanel,
  externalDraft,
  externalAttachments,
  maxWidthClassName = "max-w-3xl",
  className,
  innerClassName,
  SkillStatusBarComponent = SkillStatusBar,
  skillStatusBarClassName,
  skillStatusBarInnerClassName,
  onResyncSkills,
  isResyncingSkills = false,
  inputLabel = "输入消息",
  placeholderText,
  typewriterPlaceholder = false,
  onDoubleEscape,
  composerHint,
  statusBarAddon,
  initialDraft,
  initialDraftKey,
  lite = false,
  canCreateBoardTask = false,
}: Props) {
  const isBusy = isStreaming || isCompacting
  const resolvedInputLabel = inputLabel?.trim() || "输入消息"
  const initialInput = externalDraft?.value ?? initialDraft ?? ""
  const [input, setInputInternal] = useState(initialInput)
  // Mirror every setInput into the optional external channel so the caller
  // (e.g. ship-attack's chat-draft-store) can persist the draft across view
  // switches. The internal useState stays the source of truth for tiptap.
  const setInput = useEffectEvent((value: string) => {
    setInputInternal(value)
    externalDraft?.setValue(value)
  })
  // Reverse sync: when external value changes from the outside (e.g. a sibling
  // ChatInput wrote to the shared store, or the user switched to a session with
  // a different saved draft), pull it back into both this instance's input state
  // AND the tiptap editor.
  //
  // No "non-empty → empty" guard: it used to be here to paper over a race where
  // ship-attack's draft store briefly observed `drafts[newId] === undefined`
  // during createSession → setActiveSession before migrateDraftKey landed. But
  // migrateDraftKey is now invoked synchronously right after setActiveSession
  // in the same React commit, so the race can't happen. Keeping the guard would
  // *break* the legitimate "user switches to a session with no saved draft"
  // case: external goes to "" and the composer would stubbornly keep the
  // previous session's text — which then gets posted into the wrong session on
  // next send, since `send` resolves against the new active session id.
  const externalDraftValue = externalDraft?.value
  const inputRef = useRef(input)
  inputRef.current = input
  const appliedInitialDraftKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (externalDraftValue == null) return
    // inputRef 读当前 internal 值；updater callback 里做 diff 是 render-phase
    // 副作用，React 19 的 useEffectEvent 检查会把之后同步触发的 editor.onUpdate
    // 判为 "被 render 调用"，这里改成 effect 体内直接 diff + 写。
    if (inputRef.current === externalDraftValue) return
    if (editorRef.current) {
      replaceEditorText(editorRef.current, externalDraftValue)
    }
    setInputInternal(externalDraftValue)
  }, [externalDraftValue])
  useEffect(() => {
    const key = initialDraftKey ?? initialDraft ?? ""
    if (!initialDraft || !key || appliedInitialDraftKeyRef.current === key) return
    if (inputRef.current.trim()) {
      appliedInitialDraftKeyRef.current = key
      return
    }
    replaceEditorText(editorRef.current, initialDraft)
    setInput(initialDraft)
    appliedInitialDraftKeyRef.current = key
  }, [initialDraft, initialDraftKey, setInput])

  const [composerAttachments, setComposerAttachmentsInternal] = useState<ComposerAttachment[]>(
    externalAttachments?.value ?? [],
  )
  const setComposerAttachments = useEffectEvent(
    (
      valueOrUpdater:
        | ComposerAttachment[]
        | ((prev: ComposerAttachment[]) => ComposerAttachment[]),
    ) => {
      setComposerAttachmentsInternal((prev) => {
        const next =
          typeof valueOrUpdater === "function"
            ? (valueOrUpdater as (p: ComposerAttachment[]) => ComposerAttachment[])(prev)
            : valueOrUpdater
        externalAttachments?.setValue(next)
        return next
      })
    },
  )
  // Reverse sync for attachments — same reasoning as the draft channel above:
  // no "non-empty → empty" guard, because session switching legitimately needs
  // to clear the previous session's attachments and the migrate path never
  // actually goes through an empty intermediate.
  const externalAttachmentsValue = externalAttachments?.value
  const composerAttachmentsRef = useRef(composerAttachments)
  composerAttachmentsRef.current = composerAttachments
  useEffect(() => {
    if (externalAttachmentsValue == null) return
    if (composerAttachmentsRef.current === externalAttachmentsValue) return
    setComposerAttachmentsInternal(externalAttachmentsValue)
  }, [externalAttachmentsValue])
  const [dragging, setDragging] = useState(false)
  const [isEditorFocused, setIsEditorFocused] = useState(false)
  const [oversizedFiles, setOversizedFiles] = useState<OversizedFileInfo[]>([])
  const [newSessionModelSelection, setNewSessionModelSelection] =
    useState<ExplicitModelSelection | null>(null)
  const newSessionModelSelectionRef = useRef<ExplicitModelSelection | null>(null)
  const { setPreferredModel } = usePreferredModel()
  const { models: modelCatalog } = useModelConfig()
  const queryClient = useQueryClient()
  const [actionMenuOpen, setActionMenuOpen] = useState(false)
  // TipTap 的 keydown 处理器挂在 editorProps 里，编辑器实例只创建一次，闭包不会
  // 随每次渲染刷新——用这个 ref 而不是直接读 actionMenuOpen state，确保那里读到
  // 的永远是最新值，不是创建编辑器那一刻的旧值。
  const actionMenuOpenRef = useRef(false)
  useEffect(() => {
    actionMenuOpenRef.current = actionMenuOpen
  }, [actionMenuOpen])
  const [connectMenuOpen, setConnectMenuOpen] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<TiptapEditor | null>(null)
  const lastEscapeAtRef = useRef(0)
  const localImageUrlsRef = useRef(new Map<string, string>())
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const sessions = useSessionStore((state) => state.sessions)
  const sharedModelDraft = useUiBridgeStore((state) =>
    activeSessionId ? state.modelDrafts[activeSessionId] : undefined,
  )
  const setModelDraft = useUiBridgeStore((state) => state.setModelDraft)
  const clearModelDraft = useUiBridgeStore((state) => state.clearModelDraft)
  const explicitModelSelection = activeSessionId
    ? sharedModelDraft
      ? { sessionId: activeSessionId, model: sharedModelDraft }
      : null
    : newSessionModelSelection
  const activeSessionModel = useMemo(
    () => sessions.find((session) => session.id === activeSessionId)?.model ?? null,
    [activeSessionId, sessions],
  )
  const rewindDraft = useSessionStore((state) =>
    activeSessionId ? state.rewindDrafts[activeSessionId] : undefined,
  )
  const setRewindDraft = useSessionStore((state) => state.setRewindDraft)
  const pendingContexts = useUiBridgeStore((state) =>
    activeSessionId ? state.pendingContexts[activeSessionId] : undefined,
  )
  const draftAppends = useUiBridgeStore((state) =>
    activeSessionId ? state.draftAppends[activeSessionId] : undefined,
  )
  const {
    resolvedModel,
    hasAvailableModel,
    thinkingAvailable,
    reasoningLevels,
    defaultReasoningLevel,
    modelAvailabilityMessage,
    supportsImage,
    isLoading: isModelLoading,
  } = useResolvedModel(
    resolveComposerModel(activeSessionId, activeSessionModel, explicitModelSelection),
  )
  const selectedModel = resolvedModel
  const { reasoningLevelPreference, setReasoningLevelPreference } =
    useReasoningLevelPreference(selectedModel)
  useEffect(() => {
    if (!activeSessionId || !newSessionModelSelectionRef.current) return
    newSessionModelSelectionRef.current = null
    setNewSessionModelSelection(null)
  }, [activeSessionId])
  useEffect(() => {
    if (!activeSessionId || !sharedModelDraft || isModelLoading || modelCatalog.length === 0) return
    if (!modelCatalog.some((model) => model.id === sharedModelDraft)) {
      clearModelDraft(activeSessionId)
    }
  }, [activeSessionId, sharedModelDraft, isModelLoading, modelCatalog, clearModelDraft])
  useEffect(() => {
    if (
      !activeSessionId ||
      sharedModelDraft !== activeSessionModel
    ) {
      return
    }
    // session:updated confirmed the choice; the persisted model now owns it.
    clearModelDraft(activeSessionId)
  }, [activeSessionId, activeSessionModel, clearModelDraft, sharedModelDraft])
  const sendRequests = useUiBridgeStore((state) =>
    activeSessionId ? state.sendRequests[activeSessionId] : undefined,
  )
  const removePendingContext = useUiBridgeStore((state) => state.removePendingContext)
  const consumePendingContexts = useUiBridgeStore((state) => state.consumePendingContexts)
  const consumeDraftAppends = useUiBridgeStore((state) => state.consumeDraftAppends)
  const consumeSendRequests = useUiBridgeStore((state) => state.consumeSendRequests)
  const connectionStatus = useConnectionStore((state) => state.status)
  const inputHistory = useInputHistory(activeSessionId)
  const getSessionId = useEffectEvent(() => activeSessionId)
  const handleSlashCommand = useEffectEvent((commandId: string) => onCommand?.(commandId))
  // 知识库候选（blade_hub /api/kb）：和首页输入框同一份数据、同一套过滤，进 `@` 菜单单独一组。
  // 菜单打开时才拉（React Query 缓存一分钟），Hub 没接或请求失败就只剩文件分组。
  const getKbSuggestionItems = useEffectEvent(async () => {
    try {
      return toKbSuggestionItems(await fetchKnowledgeBases(queryClient))
    } catch {
      return []
    }
  })
  // 知识库结果超过短超时（withKbSuggestionTimeout）还没回来时，items() 先返回
  // 空知识库分组；真结果到了如果还是同一个 query、菜单还开着，靠这个 ref 补一次
  // 渲染，不然用户 @ 之后不再打字就永远看不到知识库分组。
  const pendingKbRefreshRef = useRef<{
    query: string
    applyLateKbs: (kbs: KbSuggestionItem[]) => void
  } | null>(null)
  const [localImageUrls, setLocalImageUrls] = useState<Record<string, string>>({})

  const getMentionSuggestionItems = useEffectEvent(
    async (query: string): Promise<SkillSuggestionItem[]> => {
      const normalizedQuery = query.trim().toLowerCase()
      const commandItems = COMMANDS.filter((item) => {
        if (!normalizedQuery) {
          return true
        }
        return (
          item.id.toLowerCase().startsWith(normalizedQuery) ||
          item.label.toLowerCase().startsWith(normalizedQuery)
        )
      })
      const skillItems = await getSlashSuggestions(query, { sessionId: getSessionId() })
      return [...commandItems, ...skillItems]
    },
  )

  const appendFiles = async (files: FileList | File[]) => {
    const fileArray = Array.from(files)
    const unsupportedImages = getUnsupportedImageFiles(fileArray, supportsImage)
    if (unsupportedImages.length > 0) {
      toast.error(IMAGE_INPUT_UNSUPPORTED_MESSAGE)
    }
    const filesToAppend = fileArray.filter(
      (file) => !unsupportedImages.includes(file),
    )
    if (filesToAppend.length === 0) {
      return
    }
    const { accepted, rejected } = splitFilesBySize(filesToAppend, ATTACHMENT_SIZE_LIMIT_BYTES)

    if (rejected.length > 0) {
      setOversizedFiles(rejected)
    }

    if (accepted.length === 0) {
      return
    }

    // Files are always staged as `pending` with the raw File handle; upload happens
    // at submit time so that no-active-session hosts (e.g. ship-attack left panel)
    // can create the session via `ensureSession` and still upload to workdir.
    const pendingFileAttachments: FileComposerAttachment[] = await Promise.all(
      accepted.map(async (file) => {
        const uploadName = await getUploadFileName(file)
        const id = `${uploadName}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`
        return {
          id,
          kind: "file" as const,
          name: uploadName,
          size: file.size,
          mimeType: file.type,
          status: "pending" as const,
          file,
        }
      }),
    )

    if (pendingFileAttachments.length > 0) {
      setComposerAttachments((prev) => [...prev, ...pendingFileAttachments])
    }
  }

  const stableAppendFiles = useEffectEvent((files: FileList | File[]) => appendFiles(files))

  const stableHandleSubmit = useEffectEvent(() => handleSubmit())

  const getEditorState = useEffectEvent(() => ({
    input,
    connectionStatus,
    navigateUp: inputHistory.navigateUp,
    navigateDown: inputHistory.navigateDown,
    isNavigatingHistory: inputHistory.isNavigating,
    handleSubmit: stableHandleSubmit,
    onDoubleEscape,
  }))

  const syncEditorState = (editorInstance: TiptapEditor) => {
    const value = getEditorText(editorInstance)
    setInput(value)
  }

  const resetComposer = () => {
    editorRef.current?.commands.clearContent()
    setInput("")
    setComposerAttachments([])
  }

  const editor = useEditor({
    immediatelyRender: false,
    extensions: [
      StarterKit.configure({
        blockquote: false,
        bulletList: false,
        codeBlock: false,
        dropcursor: false,
        gapcursor: false,
        heading: false,
        horizontalRule: false,
        // 输入框是纯文本输入区，关掉自动识别链接，避免点击输入的网址直接跳转
        link: false,
        orderedList: false,
      }),
      FileMention.configure({
        suggestion: {
          char: "@",
          pluginKey: fileMentionSuggestionKey,
          // 知识库和文件两路各自降级：任一路失败不拖垮整个 @ 菜单；知识库还额外
          // 限了个短超时（withKbSuggestionTimeout），Hub 慢或不可达时不拖着本来
          // 秒回的文件候选一起等它。超时只是"这次先不等了"，不是"没有知识库"——
          // 真结果迟到后如果菜单还开在同一个 query 上，靠 pendingKbRefreshRef
          // （render() 那边挂的）把知识库分组补进去，不然用户输入 @ 之后不再
          // 打字，菜单就永远空着知识库那组，得关掉重开或改查询词才能看见。
          items: async ({ query }) => {
            const kbPromise = getKbSuggestionItems()
            // 文件那路单独起、不等知识库——避免下面「先等知识库超时结论」的
            // await 把文件候选也拖着一起等（Promise 已经在跑，await 只是稍后
            // 才去取结果，不影响它何时真正完成）。
            const filesPromise = getFileSuggestionItems(getSessionId(), query).catch(() => [])
            const kbs = await withKbSuggestionTimeout(kbPromise)
            // 超时结论一出来就挂迟到监听，不等 filesPromise 也解决——如果文件
            // 比知识库慢，迟到监听会被文件那个更慢的 await 一并拖住才挂上，
            // 知识库真结果可能在监听挂上之前就已经到达并被错过。
            notifyWhenKbSuggestionsArriveLate(kbPromise, kbs, (lateKbs) => {
              if (pendingKbRefreshRef.current?.query === query) {
                pendingKbRefreshRef.current.applyLateKbs(lateKbs)
              }
            })
            const files = await filesPromise
            return [...kbs, ...files]
          },
          command: ({ editor: suggestionEditor, props, range }) => {
            const item = props as unknown as MentionSuggestionItem
            suggestionEditor
              .chain()
              .focus()
              .insertContentAt(range, [
                isKbSuggestionItem(item)
                  ? { type: "kbMention", attrs: { kbId: item.kbId, name: item.name } }
                  : { type: "fileMention", attrs: { name: item.name, path: item.path } },
                {
                  type: "text",
                  text: " ",
                },
              ])
              .run()
          },
          render: () => {
            let container: HTMLDivElement | null = null
            let root: ReturnType<typeof createRoot> | null = null
            const menuRef = { current: null as FileCompletionMenuRef | null }
            let removeOutsideDismiss: (() => void) | null = null

            const handleExit = () => {
              const view = editorRef.current?.view
              if (view) {
                exitSuggestion(view, fileMentionSuggestionKey)
              }
            }

            const renderMenu = (props: FileCompletionMenuProps) => {
              if (!container || !root) return
              updateSuggestionPosition(container, props.clientRect)
              root.render(
                <FileCompletionMenu
                  ref={(instance) => {
                    menuRef.current = instance
                  }}
                  {...props}
                  sessionId={getSessionId()}
                  onExit={handleExit}
                />,
              )
              // 记住这次渲染用的 query 和 items，供 items() 里迟到的知识库结果
              // 补渲染用；query 变了（用户接着打字）就自然被下一次覆盖，旧的
              // apply 不会再对得上 items() 里存的 query，不会插错地方。
              pendingKbRefreshRef.current = {
                query: props.query,
                applyLateKbs: (kbs) => {
                  if (kbs.length === 0) return
                  renderMenu({ ...props, items: [...kbs, ...props.items] })
                },
              }
            }

            return {
              onStart: (props: SuggestionProps) => {
                container = document.createElement("div")
                document.body.appendChild(container)
                root = createRoot(container)
                removeOutsideDismiss = installSuggestionOutsideDismiss(container, () => {
                  const view = editorRef.current?.view
                  if (view) exitSuggestion(view, fileMentionSuggestionKey)
                })
                renderMenu(props as unknown as FileCompletionMenuProps)
              },
              onUpdate: (props: SuggestionProps) => {
                renderMenu(props as unknown as FileCompletionMenuProps)
              },
              onExit: () => {
                menuRef.current = null
                removeOutsideDismiss?.()
                removeOutsideDismiss = null
                root?.unmount()
                container?.remove()
                root = null
                container = null
                pendingKbRefreshRef.current = null
              },
              onKeyDown: ({ event, view }: SuggestionKeyDownProps) => {
                if (event.key === "Escape") {
                  event.preventDefault()
                  exitSuggestion(view, fileMentionSuggestionKey)
                  return true
                }

                return menuRef.current?.onKeyDown(event) ?? false
              },
            }
          },
        },
      }),
      WorkflowMention,
      KbMention,
      SkillMention.configure({
        suggestion: {
          char: "/",
          pluginKey: skillMentionSuggestionKey,
          items: ({ query }) => getMentionSuggestionItems(query),
          command: ({ editor: suggestionEditor, props, range }) => {
            const item = props as unknown as SkillSuggestionItem
            if (item.type === "command") {
              suggestionEditor.chain().focus().deleteRange(range).run()
              void handleSlashCommand(item.id)
              return
            }
            if (item.type === "workflow") {
              // 工作流胶囊(高亮)+参数模板文本:序列化回「运行工作流 X k=v」纯文本
              suggestionEditor.chain().focus().insertContentAt(range, [
                { type: "workflowMention", attrs: { name: item.name } },
                { type: "text", text: workflowParamsTail(item) },
              ]).run()
              return
            }
            suggestionEditor
              .chain()
              .focus()
              .insertContentAt(range, [
                {
                  type: "skillMention",
                  attrs: {
                    skillId: item.skillId,
                    displayName: skillDisplayName(item),
                    description: item.description,
                    local: item.local !== false,
                    installed: item.installed !== false,
                  },
                },
                {
                  type: "text",
                  text: " ",
                },
              ])
              .run()
          },
          render: () => {
            let container: HTMLDivElement | null = null
            let root: ReturnType<typeof createRoot> | null = null
            const menuRef = { current: null as SkillCompletionMenuRef | null }

            const renderMenu = (props: SuggestionProps) => {
              if (!container || !root) return
              updateSuggestionPosition(container, props.clientRect)
              root.render(
                <SkillCompletionMenu
                  ref={(instance) => {
                    menuRef.current = instance
                  }}
                  items={props.items as SkillSuggestionItem[]}
                  command={(item) => props.command(item)}
                />,
              )
            }

            return {
              onStart: (props: SuggestionProps) => {
                container = document.createElement("div")
                document.body.appendChild(container)
                root = createRoot(container)
                renderMenu(props)
              },
              onUpdate: (props: SuggestionProps) => {
                renderMenu(props)
              },
              onExit: () => {
                menuRef.current = null
                root?.unmount()
                container?.remove()
                root = null
                container = null
              },
              onKeyDown: ({ event, view }: SuggestionKeyDownProps) => {
                if (event.key === "Escape") {
                  event.preventDefault()
                  exitSuggestion(view, skillMentionSuggestionKey)
                  return true
                }

                return menuRef.current?.onKeyDown(event) ?? false
              },
            }
          },
        },
      }),
    ],
    content: buildEditorDocumentWithKbMentions(initialInput, []),
    onCreate: ({ editor: editorInstance }) => {
      editorRef.current = editorInstance
      syncEditorState(editorInstance)
    },
    onUpdate: ({ editor: editorInstance }) => {
      syncEditorState(editorInstance)
    },
    // isEditorFocused 只用来驱动输入框聚焦态的边框/发光样式（见下方 JSX），
    // Tiptap 默认不会帮你同步这个 state，得自己接 onFocus/onBlur。
    onFocus: () => setIsEditorFocused(true),
    onBlur: () => setIsEditorFocused(false),
    editorProps: {
      attributes: {
        "aria-label": resolvedInputLabel,
        "data-testid": "chat-message-input",
        "data-blade-input-label": resolvedInputLabel,
        class:
          "min-h-[34px] max-h-[240px] overflow-y-auto px-5 py-3 text-sm leading-relaxed text-[hsl(var(--foreground))] focus:outline-none [&_.file-mention-pill]:inline-flex [&_.file-mention-pill]:items-center [&_.file-mention-pill]:rounded-full [&_.file-mention-pill]:bg-[hsl(var(--accent))] [&_.file-mention-pill]:px-2 [&_.file-mention-pill]:py-0.5 [&_.file-mention-pill]:font-medium [&_.file-mention-pill]:text-[hsl(var(--primary))] [&_.file-mention-pill]:select-none [&_.file-mention-pill]:whitespace-nowrap [&_.skill-mention-pill]:inline-flex [&_.skill-mention-pill]:items-center [&_.skill-mention-pill]:rounded-full [&_.skill-mention-pill]:bg-[hsl(var(--primary)/0.15)] [&_.skill-mention-pill]:px-2 [&_.skill-mention-pill]:py-0.5 [&_.skill-mention-pill]:font-medium [&_.skill-mention-pill]:text-[hsl(var(--primary))] [&_.skill-mention-pill]:select-none [&_.skill-mention-pill]:whitespace-nowrap [&_.kb-mention-pill]:inline-flex [&_.kb-mention-pill]:items-center [&_.kb-mention-pill]:rounded-full [&_.kb-mention-pill]:bg-[hsl(var(--accent))] [&_.kb-mention-pill]:px-2 [&_.kb-mention-pill]:py-0.5 [&_.kb-mention-pill]:font-medium [&_.kb-mention-pill]:text-[hsl(var(--primary))] [&_.kb-mention-pill]:select-none [&_.kb-mention-pill]:whitespace-nowrap [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
      },
      handleDOMEvents: {
        focus: () => {
          setIsEditorFocused(true)
          return false
        },
        blur: () => {
          setIsEditorFocused(false)
          return false
        },
        keydown: (_view, event) => {
          const state = getEditorState()
          const fileMentionState = editorRef.current
            ? (fileMentionSuggestionKey.getState(editorRef.current.view.state) as
                | { active?: boolean }
                | undefined)
            : undefined

          if (fileMentionState?.active) {
            return false
          }

          const skillMentionState = editorRef.current
            ? (skillMentionSuggestionKey.getState(editorRef.current.view.state) as
                | { active?: boolean }
                | undefined)
            : undefined

          if (skillMentionState?.active) {
            return false
          }

          const actionMenuOpen = actionMenuOpenRef.current
          if (shouldHandleHistoryKey(event, actionMenuOpen) && event.key === "ArrowUp" && (state.input.trim().length === 0 || state.isNavigatingHistory)) {
            const previousEntry = state.navigateUp(state.input)
            if (!previousEntry) {
              return false
            }

            event.preventDefault()
            replaceEditorText(editorRef.current, previousEntry.text, previousEntry.kbMentions)
            return true
          }

          if (shouldHandleHistoryKey(event, actionMenuOpen) && event.key === "ArrowDown") {
            const nextEntry = state.navigateDown()
            if (nextEntry == null) {
              return false
            }

            event.preventDefault()
            replaceEditorText(editorRef.current, nextEntry.text, nextEntry.kbMentions)
            return true
          }

          // Opt-in rewind gesture: two quick Escapes on the
          // composer. Reached only after the mention-menu early-returns above,
          // so the first Esc still closes an open "/" or "@" menu. No-op (and
          // identical to today) when onDoubleEscape is not provided.
          if (
            state.onDoubleEscape &&
            event.key === "Escape" &&
            !isImeCompositionKey(event) &&
            !event.repeat
          ) {
            const now = Date.now()
            if (now - lastEscapeAtRef.current <= DOUBLE_ESCAPE_MS) {
              lastEscapeAtRef.current = 0
              event.preventDefault()
              const rect =
                editorRef.current?.view.dom.getBoundingClientRect() ?? null
              state.onDoubleEscape(rect)
              return true
            }
            lastEscapeAtRef.current = now
            return false
          }

          if (shouldSubmitChatInput(event, actionMenuOpen)) {
            event.preventDefault()
            if (state.connectionStatus !== "connected") {
              return true
            }
            void state.handleSubmit()
            return true
          }

          return false
        },
        paste: (_view, event) => {
          if (event.clipboardData?.files.length) {
            event.preventDefault()
            void stableAppendFiles(event.clipboardData.files)
            return true
          }
          return false
        },
      },
    },
  })

  useEffect(() => {
    const dom = editor?.view.dom
    if (!dom) return
    dom.setAttribute("aria-label", resolvedInputLabel)
    dom.setAttribute("data-blade-input-label", resolvedInputLabel)
  }, [editor, resolvedInputLabel])

  useEffect(() => {
    if (!editor || !activeSessionId || rewindDraft == null) {
      return
    }

    editor.commands.clearContent()
    if (rewindDraft) {
      editor.commands.insertContent({ type: "text", text: rewindDraft })
    }
    editor.commands.focus("end")
    setRewindDraft(activeSessionId, null)
  }, [activeSessionId, editor, rewindDraft, setRewindDraft])

  const submittingRef = useRef(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  // Queueing is the safe default while a response is in flight. Direct
  // insertion remains available as an explicit opt-in.
  const [sendMode, setSendMode] = useState<"direct" | "queue">("queue")
  // Queue ownership lives on the server; this composer only submits prompts.

  useEffect(() => {
    let changed = false
    const nextLocalIds = new Set<string>()

    for (const attachment of composerAttachments) {
      if (!isImageAttachment(attachment) || !attachment.file || attachment.status === "uploaded") {
        continue
      }
      nextLocalIds.add(attachment.id)
      if (!localImageUrlsRef.current.has(attachment.id)) {
        localImageUrlsRef.current.set(attachment.id, URL.createObjectURL(attachment.file))
        changed = true
      }
    }

    for (const [attachmentId, url] of localImageUrlsRef.current) {
      if (nextLocalIds.has(attachmentId)) {
        continue
      }
      URL.revokeObjectURL(url)
      localImageUrlsRef.current.delete(attachmentId)
      changed = true
    }

    if (changed) {
      setLocalImageUrls(Object.fromEntries(localImageUrlsRef.current))
    }
  }, [composerAttachments])

  useEffect(() => {
    return () => {
      for (const url of localImageUrlsRef.current.values()) {
        URL.revokeObjectURL(url)
      }
      localImageUrlsRef.current.clear()
    }
  }, [])

  const applyDraftAppends = useEffectEvent(() => {
    if (!activeSessionId || !editor) {
      return
    }

    const appends = consumeDraftAppends(activeSessionId)
    if (appends.length === 0) {
      return
    }

    let hasText = editor.getText().trim().length > 0
    const text = appends
      .map((append) => {
        const value = append.separate && hasText ? `\n${append.text}` : append.text
        if (append.text) hasText = true
        return value
      })
      .join("")
    if (!text) {
      return
    }

    editor.chain().focus("end").insertContent(text).run()
  })
  const editorReady = editor != null

  useEffect(() => {
    if (!editorReady || !draftAppends?.length) {
      return
    }

    applyDraftAppends()
    // 草稿可能早于 TipTap editor 就绪入队；editorReady 变化时需要重跑一次消费。
  }, [applyDraftAppends, draftAppends, editorReady])

  const applySendRequests = useEffectEvent(() => {
    if (!activeSessionId) {
      return
    }

    const requests = consumeSendRequests(activeSessionId)
    if (requests.length === 0) {
      return
    }

    void stableHandleSubmit()
  })

  useEffect(() => {
    if (!sendRequests?.length) {
      return
    }

    applySendRequests()
  }, [applySendRequests, sendRequests])

  // ASR 语音输入：partial 实时替换、final 落定；录音中锁定编辑器
  const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}
  const asrEnabled = useRuntimeFeaturesStore((s) => s.asrEnabled)
  const voice = useTiptapVoiceInput({
    editorRef,
    workletUrl: `${viteEnv.BASE_URL ?? "/"}asr/pcm-worklet.js`,
    onError: showVoiceInputErrorToast,
  })
  const { isRecording, level: voiceLevel } = voice
  const handleMicDisabledClick = () =>
    toast.info("语音输入功能未开启，请联系管理员配置")

  // session 切换时强制停录音，避免回调打到错会话。
  // 流式生成期间允许继续录音，语音结果会照常写入当前输入框。
  const voiceStopRef = useRef(voice.stop)
  voiceStopRef.current = voice.stop

  const prevSessionIdRef = useRef(activeSessionId)
  useEffect(() => {
    if (prevSessionIdRef.current !== activeSessionId) {
      prevSessionIdRef.current = activeSessionId
      if (isRecording) {
        void voiceStopRef.current()
      }
    }
  }, [activeSessionId, isRecording])

  const handleSubmit = async () => {
    if (connectionStatus !== "connected") {
      return
    }
    if (isCompacting) {
      toast.info("对话正在整理中，请稍后再发送")
      return
    }
    // During streaming, send through chat:append instead of starting a new chat.
    // Attachment validation, uploads and payload construction below are shared
    // with regular messages so files cannot silently disappear.
    const appendWhileStreaming = isStreaming
    if (appendWhileStreaming) {
      const json = editor?.getJSON()
      const text = serializeEditorContent(json)
      if (!text.trim() && composerAttachments.length === 0) return
      if (sendMode === "queue") {
        if (!onAppend || isStopping) return
        if (composerAttachments.length > 0 || collectKbMentions(json).length > 0) {
          toast.info("排队发送暂不支持附件或知识库引用，请等待本轮结束后再发送")
          return
        }
        const skill = findLeadingSkillMention(json)
        const queuedText = skill
          ? transformSlashCommand(skill.skillId, text.trim(), { local: skill.local, installed: skill.installed })
          : text.trim()
        onAppend(queuedText)
        resetComposer()
        return
      }
      if (!onAppend) return
      // 追加消息目前不走 kb_ids 这条管线，
      // 本轮 kb_search 的默认范围早在这轮开始时就锁定了，这里插入的
      // @知识库只会在文本里留下一句模型当真、后端却不生效的提示，
      // 比不让插还糟——所以直接挡在发送前，而不是悄悄丢掉 kb_ids。
      if (collectKbMentions(json).length > 0) {
        toast.info("回答生成过程中暂不支持 @ 知识库，请等待本轮结束后再提问")
        return
      }
    }
    if (!appendWhileStreaming && isModelLoading) {
      return
    }
    if (!appendWhileStreaming && !hasAvailableModel) {
      toast.error(modelAvailabilityMessage)
      return
    }
    if (supportsImage === false && composerAttachments.some(isImageAttachment)) {
      toast.error(IMAGE_INPUT_UNSUPPORTED_MESSAGE)
      return
    }
    if (submittingRef.current) {
      return
    }
    if (
      composerAttachments.some(
        (attachment) => attachment.kind === "file" && attachment.status === "uploading",
      )
    ) {
      return
    }
    submittingRef.current = true
    setIsSubmitting(true)
    // Freeze the model at submit start. Uploads and onBeforeSend may await, but
    // this message must keep the selector choice visible when the user sent it.
    const latestSharedModelDraft = activeSessionId
      ? useUiBridgeStore.getState().modelDrafts[activeSessionId]
      : undefined
    const submitModel = resolveComposerModel(
      activeSessionId,
      selectedModel,
      activeSessionId
        ? latestSharedModelDraft
          ? { sessionId: activeSessionId, model: latestSharedModelDraft }
          : null
        : newSessionModelSelectionRef.current,
    )
    try {
      const json = editor?.getJSON()
      const rawText = serializeEditorContent(json)
      let submittedSessionId = activeSessionId
      const submittedAttachmentIds = composerAttachments.map((attachment) => attachment.id)
      const skill = findLeadingSkillMention(json)
      const kbMentions = collectKbMentions(json)
      const kbIds = kbMentions.map((item) => item.kbId)
      const text = skill
        ? transformSlashCommand(skill.skillId, rawText, {
            local: skill.local,
            installed: skill.installed,
          })
        : rawText
      const pendingFiles = composerAttachments.filter(
        (a): a is FileComposerAttachment => a.kind === "file" && a.status === "pending" && !!a.file,
      )
      let updatedAttachments = composerAttachments
      let uploadTargetSessionId: string | undefined
      if (pendingFiles.length > 0) {
        let uploadSessionId = activeSessionId
        let pendingFilesHandled = false
        if (!uploadSessionId && ensureSession) {
          try {
            const ensured = await ensureSession(text || "新会话", {
              model: submitModel,
              thinkingOverride:
                thinkingAvailable && selectedReasoningLevel ? true : undefined,
              reasoningLevel:
                thinkingAvailable ? selectedReasoningLevel || undefined : undefined,
            })
            uploadSessionId = typeof ensured === "string" ? ensured : ensured.sessionId
            submittedSessionId ??= uploadSessionId
            pendingFilesHandled = typeof ensured === "object" && ensured.pendingFilesHandled === true
          } catch {
            setComposerAttachments((prev) =>
              prev.map((a) =>
                pendingFiles.some((pending) => pending.id === a.id) &&
                a.kind === "file" &&
                a.status === "pending"
                  ? { ...a, status: "failed" as const }
                  : a,
              ),
            )
            return
          }
        }
        if (uploadSessionId) {
          uploadTargetSessionId = uploadSessionId
          if (pendingFilesHandled) {
            updatedAttachments = composerAttachments.map((attachment) =>
              pendingFiles.some((pending) => pending.id === attachment.id)
                ? { ...attachment, status: "uploaded" as const, uploadedPath: attachment.name }
                : attachment,
            )
            setComposerAttachments((current) =>
              mergeSubmittedAttachmentUpdates(
                current,
                updatedAttachments,
                submittedAttachmentIds,
              ),
            )
          } else if (pendingFiles.length > 0) {
            setComposerAttachments((prev) =>
              prev.map((a) =>
                pendingFiles.some((pending) => pending.id === a.id) &&
                a.kind === "file" &&
                a.status === "pending"
                  ? { ...a, status: "uploading" as const, uploadProgress: 0 }
                  : a,
              ),
            )
            try {
              const result = await uploadFiles(
                uploadSessionId,
                ".",
                pendingFiles.map((a) => ({ file: a.file!, name: a.name })),
                {
                  onProgress: (progress) => {
                    if (typeof progress.percent !== "number") return
                    setComposerAttachments((prev) =>
                      prev.map((a) =>
                        pendingFiles.some((pending) => pending.id === a.id) &&
                        a.kind === "file" &&
                        a.status === "uploading"
                          ? { ...a, uploadProgress: progress.percent }
                          : a,
                      ),
                    )
                  },
                },
              )
              // Map pending file id → server result synchronously,
              // so buildSubmitPayload sees the correct server-deduped names.
              const uploadResultById = new Map<string, string | null>()
              const failedSet = new Set(result.failed)
              let uploadIdx = 0
              for (const pf of pendingFiles) {
                if (failedSet.has(pf.name)) {
                  failedSet.delete(pf.name)
                  uploadResultById.set(pf.id, null)
                } else {
                  uploadResultById.set(pf.id, result.uploaded[uploadIdx++] ?? null)
                }
              }
              updatedAttachments = composerAttachments.map((a) => {
                if (!uploadResultById.has(a.id)) return a
                const uploadedPath = uploadResultById.get(a.id)
                if (!uploadedPath) return { ...a, status: "failed" as const, uploadProgress: null }
                const actualName = uploadedPath.split("/").pop() || a.name
                return {
                  ...a,
                  name: actualName,
                  status: "uploaded" as const,
                  uploadedPath,
                  uploadProgress: null,
                }
              })
              setComposerAttachments((current) =>
                mergeSubmittedAttachmentUpdates(
                  current,
                  updatedAttachments,
                  submittedAttachmentIds,
                ),
              )
              if (result.uploaded.length > 0) {
                void queryClient.invalidateQueries({ queryKey: ["file-tree", uploadSessionId] })
              }
            } catch {
              setComposerAttachments((prev) =>
                prev.map((a) =>
                  pendingFiles.some((pending) => pending.id === a.id) &&
                  a.kind === "file" &&
                  a.status === "uploading"
                    ? { ...a, status: "failed" as const }
                    : a,
                ),
              )
              return
            }
          }
        }
      }

      // Preserve existing steer text semantics: supplemental messages do not
      // expand skills, consume pending contexts or pass through onBeforeSend.
      // Only attachment upload and attachment payload construction are shared.
      const activePendingContexts = pendingContexts ?? []
      const appendPayload = appendWhileStreaming
        ? buildAppendPayload(rawText, updatedAttachments)
        : null
      const nextPayload =
        appendPayload ??
        (await buildSubmitPayload(
          text,
          updatedAttachments,
          activePendingContexts,
          onBeforeSend,
        ))
      if (isMessageContentEmpty(nextPayload)) {
        return
      }
      const resetSubmittedComposer = () => {
        const currentSessionId = useSessionStore.getState().activeSessionId
        const currentEditorJson = editorRef.current?.getJSON()
        const currentAttachmentIds = composerAttachmentsRef.current.map(
          (attachment) => attachment.id,
        )
        if (
          !isSubmittedComposerStillCurrent(
            submittedSessionId,
            currentSessionId,
            json,
            currentEditorJson,
            submittedAttachmentIds,
            currentAttachmentIds,
          )
        ) {
          return false
        }
        resetComposer()
        return true
      }
      if (appendWhileStreaming && appendPayload !== null) {
        try {
          onAppend?.(appendPayload)
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "发送失败，请重试")
          return
        }
        // chat:append is emitted synchronously. Clear only after it succeeds and
        // only if the user has not changed or switched the live composer.
        resetSubmittedComposer()
        return
      }
      // 乐观清空：消息离手立即清空输入框，不等服务端 ack（弱网/握手慢时
      // ack 可达数秒，旧文本滞留会让用户以为没发出去）。失败时用提交时的
      // 编辑器快照 json 恢复原文（保留技能/文件提及药丸）与附件。
      const composerWasReset = resetSubmittedComposer()
      let accepted: boolean
      try {
        accepted = await onSend(nextPayload, {
          targetSessionId: uploadTargetSessionId,
          model:
            activeSessionId && !latestSharedModelDraft
              ? null
              : activeSessionId &&
                  latestSharedModelDraft &&
                  !modelCatalog.some((model) => model.id === latestSharedModelDraft)
                ? selectedModel
                : submitModel,
          thinkingOverride:
            thinkingAvailable && selectedReasoningLevel ? true : undefined,
          reasoningLevel:
            thinkingAvailable ? selectedReasoningLevel || undefined : undefined,
          kbIds: kbIds.length > 0 ? kbIds : undefined,
        })
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "发送失败，请重试")
        accepted = false
      }
      if (!accepted) {
        // 等待期间用户可能已开始输入新内容，此时不用旧快照覆盖。
        if (
          composerWasReset &&
          editor &&
          !getEditorText(editor).trim() &&
          composerAttachmentsRef.current.length === 0
        ) {
          if (json) editor.commands.setContent(json)
          editor.commands.focus("end")
          setInput(getEditorText(editor))
          setComposerAttachments(updatedAttachments)
        }
        return
      }
      if (activeSessionId && activePendingContexts.length > 0) {
        consumePendingContexts(activeSessionId)
      }
      if (text.trim()) {
        inputHistory.addEntry(text, kbMentions)
      }
    } finally {
      submittingRef.current = false
      setIsSubmitting(false)
    }
  }

  const removeAttachment = (id: string) => {
    setComposerAttachments((prev) => prev.filter((attachment) => attachment.id !== id))
  }

  const [showAddContext, setShowAddContext] = useState(false)
  const isPlanning = mode === "planning"
  const fullPlaceholder = isPlanning
    ? "规划进行中… 可输入补充需求或等待完成"
    : (placeholderText ?? "输入 / 调用技能，输入 @ 引用文件…")

  // 首屏打字机效果（design.html 2.2 节）：只在 typewriterPlaceholder=true 的入口
  // （目前是软件工厂首页）挂载后播放一遍，规划模式切换等后续文案变化直接整句换、不重放。
  // reduceMotion 跳过打字机的场景，初值必须直接给满句——state 的懒初始化函数在首帧绘制前
  // 同步跑，不能像下面那个 effect 一样等到 passive effect 才补，否则会有一帧空白闪烁。
  const [typedPlaceholder, setTypedPlaceholder] = useState(() => {
    if (!typewriterPlaceholder) return fullPlaceholder
    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    return reduceMotion ? fullPlaceholder : ""
  })
  const typewriterPlayedRef = useRef(false)
  const isTypingRef = useRef(false)

  // 首次挂载时播放一遍打字机（只跑一次，不随 fullPlaceholder/isPlanning 变化重放）。
  // biome-ignore lint/correctness/useExhaustiveDependencies: 只读挂载时的 fullPlaceholder 起点，之后的变化交给下面那个 effect
  useEffect(() => {
    if (!typewriterPlaceholder || typewriterPlayedRef.current) return
    typewriterPlayedRef.current = true

    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    if (reduceMotion) return

    isTypingRef.current = true
    const chars = Array.from(fullPlaceholder)
    let revealed = 0
    const timer = window.setInterval(() => {
      revealed += 1
      setTypedPlaceholder(chars.slice(0, revealed).join(""))
      if (revealed >= chars.length) {
        window.clearInterval(timer)
        isTypingRef.current = false
      }
    }, 28)
    return () => {
      window.clearInterval(timer)
      isTypingRef.current = false
    }
  }, [typewriterPlaceholder])

  // 打字机播放完（或没启用/被 reduced-motion 跳过）之后，占位符文案照常跟随 prop 变化。
  useEffect(() => {
    if (isTypingRef.current) return
    setTypedPlaceholder(fullPlaceholder)
  }, [fullPlaceholder])

  const placeholder = typewriterPlaceholder ? typedPlaceholder : fullPlaceholder
  const attachments = renderAttachments?.() ?? null
  const hasRenderedAttachments = attachments !== null
  const hasPendingContexts = (pendingContexts?.length ?? 0) > 0
  const currentSession = useSessionStore((state) =>
    activeSessionId ? state.sessions.find((s) => s.id === activeSessionId) : undefined,
  )
  const selectedReasoningLevel =
    (reasoningLevelPreference && reasoningLevels.includes(reasoningLevelPreference)
      ? reasoningLevelPreference
      : "") ||
    (reasoningLevels.includes(defaultReasoningLevel)
      ? defaultReasoningLevel
      : reasoningLevels[0] || "")
  const isSkillEditor =
    currentSession?.solution_id === "skill_editor" ||
    currentSession?.template_id === "skill_editor"
  const imageAttachments = composerAttachments.filter(isImageAttachment)
  const fileAttachments = composerAttachments.filter(
    (attachment): attachment is FileComposerAttachment => !isImageAttachment(attachment),
  )
  const hasUploadingFiles = composerAttachments.some(
    (attachment) => attachment.status === "uploading",
  )
  const hasValidAttachments = composerAttachments.some((attachment) => attachment.status !== "failed")
  const hasUnsupportedImageAttachments =
    supportsImage === false && composerAttachments.some(isImageAttachment)
  const canQueueWhileStreaming = isStreaming && !isStopping && sendMode === "queue" && !!onAppend
  // 输入框有没有"可发送的东西"，跟发不发得出去（连接/模型/上传状态）是两回事——
  // 只用这个决定发送区显示麦克风还是发送按钮，isSendDisabled 那些原因不该让
  // 已经打了字的用户又看回麦克风。
  const hasComposerContent = Boolean(input.trim()) || hasValidAttachments || hasRenderedAttachments || hasPendingContexts
  const isSendDisabled =
    connectionStatus !== "connected" ||
    isCompacting ||
    (!canQueueWhileStreaming && isModelLoading) ||
    (!canQueueWhileStreaming && !hasAvailableModel) ||
    isSubmitting ||
    hasUploadingFiles ||
    hasUnsupportedImageAttachments ||
    (!input.trim() && !hasValidAttachments && !hasRenderedAttachments && !hasPendingContexts)

  return (
    <>
      {/* 输入区不自己刷底色，直接透出所在面板的背景，跟上面的消息区保持同色 */}
      <div className={`px-5 pb-3 pt-0 ${className ?? ""}`}>
        <div className={`mx-auto ${maxWidthClassName} ${innerClassName ?? ""}`}>
          <div className="mb-2 flex items-center justify-between gap-2 text-xs text-[hsl(var(--muted-foreground))]">
            <fieldset className="flex items-center gap-0.5 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--sidebar-item-hover))] p-0.5">
              <legend className="sr-only">发送方式</legend>
              <button type="button" onClick={() => setSendMode("direct")} aria-pressed={sendMode === "direct"}
                className={`rounded-md border px-2.5 py-1 font-medium transition-colors ${sendMode === "direct" ? "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--foreground))]" : "border-transparent text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"}`}>直接插入</button>
              <button type="button" onClick={() => setSendMode("queue")} aria-pressed={sendMode === "queue"}
                className={`rounded-md border px-2.5 py-1 font-medium transition-colors ${sendMode === "queue" ? "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--foreground))]" : "border-transparent text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"}`}>排队执行</button>
            </fieldset>
          </div>
          {statusBarAddon ? (
            <div className="mb-2 flex flex-wrap items-center gap-2">{statusBarAddon}</div>
          ) : null}
          {!isModelLoading && !hasAvailableModel ? (
            <div className="mb-2 rounded-lg border border-[hsl(var(--destructive))]/30 bg-[hsl(var(--destructive))]/8 px-3 py-2 text-xs text-[hsl(var(--destructive))]">
              {modelAvailabilityMessage}
            </div>
          ) : null}
          <div
            className="relative"
            onDragOver={(event) => {
              event.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(event) => {
              event.preventDefault()
              setDragging(false)
              // 文件树拖拽引用：插入 fileMention 药丸到编辑器
              const fileRef = event.dataTransfer.getData("application/blade-file-ref")
              if (fileRef) {
                try {
                  const { path, name } = JSON.parse(fileRef) as { path: string; name: string }
                  const normalizedPath = path.replace(/^\.?\//, "")
                  const sandboxPath = path.startsWith("/")
                    ? path
                    : activeSessionId
                      ? `${currentSession?.workspace_path ?? `/root/智能助手工作空间/${activeSessionId}`}/${normalizedPath}`
                      : normalizedPath
                  const editor = editorRef.current
                  if (editor) {
                    editor.commands.focus("end")
                    editor.commands.insertContent([
                      { type: "fileMention", attrs: { path: sandboxPath, name } },
                      { type: "text", text: " " },
                    ])
                  }
                } catch { /* ignore malformed data */ }
                return
              }
              // 从操作系统拖入：递归展开文件夹后再上传，与拖入文件保持一致
              void collectDroppedFiles(event.dataTransfer).then((files) => {
                if (files.length > 0) void stableAppendFiles(files)
              })
            }}
          >
            <div
              className={`overflow-visible rounded-[22px] border bg-[hsl(var(--card))] transition-[box-shadow,border-color] duration-300 ${
                isRecording
                  ? "border-[hsl(var(--swf-success))]!"
                  : isPlanning
                    ? dragging || isEditorFocused
                      ? "border-[hsl(var(--swf-warning)/0.6)]"
                      : "border-[hsl(var(--swf-warning)/0.3)]"
                    // 全站阴影只给浮层，这里是唯一例外——常驻一圈浅蓝软光，聚焦/拖拽时
                    // 更明显，见 DESIGN.md 判据二。只用在这一个容器，不要照抄到别处。
                    : dragging || isEditorFocused
                      ? "border-[hsl(213_94%_60%/0.55)] shadow-[0_0_0_3px_hsl(213_94%_60%/0.16),0_8px_24px_-6px_hsl(213_94%_60%/0.3)]"
                      : "border-[hsl(213_94%_60%/0.28)] shadow-[0_0_0_2px_hsl(213_94%_60%/0.08),0_4px_14px_-6px_hsl(213_94%_60%/0.16)]"
              }`}
            >
            {dragging && (
              <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-[hsl(var(--primary)/0.06)]">
                <span className="rounded-full bg-[hsl(var(--primary)/0.12)] px-4 py-2 text-sm font-medium text-[hsl(var(--primary))]">
                  松手引用文件
                </span>
              </div>
            )}
            {planPanel}
            {composerAttachments.length > 0 && (
              <ComposerAttachmentViewport className="flex flex-col gap-2 border-b border-[hsl(var(--border))] px-4 py-2">
                {imageAttachments.length > 0 && (
                  <div className="grid grid-cols-3 gap-2">
                    {imageAttachments.map((attachment) => (
                      <div
                        key={attachment.id}
                        className="relative overflow-hidden rounded-xl border border-[hsl(var(--border))]"
                      >
                        <img
                          src={getImagePreviewUrl(attachment, activeSessionId, localImageUrls)}
                          alt={attachment.name || "图片预览"}
                          className="h-24 w-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => removeAttachment(attachment.id)}
                          aria-label={`移除 ${attachment.name || "图片"}`}
                          title="移除"
                          className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-[hsl(var(--background)/0.85)] text-[hsl(var(--foreground))]"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {fileAttachments.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {fileAttachments.map((attachment) => (
                      <ComposerFilePill
                        key={attachment.id}
                        attachment={attachment}
                        onRemove={removeAttachment}
                      />
                    ))}
                  </div>
                )}
              </ComposerAttachmentViewport>
            )}
            {(hasPendingContexts || isSkillEditor) ? (
              <div className="flex flex-wrap items-center gap-1.5 border-b border-[hsl(var(--border))] px-4 py-2">
                {pendingContexts?.map((context) => (
                  <ComposerContextPill
                    key={context.id}
                    id={context.id}
                    label={context.label}
                    content={context.content}
                    imageUrl={context.imageUrl}
                    onRemove={(contextId) => {
                      if (!activeSessionId) {
                        return
                      }
                      removePendingContext(activeSessionId, contextId)
                    }}
                  />
                ))}
                {isSkillEditor && (
                  <button
                    type="button"
                    onClick={() => setShowAddContext(true)}
                    title="添加上下文"
                    className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-dashed border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]"
                  >
                    <Plus size={12} />
                  </button>
                )}
              </div>
            ) : null}
            {showAddContext && activeSessionId && (
              <AddContextDialog
                sessionId={activeSessionId}
                onClose={() => setShowAddContext(false)}
                onAdd={(label, content) => {
                  if (activeSessionId) {
                    useUiBridgeStore.getState().addPendingContext(activeSessionId, { label, content })
                  }
                }}
              />
            )}
            {attachments ? (
              <div className="border-b border-[hsl(var(--border))] px-4 py-3">
                {attachments}
              </div>
            ) : null}
            {slotAboveTextarea ? (
              <div className="border-b border-[hsl(var(--border))] px-4 py-2">
                {slotAboveTextarea}
              </div>
            ) : null}
            <div className="relative">
              {input.length === 0 && (
                <div className="pointer-events-none absolute left-5 top-3 text-sm leading-relaxed text-[hsl(var(--muted-foreground)/0.6)]">
                  {placeholder}
                </div>
              )}
              <EditorContent editor={editor} />
            </div>
            {/* 原型：输入框内不再有分隔线，文本区与操作行同处一个圆角容器。 */}
            <div className="flex items-center justify-between px-4 pb-3 pt-1">
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="*/*"
                  multiple
                  onChange={(event) => {
                    if (event.target.files) {
                      void appendFiles(event.target.files)
                      event.target.value = ""
                    }
                  }}
                  className="hidden"
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  multiple
                  onChange={(event) => {
                    if (event.target.files) {
                      void appendFiles(event.target.files)
                      event.target.value = ""
                    }
                  }}
                  className="hidden"
                  // biome-ignore lint/suspicious/noExplicitAny: webkitdirectory is a non-standard HTML attribute
                  {...({ webkitdirectory: "" } as any)}
                />
                <PopoverPrimitive.Root
                  open={actionMenuOpen}
                  onOpenChange={(open) => {
                    setActionMenuOpen(open)
                    if (open) setConnectMenuOpen(false)
                  }}
                >
                  <PopoverPrimitive.Trigger asChild>
                    <button
                      type="button"
                      aria-label="添加内容"
                      title="添加内容"
                      className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]"
                    >
                      <Plus size={14} />
                    </button>
                  </PopoverPrimitive.Trigger>
                  <PopoverPrimitive.Portal>
                  <PopoverPrimitive.Content
                    side="top"
                    align="start"
                    sideOffset={8}
                    className="z-30 w-[min(380px,calc(100vw-2rem))] origin-(--radix-popover-content-transform-origin) overflow-visible rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 text-[11px] text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)] outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95">
                    <button
                      type="button"
                      onClick={() => {
                        setActionMenuOpen(false)
                        fileInputRef.current?.click()
                      }}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                    >
                      <Paperclip size={14} />
                      上传文件
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActionMenuOpen(false)
                        folderInputRef.current?.click()
                      }}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                    >
                      <FolderUp size={14} />
                      上传文件夹
                    </button>
                    {onCommand && canCreateBoardTask && !lite ? (
                      <button
                        type="button"
                        onClick={() => {
                          setActionMenuOpen(false)
                          void onCommand("create_board_task")
                        }}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                      >
                        <ListPlus size={14} />
                        创建后台任务
                      </button>
                    ) : null}
                    {onDoubleEscape ? (
                      <button
                        type="button"
                        onClick={() => {
                          setActionMenuOpen(false)
                          onDoubleEscape(
                            editorRef.current?.view.dom.getBoundingClientRect() ?? null,
                          )
                        }}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                      >
                        <RotateCcw size={14} />
                        回到之前的某一步
                      </button>
                    ) : null}
                    {onCommand && !lite ? (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setActionMenuOpen(false)
                            void onCommand("compact")
                          }}
                          disabled={isBusy}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {isCompacting ? (
                            <Loader2 size={14} className="animate-spin" />
                          ) : (
                            <Scissors size={14} />
                          )}
                          整理对话
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActionMenuOpen(false)
                            void onCommand("download_session")
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                        >
                          <Download size={14} />
                          导出会话
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActionMenuOpen(false)
                            void onCommand("replay_session")
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                        >
                          <Play size={14} />
                          回放这个对话
                        </button>
                        {canShareSession ? (
                          <button
                            type="button"
                            onClick={() => {
                              setActionMenuOpen(false)
                              void onCommand("share_session")
                            }}
                            className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                          >
                            <Share2 size={14} />
                            分享会话
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => {
                            setActionMenuOpen(false)
                            void onCommand("extract_skill")
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                        >
                          <FlaskConical size={14} />
                          提取技能
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setActionMenuOpen(false)
                            void onCommand("generate_app")
                          }}
                          className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                        >
                          <Rocket size={14} />
                          生成应用
                        </button>
                      </>
                    ) : null}
                    {onToggleMode && !lite ? (
                      <PlanningToggle
                        enabled={isPlanning}
                        onChange={() => {
                          setActionMenuOpen(false)
                          onToggleMode()
                        }}
                        disabled={isBusy}
                      />
                    ) : null}
                    {!lite && thinkingAvailable && reasoningLevels.length > 0 ? (
                      <ReasoningModeSelect
                        level={selectedReasoningLevel}
                        levels={reasoningLevels}
                        disabled={isBusy}
                        onChange={setReasoningLevelPreference}
                      />
                    ) : null}
                    {!lite ? (
                      <div className="flex items-center gap-2 px-3 py-2">
                        {/* shrink-0：ModelSelector 较宽时 flex 会把图标压成小点。 */}
                        <Sparkles size={14} className="shrink-0" aria-hidden="true" />
                        <span className="shrink-0">模型</span>
                        <ModelSelector
                          value={selectedModel}
                          onValueChange={(model) => {
                            const selection = { sessionId: activeSessionId, model }
                            if (activeSessionId) {
                              setModelDraft(activeSessionId, model)
                            } else {
                              newSessionModelSelectionRef.current = selection
                              setNewSessionModelSelection(selection)
                            }
                            setPreferredModel(model)
                          }}
                          compact
                          placement="top"
                        />
                      </div>
                    ) : null}
                    {!lite && activeSessionId && actionMenuOpen ? (
                      <div className="border-t border-[hsl(var(--border))] px-3 py-2.5">
                        <SkillStatusBarComponent
                          sessionId={activeSessionId}
                          onResync={onResyncSkills}
                          isResyncing={isResyncingSkills}
                          vertical
                          className={skillStatusBarClassName}
                          innerClassName={skillStatusBarInnerClassName}
                        />
                        {composerHint ? (
                          <div className="mt-2 border-t border-[hsl(var(--border))] pt-2 text-[hsl(var(--muted-foreground))]">
                            {composerHint}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </PopoverPrimitive.Content>
                  </PopoverPrimitive.Portal>
                </PopoverPrimitive.Root>
                <ConnectButton
                  sessionId={activeSessionId}
                  open={connectMenuOpen}
                  onOpenChange={(open) => {
                    setConnectMenuOpen(open)
                    if (open) {
                      setActionMenuOpen(false)
                    }
                  }}
                />
                {!lite && activeSessionId ? (
                  <BackgroundTasksPill sessionId={activeSessionId} />
                ) : null}
              </div>
              <div className="flex items-center gap-1.5">
                {slotBeforeSend}
                {/* 没在流式/整理/录音时，输入框空着就是麦克风、有内容就是发送——
                    跟麦克风合并成一个槽位，不常驻两个按钮并排。 */}
                {!isStreaming && !isCompacting && (isRecording || !hasComposerContent) ? (
                  <button
                    type="button"
                    onClick={asrEnabled ? voice.toggle : handleMicDisabledClick}
                    aria-label={
                      !asrEnabled ? "语音输入未开启" : isRecording ? "停止语音输入" : "开始语音输入"
                    }
                    title={
                      !asrEnabled ? "语音输入未开启" : isRecording ? "停止语音输入" : "语音输入"
                    }
                    className={`flex items-center justify-center rounded-full transition-[width,height,background-color,color,box-shadow] duration-300 disabled:opacity-40 ${
                      !asrEnabled
                        ? "h-10 w-10 bg-[hsl(213_94%_60%/0.08)] text-[hsl(var(--muted-foreground))]/50 hover:bg-[hsl(213_94%_60%/0.14)] hover:text-[hsl(var(--muted-foreground))]"
                        : isRecording
                          ? "h-10 w-10 bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
                          : "h-10 w-10 bg-[hsl(213_94%_60%/0.10)] text-[hsl(213_94%_45%)] hover:bg-[hsl(213_94%_60%/0.18)]"
                    }`}
                  >
                    {!asrEnabled ? (
                      <MicOff size={20} />
                    ) : isRecording ? (
                      <VoiceWaveform level={voiceLevel} size={20} />
                    ) : (
                      <Mic size={20} />
                    )}
                  </button>
                ) : null}
                {isStreaming ? (
                  <>
                    {canQueueWhileStreaming ? (
                      <button
                        type="button"
                        onClick={handleSubmit}
                        disabled={isSendDisabled || isRecording}
                        aria-label="加入排队"
                        title="加入排队"
                        className="flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(213_94%_55%)] text-white disabled:opacity-25"
                      >
                        {isSubmitting ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
                      </button>
                    ) : null}
                  <button
                    type="button"
                    onClick={() => void onStop()}
                    disabled={isStopping}
                    aria-label={isStopping ? "正在停止" : "停止生成"}
                    title={isStopping ? "正在停止" : "停止生成"}
                    className="flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(var(--destructive))] text-[hsl(var(--destructive-foreground))] transition-opacity hover:opacity-80 disabled:cursor-wait disabled:opacity-70"
                  >
                    {isStopping ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <Square size={16} />
                    )}
                  </button>
                  </>
                ) : isCompacting ? (
                  <button
                    type="button"
                    disabled
                    aria-label="正在整理对话"
                    title="正在整理对话"
                    className="flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] opacity-50"
                  >
                    <Loader2 size={16} className="animate-spin" />
                  </button>
                ) : !isRecording && hasComposerContent ? (
                  <button
                    type="button"
                    onClick={handleSubmit}
                    disabled={isSendDisabled}
                    aria-label="发送消息"
                    title={
                      isModelLoading
                        ? "正在加载模型配置"
                        : !hasAvailableModel
                          ? modelAvailabilityMessage
                          : "发送消息"
                    }
                    className="flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(213_94%_55%)] text-white transition-colors duration-[120ms] ease-out hover:bg-[hsl(213_94%_48%)] disabled:opacity-25"
                  >
                    {isSubmitting ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
                  </button>
                ) : null}
              </div>
            </div>
            </div>
          </div>
        </div>
      </div>
      <FileSizeLimitDialog
        open={oversizedFiles.length > 0}
        onOpenChange={(open) => {
          if (!open) {
            setOversizedFiles([])
          }
        }}
        files={oversizedFiles}
        limitBytes={ATTACHMENT_SIZE_LIMIT_BYTES}
      />
    </>
  )
}
