import { EditorContent, type Editor as TiptapEditor, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import {
  type SuggestionKeyDownProps,
  type SuggestionProps,
  exitSuggestion,
} from "@tiptap/suggestion"
import {
  Archive,
  File,
  FileCode2,
  FileText,
  Film,
  Lightbulb,
  Loader2,
  Music,
  Paperclip,
  Send,
  Square,
  X,
} from "lucide-react"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react"
import { createRoot } from "react-dom/client"
import { uploadFiles } from "../../api/sessions"
import { listSessionSkills, searchSkills } from "../../api/skills"
import { buildMessageContent, transformSlashCommand } from "../../lib/chat"
import type { MessageContent } from "../../schemas/message"
import type { SessionMode } from "../../stores/session-store"
import { useSessionStore } from "../../stores/session-store"
import {
  FileCompletionMenu,
  type FileCompletionMenuProps,
  type FileCompletionMenuRef,
  getFileSuggestionItems,
} from "./FileCompletionMenu"
import {
  SkillCompletionMenu,
  type SkillCompletionMenuRef,
} from "./SkillCompletionMenu"
import {
  FileMention,
  type FileSuggestionItem,
  fileMentionSuggestionKey,
} from "./extensions/file-mention"
import {
  SkillMention,
  type SkillSuggestionItem,
  skillMentionSuggestionKey,
} from "./extensions/skill-mention"

interface Props {
  onSend: (message: MessageContent) => void
  onStop: () => void
  isStreaming: boolean
  mode?: SessionMode
  onToggleMode?: () => void
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent
}

interface EditorJSON {
  type?: string
  text?: string
  attrs?: Record<string, unknown>
  content?: EditorJSON[]
}

type ImageComposerAttachment = {
  id: string
  kind: "image"
  name: string
  data: string
  size: number
  mimeType: string
}

type FileComposerAttachment = {
  id: string
  kind: "file"
  name: string
  size: number
  mimeType: string
  status: "uploading" | "uploaded" | "failed"
  uploadedPath?: string
  textContent?: string | null
}

type ComposerAttachment = ImageComposerAttachment | FileComposerAttachment

const FILE_SIZE_LIMIT_BYTES = 20 * 1024 * 1024

const TEXT_MIME_PREFIXES = ["text/", "application/json", "application/xml"]
const TEXT_EXTENSIONS = new Set([
  "c", "cc", "conf", "cpp", "css", "csv", "env", "go", "h", "hpp", "html", "htm",
  "ini", "java", "js", "json", "jsx", "kt", "less", "log", "lua", "map", "md", "mdx",
  "mjs", "py", "rb", "rs", "sass", "scss", "sh", "sql", "svg", "toml", "ts", "tsx",
  "txt", "xml", "yaml", "yml", "zsh",
])

const TEXT_FILE_NAMES = new Set([
  ".env", ".env.example", ".env.local", ".gitignore", ".npmrc",
  "dockerfile", "makefile", "readme", "readme.md",
])

function isTextFile(file: File) {
  const mime = file.type.toLowerCase()
  if (TEXT_MIME_PREFIXES.some((p) => mime.startsWith(p)) || mime.endsWith("+json") || mime.endsWith("+xml")) {
    return true
  }
  const lowerName = file.name.trim().toLowerCase()
  if (TEXT_FILE_NAMES.has(lowerName)) {
    return true
  }
  const ext = lowerName.split(".").pop()
  return Boolean(ext && TEXT_EXTENSIONS.has(ext))
}

function getEditorText(editor: TiptapEditor | null) {
  return editor?.getText({ blockSeparator: "\n" }) ?? ""
}

function formatFileSize(size: number) {
  if (size < 1024) {
    return `${size} B`
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(size >= 100 * 1024 ? 0 : 1)} KB`
  }
  return `${(size / (1024 * 1024)).toFixed(size >= 10 * 1024 * 1024 ? 0 : 1)} MB`
}

function getFileCardIcon(attachment: ComposerAttachment) {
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

function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ""))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}


function isMessageContentEmpty(content: MessageContent) {
  if (typeof content === "string") {
    return !content.trim()
  }

  return content.length === 0 || content.every((part) => part.type === "text" && !part.text.trim())
}

function isImageAttachment(
  attachment: ComposerAttachment,
): attachment is ImageComposerAttachment {
  return attachment.kind === "image"
}

function buildSubmitPayload(
  text: string,
  attachments: ComposerAttachment[],
  onBeforeSend?: (content: MessageContent) => MessageContent,
) {
  // 过滤掉上传失败的文件附件
  const validAttachments = attachments.filter(
    (a) => a.kind !== "file" || a.status !== "failed",
  )
  const payload = buildMessageContent(text, validAttachments)
  return onBeforeSend ? onBeforeSend(payload) : payload
}

function ComposerFileCard({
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

  return (
    <div
      className={`flex items-center gap-3 rounded-xl border px-3 py-2.5 ${
        isFailed
          ? "border-red-500/30 bg-red-500/5"
          : "border-[hsl(var(--border))] bg-black/10"
      }`}
    >
      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/5 text-[hsl(var(--muted-foreground))]">
        {isUploading ? <Loader2 size={16} className="animate-spin" /> : <Icon size={16} />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
          {attachment.name}
        </div>
        <div
          className={`text-xs ${
            isFailed ? "text-red-400" : "text-[hsl(var(--muted-foreground))]"
          }`}
        >
          {isUploading ? "上传中..." : isFailed ? "上传失败" : formatFileSize(attachment.size)}
        </div>
      </div>
      <button
        type="button"
        onClick={() => onRemove(attachment.id)}
        aria-label={`移除 ${attachment.name}`}
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-white/5 text-[hsl(var(--muted-foreground))] transition hover:border-rose-400/40 hover:bg-rose-500/10 hover:text-rose-200"
      >
        <X size={12} />
      </button>
    </div>
  )
}

function serializeEditorContent(node: EditorJSON | null | undefined): string {
  if (!node) return ""

  if (node.type === "text") {
    return node.text ?? ""
  }

  if (node.type === "hardBreak") {
    return "\n"
  }

  if (node.type === "fileMention") {
    const path = typeof node.attrs?.path === "string" ? node.attrs.path : ""
    return path ? `\`${path}\`` : ""
  }

  if (node.type === "skillMention") {
    const skillId = typeof node.attrs?.skillId === "string" ? node.attrs.skillId : ""
    return skillId ? `<skill>${skillId}</skill>` : ""
  }

  const children = (node.content ?? []).map((child: EditorJSON) => serializeEditorContent(child))

  if (node.type === "doc") {
    return children.join("\n")
  }

  return children.join("")
}

