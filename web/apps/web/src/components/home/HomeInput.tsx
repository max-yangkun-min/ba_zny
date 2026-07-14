import {
  ATTACHMENT_SIZE_LIMIT_BYTES,
  FileSizeLimitDialog,
  ModelSelector,
  ThinkingToggle,
  SkillCompletionMenu,
  SkillMention,
  formatFileSize,
  skillDisplayName,
  skillMentionSuggestionKey,
  splitFilesBySize,
  skillsApi,
  type OversizedFileInfo,
  transformSlashCommand,
  useRuntimeFeaturesStore,
  useTiptapVoiceInput,
  VoiceWaveform,
  type VoiceInputError,
  type SkillCompletionMenuRef,
  type SkillSuggestionItem,
  useInputHistory,
  useModelConfig,
  usePreferredModel,
  useResolvedModel,
  useThinkingPreference,
  type QuickScenario,
} from "@blade-hq/agent-kit/react"
import Placeholder from "@tiptap/extension-placeholder"
import { EditorContent, type Editor as TiptapEditor, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import {
  type SuggestionKeyDownProps,
  type SuggestionProps,
  exitSuggestion,
} from "@tiptap/suggestion"
import {
  ArrowUp,
  CircleHelp,
  Code2,
  Computer,
  FolderUp,
  Lightbulb,
  Mic,
  MicOff,
  Paperclip,
  Plus,
  Sparkles,
  X,
} from "lucide-react"
import * as Tooltip from "@radix-ui/react-tooltip"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { toast } from "sonner"
import { useConfigStore } from "../../stores/config-store"

interface HomeInputProps {
  onSend: (
    text: string,
    attachments: HomeAttachment[],
    isPlanningMode: boolean,
    isAppDevMode: boolean,
    selectedScenario: QuickScenario | null,
    model: string | null,
    thinkingEnabled?: boolean,
    onUploadProgress?: (progress: number) => void,
  ) => Promise<void> | void
  value?: string
  onValueChange?: (text: string) => void
  isAppDevMode?: boolean
  onClearAppDevMode?: () => void
  selectedScenario?: QuickScenario | null
  onClearSelectedScenario?: () => void
}

type FileAttachment = {
  id: string
  kind: "file"
  name: string
  size: number
  mimeType: string
  file: File
}

export type HomeAttachment = FileAttachment

interface EditorJSON {
  type?: string
  text?: string
  attrs?: Record<string, unknown>
  content?: EditorJSON[]
}

function showVoiceInputErrorToast(error: VoiceInputError) {
  toast.error(error.title, {
    description: error.description,
    duration: error.description ? 15000 : undefined,
  })
}

function getUploadFileName(file: File) {
  return file.webkitRelativePath || file.name || "未命名文件"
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

export function HomeInput({
  onSend,
  value,
  onValueChange,
  isAppDevMode = false,
  onClearAppDevMode,
  selectedScenario = null,
  onClearSelectedScenario,
}: HomeInputProps) {
  const [uncontrolledValue, setUncontrolledValue] = useState("")
  const [attachments, setAttachments] = useState<HomeAttachment[]>([])
  const [oversizedFiles, setOversizedFiles] = useState<OversizedFileInfo[]>([])
  const [isPlanningMode, setIsPlanningMode] = useState(false)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<number | null>(null)
  const { isLoading: isModelLoading } = useModelConfig()
  const { setPreferredModel } = usePreferredModel()
  const { thinkingEnabled, thinkingPreference, setThinkingEnabled } =
    useThinkingPreference()
  const {
    resolvedModel: selectedModel,
    hasAvailableModel,
    thinkingAvailable,
  } = useResolvedModel()
  const persistentDefault = useConfigStore((state) => state.persistentDefault)
  const setPersistentDefault = useConfigStore((state) => state.setPersistentDefault)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const actionMenuRef = useRef<HTMLDetailsElement>(null)
  const editorRef = useRef<TiptapEditor | null>(null)
  const isControlled = value !== undefined
  const draft = value ?? uncontrolledValue
  const [editorText, setEditorText] = useState(draft)
  const inputHistory = useInputHistory("home")
  const syncValue = (nextValue: string) => {
    setEditorText(nextValue)
    if (!isControlled) {
      setUncontrolledValue(nextValue)
    }
    onValueChange?.(nextValue)
  }

  const appendFiles = async (files: FileList | File[]) => {
    const { accepted, rejected } = splitFilesBySize(files, ATTACHMENT_SIZE_LIMIT_BYTES)

    if (rejected.length > 0) {
      setOversizedFiles(rejected)
    }

    if (accepted.length === 0) {
      return
    }

    const nextAttachments = accepted.map(
      (file): HomeAttachment => {
        const name = getUploadFileName(file)
        const id = `${name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`
        return {
          id,
          kind: "file",
          name,
          size: file.size,
          mimeType: file.type,
          file,
        }
      },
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
                type: "skill" as const,
                skillId: item.skill_id,
                displayName: item.display_name,
                description: item.description,
                local: item.local,
              }))
            } catch {
              return []
            }
          },
          command: ({ editor: suggestionEditor, props, range }) => {
            const item = props as unknown as SkillSuggestionItem
            if (item.type !== "skill") {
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

  useEffect(() => {
    const closeActionMenu = (event: PointerEvent) => {
      const menu = actionMenuRef.current
      if (!menu?.open || !event.target || menu.contains(event.target as Node)) {
        return
      }
      menu.removeAttribute("open")
    }

    const closeActionMenuOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        actionMenuRef.current?.removeAttribute("open")
      }
    }

    document.addEventListener("pointerdown", closeActionMenu)
    document.addEventListener("keydown", closeActionMenuOnEscape)
    return () => {
      document.removeEventListener("pointerdown", closeActionMenu)
      document.removeEventListener("keydown", closeActionMenuOnEscape)
    }
  }, [])

  // ASR 语音输入
  const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}
  const asrEnabled = useRuntimeFeaturesStore((s) => s.asrEnabled)
  const voice = useTiptapVoiceInput({
    editorRef,
    workletUrl: `${viteEnv.BASE_URL ?? "/"}asr/pcm-worklet.js`,
    onError: showVoiceInputErrorToast,
  })
  const { isRecording, level: voiceLevel } = voice
  const handleMicDisabledClick = () =>
    toast.info("语音输入功能未开启，请在后端 .env 配置 ASR_API_KEY")

  const handleSend = async () => {
    if (isSubmitting || isModelLoading) {
      return
    }

    const json = editorRef.current?.getJSON() as EditorJSON | undefined
    const rawText = json ? serializeEditorContent(json) : draft
    const skillName = findLeadingSkillMention(json)
    const text = (skillName ? transformSlashCommand(skillName, rawText) : rawText).trim()

    if (!text && attachments.length === 0) {
      return
    }
    if (!hasAvailableModel) {
      toast.error("没有可用模型，请检查模型服务配置")
      return
    }

    setIsSubmitting(true)
    setUploadProgress(attachments.length > 0 ? 0 : null)
    try {
      await onSend(
        text,
        attachments,
        isPlanningMode,
        isAppDevMode,
        selectedScenario,
        selectedModel || null,
        thinkingAvailable ? (thinkingPreference ?? undefined) : undefined,
        (progress) => setUploadProgress(progress),
      )
      if (text) {
        inputHistory.addEntry(text)
      }
      editorRef.current?.commands.clearContent()
      syncValue("")
      setAttachments([])
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : "发送失败，请稍后重试"
      toast.error(message)
      return
    } finally {
      setIsSubmitting(false)
      setUploadProgress(null)
    }
  }

  return (
    <>
      <div className="flex w-full flex-col gap-3">
        <div
          className={`flex w-full flex-col gap-2.5 rounded-[20px] border bg-[hsl(var(--background))] px-[18px] py-[14px] transition-[box-shadow,border-color] duration-300 ${
            isRecording
              ? "border-emerald-400/70! shadow-[0_0_0_3px_rgba(52,211,153,0.18),0_0_24px_rgba(52,211,153,0.28)]"
              : "border-[hsl(var(--border))]"
          }`}
        >
        {!isModelLoading && !hasAvailableModel ? (
          <div className="rounded-lg border border-[hsl(var(--destructive))]/30 bg-[hsl(var(--destructive))]/8 px-3 py-2 text-xs text-[hsl(var(--destructive))]">
            没有可用模型，请检查模型服务配置
          </div>
        ) : null}
        {attachments.length > 0 && (
          <div className="flex flex-col gap-2 border-b border-[hsl(var(--border))] pb-3">
            <div className="flex flex-wrap gap-2">
              {attachments.map((attachment) => (
                <div
                  key={attachment.id}
                  className="flex max-w-full items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--accent))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))]"
                >
                  <span className="truncate">{attachment.name}</span>
                  <span className="shrink-0 text-[hsl(var(--muted-foreground))]">{formatFileSize(attachment.size)}</span>
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() =>
                      setAttachments((current) =>
                        current.filter((item) => item.id !== attachment.id),
                      )
                    }
                    className="flex h-4 w-4 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
                    aria-label={`移除 ${attachment.name}`}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </div>
            {uploadProgress !== null ? (
              <output aria-live="polite" className="rounded-md bg-[hsl(var(--muted))]/40 px-2 py-1.5">
                <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
                  <span>正在上传附件</span>
                  <span className="font-mono tabular-nums">{Math.round(uploadProgress * 100)}%</span>
                </div>
                <div className="h-1 overflow-hidden rounded-full bg-[hsl(var(--muted))]">
                  <div
                    className="h-full rounded-full bg-[hsl(var(--primary))] transition-[width]"
                    style={{ width: `${Math.round(uploadProgress * 100)}%` }}
                  />
                </div>
              </output>
            ) : null}
          </div>
        )}

        <EditorContent editor={editor} className="w-full bg-transparent" />

        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept="*/*"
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
            <input
              ref={folderInputRef}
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
              // biome-ignore lint/suspicious/noExplicitAny: webkitdirectory is a non-standard HTML attribute
              {...({ webkitdirectory: "" } as any)}
            />
            <details ref={actionMenuRef} className="group relative">
              <summary
                aria-label="添加内容"
                title="添加内容"
                className="flex h-[34px] w-[34px] cursor-pointer list-none items-center justify-center rounded-lg border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))] [&::-webkit-details-marker]:hidden"
              >
                <Plus size={16} aria-hidden="true" />
              </summary>
              <div className="absolute bottom-full left-0 z-30 mb-2 min-w-36 overflow-visible rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 text-xs text-[hsl(var(--popover-foreground))] shadow-lg">
                <button
                  type="button"
                  onClick={() => {
                    actionMenuRef.current?.removeAttribute("open")
                    fileInputRef.current?.click()
                  }}
                  disabled={isSubmitting}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Paperclip size={14} aria-hidden="true" />
                  上传文件
                </button>
                <button
                  type="button"
                  onClick={() => {
                    actionMenuRef.current?.removeAttribute("open")
                    folderInputRef.current?.click()
                  }}
                  disabled={isSubmitting}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <FolderUp size={14} aria-hidden="true" />
                  上传文件夹
                </button>
                <button
                  type="button"
                  onClick={() => {
                    actionMenuRef.current?.removeAttribute("open")
                    setIsPlanningMode((current) => !current)
                  }}
                  aria-pressed={isPlanningMode}
                  disabled={isSubmitting}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Lightbulb size={14} className="text-[#F97316]" aria-hidden="true" />
                  {isPlanningMode ? "关闭规划模式" : "开启规划模式"}
                </button>
                {thinkingAvailable ? (
                  <ThinkingToggle
                    enabled={thinkingEnabled}
                    onChange={setThinkingEnabled}
                    disabled={isSubmitting}
                  />
                ) : null}
                <button
                  type="button"
                  onClick={() => {
                    actionMenuRef.current?.removeAttribute("open")
                    void setPersistentDefault(!persistentDefault)
                  }}
                  aria-pressed={!persistentDefault}
                  disabled={isSubmitting}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Computer size={14} className="text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
                  {persistentDefault ? "切换为临时会话" : "切换为持久会话"}
                </button>
                <div className="flex items-center gap-2 px-3 py-2">
                  <Sparkles size={14} aria-hidden="true" />
                  <span className="shrink-0">模型</span>
                  <ModelSelector
                    value={selectedModel}
                    onValueChange={(model) => {
                      setPreferredModel(model)
                    }}
                    disabled={isSubmitting}
                    compact
                    placement="top"
                  />
                </div>
              </div>
            </details>

            {isAppDevMode && (
              <div className="flex items-center gap-1 rounded-lg bg-cyan-500/12 px-2.5 py-[5px] text-xs font-medium text-cyan-700 dark:text-cyan-300">
                <Code2 size={13} aria-hidden="true" />
                <span>软件工厂</span>
                <button
                  type="button"
                  onClick={onClearAppDevMode}
                  className="ml-0.5 rounded transition-colors hover:text-cyan-800 dark:hover:text-cyan-200"
                  aria-label="取消软件工厂模式"
                >
                  <X size={11} />
                </button>
              </div>
            )}

            {selectedScenario && (
              <div className="flex items-center gap-1 rounded-lg bg-[hsl(var(--accent))] px-2.5 py-[5px] text-xs font-medium text-[hsl(var(--foreground))]">
                <span>{selectedScenario.name}</span>
                <button
                  type="button"
                  onClick={onClearSelectedScenario}
                  className="ml-0.5 rounded transition-colors hover:text-[hsl(var(--muted-foreground))]"
                  aria-label="取消自定义场景"
                >
                  <X size={11} />
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {!persistentDefault && (
              <div className="flex items-center gap-1 rounded-lg bg-[hsl(var(--muted))]/60 px-2.5 py-[5px] text-xs font-medium text-[hsl(var(--muted-foreground))]">
                <Computer size={13} aria-hidden="true" />
                <span>临时会话</span>
                <button
                  type="button"
                  onClick={() => void setPersistentDefault(true)}
                  className="ml-0.5 rounded transition-colors hover:text-[hsl(var(--foreground))]"
                  aria-label="切换回持久会话"
                >
                  <X size={11} />
                </button>
              </div>
            )}
            <Tooltip.Provider delayDuration={150}>
              <Tooltip.Root>
                <Tooltip.Trigger asChild>
                  <button
                    type="button"
                    aria-label="查看输入提示"
                    className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-lg text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
                  >
                    <CircleHelp size={14} aria-hidden="true" />
                  </button>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content
                    side="top"
                    align="end"
                    sideOffset={8}
                    className="z-50 min-w-40 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-3 py-2 text-left text-[11px] leading-5 text-[hsl(var(--popover-foreground))] shadow-lg"
                  >
                    Enter 发送
                    <br />/ 调用技能
                    <br />@ 引用文件
                    <Tooltip.Arrow className="fill-[hsl(var(--popover))]" />
                  </Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            </Tooltip.Provider>
            <button
              type="button"
              onClick={asrEnabled ? voice.toggle : handleMicDisabledClick}
              disabled={isSubmitting}
              aria-label={
                !asrEnabled ? "语音输入未开启" : isRecording ? "停止语音输入" : "开始语音输入"
              }
              title={!asrEnabled ? "语音输入未开启" : isRecording ? "停止语音输入" : "语音输入"}
              className={`flex items-center justify-center rounded-full border transition-[width,height,border-color,background-color,color,box-shadow] duration-300 disabled:cursor-not-allowed disabled:opacity-50 ${
                !asrEnabled
                  ? "h-[34px] w-[34px] border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))]/50 hover:text-[hsl(var(--muted-foreground))]"
                  : isRecording
                    ? "h-11 w-11 border-emerald-400/80! bg-emerald-400/15 text-emerald-400 shadow-[0_0_0_3px_rgba(52,211,153,0.2),0_0_16px_rgba(52,211,153,0.35)]"
                    : "h-[34px] w-[34px] border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              {!asrEnabled ? (
                <MicOff size={16} aria-hidden="true" />
              ) : isRecording ? (
                <VoiceWaveform level={voiceLevel} size={22} />
              ) : (
                <Mic size={16} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              onClick={() => void handleSend()}
              disabled={
                (!editorText.trim() && attachments.length === 0) ||
                isSubmitting ||
                isModelLoading ||
                isRecording
              }
              title={!isModelLoading && !hasAvailableModel ? "没有可用模型，请检查模型服务配置" : "发送"}
              className="flex h-[34px] w-[34px] items-center justify-center rounded-full bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <ArrowUp size={18} aria-hidden="true" />
            </button>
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
