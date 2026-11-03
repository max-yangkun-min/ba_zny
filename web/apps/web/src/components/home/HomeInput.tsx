import { PluginMention, isPluginSuggestionItem, getPluginSuggestionItems, collectMessageMentions } from "@blade-hq/agent-react/rich-input"
import type { TopicAssetRef } from "@blade-hq/agent-client"
import { TopicAssetMention, isTopicAssetSuggestionItem, getTopicAssetSuggestionItems, collectTopicAssetMentions, retainTopicAssetMentions } from "@blade-hq/agent-react/rich-input"
import {
  ATTACHMENT_SIZE_LIMIT_BYTES,
  FileCompletionMenu,
  installSuggestionOutsideDismiss,
  FileMention,
  FileSizeLimitDialog,
  ModelSelector,
  ReasoningModeSelect,
  PlanningToggle,
  SkillCompletionMenu,
  SkillMention,
  fileMentionSuggestionKey,
  formatFileSize,
  getSlashSuggestions,
  getUserHomeSuggestionItems,
  skillDisplayName,
  skillMentionSuggestionKey,
  splitFilesBySize,
  type FileCompletionMenuProps,
  type FileCompletionMenuRef,
  type MentionSuggestionItem,
  type OversizedFileInfo,
  useRuntimeFeaturesStore,
  useTiptapVoiceInput,
  VoiceWaveform,
  type VoiceInputError,
  type SkillCompletionMenuRef,
  type SkillSuggestionItem,
  useInputHistory,
  useModelConfig,
  usePreferredModel,
  useReasoningLevelPreference,
  useResolvedModel,
  useBladeClient,
  useVoiceInput,
  serializeEditorContent,
  type EditorJSON,
} from "@/agent"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@blade-hq/ui/composites/select"
import Placeholder from "@tiptap/extension-placeholder"
import { EditorContent, type Editor as TiptapEditor, useEditor } from "@tiptap/react"
import StarterKit from "@tiptap/starter-kit"
import { Popover as PopoverPrimitive } from "radix-ui"
import {
  type SuggestionKeyDownProps,
  type SuggestionProps,
  exitSuggestion,
} from "@tiptap/suggestion"
import {
  ArrowUp,
  Code2,
  FolderUp,
  Folder,
  Settings2,
  Lightbulb,
  Mic,
  Paperclip,
  Plus,
  Sparkles,
  X,
} from "lucide-react"
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { useQuery } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  ComposerAttachmentViewport,
  ConnectButton,
  InputActionSubmenu,
  SkillActionMenu,
  gateSendWhileModelLoading,
  useReferenceCandidates,
  useDismissSkillSuggestionsOnModeChange,
} from "@blade-hq/agent-react/rich-input"
import { CreateAnonymousSessionButton } from "./CreateAnonymousSessionButton"
import { usePendingConnectorsStore } from "./pending-connectors"
import type { CreateSessionOutcome } from "./use-create-session"
import { useLocation, useSearch } from "wouter"
import { useRenderModeStore } from "../../stores/render-mode-store"

