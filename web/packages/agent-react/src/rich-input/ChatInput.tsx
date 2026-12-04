import { BladeApiError } from "@blade-hq/agent-client"
import { ComposerControls, ComposerControlMenu, hasCustomComposerPlacement, isComposerControlShown, type ComposerPlacement } from "./ComposerControls"
import { isQueueShortcut, queueShortcutLabel } from "../lib/message-shortcuts"
import { PluginMention, isPluginSuggestionItem } from "./extensions/plugin-mention"
import { getPluginSuggestionItems, pluginRefsForSend } from "./lib/plugin-suggestions"
import { collectMessageMentions } from "./lib/composer-content"
import { TopicAssetMention, isTopicAssetSuggestionItem } from "./extensions/topic-asset-mention"
import { getTopicAssetSuggestionItems } from "./lib/topic-asset-suggestions"
import { useDismissSkillSuggestionsOnModeChange } from "./use-dismiss-skill-suggestions-on-mode-change"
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
  ArrowUp,
  ChevronDown,
  File,
  FileCode2,
  FileText,
  Film,
  FolderUp,
  Import,
  ListPlus,
  Loader2,
  Mic,
  Music,
  Paperclip,
  Play,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Square,
  X,
} from "lucide-react"
import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { createRoot } from "react-dom/client"
import type { BladeClient } from "@blade-hq/agent-client/internal"
import { useBladeClient } from "../context"
import { useEffectEvent } from "../lib/use-effect-event"
import type { ChatSendOptions, ComposerProps, } from "../chat/customization"
import {
  type ChatEnvironment,
  notifyChat,
  useChatEnvironment,
  useChatRenderMode,
  useChatSessionDetail,
} from "../chat/runtime/environment"
import { composerChannels, useComposerChannels } from "../chat/runtime/composer-channels"
import { useCurrentChatSessionId, useSessionHandle, useSessionState } from "../chat/runtime/session-source"
import { skillDisplayName } from "../chat/lib/skill-name"
import { useTiptapVoiceInput } from "./voice/use-tiptap-voice-input"
import type { VoiceInputError } from "./voice/voice-input-support"
import { VoiceWaveform } from "./voice/VoiceWaveform"
import {
  useComposerConnection,
  useRichInputServices,
  useSessionDataInvalidation,
} from "./services"
import { gateSendWhileModelLoading } from "./model/resolve-model"
import { useComposerModel } from "./model/use-composer-model"
import { ModelSelector } from "./ModelSelector"
import { SkillStatusBar } from "./SkillStatusBar"
import { BackgroundTasksPill } from "./BackgroundTasksPill"
import { ConnectButton } from "./ConnectButton"
import { InputActionSubmenu } from "./InputActionSubmenu"
import { getSlashSuggestions } from "./lib/skill-suggestions"
import { useVoiceInput } from "./voice/use-voice-input"
import {
  buildEditorDocument,
  buildPluginSelectionDocument,
  retainTopicAssetMentions,
  collectTopicAssetMentions,
  serializeEditorContent,
} from "./lib/composer-content"
import { useReferenceCandidates } from "./use-reference-candidates"
import { useInputHistory } from "./use-input-history"
import {
  ATTACHMENT_SIZE_LIMIT_BYTES,
  splitFilesBySize,
  type OversizedFileInfo,
} from "./lib/attachment-upload"
import {
  buildMessageContent,
  type MessageContent,
  type MessageContentPart,
} from "@blade-hq/agent-client/internal"
import { uploadedPathsById } from "./lib/upload-results"
import { estimateTokenCount } from "./lib/token-estimate"
import { isImageFile } from "./lib/image-input-availability"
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
import { FileSizeLimitDialog } from "./FileSizeLimitDialog"
import {
  FileMention,
  fileMentionSuggestionKey,
} from "./extensions/file-mention"
import {
  SkillMention,
  type SkillSuggestionItem,
  skillMentionSuggestionKey,
} from "./extensions/skill-mention"
import { ReasoningModeSelect } from "./ReasoningModeSelect"
import { PlanningToggle } from "./PlanningToggle"
import {
  isImeCompositionKey,
  shouldHandleHistoryKey,
  shouldSubmitChatInput,
} from "./input-keyboard"
import { ComposerAttachmentViewport } from "./ComposerAttachmentViewport"

const RECENT_SESSION_LIMIT = 50

const DOUBLE_ESCAPE_MS = 450

export type { ChatSendOptions }

export interface EnsureSessionResult {
  sessionId: string
  pendingFilesHandled?: boolean
}

