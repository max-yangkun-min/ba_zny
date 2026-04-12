import {
  buildMessageContent,
  SkillCompletionMenu,
  SkillMention,
  skillMentionSuggestionKey,
  skillsApi,
  transformSlashCommand,
  type MessageContent,
  type SkillCompletionMenuRef,
  type SkillSuggestionItem,
  useInputHistory,
} from "@agent/core"
import Placeholder from "@tiptap/extension-placeholder"
import { EditorContent, type Editor as TiptapEditor, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import {
  type SuggestionKeyDownProps,
  type SuggestionProps,
  exitSuggestion,
} from "@tiptap/suggestion"
import { ArrowUp, Lightbulb, Paperclip, Sparkles, X } from "lucide-react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { createRoot } from "react-dom/client"

interface HomeInputProps {
  onSend: (message: MessageContent, isPlanningMode: boolean) => Promise<void> | void
  value?: string
  onValueChange?: (text: string) => void
}

const FILE_SIZE_LIMIT_BYTES = 20 * 1024 * 1024
const TEXT_FILE_EXTENSIONS = new Set([
  "c",
  "cc",
  "conf",
  "cpp",
  "css",
  "csv",
  "env",
  "go",
  "h",
  "hpp",
  "html",
  "htm",
  "ini",
  "java",
  "js",
  "json",
  "jsx",
  "kt",
  "less",
  "log",
  "lua",
  "map",
  "markdown",
  "md",
  "mdx",
  "mjs",
  "py",
  "rb",
  "rs",
  "sass",
  "scss",
  "sh",
  "sql",
  "svg",
  "toml",
  "ts",
  "tsx",
  "txt",
  "xml",
  "yaml",
  "yml",
  "zsh",
])
const TEXT_FILE_NAMES = new Set([
  ".env",
  ".env.example",
  ".env.local",
  ".gitignore",
  ".npmrc",
  "dockerfile",
  "makefile",
  "readme",
  "readme.md",
])

type ImageAttachment = {
  id: string
  kind: "image"
  name: string
  data: string
  size: number
  mimeType: string
}

type FileAttachment = {
  id: string
  kind: "file"
  name: string
  size: number
  mimeType: string
  textContent: string | null
}

type HomeAttachment = ImageAttachment | FileAttachment

interface EditorJSON {
  type?: string
  text?: string
  attrs?: Record<string, unknown>
  content?: EditorJSON[]
}

function ShortcutHint({ trigger, label }: { trigger: string; label: string }) {
  return (
    <div className="flex items-center gap-1 text-[11px] text-[hsl(var(--muted-foreground))]">
      <span className="rounded-[4px] bg-[hsl(var(--accent))] px-1.5 py-0.5 leading-none text-[hsl(var(--muted-foreground))]">
        {trigger}
      </span>
      <span>{label}</span>
    </div>
  )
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

function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ""))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

function isTextAttachmentFile(file: File) {
  const mimeType = file.type.toLowerCase()
  if (
    mimeType.startsWith("text/") ||
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    mimeType.endsWith("+json") ||
    mimeType.endsWith("+xml") ||
    mimeType === "image/svg+xml"
  ) {
    return true
  }

  const lowerName = file.name.trim().toLowerCase()
  if (TEXT_FILE_NAMES.has(lowerName)) {
    return true
  }

  const extension = lowerName.split(".").pop()
  return Boolean(extension && TEXT_FILE_EXTENSIONS.has(extension))
}

async function readTextAttachmentContent(file: File) {
  if (!isTextAttachmentFile(file)) {
    return null
  }

  try {
    return await file.text()
  } catch {
    return null
  }
}

function getEditorText(editor: TiptapEditor | null) {
  return editor?.getText({ blockSeparator: "\n" }) ?? ""
}

function buildPlainTextDocument(text: string): EditorJSON {
  return {
    type: "doc",
    content: text.split("\n").map((line) => ({
      type: "paragraph",
      content: line ? [{ type: "text", text: line }] : [],
    })),
  }
}

function replaceEditorText(editor: TiptapEditor | null, text: string) {
  if (!editor) {
    return
  }

  if (!text) {
    editor.commands.clearContent()
    editor.commands.focus("end")
    return
  }

  editor.commands.setContent(buildPlainTextDocument(text))
  editor.commands.focus("end")
}

function serializeEditorContent(node: EditorJSON | null | undefined): string {
  if (!node) return ""
  if (node.type === "text") return node.text ?? ""
  if (node.type === "hardBreak") return "\n"
  if (node.type === "skillMention") {
    const skillId = typeof node.attrs?.skillId === "string" ? node.attrs.skillId : ""
    return skillId ? `<skill>${skillId}</skill>` : ""
  }
  const children = (node.content ?? []).map((child) => serializeEditorContent(child))
  if (node.type === "doc") return children.join("\n")
  return children.join("")
}