interface HomeInputProps {
  onSend: (
    text: string,
    attachments: HomeAttachment[],
    isPlanningMode: boolean,
    isAppDevMode: boolean,
    model: string | null,
    thinkingEnabled?: boolean,
    reasoningLevel?: string,
    onUploadProgress?: (progress: number) => void,
    extras?: HomeSendExtras,
  ) => Promise<CreateSessionOutcome | undefined> | undefined
  value?: string
  onValueChange?: (text: string) => void
  isAppDevMode?: boolean
  onClearAppDevMode?: () => void
  lite?: boolean
  fixedTopicId?: string
  insertion?: { text?: string; asset?: TopicAssetRef } | null
  onInsertionConsumed?: () => void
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

export interface HomeSendExtras {
  refs?: import("@blade-hq/agent-client").MessageRef[]
  topicAssetRefs?: TopicAssetRef[]
  chatGroupId?: string
}

const BASE_PLACEHOLDER = "描述你想完成的任务...  @引用文件或知识库，/调用技能"
const PLANNING_PLACEHOLDER = "规划模式：先描述你的目标，我会先帮你梳理计划再执行"

export function HomeInput({
  onSend,
  value,
  onValueChange,
  isAppDevMode = false,
  onClearAppDevMode,
  lite = false,
  fixedTopicId,
  insertion,
  onInsertionConsumed,
}: HomeInputProps) {
  const [uncontrolledValue, setUncontrolledValue] = useState("")
  const [attachments, setAttachments] = useState<HomeAttachment[]>([])
  const [oversizedFiles, setOversizedFiles] = useState<OversizedFileInfo[]>([])
  const [isPlanningMode, setIsPlanningMode] = useState(false)
  const client = useBladeClient()
  const [selectedTopicId, setSelectedTopicId] = useState("")
  const topicId = isAppDevMode ? "" : (fixedTopicId ?? selectedTopicId)
  const topics = useQuery({ queryKey: ["chat-groups"], refetchOnWindowFocus: true, queryFn: () => client.chatGroups.list(), enabled: !isAppDevMode && fixedTopicId === undefined })
  const getTopicSuggestions = useEffectEvent((query: string) => getTopicAssetSuggestionItems(client, topicId, query))
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [uploadProgress, setUploadProgress] = useState<number | null>(null)
  const { isLoading: isModelLoading } = useModelConfig()
  const { setPreferredModel } = usePreferredModel()
  const {
    resolvedModel: selectedModel,
    hasAvailableModel,
    thinkingAvailable,
    reasoningLevels,
    defaultReasoningLevel,
    modelAvailabilityMessage,
  } = useResolvedModel()
  const { reasoningLevelPreference, setReasoningLevelPreference } =
    useReasoningLevelPreference(selectedModel)
  const selectedReasoningLevel =
    (reasoningLevelPreference && reasoningLevels.includes(reasoningLevelPreference)
      ? reasoningLevelPreference
      : "") ||
    (reasoningLevels.includes(defaultReasoningLevel)
      ? defaultReasoningLevel
      : reasoningLevels[0] || "")
  const pendingPlugins = usePendingConnectorsStore((state) => state.pendingPlugins)
  useEffect(() => {
    if (isAppDevMode) return
    let current = true
    const token = client.token
    const sync = () => {
      if (client.token !== token) return
      const catalog = client.plugins.getCatalogSnapshot()
      if (current && catalog) usePendingConnectorsStore.getState().syncDefaultPlugins(catalog)
    }
    const unsubscribe = client.plugins.subscribeCatalog(sync)
    void client.plugins.ensureCatalog().then(sync).catch(() => {})
    return () => { current = false; unsubscribe() }
  }, [client, client.token, isAppDevMode])
  const referenceCandidates = useReferenceCandidates(
    () => [client, client.token, usePendingConnectorsStore.getState().pendingPlugins, topicId],
    {
      plugins: isAppDevMode ? undefined : (query) => getPluginSuggestionItems(client, null, query, usePendingConnectorsStore.getState().pendingPlugins.map((plugin) => plugin.name)),
      topics: getTopicSuggestions,
      files: (query) => getUserHomeSuggestionItems(client, query),
    },
  )

  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const placeholderRef = useRef(BASE_PLACEHOLDER)
  const [actionMenuOpen, setActionMenuOpen] = useState(false)
  const [isEditorFocused, setIsEditorFocused] = useState(false)
  const editorRef = useRef<TiptapEditor | null>(null)
  const isControlled = value !== undefined
  const draft = value ?? uncontrolledValue
  const [editorText, setEditorText] = useState(draft)
  const inputHistory = useInputHistory("home", client)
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
    topicId: topicId || null,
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
        link: false,
        listItem: false,
        orderedList: false,
      }),
      Placeholder.configure({
        placeholder: () => placeholderRef.current,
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
                  scope="userHome"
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
                referenceCandidates.cancel()
                menuRef.current = null
                removeOutsideDismiss?.()
                removeOutsideDismiss = null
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
      PluginMention,
      TopicAssetMention,
      SkillMention.configure({
        suggestion: {
          char: "/",
          pluginKey: skillMentionSuggestionKey,
          items: ({ query }) =>
            getSlashSuggestions(query, {
              client,
              sessionId: null,
              renderMode: useRenderModeStore.getState().renderMode,
            }),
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
    onFocus: () => setIsEditorFocused(true),
    onBlur: () => setIsEditorFocused(false),
    editorProps: {
      attributes: {
        "aria-label": "输入任务",
        class:
          "min-h-[48px] max-h-[240px] w-full overflow-y-auto text-[15px] leading-[1.55] text-foreground outline-none [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_p.is-editor-empty:first-child::before]:pointer-events-none [&_p.is-editor-empty:first-child::before]:float-left [&_p.is-editor-empty:first-child::before]:h-0 [&_p.is-editor-empty:first-child::before]:content-[attr(data-placeholder)] [&_p.is-editor-empty:first-child::before]:text-muted-foreground/60 [&_.file-mention-pill]:inline-flex [&_.file-mention-pill]:items-center [&_.file-mention-pill]:rounded-full [&_.file-mention-pill]:bg-accent [&_.file-mention-pill]:px-2 [&_.file-mention-pill]:py-0.5 [&_.file-mention-pill]:font-medium [&_.file-mention-pill]:text-primary [&_.file-mention-pill]:select-none [&_.file-mention-pill]:whitespace-nowrap [&_.skill-mention-pill]:inline-flex [&_.skill-mention-pill]:items-center [&_.skill-mention-pill]:rounded-full [&_.skill-mention-pill]:bg-muted [&_.skill-mention-pill]:px-2 [&_.skill-mention-pill]:py-0.5 [&_.skill-mention-pill]:font-medium [&_.skill-mention-pill]:text-muted-foreground [&_.skill-mention-pill]:select-none [&_.skill-mention-pill]:whitespace-nowrap",
      },
      handleDOMEvents: {
        keydown: (_view, event) => {
          const state = getEditorState()
          const editorState = editorRef.current?.view.state

          if (
            editorState &&
            [skillMentionSuggestionKey, fileMentionSuggestionKey].some(
              (key) =>
                (key.getState(editorState) as { active?: boolean } | undefined)?.active,
            )
          ) {
            return false
          }

          if (!isKeyboardComposing(event) && event.key === "ArrowUp" && (state.draft.trim().length === 0 || state.isNavigatingHistory)) {
            const previousEntry = state.navigateUp(editorRef.current?.getJSON())
            if (!previousEntry) {
              return false
            }

            event.preventDefault()
            editorRef.current?.commands.setContent(retainTopicAssetMentions(previousEntry.document, state.topicId))
            editorRef.current?.commands.focus("end")
            return true
          }

          if (!isKeyboardComposing(event) && event.key === "ArrowDown") {
            const nextEntry = state.navigateDown()
            if (nextEntry == null) {
              return false
            }

            event.preventDefault()
            editorRef.current?.commands.setContent(retainTopicAssetMentions(nextEntry.document, state.topicId))
            editorRef.current?.commands.focus("end")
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

  const previousTopicId = useRef(topicId)
  useEffect(() => {
    if (!editor || previousTopicId.current === topicId) return
    previousTopicId.current = topicId
    const doc = editor.getJSON()
    if (collectTopicAssetMentions(doc).some((ref) => ref.topic_id !== topicId)) {
      editor.commands.setContent(retainTopicAssetMentions(doc, topicId || null))
    }
  }, [editor, topicId])

  useDismissSkillSuggestionsOnModeChange(editor)

  // 首屏占位符打字机效果（design.html 2.2 节：Manus 实测输入框占位符是逐字打出的，
  // 不是一次性闪现）。只在挂载后第一次播放一遍，之后规划模式切换文案仍然直接整句换，
  // 不重放——这只是"页面刚打开"那一下的入场效果，不是每次占位符变化都要打字。
  // Placeholder 扩展的装饰是 ProseMirror 插件 state 的纯函数（只认 doc/selection），
  // 改 ref 不会自己触发重渲染，必须每一步都 dispatch 一次空事务强制它重新算。
  const typewriterPlayedRef = useRef(false)
  // 挂载时 placeholderRef 的初值就是完整占位符（供已播放过/reduceMotion 场景直接展示），
  // 打字机要播放这条分支必须在浏览器画出第一帧之前把它清空并同步 dispatch 一次——
  // 用 useEffect 会等到首帧画完、下一个 interval tick 才清，导致完整句子先闪一下
  // 再"坍缩"成一个字符往下打，必须用 useLayoutEffect 抢在首帧绘制前完成。
  useLayoutEffect(() => {
    if (!editor) return
    if (isPlanningMode) {
      placeholderRef.current = PLANNING_PLACEHOLDER
      editor.view.dispatch(editor.state.tr)
      return
    }

    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches

    if (typewriterPlayedRef.current || reduceMotion) {
      placeholderRef.current = BASE_PLACEHOLDER
      editor.view.dispatch(editor.state.tr)
      return
    }
    typewriterPlayedRef.current = true

    const chars = Array.from(BASE_PLACEHOLDER)
    let revealed = 0
    placeholderRef.current = ""
    editor.view.dispatch(editor.state.tr)
    const timer = window.setInterval(() => {
      revealed += 1
      placeholderRef.current = chars.slice(0, revealed).join("")
      editor.view.dispatch(editor.state.tr)
      if (revealed >= chars.length) {
        window.clearInterval(timer)
      }
    }, 28)
    return () => window.clearInterval(timer)
  }, [editor, isPlanningMode])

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

  const consumedInsertion = useRef<typeof insertion>(null)
  useEffect(() => {
    if (!editor || !insertion || consumedInsertion.current === insertion) return
    consumedInsertion.current = insertion
    if (insertion.asset && collectTopicAssetMentions(editor.getJSON()).some((ref) => ref.topic_id === insertion.asset?.topic_id && ref.path === insertion.asset?.path)) {
      editor.commands.focus("end")
      onInsertionConsumed?.()
      return
    }
    const content = insertion.asset
      ? [{ type: "topicAssetMention", attrs: insertion.asset }, { type: "text", text: " " }]
      : [{ type: "paragraph", content: [{ type: "text", text: insertion.text || "" }] }]
    editor.chain().focus("end").insertContent(content).run()
    onInsertionConsumed?.()
  }, [editor, insertion, onInsertionConsumed])

  const search = useSearch()


  const libraryParam = new URLSearchParams(search).get("library")
  const libraryPrefillRef = useRef<string | null>(null)
  useEffect(() => {
    if (!editor || !libraryParam || !/^[1-9]\d*$/.test(libraryParam) || libraryPrefillRef.current === libraryParam) return
    libraryPrefillRef.current = libraryParam
    editor.chain().insertContentAt(0, [
      { type: "pluginMention", attrs: { provider: "plugin", plugin: "knowledge-library", server: "library",
        id: libraryParam, label: new URLSearchParams(search).get("library_name") || "知识库" } },
      { type: "text", text: " " },
    ]).focus("end").run()
  }, [editor, libraryParam, search])

  const skillParam = new URLSearchParams(search).get("skill")
  const skillPrefillStateRef = useRef<{ param: string; done: boolean } | null>(null)
  useEffect(() => {
    if (!editor || !skillParam) return
    if (skillPrefillStateRef.current?.param !== skillParam) {
      skillPrefillStateRef.current = { param: skillParam, done: false }
    }
    const state = skillPrefillStateRef.current
    if (state.done) return
    state.done = true
    const params = new URLSearchParams(search)
    editor
      .chain()
      .insertContentAt(0, [
        {
          type: "skillMention",
          attrs: {
            skillId: skillParam,
            displayName: params.get("skill_name") || skillParam,
            description: "",
            local: false,
            installed: params.get("installed") !== "0",
          },
        },
        { type: "text", text: " " },
      ])
      .focus("end")
      .run()
  }, [editor, skillParam, search])

  const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}
  const asrEnabled = useRuntimeFeaturesStore((s) => s.asrEnabled)
  const setPendingPlugins = usePendingConnectorsStore((state) => state.setPendingPlugins)
  const excludedComputers = usePendingConnectorsStore((state) => state.excludedComputers)
  const setExcludedComputers = usePendingConnectorsStore((state) => state.setExcludedComputers)
  const [, navigate] = useLocation()
  const [actionSubmenu, setActionSubmenu] = useState<string | null>(null)
  const setSubmenuOpen = (name: string, open: boolean) => {
    setActionSubmenu((current) => open ? name : current === name ? null : current)
  }
  const voice = useTiptapVoiceInput({
    editorRef,
    workletUrl: `${viteEnv.BASE_URL ?? "/"}asr/pcm-worklet.js`,
    onError: showVoiceInputErrorToast,
    useVoiceInput,
  })
  const { isRecording, level: voiceLevel } = voice
  useEffect(() => {
    if (lite) setIsPlanningMode(false)
  }, [lite])

  const handleSend = async () => {
    if (isSubmitting) {
      return
    }

    const json = editorRef.current?.getJSON() as EditorJSON | undefined
    const rawText = json ? serializeEditorContent(json) : draft
    const refs = collectMessageMentions(json)
    if (refs.length > 20) { toast.error("每条消息最多选择 20 个引用"); return }
    const topicAssetRefs = collectTopicAssetMentions(json)
    if (topicAssetRefs.length > 20) { toast.error("每条消息最多引用 20 个工作空间资产"); return }
    if (topicAssetRefs.some((ref) => ref.topic_id !== topicId)) { toast.error("引用来自其他工作空间，请移除后重新选择"); return }
    const text = rawText.trim()

    const modelGate = gateSendWhileModelLoading(isModelLoading, Boolean(text) || attachments.length > 0)
    if (modelGate.blocked) {
      if (modelGate.hint) toast.info(modelGate.hint)
      return
    }
    if (!text && attachments.length === 0) {
      return
    }
    if (!hasAvailableModel) {
      toast.error(modelAvailabilityMessage)
      return
    }

    setIsSubmitting(true)
    setUploadProgress(attachments.length > 0 ? 0 : null)
    try {
      const outcome = await onSend(
        text,
        attachments,
        lite ? false : isPlanningMode,
        lite ? false : isAppDevMode,
        selectedModel || null,
        thinkingAvailable && selectedReasoningLevel ? true : undefined,
        thinkingAvailable ? selectedReasoningLevel || undefined : undefined,
        (progress) => setUploadProgress(progress),
        { refs, topicAssetRefs: topicAssetRefs.length > 0 ? topicAssetRefs : undefined, chatGroupId: topicId || undefined },
      )
      if (outcome?.status === "discarded") return
      if (outcome?.status === "deferred") {
        toast.info("先完成待选插件的配置，再发送")
        return
      }
      if (text) {
        inputHistory.addEntry(json)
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
          className={`home-input-card flex w-full flex-col gap-3 rounded-[22px] border bg-background px-5 pt-5 pb-0 transition-[box-shadow,border-color] duration-300 ${
            isRecording
              ? "border-[hsl(var(--swf-success))]!"
              : isEditorFocused
                ? "border-[hsl(213_94%_60%/0.55)] shadow-[0_0_0_3px_hsl(213_94%_60%/0.16),0_8px_24px_-6px_hsl(213_94%_60%/0.3)]"
                : "border-[hsl(213_94%_60%/0.28)] shadow-[0_0_0_2px_hsl(213_94%_60%/0.08),0_4px_14px_-6px_hsl(213_94%_60%/0.16)]"
          }`}
        >
        {!isModelLoading && !hasAvailableModel ? (
          <div className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive">
            {modelAvailabilityMessage}
          </div>
        ) : null}
        {attachments.length > 0 && (
          <div className="flex flex-col gap-2 border-b border-border pb-3">
            <ComposerAttachmentViewport>
              <div className="flex flex-wrap gap-2">
                {attachments.map((attachment) => (
                  <div
                    key={attachment.id}
                    className="flex max-w-full items-center gap-2 rounded-full border border-border bg-accent px-3 py-1.5 text-xs text-foreground"
                  >
                    <span className="truncate">{attachment.name}</span>
                    <span className="shrink-0 text-muted-foreground">{formatFileSize(attachment.size)}</span>
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() =>
                        setAttachments((current) =>
                          current.filter((item) => item.id !== attachment.id),
                        )
                      }
                      className="flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                      aria-label={`移除 ${attachment.name}`}
                      title="移除"
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            </ComposerAttachmentViewport>
            {uploadProgress !== null ? (
              <output aria-live="polite" className="rounded-md bg-muted/40 px-2 py-1.5">
                <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>正在上传附件</span>
                  <span className="font-mono tabular-nums">{Math.round(uploadProgress * 100)}%</span>
                </div>
                <div className="h-1 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-[width]"
                    style={{ width: `${Math.round(uploadProgress * 100)}%` }}
                  />
                </div>
              </output>
            ) : null}
          </div>
        )}

        <EditorContent editor={editor} className="w-full bg-transparent" />

        <div className="flex items-center justify-between gap-4 pb-3">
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
            <PopoverPrimitive.Root open={actionMenuOpen} onOpenChange={(open) => { setActionMenuOpen(open); if (!open) setActionSubmenu(null) }}>
              <PopoverPrimitive.Trigger asChild>
                <button
                  type="button"
                  aria-label="添加内容"
                  title="添加内容"
                  className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-border text-muted-foreground transition-colors hover:border-ring hover:text-foreground"
                >
                  <Plus size={18} aria-hidden="true" />
                </button>
              </PopoverPrimitive.Trigger>
              <PopoverPrimitive.Portal>
                <PopoverPrimitive.Content
                  side="top"
                  align="start"
                  sideOffset={8}
                  onCloseAutoFocus={(event) => { event.preventDefault(); editorRef.current?.commands.focus() }}
                  className="z-30 w-[min(240px,calc(100vw-2rem))] origin-(--radix-popover-content-transform-origin) overflow-visible rounded-lg border border-border bg-popover py-1 text-xs text-popover-foreground shadow-[var(--swf-shadow-overlay)] outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
                >
                  <InputActionSubmenu label="添加文件" icon={<Paperclip size={16} aria-hidden="true" />} open={actionSubmenu === "files"} onOpenChange={(open) => setSubmenuOpen("files", open)} disabled={isSubmitting}>
                    <button
                      type="button"
                      onClick={() => {
                        setActionMenuOpen(false)
                        fileInputRef.current?.click()
                      }}
                      disabled={isSubmitting}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Paperclip size={14} aria-hidden="true" />
                      上传文件
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActionMenuOpen(false)
                        folderInputRef.current?.click()
                      }}
                      disabled={isSubmitting}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <FolderUp size={14} aria-hidden="true" />
                      上传文件夹
                    </button>
                  </InputActionSubmenu>
                  {!lite ? (
                    <InputActionSubmenu label="模式" icon={<Settings2 size={16} aria-hidden="true" />} open={actionSubmenu === "mode"} onOpenChange={(open) => setSubmenuOpen("mode", open)} disabled={isSubmitting}>
                      <PlanningToggle
                        enabled={isPlanningMode}
                        onChange={(next) => setIsPlanningMode(next)}
                        disabled={isSubmitting}
                      />
                      {thinkingAvailable && reasoningLevels.length > 0 ? (
                        <ReasoningModeSelect
                          level={selectedReasoningLevel}
                          levels={reasoningLevels}
                          disabled={isSubmitting}
                          disabledReason="发送完成后可调整"
                          onChange={setReasoningLevelPreference}
                        />
                      ) : null}
                      <div className="flex items-center gap-2 px-3 py-2">
                        <Sparkles size={14} className="shrink-0" aria-hidden="true" />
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
                    </InputActionSubmenu>
                  ) : null}
                  {!lite ? <SkillActionMenu open={actionSubmenu === "skills"} onOpenChange={(open) => setSubmenuOpen("skills", open)} renderMode={useRenderModeStore.getState().renderMode} disabled={isSubmitting}
                    onManage={() => { setActionMenuOpen(false); navigate("/skills") }}
                    onSelect={(item) => {
                      if (item.type !== "skill") return
                      setActionMenuOpen(false)
                      editorRef.current?.chain().insertContent([
                        { type: "skillMention", attrs: { skillId: item.skillId, displayName: skillDisplayName(item), description: item.description, local: item.local !== false, installed: item.installed !== false } },
                        { type: "text", text: " " },
                      ]).run()
                    }} /> : null}
                  <ConnectButton
                    variant="submenu"
                    sessionId={null}
                    open={actionSubmenu === "connectors"}
                    onOpenChange={(open) => {
                      setSubmenuOpen("connectors", open)
                    }}
                    pendingPlugins={pendingPlugins}
                    onPendingPluginsChange={setPendingPlugins}
                    pendingPluginsDisabledReason={
                      isAppDevMode ? "软件工厂会先启动项目，本次用不了待选插件" : null
                    }
                    excludedComputers={excludedComputers}
                    onExcludedComputersChange={setExcludedComputers}
                  />
                  {fixedTopicId === undefined ? <><div className="my-1 border-t border-border" /><CreateAnonymousSessionButton /></> : null}

                </PopoverPrimitive.Content>
              </PopoverPrimitive.Portal>
            </PopoverPrimitive.Root>


            {!lite && isPlanningMode && (
              <div className="home-input-status-chip home-input-mode-chip flex items-center gap-1 rounded-lg bg-[#F97316]/12 px-2.5 text-xs font-medium text-[#c2560f] dark:text-[#f9a24a]">
                <Lightbulb size={14} aria-hidden="true" />
                <span className="home-input-mode-label">规划模式</span>
                <button
                  type="button"
                  onClick={() => setIsPlanningMode(false)}
                  className="ml-0.5 rounded transition-colors hover:text-[#F97316]"
                  aria-label="关闭规划模式"
                  title="关闭规划模式"
                >
                  <X size={12} />
                </button>
              </div>
            )}


            {!lite && isAppDevMode && (
              <div className="flex items-center gap-1 rounded-lg bg-muted px-2.5 py-[5px] text-xs font-medium text-muted-foreground">
                <Code2 size={14} aria-hidden="true" />
                <span>软件工厂</span>
                <button
                  type="button"
                  onClick={onClearAppDevMode}
                  className="ml-0.5 rounded transition-colors hover:text-foreground"
                  aria-label="取消软件工厂模式"
                  title="取消软件工厂模式"
                >
                  <X size={12} />
                </button>
              </div>
            )}

          </div>

          <div className="flex items-center gap-2">
            {asrEnabled && (isRecording || !(editorText.trim() || attachments.length > 0)) ? (
              <button
                type="button"
                onClick={voice.toggle}
                disabled={isSubmitting}
                aria-label={isRecording ? "停止语音输入" : "开始语音输入"}
                title={isRecording ? "停止语音输入" : "语音输入"}
                className={`flex items-center justify-center rounded-full transition-[width,height,background-color,color,box-shadow] duration-300 disabled:cursor-not-allowed disabled:opacity-50 ${
                  isRecording
                    ? "h-10 w-10 bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
                    : "h-10 w-10 bg-[hsl(213_94%_60%/0.10)] text-[hsl(213_94%_45%)] hover:bg-[hsl(213_94%_60%/0.18)]"
                }`}
              >
                {isRecording ? (
                  <VoiceWaveform level={voiceLevel} size={22} />
                ) : (
                  <Mic size={18} aria-hidden="true" />
                )}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void handleSend()}
                disabled={
                  (!editorText.trim() && attachments.length === 0) ||
                  isSubmitting ||
                  isModelLoading ||
                  isRecording
                }
                title={!isModelLoading && !hasAvailableModel ? modelAvailabilityMessage : "发送"}
                className="flex h-10 w-10 items-center justify-center rounded-full bg-[hsl(213_94%_55%)] text-white shadow-[0_8px_18px_-8px_rgba(20,87,255,0.7)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ArrowUp size={18} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        {!isAppDevMode && fixedTopicId === undefined ? <div className="-mx-5 flex flex-wrap items-center gap-2 rounded-b-[22px] border-t border-border/60 bg-background px-5 py-2.5 text-xs text-muted-foreground">
          <Folder size={14} aria-hidden="true" /><label htmlFor="home-topic-select">工作空间</label>
          <Select value={selectedTopicId || "none"} disabled={isSubmitting || topics.isLoading} onValueChange={(value) => setSelectedTopicId(value === "none" ? "" : value)}>
            <SelectTrigger id="home-topic-select" aria-label="选择工作空间" size="sm" className="max-w-60 border-0 px-1 text-xs shadow-none">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="start">
              <SelectItem value="none">不选择工作空间</SelectItem>
              {topics.data?.map((topic) => <SelectItem key={topic.id} value={topic.id}>{topic.name}</SelectItem>)}
            </SelectContent>
          </Select>
          {topics.isError ? <button type="button" className="underline" onClick={() => void topics.refetch()}>工作空间加载失败，重试</button> : null}
        </div> : null}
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