export interface ChatInputProps extends ComposerProps {
  controlPlacement?: ComposerPlacement
  /**
   * Creates (or returns) a session to upload pending attachments into when
   * the composer has files but no active session yet. The returned id is
   * used for the upload, and is also passed back to `onSend` so the send
   * path reaches exactly the session the files landed in — independent of
   * whatever the current chat session is at that moment.
   */
  ensureSession?: (
    draftText: string,
    options?: Pick<ChatSendOptions, "model" | "thinkingOverride" | "reasoningLevel">,
  ) => Promise<string | EnsureSessionResult>
  /** Optional slot rendered directly above the textarea (below any file-pill bar). */
  slotAboveTextarea?: ReactNode
  /** Optional business context rendered immediately before the send button. */
  slotBeforeSend?: ReactNode
  /**
   * Optional external draft channel. When provided, the composer initializes
   * from `value` on mount and mirrors every internal `setInput` call into
   * `setValue` (a persistence side-channel, the editor stays the source of truth).
   */
  externalDraft?: {
    value: string
    setValue: (v: string) => void
  }
  /** Optional external attachments channel. Same mirror semantics as externalDraft. */
  externalAttachments?: {
    value: FileComposerAttachment[]
    setValue: (a: FileComposerAttachment[]) => void
  }
  /** 首屏打字机效果：占位符挂载后逐字打出一遍，只在真正的"首页入口"用。 */
  typewriterPlaceholder?: boolean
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
) {
  if (!editor) {
    return
  }

  if (!text) {
    editor.commands.clearContent()
    editor.commands.focus("end")
    return
  }

  editor.commands.setContent(buildEditorDocument(text))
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
  client: BladeClient,
  attachment: FileComposerAttachment,
  sessionId: string | null,
  localImageUrls: Record<string, string>,
): string | undefined {
  if (attachment.status === "uploaded" && sessionId && attachment.uploadedPath) {
    return client.buildAuthedUrl(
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
  const client = useBladeClient()
  const [label, setLabel] = useState("")
  const [content, setContent] = useState("")
  const [showSessionPicker, setShowSessionPicker] = useState(false)
  const [sessions, setSessions] = useState<{ id: string; intent: string }[]>([])
  const [loadingSessions, setLoadingSessions] = useState(false)
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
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
    await client.sessions.writeFile(sessionId, filePath, fileContent)
    return filePath
  }

  const handleLoadSessions = async () => {
    if (showSessionPicker) {
      setShowSessionPicker(false)
      return
    }
    setShowSessionPicker(true)
    if (sessionsLoaded) return
    setLoadingSessions(true)
    try {
      const { items: list } = await client.sessions.listSessionsPaginated({ limit: RECENT_SESSION_LIMIT, offset: 0 })
      setSessions(
        list
          .filter((s) => s.id !== sessionId)
          .map((s) => ({ id: s.id, intent: s.intent || s.id })),
      )
      setSessionsLoaded(true)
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
      const pages = []
      let before: string | undefined
      do {
        const page = await client.sessions.getSessionTurnsPage(sid, { before })
        pages.push(page.turns)
        before = page.nextBefore ?? undefined
      } while (before !== undefined)
      const turns = pages.reverse().flat()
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

function showVoiceInputErrorToast(environment: ChatEnvironment, error: VoiceInputError) {
  notifyChat(environment, "error", error.title, {
    description: error.description,
    duration: error.description ? 15000 : undefined,
  })
}

export function ChatInput({
  controlPlacement,
  sessionId: sessionIdProp,
  onSend,
  onStop,
  isStreaming,
  queueWhileRunning = false,
  isCompacting = false,
  isStopping = false,
  mode = "executing",
  onToggleMode,
  renderAttachments,
  onBeforeSend,
  ensureSession,
  onCommand,
  canShareSession: _canShareSession = false,
  slotAboveTextarea,
  slotBeforeSend,
  planPanel,
  externalDraft,
  externalAttachments,
  maxWidthClassName = "max-w-[var(--blade-chat-width,780px)]",
  mergesWithPanelAbove = false,
  className,
  innerClassName,
  SkillStatusBarComponent: SkillStatusBarOverride,
  skillStatusBarClassName,
  skillStatusBarInnerClassName,
  onOpenSkills,
  inputLabel = "输入消息",
  placeholderText,
  planningPlaceholderText,
  typewriterPlaceholder = false,
  onDoubleEscape,
  composerHint,
  statusBarAddon,
  slotBelowActions,
  initialDraft,
  initialDraftKey,
  canCreateBoardTask = false,
}: ChatInputProps) {
  const developer = useChatRenderMode() === "developer"
  const isBusy = isStreaming || isCompacting
  const resolvedInputLabel = inputLabel?.trim() || "输入消息"
  const initialInput = externalDraft?.value ?? initialDraft ?? ""
  const [input, setInputInternal] = useState(initialInput)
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
  // an external draft store briefly observed `drafts[newId] === undefined`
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
  const appliedInitialDraftRef = useRef<string | null>(null)
  useEffect(() => {
    if (externalDraftValue == null) return
    if (inputRef.current === externalDraftValue) return
    if (editorRef.current) {
      replaceEditorText(editorRef.current, externalDraftValue)
    }
    setInputInternal(externalDraftValue)
  }, [externalDraftValue])
  useEffect(() => {
    const key = initialDraftKey ?? initialDraft ?? ""
    if (!initialDraft || !key || appliedInitialDraftKeyRef.current === key) return
    if (inputRef.current === initialDraft) appliedInitialDraftRef.current = initialDraft
    if (inputRef.current.trim() && inputRef.current !== appliedInitialDraftRef.current) {
      appliedInitialDraftKeyRef.current = key
      return
    }
    replaceEditorText(editorRef.current, initialDraft)
    setInput(initialDraft)
    appliedInitialDraftKeyRef.current = key
    appliedInitialDraftRef.current = initialDraft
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
  const client = useBladeClient()
  const environment = useChatEnvironment()
  const services = useRichInputServices()
  const invalidation = useSessionDataInvalidation()
  const SkillStatusBarComponent = SkillStatusBarOverride ?? SkillStatusBar
  const [actionMenuOpen, setActionMenuOpen] = useState(false)
  const [bannerModelPickerOpen, setBannerModelPickerOpen] = useState(false)
  // TipTap 的 keydown 处理器挂在 editorProps 里，编辑器实例只创建一次，闭包不会
  // 随每次渲染刷新——用这个 ref 而不是直接读 actionMenuOpen state，确保那里读到
  // 的永远是最新值，不是创建编辑器那一刻的旧值。
  const actionMenuOpenRef = useRef(false)
  useEffect(() => {
    actionMenuOpenRef.current = actionMenuOpen
  }, [actionMenuOpen])
  const [connectMenuOpen, setConnectMenuOpen] = useState(false)
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<TiptapEditor | null>(null)
  const lastEscapeAtRef = useRef(0)
  const localImageUrlsRef = useRef(new Map<string, string>())
  const currentChatSessionId = useCurrentChatSessionId()
  const activeSessionId = sessionIdProp ?? currentChatSessionId
  const currentSession = useChatSessionDetail(activeSessionId)
  const model = useComposerModel(activeSessionId)
  const {
    selectedModel,
    hasAvailableModel,
    thinkingAvailable,
    reasoningLevels,
    selectedReasoningLevel,
    availabilityMessage: modelAvailabilityMessage,
    isLoading: isModelLoading,
  } = model
  const rewindDraft = useComposerChannels((state) =>
    activeSessionId ? state.rewindDrafts[activeSessionId] : undefined,
  )
  const pendingContexts = useComposerChannels((state) =>
    activeSessionId ? state.pendingContexts[activeSessionId] : undefined,
  )
  const draftAppends = useComposerChannels((state) =>
    activeSessionId ? state.draftAppends[activeSessionId] : undefined,
  )
  const sendRequests = useComposerChannels((state) =>
    activeSessionId ? state.sendRequests[activeSessionId] : undefined,
  )
  const connectionStatus = useComposerConnection(activeSessionId)
  const inputHistory = useInputHistory(activeSessionId, client)
  const queuedTopicRefs = useComposerChannels((state) => activeSessionId ? state.topicAssetReferences[activeSessionId] : undefined)
  const getTopicSuggestions = useEffectEvent(async (query: string) => {
    if (!activeSessionId) return []
    try {
      const detail = await client.sessions.getSession(activeSessionId)
      return getTopicAssetSuggestionItems(client, detail.chat_group_id, query)
    } catch {
      return [{ kind: "topicAssetError" as const, message: "工作空间资产暂时无法加载，请重新输入 @ 重试" }]
    }
  })
  const getSessionId = useEffectEvent(() => activeSessionId)
  const handleSlashCommand = useEffectEvent((commandId: string) => onCommand?.(commandId))
  const referenceCandidates = useReferenceCandidates(
    () => [client, client.token, activeSessionId, currentSession?.chat_group_id],
    {
      plugins: (query) => getPluginSuggestionItems(client, getSessionId(), query),
      topics: getTopicSuggestions,
      files: (query) => getFileSuggestionItems(client, getSessionId(), query),
    },
  )

  const [localImageUrls, setLocalImageUrls] = useState<Record<string, string>>({})

  const getMentionSuggestionItems = useEffectEvent(
    async (query: string): Promise<SkillSuggestionItem[]> => {
      const skillItems = await getSlashSuggestions(query, {
        client,
        sessionId: getSessionId(),
        renderMode: environment.includeBuiltinSkills ? "developer" : (environment.renderMode ?? "normal"),
      }).catch(() => [])
      return skillItems
    },
  )

  const appendFiles = async (files: FileList | File[]) => {
    const fileArray = Array.from(files)
    const { accepted, rejected } = splitFilesBySize(fileArray, ATTACHMENT_SIZE_LIMIT_BYTES)

    if (rejected.length > 0) {
      setOversizedFiles(rejected)
    }

    if (accepted.length === 0) {
      return
    }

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

  const stableHandleSubmit = useEffectEvent((queueWhenRunning = false) => handleSubmit(queueWhenRunning))

  const getEditorState = useEffectEvent(() => ({
    input,
    connectionStatus,
    topicId: currentSession?.chat_group_id ?? null,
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
        link: false,
        orderedList: false,
      }),
      FileMention.configure({
        suggestion: {
          char: "@",
          pluginKey: fileMentionSuggestionKey,
          items: ({ query }) => referenceCandidates.query(query),
          command: ({ editor: suggestionEditor, props, range }) => {
            const item = props as unknown as MentionSuggestionItem
            suggestionEditor
              .chain()
              .focus()
              .insertContentAt(range, [
                isPluginSuggestionItem(item)
                  ? { type: "pluginMention", attrs: { provider: item.provider, plugin: item.plugin, server: item.server, id: item.id, label: item.label } }
                : isTopicAssetSuggestionItem(item)
                  ? { type: "topicAssetMention", attrs: { topic_id: item.topic_id, path: item.path } }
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

            const paintMenu = (props: FileCompletionMenuProps) => {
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
            }
            const renderMenu = (props: FileCompletionMenuProps) => {
              referenceCandidates.observe(props.items, (snapshot) => {
                paintMenu({ ...props, items: snapshot.items })
              })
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
                referenceCandidates.cancel()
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
      PluginMention,
      TopicAssetMention,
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
    content: buildEditorDocument(initialInput),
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
          "min-h-[36px] max-h-[220px] overflow-y-auto px-2 py-1.5 text-[15px] leading-6 text-[hsl(var(--foreground))] focus:outline-none [&_.file-mention-pill]:inline-flex [&_.file-mention-pill]:items-center [&_.file-mention-pill]:rounded-full [&_.file-mention-pill]:bg-[hsl(var(--accent))] [&_.file-mention-pill]:px-2 [&_.file-mention-pill]:py-0.5 [&_.file-mention-pill]:font-medium [&_.file-mention-pill]:text-[hsl(var(--primary))] [&_.file-mention-pill]:select-none [&_.file-mention-pill]:whitespace-nowrap [&_.skill-mention-pill]:inline-flex [&_.skill-mention-pill]:items-center [&_.skill-mention-pill]:rounded-full [&_.skill-mention-pill]:bg-[hsl(var(--primary)/0.15)] [&_.skill-mention-pill]:px-2 [&_.skill-mention-pill]:py-0.5 [&_.skill-mention-pill]:font-medium [&_.skill-mention-pill]:text-[hsl(var(--primary))] [&_.skill-mention-pill]:select-none [&_.skill-mention-pill]:whitespace-nowrap [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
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
            const previousEntry = state.navigateUp(editorRef.current?.getJSON())
            if (!previousEntry) {
              return false
            }

            event.preventDefault()
            editorRef.current?.commands.setContent(retainTopicAssetMentions(previousEntry.document, state.topicId))
            editorRef.current?.commands.focus("end")
            return true
          }

          if (shouldHandleHistoryKey(event, actionMenuOpen) && event.key === "ArrowDown") {
            const nextEntry = state.navigateDown()
            if (nextEntry == null) {
              return false
            }

            event.preventDefault()
            editorRef.current?.commands.setContent(retainTopicAssetMentions(nextEntry.document, state.topicId))
            editorRef.current?.commands.focus("end")
            return true
          }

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
            void state.handleSubmit(isQueueShortcut(event))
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

  useDismissSkillSuggestionsOnModeChange(editor)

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
    composerChannels.setRewindDraft(activeSessionId, null)
  }, [activeSessionId, editor, rewindDraft])

  const submittingRef = useRef(false)
  const [isSubmitting, setIsSubmitting] = useState(false)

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

  const sessionHandle = useSessionHandle(activeSessionId)
  const restoredPluginSelection = useRef<string | null>(null)
  useEffect(() => {
    if (!sessionHandle || !activeSessionId || !editor) return
    const restore = () => {
      if (restoredPluginSelection.current === activeSessionId) return
      const turns = sessionHandle.getState().turns
      const latest = [...turns].reverse().find((turn) => turn.role === "user")
      if (!latest || latest.turn_id.startsWith("local-user-")) return
      restoredPluginSelection.current = activeSessionId
      if (!getEditorText(editor).trim() && latest.refs?.length) {
        editor.commands.setContent(buildPluginSelectionDocument(latest.refs))
      }
    }
    restore()
    return sessionHandle.subscribe(restore)
  }, [sessionHandle, activeSessionId, editor])
  useEffect(() => {
    if (!sessionHandle || !activeSessionId) return
    const offInsert = sessionHandle.on("insertTextRequested", ({ text }) => {
      const separate = /^\n/.test(text)
      composerChannels.addDraftAppend(activeSessionId, separate ? text.replace(/^\n+/, "") : text, separate)
    })
    const offAttach = sessionHandle.on("attachRequested", ({ label, content }) => {
      composerChannels.addPendingContext(activeSessionId, { label, content })
    })
    return () => {
      offInsert()
      offAttach()
    }
  }, [activeSessionId, sessionHandle])

  const applyDraftAppends = useEffectEvent(() => {
    if (!activeSessionId || !editor) {
      return
    }

    const appends = composerChannels.consumeDraftAppends(activeSessionId)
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

    const requests = composerChannels.consumeSendRequests(activeSessionId)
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

  const asrEnabled = services.voiceEnabled === true
  const voice = useTiptapVoiceInput({
    editorRef,
    workletUrl: services.voiceWorkletUrl ?? "/asr/pcm-worklet.js",
    onError: (error) => showVoiceInputErrorToast(environment, error),
    useVoiceInput,
  })
  const { isRecording, level: voiceLevel } = voice
  const isVoiceStarting = voice.status === "starting"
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

  const hasRunningSendBlockers = () => {
    const json = editor?.getJSON()
    return composerAttachments.length > 0 || collectMessageMentions(json).length > 0 || collectTopicAssetMentions(json).length > 0
  }

  const handleSubmit = async (queueWhenRunning = false, overrideText?: string) => {
    if (connectionStatus !== "connected") {
      return
    }
    if (isCompacting) {
      notifyChat(environment, "info", developer ? "对话正在整理中，请稍后再发送" : "正在处理，请稍后再发送")
      return
    }
    if (isStopping) {
      return
    }
    if (isStreaming && !queueWhileRunning) {
      notifyChat(environment, "info", "当前回复尚未结束，请等待本轮结束后再发送")
      return
    }
    if (isStreaming && hasRunningSendBlockers()) {
      notifyChat(environment, "info", "当前回复尚未结束，带附件或引用的消息请等待本轮结束后再发送")
      return
    }
    if (!isStreaming) {
      const hasEffectiveContent = hasComposerContent || Boolean(overrideText?.trim())
      const modelGate = gateSendWhileModelLoading(isModelLoading, hasEffectiveContent)
      if (modelGate.blocked) {
        if (modelGate.hint) notifyChat(environment, "info", modelGate.hint)
        return
      }
      if (!hasAvailableModel) {
        notifyChat(environment, "error", modelAvailabilityMessage)
        return
      }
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
    const submitModels = model.freezeForSubmit()
    try {
      const json = editor?.getJSON()
      const rawText = serializeEditorContent(json)
      let submittedSessionId = activeSessionId
      const submittedAttachmentIds = composerAttachments.map((attachment) => attachment.id)
      const refs = collectMessageMentions(json)
      if (refs.length > 20) { notifyChat(environment, "error", "每条消息最多选择 20 个引用"); return }
      const topicAssetRefs = collectTopicAssetMentions(json)
      if (topicAssetRefs.length > 20) {
        notifyChat(environment, "error", "每条消息最多引用 20 个工作空间资产")
        return
      }
      const text = overrideText ?? rawText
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
              model: submitModels.newSessionModel,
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
              const result = await client.sessions.uploadFiles(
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
              const uploadResultById = uploadedPathsById(pendingFiles, result.results)
              updatedAttachments = composerAttachments.map((a) => {
                if (!pendingFiles.some((pending) => pending.id === a.id)) return a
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
                invalidation.filesUploaded(uploadSessionId)
              }
            } catch (error) {
              notifyChat(environment, "error", error instanceof BladeApiError ? error.message : "附件上传失败")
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

      const activePendingContexts = pendingContexts ?? []
      let nextPayload: MessageContent
      try {
        nextPayload = await buildSubmitPayload(
          text,
          updatedAttachments,
          activePendingContexts,
          onBeforeSend,
        )
      } catch (error) {
        notifyChat(environment, "error", error instanceof Error ? error.message : "发送失败，请重试")
        return
      }
      if (isMessageContentEmpty(nextPayload)) {
        return
      }
      const resetSubmittedComposer = () => {
        const currentSessionId = getSessionId()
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
      const composerWasReset = overrideText ? false : resetSubmittedComposer()
      let accepted: boolean
      try {
        accepted = await onSend(nextPayload, {
          targetSessionId: uploadTargetSessionId,
          queueWhenRunning,
          model: submitModels.sendModel,
          thinkingOverride:
            thinkingAvailable && selectedReasoningLevel ? true : undefined,
          reasoningLevel:
            thinkingAvailable ? selectedReasoningLevel || undefined : undefined,
          refs: pluginRefsForSend(refs, sessionHandle?.getState().turns), topicAssetRefs: topicAssetRefs.length > 0 ? topicAssetRefs : undefined,
        })
      } catch (error) {
        notifyChat(environment, "error", error instanceof Error ? error.message : "发送失败，请重试")
        accepted = false
      }
      if (!accepted) {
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
      if (refs.length && editor && !getEditorText(editor).trim()) {
        editor.commands.setContent(buildPluginSelectionDocument(refs))
      }
      if (activeSessionId && activePendingContexts.length > 0) {
        composerChannels.consumePendingContexts(activeSessionId)
      }
      if (!overrideText && text.trim()) {
        inputHistory.addEntry(json)
      }
    } finally {
      submittingRef.current = false
      setIsSubmitting(false)
    }
  }

  useEffect(() => {
    if (!editor || !activeSessionId || !queuedTopicRefs?.length) return
    const existing = collectTopicAssetMentions(editor.getJSON())
    const refs = composerChannels.consumeTopicAssetReferences(activeSessionId)
      .filter((ref) => !existing.some((item) => item.topic_id === ref.topic_id && item.path === ref.path))
    if (refs.length) editor.chain().focus("end").insertContent(refs.flatMap((ref) => [
      { type: "topicAssetMention", attrs: ref }, { type: "text", text: " " },
    ])).run()
  }, [editor, activeSessionId, queuedTopicRefs])

  const removeAttachment = (id: string) => {
    setComposerAttachments((prev) => prev.filter((attachment) => attachment.id !== id))
  }

  const [showAddContext, setShowAddContext] = useState(false)
  const isPlanning = mode === "planning"
  const fullPlaceholder = isPlanning
    ? (planningPlaceholderText ?? "规划进行中… 可输入补充需求或等待完成")
    : (placeholderText ?? "消息")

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

  useEffect(() => {
    if (isTypingRef.current) return
    setTypedPlaceholder(fullPlaceholder)
  }, [fullPlaceholder])

  const placeholder = typewriterPlaceholder ? typedPlaceholder : fullPlaceholder
  const attachments = renderAttachments?.() ?? null
  const hasRenderedAttachments = attachments !== null
  const hasPendingContexts = (pendingContexts?.length ?? 0) > 0
  const isSkillEditor = currentSession?.solution_id === "skill_editor"
  const imageAttachments = composerAttachments.filter(isImageAttachment)
  const fileAttachments = composerAttachments.filter(
    (attachment): attachment is FileComposerAttachment => !isImageAttachment(attachment),
  )
  const hasUploadingFiles = composerAttachments.some(
    (attachment) => attachment.status === "uploading",
  )
  const hasValidAttachments = composerAttachments.some((attachment) => attachment.status !== "failed")
  const submitWhileRunning = isStreaming && !isStopping && queueWhileRunning
  const hasComposerContent = Boolean(input.trim()) || hasValidAttachments || hasRenderedAttachments || hasPendingContexts
  const isSendDisabled =
    connectionStatus !== "connected" ||
    isCompacting ||
    (!submitWhileRunning && isModelLoading) ||
    (!submitWhileRunning && !hasAvailableModel) ||
    isSubmitting ||
    hasUploadingFiles ||
    (!input.trim() && !hasValidAttachments && !hasRenderedAttachments && !hasPendingContexts)

  const hasRecoverableLastTurn = useSessionState(activeSessionId ?? "", (state) => {
    const last = state.messages.at(-1)
    return Boolean(
      last &&
        last.role === "assistant" &&
        (last.status === "interrupted" || last.status === "failed"),
    )
  })
  const canContinueGeneration =
    Boolean(activeSessionId) &&
    hasRecoverableLastTurn &&
    !isStreaming &&
    !isCompacting &&
    !hasComposerContent &&
    !isRecording &&
    !isSubmitting &&
    connectionStatus === "connected" &&
    !isModelLoading &&
    hasAvailableModel
  const uploadControls = (<><button
                      type="button"
                      onClick={() => {
                        setActionMenuOpen(false)
                        fileInputRef.current?.click()
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm transition-colors hover:bg-[hsl(var(--accent))]"
                    >
                      <Paperclip size={16} />
                      上传文件
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActionMenuOpen(false)
                        folderInputRef.current?.click()
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm transition-colors hover:bg-[hsl(var(--accent))]"
                    >
                      <FolderUp size={16} />
                      上传文件夹
                    </button></>)
  const modeControls = (<>{onToggleMode ? (
                              <PlanningToggle
                                enabled={isPlanning}
                                onChange={() => {
                                  setMoreOptionsOpen(false)
                                  setActionMenuOpen(false)
                                  onToggleMode()
                                }}
                                disabled={isBusy}
                              />
                            ) : null}
                            {thinkingAvailable && reasoningLevels.length > 0 ? (
                              <ReasoningModeSelect
                                level={selectedReasoningLevel}
                                levels={reasoningLevels}
                                disabled={isCompacting}
                                disabledReason={developer ? "对话整理完成后可调整" : "处理完成后可调整"}
                                onChange={model.setReasoningLevel}
                              />
                            ) : null}</>)
  const presentation = controlPlacement?.presentation
  const modelControl = (<><div className="flex items-center gap-2 rounded-lg px-3 py-2">
                              {presentation?.model?.icon ?? <Sparkles size={14} className="shrink-0" aria-hidden="true" />}
                              <span className="shrink-0">{presentation?.model?.label ?? "模型"}</span>
                              <ModelSelector
                                disabled={isModelLoading}
                                value={selectedModel}
                                onValueChange={model.selectModel}
                                compact
                                placement="top"
                              />
                            </div></>)
  const voiceControl = (!isStreaming && !isCompacting && asrEnabled && (isRecording || isVoiceStarting || !hasComposerContent) ? (
                  <button
                    type="button"
                    onClick={voice.toggle}
                    aria-label={isRecording || isVoiceStarting ? "停止语音输入" : presentation?.voice?.label ?? "开始语音输入"}
                    title={isVoiceStarting ? "正在连接语音输入，点击取消" : isRecording ? "停止语音输入" : presentation?.voice?.label ?? "语音输入"}
                    className={`flex h-9 ${presentation?.voice?.label ? "gap-1 px-2 text-xs" : "w-9"} shrink-0 items-center justify-center rounded-full transition-colors duration-150 disabled:opacity-40 ${
                      isRecording
                        ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
                        : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                    }`}
                  >
                    {isVoiceStarting ? (
                      <Loader2 size={18} className="animate-spin" />
                    ) : isRecording ? (
                      <VoiceWaveform level={voiceLevel} size={18} />
                    ) : (
                      presentation?.voice?.icon ?? <Mic size={19} strokeWidth={1.85} />
                    )}
                    {presentation?.voice?.label}
                  </button>
                ) : null)
  const customPlacement = hasCustomComposerPlacement(controlPlacement)
  const shown = (control: Parameters<typeof isComposerControlShown>[1]) => isComposerControlShown(controlPlacement, control)
  const boardTaskAvailable = Boolean(onCommand && canCreateBoardTask)
  const moreOptionsAboveStatus = boardTaskAvailable || shown("mode") || shown("model")
  const showMoreOptions = moreOptionsAboveStatus || Boolean(activeSessionId)

  const isWaitingForInput = useSessionState(activeSessionId ?? "", (state) => state.status === "waiting_for_input")
  const showQueueShortcut = (isStreaming || isWaitingForInput) && queueWhileRunning &&
    Boolean(input.trim()) && !isSendDisabled && !isStopping && !isRecording && !hasRunningSendBlockers()

  return (
    <>
      <div className={`px-5 pb-3 pt-0 ${className ?? ""}`}>
        <div className={`mx-auto ${maxWidthClassName} ${innerClassName ?? ""}`}>
          {(statusBarAddon || activeSessionId) ? (
            <div className="mb-2 flex flex-wrap items-center gap-2 empty:mb-0">
              {statusBarAddon}
              {activeSessionId ? (
                <BackgroundTasksPill sessionId={activeSessionId} />
              ) : null}
            </div>
          ) : null}
          {(!isModelLoading || bannerModelPickerOpen) && !hasAvailableModel ? (
            <div className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-[hsl(var(--destructive))]/30 bg-[hsl(var(--destructive))]/8 px-3 py-1.5 text-xs text-[hsl(var(--destructive))]">
              <span className="min-w-0 flex-1 leading-5">
                {modelAvailabilityMessage || "模型服务暂时不可用，请稍后重试或重新选择模型"}
              </span>
              <ModelSelector
                variant="banner"
                disabled={isModelLoading && !bannerModelPickerOpen}
                value={selectedModel}
                onValueChange={model.selectModel}
                onOpenChange={setBannerModelPickerOpen}
                placement="top"
              />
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
                } catch {   }
                return
              }
              void collectDroppedFiles(event.dataTransfer).then((files) => {
                if (files.length > 0) void stableAppendFiles(files)
              })
            }}
          >
            <div
              className={`overflow-visible border bg-[hsl(var(--card))] transition-[box-shadow,border-color] duration-200 ${
                mergesWithPanelAbove ? "rounded-b-[28px]" : "rounded-[28px]"
              } ${
                isRecording
                  ? "border-[hsl(var(--swf-success))]!"
                  : isPlanning
                    ? dragging || isEditorFocused
                      ? "border-[hsl(var(--swf-warning)/0.6)]"
                      : "border-[hsl(var(--swf-warning)/0.3)]"
                    : dragging || isEditorFocused
                      ? "border-[hsl(var(--primary)/0.45)] shadow-[0_2px_16px_-4px_hsl(var(--foreground)/0.1)]"
                      : "border-[hsl(var(--border)/0.85)] shadow-xs"
              }`}
            >
            {dragging && (
              <div className={`pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-[hsl(var(--primary)/0.06)] ${mergesWithPanelAbove ? "rounded-b-[28px]" : "rounded-[28px]"}`}>
                <span className="rounded-full bg-[hsl(var(--primary)/0.12)] px-4 py-2 text-sm font-medium text-[hsl(var(--primary))]">
                  松手引用文件
                </span>
              </div>
            )}
            {planPanel ? (
              <div data-blade-plan-embedded={mergesWithPanelAbove ? "merged" : "top"} className="empty:hidden">
                {planPanel}
              </div>
            ) : null}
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
                          src={getImagePreviewUrl(client, attachment, activeSessionId, localImageUrls)}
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
                      composerChannels.removePendingContext(activeSessionId, contextId)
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
                    composerChannels.addPendingContext(activeSessionId, { label, content })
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
            <div className="flex items-end gap-1.5 px-2.5 py-2">
              <div className="flex shrink-0 items-center self-end">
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
                <ComposerControls placement={controlPlacement} controls={{
                  upload: <ComposerControlMenu label={presentation?.upload?.label ?? "上传"} icon={presentation?.upload?.icon ?? <Paperclip size={16} />}>
                    {uploadControls}
</ComposerControlMenu>,
                  reference: <ComposerControlMenu label={presentation?.reference?.label ?? "引用与技能"} icon={presentation?.reference?.icon ?? <Sparkles size={16} />}>                    <ConnectButton
                      variant="submenu"
                      sessionId={activeSessionId}
                      open={connectMenuOpen}
                      onOpenChange={(open) => {
                        setConnectMenuOpen(open)
                        if (open) setMoreOptionsOpen(false)
                      }}
                    />

                    <button type="button" onClick={() => editor?.chain().focus().insertContent("@").run()} className="block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-[hsl(var(--accent))]">引用文件</button>
                    <button type="button" onClick={() => editor?.chain().focus().insertContent("/").run()} className="block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-[hsl(var(--accent))]">选择技能</button>
                  </ComposerControlMenu>,
                  mode: <ComposerControlMenu label={presentation?.mode?.label ?? "模式"} icon={presentation?.mode?.icon ?? <SlidersHorizontal size={16} />}>{modeControls}</ComposerControlMenu>,
                  model: modelControl,
                  voice: (voiceControl),
                }} moreContent={((onCommand && canCreateBoardTask) || activeSessionId) ? (
                  <>
                    {onCommand && canCreateBoardTask ? (
                      <PopoverPrimitive.Close asChild>
                        <button
                          type="button"
                          onClick={() => { void onCommand("create_board_task") }}
                          className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs transition-colors hover:bg-[hsl(var(--accent))]"
                        >
                          <ListPlus size={14} className="shrink-0" />
                          <span>创建后台任务</span>
                        </button>
                      </PopoverPrimitive.Close>
                    ) : null}
                    {activeSessionId ? (
                      <div className="border-t border-[hsl(var(--border))] px-3 py-2.5">
                        <SkillStatusBarComponent
                          sessionId={activeSessionId}
                          onOpenSkills={onOpenSkills}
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
                  </>
                ) : null}>
                <PopoverPrimitive.Root
                  open={actionMenuOpen}
                  onOpenChange={(open) => {
                    setActionMenuOpen(open)
                    if (!open) {
                      setConnectMenuOpen(false)
                      setMoreOptionsOpen(false)
                    }
                  }}
                >
                  <PopoverPrimitive.Trigger asChild>
                    <button
                      type="button"
                      aria-label="添加内容"
                      title="添加内容"
                      className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] data-[state=open]:bg-[hsl(var(--accent))] data-[state=open]:text-[hsl(var(--foreground))]"
                    >
                      <Plus size={20} strokeWidth={1.85} />
                    </button>
                  </PopoverPrimitive.Trigger>
                  <PopoverPrimitive.Portal>
                  <PopoverPrimitive.Content
                    side="top"
                    align="start"
                    sideOffset={8}
                    className="z-30 w-[min(240px,calc(100vw-2rem))] origin-(--radix-popover-content-transform-origin) overflow-visible rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1.5 text-sm text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)] outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95">
                    {shown("upload") ? uploadControls : null}
                    {shown("reference") ? <ConnectButton
                      variant="submenu"
                      sessionId={activeSessionId}
                      open={connectMenuOpen}
                      onOpenChange={(open) => {
                        setConnectMenuOpen(open)
                        if (open) setMoreOptionsOpen(false)
                      }}
                    /> : null}
                    {(shown("upload") || shown("reference")) && showMoreOptions ? <div className="my-1 h-px bg-[hsl(var(--border)/0.75)]" /> : null}
                    {showMoreOptions ? <InputActionSubmenu
                      label="更多选项"
                      icon={<SlidersHorizontal size={16} aria-hidden="true" />}
                      open={moreOptionsOpen}
                      onOpenChange={(open) => {
                        setMoreOptionsOpen(open)
                        if (open) setConnectMenuOpen(false)
                      }}
                    >
                      <div className="flex flex-col gap-0.5 py-0.5 text-xs">
                        {onCommand && canCreateBoardTask ? (
                          <button
                            type="button"
                            onClick={() => {
                              setMoreOptionsOpen(false)
                              setActionMenuOpen(false)
                              void onCommand("create_board_task")
                            }}
                            className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs transition-colors hover:bg-[hsl(var(--accent))]"
                          >
                            <ListPlus size={14} className="shrink-0" />
                            <span>创建后台任务</span>
                          </button>
                        ) : null}
                        {shown("mode") ? modeControls : null}
                        {shown("model") ? modelControl : null}
                        {activeSessionId && moreOptionsOpen ? (
                          <div className={`${moreOptionsAboveStatus ? "border-t border-[hsl(var(--border))] " : ""}px-3 py-2.5`}>
                            <SkillStatusBarComponent
                              sessionId={activeSessionId}
                              onOpenSkills={onOpenSkills}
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
                      </div>
                    </InputActionSubmenu> : null}
                  </PopoverPrimitive.Content>
                  </PopoverPrimitive.Portal>
                </PopoverPrimitive.Root>
                </ComposerControls>
              </div>
              <div className="relative min-w-0 flex-1 self-center">
                {input.length === 0 && (
                  <div className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 select-none truncate text-[15px] leading-6 text-[hsl(var(--muted-foreground)/0.65)]">
                    {placeholder}
                  </div>
                )}
                <EditorContent editor={editor} />
              </div>
              <div className="flex shrink-0 items-center gap-1.5 self-end">
                {showQueueShortcut && (
                  <span className="mr-1 hidden text-[11px] text-[hsl(var(--muted-foreground))] sm:inline">
                    {queueShortcutLabel()} · 排队消息
                  </span>
                )}
                {slotBeforeSend}
                {!customPlacement && shown("voice") ? (voiceControl) : null}
                {isStreaming ? (
                  <>
                    {submitWhileRunning && hasComposerContent && !isSendDisabled && !isRecording ? (
                      <button
                        type="button"
                        onClick={() => void handleSubmit()}
                        disabled={isSendDisabled || isRecording}
                        aria-label="发送引导消息"
                        title="发送引导消息"
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:opacity-30"
                      >
                        {isSubmitting ? <Loader2 size={16} className="animate-spin" /> : <ArrowUp size={18} strokeWidth={2.25} />}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void onStop()}
                      disabled={isStopping}
                      aria-label={isStopping ? "正在停止" : "停止生成"}
                      title={isStopping ? "正在停止" : "停止生成（或双击 Esc）"}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--destructive)/0.14)] text-[hsl(var(--destructive))] transition-colors hover:bg-[hsl(var(--destructive))] hover:text-[hsl(var(--destructive-foreground))] disabled:cursor-wait disabled:opacity-70"
                    >
                      {isStopping ? (
                        <Loader2 size={15} className="animate-spin" />
                      ) : (
                        <Square size={13} fill="currentColor" />
                      )}
                    </button>
                  </>
                ) : isCompacting ? (
                  <button
                    type="button"
                    disabled
                    aria-label={developer ? "正在整理对话" : "正在处理"}
                    title={developer ? "正在整理对话" : "正在处理"}
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary)/0.22)] text-[hsl(var(--primary))] opacity-70"
                  >
                    <Loader2 size={16} className="animate-spin" />
                  </button>
                ) : canContinueGeneration ? (
                  <button
                    type="button"
                    data-testid="composer-continue-button"
                    onClick={() => void handleSubmit(false, "请继续完成刚才未完成的回复")}
                    aria-label="继续生成"
                    title="继续完成上一轮中断或失败的回复"
                    className="inline-flex h-9 shrink-0 items-center gap-1 rounded-full bg-[hsl(var(--primary)/0.14)] px-3 text-xs font-medium text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary))] hover:text-[hsl(var(--primary-foreground))]"
                  >
                    <Play size={12} fill="currentColor" aria-hidden="true" />
                    <span>继续</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleSubmit()}
                    disabled={isSendDisabled || isRecording}
                    aria-label="发送引导消息"
                    title={
                      isModelLoading
                        ? "正在加载模型配置"
                        : !hasAvailableModel
                          ? modelAvailabilityMessage
                          : "发送引导消息"
                    }
                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors duration-150 ${
                      isSendDisabled || isRecording
                        ? "cursor-not-allowed bg-[hsl(var(--primary)/0.2)] text-[hsl(var(--primary)/0.65)]"
                        : "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] hover:opacity-90"
                    }`}
                  >
                    {isSubmitting ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <ArrowUp size={18} strokeWidth={2.25} />
                    )}
                  </button>
                )}
              </div>
            </div>
            {slotBelowActions ? (
              <div className="border-t border-[hsl(var(--border))] px-4 py-1.5">{slotBelowActions}</div>
            ) : null}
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
