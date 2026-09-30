import type { TopicAssetRef } from "@blade-hq/agent-client"
import { TopicAssetMention, isTopicAssetSuggestionItem, getTopicAssetSuggestionItems, buildEditorDocumentWithMentions, collectTopicAssetMentions, retainTopicAssetMentions } from "@blade-hq/agent-react/rich-input"
import {
  ATTACHMENT_SIZE_LIMIT_BYTES,
  FileCompletionMenu,
  installSuggestionOutsideDismiss,
  FileMention,
  FileSizeLimitDialog,
  KbMention,
  isKbSuggestionItem,
  type KbSuggestionItem,
  toKbSuggestionItems,
  withKbSuggestionTimeout,
  notifyWhenKbSuggestionsArriveLate,
  fetchKnowledgeBases,
  useKnowledgeBases,
  collectKbMentions,
  type KbMentionRef,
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
  transformSlashCommand,
  useRuntimeFeaturesStore,
  useTiptapVoiceInput,
  VoiceWaveform,
  type VoiceInputError,
  type SkillCompletionMenuRef,
  type SkillSuggestionItem,
  useGlobalSkillStats,
  useInputHistory,
  workflowParamsTail,
  WorkflowMention,
  useModelConfig,
  usePreferredModel,
  useReasoningLevelPreference,
  useResolvedModel,
  useBladeClient,
  useVoiceInput,
  type QuickScenario,
  findLeadingSkillMention,
  serializeEditorContent,
  type EditorJSON,
} from "@/agent"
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
  Lightbulb,
  Mic,
  Paperclip,
  Plus,
  Sparkles,
  X,
} from "lucide-react"
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import {
  ComposerAttachmentViewport,
  ConnectButton,
  gateSendWhileModelLoading,
  useDismissSkillSuggestionsOnModeChange,
} from "@blade-hq/agent-react/rich-input"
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
    selectedScenario: QuickScenario | null,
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
  selectedScenario?: QuickScenario | null
  onClearSelectedScenario?: () => void
  lite?: boolean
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