function findLeadingSkillMention(node: EditorJSON | null | undefined): string | null {
  const result = scanLeadingSkillMention(node, false)
  return result.skillId
}

function scanLeadingSkillMention(
  node: EditorJSON | null | undefined,
  seenContent: boolean,
): { skillId: string | null; seenContent: boolean } {
  if (!node) {
    return { skillId: null, seenContent }
  }

  if (node.type === "text") {
    return { skillId: null, seenContent: seenContent || /\S/.test(node.text ?? "") }
  }

  if (node.type === "hardBreak" || node.type === "fileMention") {
    return { skillId: null, seenContent: true }
  }

  if (node.type === "skillMention") {
    return {
      skillId:
        seenContent ? null : (typeof node.attrs?.skillId === "string" ? node.attrs.skillId : null),
      seenContent: true,
    }
  }

  let nextSeenContent = seenContent
  for (const child of node.content ?? []) {
    const result = scanLeadingSkillMention(child, nextSeenContent)
    if (result.skillId) {
      return result
    }
    nextSeenContent = result.seenContent
  }

  return { skillId: null, seenContent: nextSeenContent }
}

async function getSkillSuggestionItems(
  sessionId: string | null,
  query: string,
): Promise<SkillSuggestionItem[]> {
  const loadSessionSkills = async () => {
    if (!sessionId) {
      return []
    }
    try {
      return await listSessionSkills(sessionId)
    } catch {
      return []
    }
  }

  if (!query) {
    const source = await loadSessionSkills()
    return source.map((s) => ({
      skillId: s.skill_id,
      description: s.description,
      local: s.local,
    }))
  }

  const q = query.toLowerCase()
  const sessionSkills = await loadSessionSkills()
  const localMatches = sessionSkills
    .filter(
      (s) =>
        s.skill_id.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q),
    )
    .map((s) => ({
      skillId: s.skill_id,
      description: s.description,
      local: s.local,
    }))

  try {
    const remoteResults = await searchSkills(query, 10)
    const seen = new Set(localMatches.map((s) => s.skillId))
    const dedupedRemote = remoteResults
      .filter((r) => !seen.has(r.skill_id))
      .map((r) => ({
        skillId: r.skill_id,
        description: r.description,
        local: r.local,
      }))
    return [...localMatches, ...dedupedRemote]
  } catch {
    return localMatches
  }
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

