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
}: Props) {
  const [input, setInput] = useState("")
  const [imageUrls, setImageUrls] = useState<string[]>([])
  const [dragging, setDragging] = useState(false)
  const [isEditorFocused, setIsEditorFocused] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const editorRef = useRef<TiptapEditor | null>(null)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const rewindDraft = useSessionStore((state) =>
    activeSessionId ? state.rewindDrafts[activeSessionId] : undefined,
  )
  const setRewindDraft = useSessionStore((state) => state.setRewindDraft)
  const getSessionId = useEffectEvent(() => activeSessionId)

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
    isStreaming,
    imageUrls,
    onSend,
  }))

  const syncEditorState = (editorInstance: TiptapEditor) => {
    const value = getEditorText(editorInstance)
    setInput(value)
  }

  const resetComposer = () => {
    editorRef.current?.commands.clearContent()
    setInput("")
    setImageUrls([])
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
            const json = editorRef.current?.getJSON()
            const rawText = serializeEditorContent(json)
            const skillName = findLeadingSkillMention(json)
            const text = skillName ? transformSlashCommand(skillName, rawText) : rawText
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
    setRewindDraft(activeSessionId, null)
  }, [activeSessionId, editor, rewindDraft, setRewindDraft])

  const handleSubmit = () => {
    const json = editor?.getJSON()
    const rawText = serializeEditorContent(json)
    const skillName = findLeadingSkillMention(json)
    const text = skillName ? transformSlashCommand(skillName, rawText) : rawText
    const payload = buildMessageContent(text, imageUrls)
    if ((typeof payload === "string" ? !payload.trim() : payload.length === 0) || isStreaming) {
      return
    }
    onSend(payload)
    resetComposer()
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