function replaceEditorText(
  editor: TiptapEditor | null,
  text: string,
  kbMentions: KbMentionRef[] = [],
  topicAssetRefs: TopicAssetRef[] = [],
) {
  if (!editor) {
    return
  }

  if (!text) {
    editor.commands.clearContent()
    editor.commands.focus("end")
    return
  }

  editor.commands.setContent(buildEditorDocumentWithMentions(text, kbMentions, topicAssetRefs))
  editor.commands.focus("end")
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

/** 除正文和附件外随首条消息一起发出的内容；目前只有 @ 的知识库。 */
export interface HomeSendExtras {
  kbIds?: number[]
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
  selectedScenario = null,
  onClearSelectedScenario,
  lite = false,
}: HomeInputProps) {
  const [uncontrolledValue, setUncontrolledValue] = useState("")
  const [attachments, setAttachments] = useState<HomeAttachment[]>([])
  const [oversizedFiles, setOversizedFiles] = useState<OversizedFileInfo[]>([])
  const [isPlanningMode, setIsPlanningMode] = useState(false)
  const client = useBladeClient()
  const [selectedTopicId, setSelectedTopicId] = useState("")
  const topicId = isAppDevMode ? "" : selectedTopicId
  const topics = useQuery({ queryKey: ["chat-groups"], refetchOnWindowFocus: true, queryFn: () => client.chatGroups.list(), enabled: !isAppDevMode })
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
  const { data: skillStats, loading: skillStatsLoading, error: skillStatsError } =
    useGlobalSkillStats()
  // 仅在成功连接技能商店后才在输入区展示提示，未登录时不占位。
  const skillStoreConnected =
    !skillStatsLoading && !skillStatsError && skillStats.remote_connected
  const queryClient = useQueryClient()
  // 菜单打开时才拉知识库列表（缓存一分钟）；Hub 没接或失败就只剩文件分组。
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
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const placeholderRef = useRef(BASE_PLACEHOLDER)
  const [actionMenuOpen, setActionMenuOpen] = useState(false)
  const [isEditorFocused, setIsEditorFocused] = useState(false)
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
        // 输入框是纯文本输入区，关掉自动识别链接，避免点击输入的网址直接跳转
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
          // 首页还没有会话，引用的是云电脑 HOME（`/root/...`）里的文件；
          // 知识库候选和会话内同一份（blade_hub /api/kb），菜单里单独一组，
          // 同样加了短超时（withKbSuggestionTimeout）：Hub 慢或不可达不该拖着
          // 本来秒回的云电脑文件候选一起等它。超时只是"这次先不等了"，真结果
          // 迟到后如果菜单还开在同一个 query 上，靠 pendingKbRefreshRef（render()
          // 那边挂的）补进去，不然用户 @ 之后不再打字就永远看不到知识库分组。
          items: async ({ query }) => {
            const kbPromise = getKbSuggestionItems()
            const topicsPromise = getTopicSuggestions(query)
            // 文件那路单独起、不等知识库——避免下面「先等知识库超时结论」的
            // await 把文件候选也拖着一起等（Promise 已经在跑，await 只是稍后
            // 才去取结果，不影响它何时真正完成）。
            const filesPromise = getUserHomeSuggestionItems(client, query).catch(() => [])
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
            return [...kbs, ...await topicsPromise, ...files]
          },
          command: ({ editor: suggestionEditor, props, range }) => {
            const item = props as unknown as MentionSuggestionItem
            suggestionEditor
              .chain()
              .focus()
              .insertContentAt(range, [
                isTopicAssetSuggestionItem(item)
                  ? { type: "topicAssetMention", attrs: { topic_id: item.topic_id, path: item.path } }
                  : isKbSuggestionItem(item)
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
                  scope="userHome"
                  onExit={handleExit}
                />,
              )
              // 记住这次渲染用的 query 和 items，供 items() 里迟到的知识库结果
              // 补渲染用；query 变了（用户接着打字）就自然被下一次覆盖。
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
                pendingKbRefreshRef.current = null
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
      WorkflowMention,
      KbMention,
      TopicAssetMention,
      SkillMention.configure({
        suggestion: {
          char: "/",
          pluginKey: skillMentionSuggestionKey,
          // 首页没有会话：空查询列本机可用技能，有查询词才搜 Blade Hub。
          items: ({ query }) =>
            getSlashSuggestions(query, {
              client,
              sessionId: null,
              renderMode: useRenderModeStore.getState().renderMode,
            }),
          command: ({ editor: suggestionEditor, props, range }) => {
            const item = props as unknown as SkillSuggestionItem
            if (item.type === "workflow") {
              suggestionEditor.chain().focus().insertContentAt(range, [
                { type: "workflowMention", attrs: { name: item.name } },
                { type: "text", text: workflowParamsTail(item) },
              ]).run()
              return
            }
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
          "min-h-[40px] max-h-[200px] w-full overflow-y-auto text-[15px] leading-[1.55] text-foreground outline-none [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_p.is-editor-empty:first-child::before]:pointer-events-none [&_p.is-editor-empty:first-child::before]:float-left [&_p.is-editor-empty:first-child::before]:h-0 [&_p.is-editor-empty:first-child::before]:content-[attr(data-placeholder)] [&_p.is-editor-empty:first-child::before]:text-muted-foreground/60 [&_.file-mention-pill]:inline-flex [&_.file-mention-pill]:items-center [&_.file-mention-pill]:rounded-full [&_.file-mention-pill]:bg-accent [&_.file-mention-pill]:px-2 [&_.file-mention-pill]:py-0.5 [&_.file-mention-pill]:font-medium [&_.file-mention-pill]:text-primary [&_.file-mention-pill]:select-none [&_.file-mention-pill]:whitespace-nowrap [&_.skill-mention-pill]:inline-flex [&_.skill-mention-pill]:items-center [&_.skill-mention-pill]:rounded-full [&_.skill-mention-pill]:bg-muted [&_.skill-mention-pill]:px-2 [&_.skill-mention-pill]:py-0.5 [&_.skill-mention-pill]:font-medium [&_.skill-mention-pill]:text-muted-foreground [&_.skill-mention-pill]:select-none [&_.skill-mention-pill]:whitespace-nowrap [&_.kb-mention-pill]:inline-flex [&_.kb-mention-pill]:items-center [&_.kb-mention-pill]:rounded-full [&_.kb-mention-pill]:bg-accent [&_.kb-mention-pill]:px-2 [&_.kb-mention-pill]:py-0.5 [&_.kb-mention-pill]:font-medium [&_.kb-mention-pill]:text-primary [&_.kb-mention-pill]:select-none [&_.kb-mention-pill]:whitespace-nowrap",
      },
      handleDOMEvents: {
        keydown: (_view, event) => {
          const state = getEditorState()
          const editorState = editorRef.current?.view.state

          // 补全菜单开着时，方向键和回车归菜单，不走历史导航和发送。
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
            const previousEntry = state.navigateUp(state.draft)
            if (!previousEntry) {
              return false
            }

            event.preventDefault()
            replaceEditorText(editorRef.current, previousEntry.text, previousEntry.kbMentions, previousEntry.topicAssetRefs)
            return true
          }

          if (!isKeyboardComposing(event) && event.key === "ArrowDown") {
            const nextEntry = state.navigateDown()
            if (nextEntry == null) {
              return false
            }

            event.preventDefault()
            replaceEditorText(editorRef.current, nextEntry.text, nextEntry.kbMentions, nextEntry.topicAssetRefs)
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

  // `?kb=<id>` 预填：blade-os「用智能助手问这个」会带着库 id 跳过来，输入框开门就
  // 摆好「@库名」药丸。只有带参数时才拉列表；列表里没有就强制刷新一次（可能是刚
  // 建/刚分享的库还在一分钟缓存外），再没有就放弃。按参数值记账，参数变了会重来。
  // 必须放在上面「受控 value 同步」effect 之后：同一轮 commit 里先插药丸再跑同步，
  // 同步看到的还是旧的空 value，会把刚插的药丸清掉。
  const search = useSearch()
  const kbParam = new URLSearchParams(search).get("kb")
  const {
    data: knowledgeBases,
    loading: knowledgeBasesLoading,
    refetch: refetchKnowledgeBases,
  } = useKnowledgeBases({ enabled: Boolean(kbParam) })
  const kbPrefillStateRef = useRef<{ param: string; refetched: boolean; done: boolean } | null>(null)
  useEffect(() => {
    if (!editor || !kbParam) return
    if (kbPrefillStateRef.current?.param !== kbParam) {
      kbPrefillStateRef.current = { param: kbParam, refetched: false, done: false }
    }
    const state = kbPrefillStateRef.current
    if (state.done) return
    const kbId = Number(kbParam)
    if (!Number.isInteger(kbId) || kbId <= 0) {
      state.done = true
      return
    }
    if (knowledgeBasesLoading) return
    const kb = knowledgeBases.find((item) => item.id === kbId)
    if (!kb) {
      if (!state.refetched) {
        state.refetched = true
        void refetchKnowledgeBases()
      } else {
        state.done = true
      }
      return
    }
    state.done = true
    editor
      .chain()
      .insertContentAt(0, [
        { type: "kbMention", attrs: { kbId: kb.id, name: kb.name } },
        { type: "text", text: " " },
      ])
      .focus("end")
      .run()
  }, [editor, kbParam, knowledgeBases, knowledgeBasesLoading, refetchKnowledgeBases])

  // `?skill=<id>` 预填：技能页点"去使用/安装并使用"跳过来，开门就摆好「/技能名」
  // 药丸。展示名和 installed 从 URL 带过来（列表页已经有，再发请求反而拿不到
  // 远程技能的 display_name）；技能页只有能力中心技能，local 恒为 false，
  // 未安装的发送时会自动生成"先安装"指令。药丸必须插在位置 0——发送时只认
  // 开头的技能药丸。
  // 同样必须放在「受控 value 同步」effect 之后，理由同上面 ?kb=。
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

  // ASR 语音输入
  const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}
  const asrEnabled = useRuntimeFeaturesStore((s) => s.asrEnabled)
  const pendingPlugins = usePendingConnectorsStore((state) => state.pendingPlugins)
  const setPendingPlugins = usePendingConnectorsStore((state) => state.setPendingPlugins)
  const pendingComputers = usePendingConnectorsStore((state) => state.pendingComputers)
  const setPendingComputers = usePendingConnectorsStore((state) => state.setPendingComputers)
  const [, navigate] = useLocation()
  const [connectMenuOpen, setConnectMenuOpen] = useState(false)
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
    const skill = findLeadingSkillMention(json)
    const kbMentions = collectKbMentions(json)
    const kbIds = kbMentions.map((item) => item.kbId)
    const topicAssetRefs = collectTopicAssetMentions(json)
    if (topicAssetRefs.length > 20) { toast.error("每条消息最多引用 20 个主题资产"); return }
    if (topicAssetRefs.some((ref) => ref.topic_id !== topicId)) { toast.error("引用来自其他主题，请移除后重新选择"); return }
    const text = (
      skill
        ? transformSlashCommand(skill.skillId, rawText, {
            local: skill.local,
            installed: skill.installed,
          })
        : rawText
    ).trim()

    // 模型目录没到之前不发（拿不到用户选的模型，#661）。发送按钮此时是禁用的，
    // 但回车不经过按钮：不提示就是静默吞掉（#3103）。判定与会话输入框共用，草稿原样保留。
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
        lite ? null : selectedScenario,
        selectedModel || null,
        thinkingAvailable && selectedReasoningLevel ? true : undefined,
        thinkingAvailable ? selectedReasoningLevel || undefined : undefined,
        (progress) => setUploadProgress(progress),
        { kbIds: kbIds.length > 0 ? kbIds : undefined, topicAssetRefs: topicAssetRefs.length > 0 ? topicAssetRefs : undefined, chatGroupId: topicId || undefined },
      )
      if (outcome?.status === "discarded") return
      if (outcome?.status === "deferred") {
        // 缺必填配置、用户还没填完：首条消息没有发出。输入、附件、已建好的会话都留着，
        // 用户处理完待选项可以直接再点发送，不会再建一个会话。
        toast.info("先完成待选插件的配置，再发送")
        return
      }
      if (text) {
        inputHistory.addEntry(text, kbMentions, topicAssetRefs)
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
          className={`home-input-card flex w-full flex-col gap-3 rounded-[18px] border bg-background px-4 py-3 transition-[box-shadow,border-color] duration-300 ${
            isRecording
              ? "border-[hsl(var(--swf-success))]!"
              // 全站阴影只给浮层，这里是唯一例外——常驻一圈浅蓝软光，聚焦时更明显，
              // 见 DESIGN.md 判据二。跟 ChatInput.tsx 同一个约定，只用在这一个
              // 容器，不要照抄到别处。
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

        {!isAppDevMode ? <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
          <label htmlFor="home-topic-select">主题</label>
          <select id="home-topic-select" aria-label="选择主题" value={selectedTopicId} disabled={isSubmitting || topics.isLoading} onChange={(event) => setSelectedTopicId(event.target.value)} className="max-w-60 rounded-md border border-border bg-background px-2 py-1 text-foreground">
            <option value="">不关联主题</option>
            {topics.data?.map((topic) => <option key={topic.id} value={topic.id}>{topic.name}</option>)}
          </select>
          {topics.isError ? <button type="button" className="underline" onClick={() => void topics.refetch()}>主题加载失败，重试</button> : null}
        </div> : null}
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
            <PopoverPrimitive.Root open={actionMenuOpen} onOpenChange={setActionMenuOpen}>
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
                  className="z-30 w-[min(380px,calc(100vw-2rem))] origin-(--radix-popover-content-transform-origin) overflow-visible rounded-lg border border-border bg-popover py-1 text-xs text-popover-foreground shadow-[var(--swf-shadow-overlay)] outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
                >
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
                  {!lite ? (
                    <>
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
                        {/* shrink-0：ModelSelector 较宽时 flex 会把图标压成小点。 */}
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
                    </>
                  ) : null}
                </PopoverPrimitive.Content>
              </PopoverPrimitive.Portal>
            </PopoverPrimitive.Root>

            <ConnectButton
              sessionId={null}
              open={connectMenuOpen}
              onOpenChange={(open) => {
                setConnectMenuOpen(open)
                if (open) setActionMenuOpen(false)
              }}
              pendingPlugins={pendingPlugins}
              onPendingPluginsChange={setPendingPlugins}
              // 软件工厂会先建项目并启动任务，没有"配置完再发首条消息"的位置：
              // 与其静默丢掉待选项，不如在这里说清楚它这次用不上。
              pendingPluginsDisabledReason={
                isAppDevMode ? "软件工厂会先启动项目，本次用不了待选插件" : null
              }
              pendingComputers={pendingComputers}
              onPendingComputersChange={setPendingComputers}
            />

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

            {!lite && skillStoreConnected ? (
              <button
                type="button"
                onClick={() => navigate("/skills")}
                title="查看已安装的技能"
                className="hidden h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border px-3 text-xs text-muted-foreground transition-colors hover:border-ring hover:text-foreground sm:inline-flex"
              >
                <span className="inline-block h-1.5 w-1.5 rounded-full bg-[hsl(var(--swf-success))]" />
                已安装 {skillStats.installed_skill_count} 个技能
              </button>
            ) : null}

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

            {!lite && selectedScenario && (
              <div className="flex min-w-0 items-center gap-1 rounded-lg bg-accent px-2.5 py-[5px] text-xs font-medium text-foreground">
                <span className="max-w-[40vw] truncate">{selectedScenario.name}</span>
                <button
                  type="button"
                  onClick={onClearSelectedScenario}
                  className="ml-0.5 rounded transition-colors hover:text-foreground"
                  aria-label="取消自定义场景"
                  title="取消自定义场景"
                >
                  <X size={12} />
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {/* 跟 ChatInput.tsx 同一个产品行为：空着是麦克风、有内容是发送，
                两个组件各自维护一份 UI，这里也要跟着改，不然只改一边下次又漏。

                语音未配置时完全不渲染这个槽位：不留禁用图标、不留斜线、不留点击提示。
                配置问题该由部署消化，不该让用户点一下才知道自己不能用。 */}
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