export function ChatInput({
  onSend,
  onStop,
  isStreaming,
  mode = "executing",
  onToggleMode,
  renderAttachments,
  onBeforeSend,
}: Props) {
  const [input, setInput] = useState("")
  const [composerAttachments, setComposerAttachments] = useState<ComposerAttachment[]>([])
  const [dragging, setDragging] = useState(false)
  const [isEditorFocused, setIsEditorFocused] = useState(false)
  const queryClient = useQueryClient()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<TiptapEditor | null>(null)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const rewindDraft = useSessionStore((state) =>
    activeSessionId ? state.rewindDrafts[activeSessionId] : undefined,
  )
  const draftAppend = useSessionStore((state) =>
    activeSessionId ? state.draftAppends[activeSessionId] : undefined,
  )
  const setRewindDraft = useSessionStore((state) => state.setRewindDraft)
  const clearDraftAppend = useSessionStore((state) => state.clearDraftAppend)
  const getSessionId = useEffectEvent(() => activeSessionId)

  const appendFiles = async (files: FileList | File[]) => {
    const nextFiles = Array.from(files).filter((file) => file.size <= FILE_SIZE_LIMIT_BYTES)
    if (nextFiles.length === 0) {
      return
    }

    const imageFiles: File[] = []
    const nonImageFiles: File[] = []
    for (const file of nextFiles) {
      if (file.type.startsWith("image/")) {
        imageFiles.push(file)
      } else {
        nonImageFiles.push(file)
      }
    }

    const imageAttachmentsPromise = Promise.all(
      imageFiles.map(async (file): Promise<ImageComposerAttachment> => {
        const id = `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`
        return {
          id,
          kind: "image",
          name: file.name || "未命名文件",
          data: await readFileAsDataUrl(file),
          size: file.size,
          mimeType: file.type,
        }
      }),
    )
    const sessionId = getSessionId()

    // 没有 session 时无法上传，回退到读取文件文本嵌入消息
    if (!sessionId && nonImageFiles.length > 0) {
      const fallbackAttachments = await Promise.all(
        nonImageFiles.map(async (file): Promise<FileComposerAttachment> => {
          const id = `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`
          let textContent: string | null = null
          if (isTextFile(file)) {
            try {
              textContent = await file.text()
            } catch {
              // 读取失败，textContent 保持 null
            }
          }
          return {
            id,
            kind: "file",
            name: file.name || "未命名文件",
            size: file.size,
            mimeType: file.type,
            status: "uploaded",
            textContent,
          }
        }),
      )
      const imageAttachments = await imageAttachmentsPromise
      if (imageAttachments.length > 0 || fallbackAttachments.length > 0) {
        setComposerAttachments((prev) => [...prev, ...imageAttachments, ...fallbackAttachments])
      }
      return
    }

    const fileAttachmentEntries = nonImageFiles.map((file) => {
      const id = `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`
      const attachment: FileComposerAttachment = {
        id,
        kind: "file",
        name: file.name || "未命名文件",
        size: file.size,
        mimeType: file.type,
        status: "uploading",
      }
      return { file, attachment }
    })
    const fileAttachments = fileAttachmentEntries.map((entry) => entry.attachment)
    const imageAttachments = await imageAttachmentsPromise

    if (imageAttachments.length > 0 || fileAttachments.length > 0) {
      setComposerAttachments((prev) => [...prev, ...imageAttachments, ...fileAttachments])
    }

    if (nonImageFiles.length > 0 && sessionId) {
      const fileAttachmentEntriesById = new Map(
        fileAttachmentEntries.map((entry) => [entry.attachment.id, entry]),
      )

      try {
        const result = await uploadFiles(sessionId, ".", nonImageFiles)
        const uploadedSet = new Set(result.uploaded)

        setComposerAttachments((prev) =>
          prev.map((attachment) => {
            if (attachment.kind !== "file") {
              return attachment
            }

            const entry = fileAttachmentEntriesById.get(attachment.id)
            if (!entry) {
              return attachment
            }

            if (uploadedSet.has(entry.file.name)) {
              return {
                ...attachment,
                status: "uploaded" as const,
                uploadedPath: entry.file.name,
              }
            }

            return { ...attachment, status: "failed" as const }
          }),
        )

        if (uploadedSet.size > 0) {
          void queryClient.invalidateQueries({ queryKey: ["file-tree", sessionId] })
        }
      } catch {
        const failedIds = new Set(fileAttachmentEntries.map((entry) => entry.attachment.id))
        setComposerAttachments((prev) =>
          prev.map((attachment) =>
            attachment.kind === "file" && failedIds.has(attachment.id)
              ? { ...attachment, status: "failed" as const }
              : attachment,
          ),
        )
      }
    }
  }

  const stableAppendFiles = useEffectEvent((files: FileList | File[]) => appendFiles(files))

  const getEditorState = useEffectEvent(() => ({
    isStreaming,
    composerAttachments,
    onSend,
    onBeforeSend,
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
        orderedList: false,
      }),
      FileMention.configure({
        suggestion: {
          char: "@",
          pluginKey: fileMentionSuggestionKey,
          items: async ({ query }) => getFileSuggestionItems(getSessionId(), query),
          command: ({ editor: suggestionEditor, props, range }) => {
            const item = props as unknown as FileSuggestionItem
            suggestionEditor
              .chain()
              .focus()
              .insertContentAt(range, [
                {
                  type: "fileMention",
                  attrs: {
                    name: item.name,
                    path: item.path,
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
            const menuRef = { current: null as FileCompletionMenuRef | null }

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
            }

            return {
              onStart: (props: SuggestionProps) => {
                container = document.createElement("div")
                document.body.appendChild(container)
                root = createRoot(container)
                renderMenu(props as unknown as FileCompletionMenuProps)
              },
              onUpdate: (props: SuggestionProps) => {
                renderMenu(props as unknown as FileCompletionMenuProps)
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
                  exitSuggestion(view, fileMentionSuggestionKey)
                  return true
                }

                return menuRef.current?.onKeyDown(event) ?? false
              },
            }
          },
        },
      }),
      SkillMention.configure({
        suggestion: {
          char: "/",
          pluginKey: skillMentionSuggestionKey,
          items: async ({ query }) => getSkillSuggestionItems(getSessionId(), query),
          command: ({ editor: suggestionEditor, props, range }) => {
            const item = props as unknown as SkillSuggestionItem
            suggestionEditor
              .chain()
              .focus()
              .insertContentAt(range, [
                {
                  type: "skillMention",
                  attrs: {
                    skillId: item.skillId,
                    description: item.description,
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
    content: "",
    onCreate: ({ editor: editorInstance }) => {
      editorRef.current = editorInstance
      syncEditorState(editorInstance)
    },
    onUpdate: ({ editor: editorInstance }) => {
      syncEditorState(editorInstance)
    },
    editorProps: {
      attributes: {
        "aria-label": "输入消息",
        class:
          "min-h-[40px] max-h-[240px] overflow-y-auto px-4 py-3 text-sm leading-relaxed text-[hsl(var(--foreground))] focus:outline-none [&_.file-mention-pill]:inline-flex [&_.file-mention-pill]:items-center [&_.file-mention-pill]:rounded-full [&_.file-mention-pill]:bg-[hsl(var(--accent))] [&_.file-mention-pill]:px-2 [&_.file-mention-pill]:py-0.5 [&_.file-mention-pill]:font-medium [&_.file-mention-pill]:text-[hsl(var(--primary))] [&_.file-mention-pill]:select-none [&_.file-mention-pill]:whitespace-nowrap [&_.skill-mention-pill]:inline-flex [&_.skill-mention-pill]:items-center [&_.skill-mention-pill]:rounded-full [&_.skill-mention-pill]:bg-[hsl(var(--primary)/0.15)] [&_.skill-mention-pill]:px-2 [&_.skill-mention-pill]:py-0.5 [&_.skill-mention-pill]:font-medium [&_.skill-mention-pill]:text-[hsl(var(--primary))] [&_.skill-mention-pill]:select-none [&_.skill-mention-pill]:whitespace-nowrap [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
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

          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault()
            if (state.isStreaming) {
              return true
            }
            if (
              state.composerAttachments.some(
                (attachment) => attachment.kind === "file" && attachment.status === "uploading",
              )
            ) {
              return true
            }
            const json = editorRef.current?.getJSON()
            const rawText = serializeEditorContent(json)
            const skillName = findLeadingSkillMention(json)
            const text = skillName ? transformSlashCommand(skillName, rawText) : rawText
            const nextPayload = buildSubmitPayload(
              text,
              state.composerAttachments,
              state.onBeforeSend,
            )
            if (isMessageContentEmpty(nextPayload)) {
              return true
            }
            state.onSend(nextPayload)
            resetComposer()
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

  useEffect(() => {
    if (!editor || !activeSessionId || !draftAppend) {
      return
    }

    editor.commands.focus("end")
    editor.commands.insertContent({ type: "text", text: draftAppend })
    clearDraftAppend(activeSessionId)
  }, [activeSessionId, clearDraftAppend, draftAppend, editor])

  const handleSubmit = () => {
    if (isStreaming) {
      return
    }
    if (
      composerAttachments.some(
        (attachment) => attachment.kind === "file" && attachment.status === "uploading",
      )
    ) {
      return
    }

    const json = editor?.getJSON()
    const rawText = serializeEditorContent(json)
    const skillName = findLeadingSkillMention(json)
    const text = skillName ? transformSlashCommand(skillName, rawText) : rawText
    const nextPayload = buildSubmitPayload(text, composerAttachments, onBeforeSend)
    if (isMessageContentEmpty(nextPayload)) {
      return
    }
    onSend(nextPayload)
    resetComposer()
  }

  const removeAttachment = (id: string) => {
    setComposerAttachments((prev) => prev.filter((attachment) => attachment.id !== id))
  }

  const isPlanning = mode === "planning"
  const placeholder = isPlanning ? "规划进行中... 可输入补充需求或等待完成" : "输入消息..."
  const attachments = renderAttachments?.() ?? null
  const hasRenderedAttachments = attachments !== null
  const imageAttachments = composerAttachments.filter(isImageAttachment)
  const fileAttachments = composerAttachments.filter(
    (attachment): attachment is FileComposerAttachment => attachment.kind === "file",
  )
  const hasUploadingFiles = fileAttachments.some((attachment) => attachment.status === "uploading")
  const hasValidAttachments = composerAttachments.some(
    (a) => a.kind === "image" || (a.kind === "file" && a.status !== "failed"),
  )

  return (
    <div className="bg-[hsl(var(--background))] px-5 py-3">
      <div className="mx-auto max-w-3xl">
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
            void stableAppendFiles(event.dataTransfer.files)
          }}
        >
          <div
            className={`overflow-hidden rounded-2xl border bg-[hsl(var(--card))] transition-colors ${
              dragging
                ? isPlanning
                  ? "border-amber-400/60"
                  : "border-emerald-400/60"
                : isEditorFocused
                  ? isPlanning
                    ? "border-amber-400/60"
                    : "border-emerald-400/60"
                  : isPlanning
                    ? "border-amber-400/30"
                    : "border-[hsl(var(--border))]"
            }`}
          >
            {composerAttachments.length > 0 && (
              <div className="flex max-h-40 flex-col gap-3 overflow-y-auto border-b border-[hsl(var(--border))] px-3 py-3">
                {imageAttachments.length > 0 && (
                  <div className="grid grid-cols-3 gap-2">
                    {imageAttachments.map((attachment) => (
                      <div
                        key={attachment.id}
                        className="relative overflow-hidden rounded-xl border border-[hsl(var(--border))]"
                      >
                        <img
                          src={attachment.data}
                          alt={attachment.name || "图片预览"}
                          className="h-24 w-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => removeAttachment(attachment.id)}
                          aria-label={`移除 ${attachment.name || "图片"}`}
                          className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                {fileAttachments.length > 0 && (
                  <div className="flex flex-col gap-2">
                    {fileAttachments.map((attachment) => (
                      <ComposerFileCard
                        key={attachment.id}
                        attachment={attachment}
                        onRemove={removeAttachment}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
            {attachments ? (
              <div className="border-b border-[hsl(var(--border))] px-3 py-3">
                {attachments}
              </div>
            ) : null}
            <div className="relative">
              {input.length === 0 && (
                <div className="pointer-events-none absolute left-4 top-3 text-sm leading-relaxed text-[hsl(var(--muted-foreground))]">
                  {placeholder}
                </div>
              )}
              <EditorContent editor={editor} />
            </div>
            <div className="flex items-center justify-between border-t border-[hsl(var(--border))] px-3 py-1.5">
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
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title="添加文件"
                  className="flex h-7 items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2 text-[10px] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]"
                >
                  <Paperclip size={12} />
                  <span>文件</span>
                </button>
                <button
                  type="button"
                  onClick={onToggleMode}
                  disabled={isStreaming}
                  className={`flex h-7 items-center gap-1 rounded-lg border px-2 text-[10px] transition-colors ${
                    isPlanning
                      ? "border-amber-500/45 bg-amber-500 text-black"
                      : "border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:border-amber-500/35 hover:text-[hsl(var(--foreground))]"
                  } disabled:opacity-50`}
                >
                  <Lightbulb size={12} />
                  <span>{isPlanning ? "规划中" : "开启规划"}</span>
                </button>
                <span className="text-[10px] text-[hsl(var(--muted-foreground))]">
                  Enter 发送 · Shift+Enter 换行 · / 调用技能 · @ 引用文件
                </span>
              </div>
              {isStreaming ? (
                <button
                  type="button"
                  onClick={onStop}
                  aria-label="停止生成"
                  className="flex h-7 w-7 items-center justify-center rounded-lg bg-[hsl(var(--destructive))] text-[hsl(var(--destructive-foreground))] transition-opacity hover:opacity-80"
                >
                  <Square size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleSubmit}
                  disabled={
                    hasUploadingFiles ||
                    (!input.trim() && !hasValidAttachments && !hasRenderedAttachments)
                  }
                  aria-label="发送消息"
                  className={`flex h-7 w-7 items-center justify-center rounded-lg text-black transition-opacity hover:opacity-80 disabled:opacity-25 ${
                    isPlanning ? "bg-amber-400" : "bg-emerald-400"
                  }`}
                >
                  <Send size={13} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