function scanLeadingSkillMention(
  node: EditorJSON | null | undefined,
  seenContent: boolean,
): { skillId: string | null; seenContent: boolean } {
  if (!node) return { skillId: null, seenContent }
  if (node.type === "text") {
    return { skillId: null, seenContent: seenContent || /\S/.test(node.text ?? "") }
  }
  if (node.type === "hardBreak") {
    return { skillId: null, seenContent: true }
  }
  if (node.type === "skillMention") {
    return {
      skillId: seenContent
        ? null
        : (typeof node.attrs?.skillId === "string" ? node.attrs.skillId : null),
      seenContent: true,
    }
  }
  let nextSeenContent = seenContent
  for (const child of node.content ?? []) {
    const result = scanLeadingSkillMention(child, nextSeenContent)
    if (result.skillId) return result
    nextSeenContent = result.seenContent
  }
  return { skillId: null, seenContent: nextSeenContent }
}

function findLeadingSkillMention(node: EditorJSON | null | undefined): string | null {
  return scanLeadingSkillMention(node, false).skillId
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

function isKeyboardComposing(event: KeyboardEvent) {
  return event.isComposing || (event as KeyboardEvent & { keyCode?: number }).keyCode === 229
}

export function HomeInput({ onSend, value, onValueChange }: HomeInputProps) {
  const [uncontrolledValue, setUncontrolledValue] = useState("")
  const [attachments, setAttachments] = useState<HomeAttachment[]>([])
  const [isPlanningMode, setIsPlanningMode] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<TiptapEditor | null>(null)
  const isControlled = value !== undefined
  const draft = value ?? uncontrolledValue
  const inputHistory = useInputHistory("home")

  const syncValue = (nextValue: string) => {
    if (!isControlled) {
      setUncontrolledValue(nextValue)
    }
    onValueChange?.(nextValue)
  }

  const appendFiles = async (files: FileList | File[]) => {
    const nextFiles = Array.from(files).filter((file) => file.size <= FILE_SIZE_LIMIT_BYTES)
    if (nextFiles.length === 0) {
      return
    }

    const nextAttachments = await Promise.all(
      nextFiles.map(async (file): Promise<HomeAttachment> => {
        const id = `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`
        const name = file.name || "未命名文件"

        if (file.type.startsWith("image/")) {
          return {
            id,
            kind: "image",
            name,
            data: await readFileAsDataUrl(file),
            size: file.size,
            mimeType: file.type,
          }
        }

        return {
          id,
          kind: "file",
          name,
          size: file.size,
          mimeType: file.type,
          textContent: await readTextAttachmentContent(file),
        }
      }),
    )

    setAttachments((current) => [...current, ...nextAttachments])
  }

  const stableHandleSend = useEffectEvent(() => handleSend())

  const getEditorState = useEffectEvent(() => ({
    draft,
    navigateUp: inputHistory.navigateUp,
    navigateDown: inputHistory.navigateDown,
    isNavigatingHistory: inputHistory.isNavigating,
    handleSend: stableHandleSend,
  }))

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
        listItem: false,
        orderedList: false,
      }),
      Placeholder.configure({
        placeholder: "描述你想完成的任务...",
      }),
      SkillMention.configure({
        suggestion: {
          char: "/",
          pluginKey: skillMentionSuggestionKey,
          items: async ({ query }) => {
            try {
              const results = await skillsApi.searchSkills(query, 10)
              return results.map((item) => ({
                skillId: item.skill_id,
                description: item.description,
                local: item.local,
              }))
            } catch {
              return []
            }
          },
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
    content: draft,
    onCreate: ({ editor: editorInstance }) => {
      editorRef.current = editorInstance
      syncValue(getEditorText(editorInstance))
    },
    onDestroy: () => {
      editorRef.current = null
    },
    onUpdate: ({ editor: editorInstance }) => {
      syncValue(getEditorText(editorInstance))
    },
    editorProps: {
      attributes: {
        "aria-label": "输入任务",
        class:
          "min-h-[22px] max-h-[160px] w-full overflow-y-auto text-[15px] leading-[1.45] text-[hsl(var(--foreground))] outline-none [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_p.is-editor-empty:first-child::before]:pointer-events-none [&_p.is-editor-empty:first-child::before]:float-left [&_p.is-editor-empty:first-child::before]:h-0 [&_p.is-editor-empty:first-child::before]:content-[attr(data-placeholder)] [&_p.is-editor-empty:first-child::before]:text-[hsl(var(--muted-foreground))] [&_.skill-mention-pill]:inline-flex [&_.skill-mention-pill]:items-center [&_.skill-mention-pill]:rounded-full [&_.skill-mention-pill]:bg-purple-500/20 [&_.skill-mention-pill]:px-2 [&_.skill-mention-pill]:py-0.5 [&_.skill-mention-pill]:font-medium [&_.skill-mention-pill]:text-purple-300 [&_.skill-mention-pill]:select-none [&_.skill-mention-pill]:whitespace-nowrap",
      },
      handleDOMEvents: {
        keydown: (_view, event) => {
          const state = getEditorState()
          const skillMentionState = editorRef.current
            ? (skillMentionSuggestionKey.getState(editorRef.current.view.state) as
                | { active?: boolean }
                | undefined)
            : undefined

          if (skillMentionState?.active) {
            return false
          }

          if (!isKeyboardComposing(event) && event.key === "ArrowUp" && (state.draft.trim().length === 0 || state.isNavigatingHistory)) {
            const previousEntry = state.navigateUp(state.draft)
            if (!previousEntry) {
              return false
            }

            event.preventDefault()
            replaceEditorText(editorRef.current, previousEntry)
            return true
          }

          if (!isKeyboardComposing(event) && event.key === "ArrowDown") {
            const nextEntry = state.navigateDown()
            if (nextEntry == null) {
              return false
            }

            event.preventDefault()
            replaceEditorText(editorRef.current, nextEntry)
            return true
          }

          if (event.key === "Enter" && !event.shiftKey && !isKeyboardComposing(event)) {
            event.preventDefault()
            void state.handleSend()
            return true
          }

          return false
        },
        paste: (_view, event) => {
          if (event.clipboardData?.files.length) {
            event.preventDefault()
            void appendFiles(event.clipboardData.files)
            return true
          }
          return false
        },
      },
    },
  })

  useEffect(() => {
    if (!editor || !isControlled) {
      return
    }

    const nextValue = value ?? ""
    if (getEditorText(editor) === nextValue) {
      return
    }

    editor.commands.clearContent()
    if (nextValue) {
      editor.commands.insertContent(nextValue)
    }
  }, [editor, isControlled, value])

  const handleSend = async () => {
    if (isSubmitting) {
      return
    }

    const json = editorRef.current?.getJSON() as EditorJSON | undefined
    const rawText = json ? serializeEditorContent(json) : draft
    const skillName = findLeadingSkillMention(json)
    const text = (skillName ? transformSlashCommand(skillName, rawText) : rawText).trim()

    if (!text && attachments.length === 0) {
      return
    }

    const message = buildMessageContent(text, attachments)
    setIsSubmitting(true)
    try {
      await onSend(message, isPlanningMode)
      if (text) {
        inputHistory.addEntry(text)
      }
      editorRef.current?.commands.clearContent()
      syncValue("")
      setAttachments([])
    } catch {
      return
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <div className="flex w-full flex-col gap-3">
      <div className="flex w-full flex-col gap-2.5 rounded-[20px] border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-[18px] py-[14px]">
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 border-b border-[hsl(var(--border))] pb-3">
            {attachments.map((attachment) => (
              <div
                key={attachment.id}
                className="flex max-w-full items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--accent))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))]"
              >
                <span className="truncate">{attachment.name}</span>
                <span className="shrink-0 text-[hsl(var(--muted-foreground))]">{formatFileSize(attachment.size)}</span>
                <button
                  type="button"
                  onClick={() =>
                    setAttachments((current) =>
                      current.filter((item) => item.id !== attachment.id),
                    )
                  }
                  className="flex h-4 w-4 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                  aria-label={`移除 ${attachment.name}`}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}

        <EditorContent editor={editor} className="w-full bg-transparent" />

        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              tabIndex={-1}
              aria-hidden="true"
              multiple
              onChange={(event) => {
                const files = event.target.files
                if (files?.length) {
                  void appendFiles(files)
                }
                event.target.value = ""
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isSubmitting}
              className="flex items-center justify-center gap-1 rounded-lg p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--muted-foreground))]"
            >
              <Paperclip size={18} aria-hidden="true" />
              <span className="text-xs">附件</span>
            </button>

            <button
              type="button"
              onClick={() => setIsPlanningMode((current) => !current)}
              aria-pressed={isPlanningMode}
              disabled={isSubmitting}
              className={`flex items-center gap-1.5 rounded-lg px-2.5 py-[5px] text-xs font-medium transition-colors ${
                isPlanningMode
                  ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                  : "bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
              }`}
            >
              <Lightbulb size={14} className="text-[#F97316]" aria-hidden="true" />
              <span>规划模式</span>
            </button>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1 rounded-lg px-2.5 py-[5px] text-[hsl(var(--muted-foreground))]">
              <Sparkles size={14} aria-hidden="true" />
              <span className="text-xs">MiniMax</span>
            </div>

            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={(!draft.trim() && attachments.length === 0) || isSubmitting}
              className="flex h-[34px] w-[34px] items-center justify-center rounded-full bg-[#A855F7] text-[hsl(var(--background))] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ArrowUp size={18} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      <div className="flex w-full flex-wrap items-center justify-center gap-x-4 gap-y-2">
        <ShortcutHint trigger="Enter" label="发送" />
        <ShortcutHint trigger="@" label="引用文件" />
        <ShortcutHint trigger="/" label="技能" />
      </div>
    </div>
  )
}
