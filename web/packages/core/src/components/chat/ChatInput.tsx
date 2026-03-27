import { EditorContent, type Editor as TiptapEditor, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import {
  type SuggestionKeyDownProps,
  type SuggestionProps,
  exitSuggestion,
} from "@tiptap/suggestion"
import { ImagePlus, Lightbulb, Send, Square, X } from "lucide-react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { useSkills } from "../../hooks/use-skills"
import { buildMessageContent, transformSlashCommand } from "../../lib/chat"
import type { MessageContent } from "../../schemas/message"
import type { SkillSummary } from "../../schemas/skill"
import type { SessionMode } from "../../stores/session-store"
import { useSessionStore } from "../../stores/session-store"
import {
  FileCompletionMenu,
  type FileCompletionMenuProps,
  type FileCompletionMenuRef,
  getFileSuggestionItems,
} from "./FileCompletionMenu"
import { SlashCommandMenu, filterSkills } from "./SlashCommandMenu"
import {
  FileMention,
  type FileSuggestionItem,
  fileMentionSuggestionKey,
} from "./extensions/file-mention"

interface Props {
  onSend: (message: MessageContent) => void
  onStop: () => void
  isStreaming: boolean
  mode?: SessionMode
  onToggleMode?: () => void
}

interface EditorJSON {
  type?: string
  text?: string
  attrs?: Record<string, unknown>
  content?: EditorJSON[]
}

function getEditorText(editor: TiptapEditor | null) {
  return editor?.getText({ blockSeparator: "\n" }) ?? ""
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

  const children = (node.content ?? []).map((child: EditorJSON) => serializeEditorContent(child))

  if (node.type === "doc") {
    return children.join("\n")
  }

  return children.join("")
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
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
}: Props) {
  const [input, setInput] = useState("")
  const [imageUrls, setImageUrls] = useState<string[]>([])
  const [dragging, setDragging] = useState(false)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [activeSkill, setActiveSkill] = useState<string | null>(null)
  const [isEditorFocused, setIsEditorFocused] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const { data: skills } = useSkills()
  const editorRef = useRef<TiptapEditor | null>(null)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const rewindDraft = useSessionStore((state) =>
    activeSessionId ? state.rewindDrafts[activeSessionId] : undefined,
  )
  const setRewindDraft = useSessionStore((state) => state.setRewindDraft)
  const getSessionId = useEffectEvent(() => activeSessionId)

  const slashMatch = input.match(/^\/(\S*)$/)
  const showMenu = slashMatch !== null && !isStreaming
  const slashQuery = slashMatch?.[1] ?? ""
  const filteredSkills = showMenu ? filterSkills(skills, slashQuery) : []

  const appendFiles = async (files: FileList | File[]) => {
    const nextUrls: string[] = []
    for (const file of Array.from(files)) {
      if (!file.type.startsWith("image/")) continue
      if (file.size > 5 * 1024 * 1024) continue
      nextUrls.push(
        await new Promise<string>((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result ?? ""))
          reader.onerror = () => reject(reader.error)
          reader.readAsDataURL(file)
        }),
      )
    }
    if (nextUrls.length > 0) {
      setImageUrls((prev) => [...prev, ...nextUrls])
    }
  }

  const stableAppendFiles = useEffectEvent((files: FileList | File[]) => appendFiles(files))

  const getEditorState = useEffectEvent(() => ({
    showMenu,
    filteredSkills,
    selectedIndex,
    isStreaming,
    activeSkill,
    imageUrls,
    onSend,
  }))

  const syncEditorState = (editorInstance: TiptapEditor) => {
    const value = getEditorText(editorInstance)
    setInput(value)
    setSelectedIndex(0)
    const currentActiveSkill = getEditorState().activeSkill
    if (
      currentActiveSkill &&
      !new RegExp(`^/${escapeRegExp(currentActiveSkill)}(?:\\s|$)`).test(value)
    ) {
      setActiveSkill(null)
    }
  }

  const resetComposer = () => {
    editorRef.current?.commands.clearContent()
    setInput("")
    setImageUrls([])
    setSelectedIndex(0)
    setActiveSkill(null)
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
          "min-h-[40px] max-h-[240px] overflow-y-auto px-4 py-3 text-sm leading-relaxed text-[hsl(var(--foreground))] focus:outline-none [&_.file-mention-pill]:inline-flex [&_.file-mention-pill]:items-center [&_.file-mention-pill]:rounded-full [&_.file-mention-pill]:bg-[hsl(var(--accent))] [&_.file-mention-pill]:px-2 [&_.file-mention-pill]:py-0.5 [&_.file-mention-pill]:font-medium [&_.file-mention-pill]:text-[hsl(var(--primary))] [&_.file-mention-pill]:select-none [&_.file-mention-pill]:whitespace-nowrap [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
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

          if (state.showMenu && state.filteredSkills.length > 0) {
            if (event.key === "ArrowDown") {
              event.preventDefault()
              setSelectedIndex((prev) => (prev + 1) % state.filteredSkills.length)
              return true
            }
            if (event.key === "ArrowUp") {
              event.preventDefault()
              setSelectedIndex(
                (prev) => (prev - 1 + state.filteredSkills.length) % state.filteredSkills.length,
              )
              return true
            }
            if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
              event.preventDefault()
              const skill = state.filteredSkills[state.selectedIndex]
              if (skill) {
                const skillValue = `/${skill.name} `
                editorRef.current?.commands.setContent(skillValue)
                editorRef.current?.commands.focus("end")
                setInput(skillValue)
                setActiveSkill(skill.name)
                setSelectedIndex(0)
              }
              return true
            }
            if (event.key === "Escape") {
              event.preventDefault()
              resetComposer()
              return true
            }
          }

          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault()
            if (state.isStreaming) {
              return true
            }
            const rawText = serializeEditorContent(editorRef.current?.getJSON())
            const text = state.activeSkill
              ? transformSlashCommand(state.activeSkill, rawText)
              : rawText
            const payload = buildMessageContent(text, state.imageUrls)
            if (
              (typeof payload === "string" ? !payload.trim() : payload.length === 0) ||
              state.isStreaming
            ) {
              return true
            }
            state.onSend(payload)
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
    setActiveSkill(null)
    setSelectedIndex(0)
    setRewindDraft(activeSessionId, null)
  }, [activeSessionId, editor, rewindDraft, setRewindDraft])

  const handleSubmit = () => {
    const rawText = serializeEditorContent(editor?.getJSON())
    const text = activeSkill ? transformSlashCommand(activeSkill, rawText) : rawText
    const payload = buildMessageContent(text, imageUrls)
    if ((typeof payload === "string" ? !payload.trim() : payload.length === 0) || isStreaming) {
      return
    }
    onSend(payload)
    resetComposer()
  }

  const handleSelectSkill = (skill: SkillSummary) => {
    const skillValue = `/${skill.name} `
    editor?.commands.setContent(skillValue)
    editor?.commands.focus("end")
    setInput(skillValue)
    setActiveSkill(skill.name)
    setSelectedIndex(0)
  }

  const removeImage = (url: string) => {
    setImageUrls((prev) => prev.filter((item) => item !== url))
  }

  const isPlanning = mode === "planning"
  const placeholder = isPlanning ? "规划进行中... 可输入补充需求或等待完成" : "输入消息..."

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
            void appendFiles(event.dataTransfer.files)
          }}
        >
          {showMenu && filteredSkills.length > 0 && (
            <SlashCommandMenu
              skills={filteredSkills}
              query={slashQuery}
              selectedIndex={selectedIndex}
              onSelect={handleSelectSkill}
            />
          )}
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
            {imageUrls.length > 0 && (
              <div className="grid grid-cols-3 gap-2 border-b border-[hsl(var(--border))] px-3 py-3">
                {imageUrls.map((url) => (
                  <div
                    key={url}
                    className="relative overflow-hidden rounded-xl border border-[hsl(var(--border))]"
                  >
                    <img src={url} alt="图片预览" className="h-24 w-full object-cover" />
                    <button
                      type="button"
                      onClick={() => removeImage(url)}
                      aria-label="移除图片"
                      className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white"
                    >
                      <X size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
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
                  accept="image/*"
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
                  className="flex h-7 items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2 text-[10px] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]"
                >
                  <ImagePlus size={12} />
                  <span>图片</span>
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
                  disabled={!input.trim() && imageUrls.length === 0}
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
