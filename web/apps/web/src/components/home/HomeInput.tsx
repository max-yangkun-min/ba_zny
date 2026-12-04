import { useChatGroupsEnabled } from "@/agent/hooks/use-chat-groups-enabled"
import { useCopy } from "@/agent/lib/pack-copy"
import { useAgentAppearance } from "@/agent/api/public-config"
import { ComposerControls, ComposerControlMenu, hasCustomComposerPlacement, isComposerControlShown } from "@blade-hq/agent-react/rich-input"
import { useComposerPlacement } from "@/agent/hooks/use-composer-placement"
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@blade-hq/ui/composites/select"
import { EditorContent, type Editor as TiptapEditor, type JSONContent, useEditor } from "@tiptap/react"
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
  Loader2,
  Settings2,
  Mic,
  Paperclip,
  Plus,
  Sparkles,
  X,
} from "lucide-react"
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { useQuery, useQueryClient } from "@tanstack/react-query"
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
import { isLocalConnectorName } from "@blade-hq/agent-client/internal"
import { SessionPluginConfigDialog, type PluginConnectorSelection } from "@blade-hq/agent-react/internal"
import { useAuthStore } from "@/agent/stores/auth-store"
import { CreateChatGroupDialog } from "../chat-groups/create-chat-group"
import { CreateAnonymousSessionButton } from "./CreateAnonymousSessionButton"
import type { CreateSessionOutcome } from "./use-create-session"
import { useLocation, useRouter } from "wouter"
import { SKILL_DRAFT_BLANK } from "@/lib/skills-catalog"
import { resolveSkillVisibilityMode, useRenderModeStore } from "../../stores/render-mode-store"

import type { HomeSkill } from "./HomeSuggestionPicker"

export type HomeSuggestionDraft = { skill?: HomeSkill; prompt?: string }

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
  fixedTopicId?: string
  insertion?: { text?: string; asset?: TopicAssetRef } | null
  onInsertionConsumed?: () => void
  suggestionDraft?: HomeSuggestionDraft | null
  suggestionPreview?: string | null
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
  enabledPluginIds?: string[]
  disabledPluginIds?: string[]
  excludedComputers?: string[]
}

const GUIDING_PLACEHOLDERS = [
  "把合同、制度或长文档发给我，逐条审阅风险点并生成修改建议…",
  "上传零散表格或业务数据，自动清洗汇总并输出可视化分析报告…",
  "告诉我汇报主题与对象，快速起草方案大纲、周报或演示文稿…",
  "需要定期跟进的日报、竞品动态或数据巡检，交给我定时自动完成…",
] as const

export function HomeInput({
  onSend,
  value,
  onValueChange,
  isAppDevMode = false,
  onClearAppDevMode,
  fixedTopicId,
  insertion,
  suggestionDraft,
  suggestionPreview,
  onInsertionConsumed,
}: HomeInputProps) {
  const groupsEnabled = useChatGroupsEnabled()
  const { softwareFactoryTitle } = useAgentAppearance()
  const controlPlacement = useComposerPlacement()
  const customPlacement = hasCustomComposerPlacement(controlPlacement)
  const shown = (control: Parameters<typeof isComposerControlShown>[1]) => isComposerControlShown(controlPlacement, control)
  const disabledPluginHint = `${softwareFactoryTitle}会先启动项目，本次用不了待选插件`
  const [uncontrolledValue, setUncontrolledValue] = useState("")
  const [attachments, setAttachments] = useState<HomeAttachment[]>([])
  const [oversizedFiles, setOversizedFiles] = useState<OversizedFileInfo[]>([])
  const [isPlanningMode, setIsPlanningMode] = useState(false)
  const client = useBladeClient()
  const queryClient = useQueryClient()
  const [selectedTopicId, setSelectedTopicId] = useState("")
  const [createWorkspaceOpen, setCreateWorkspaceOpen] = useState(false)
  const [bannerModelPickerOpen, setBannerModelPickerOpen] = useState(false)
  const topicId = !groupsEnabled || isAppDevMode ? "" : (fixedTopicId ?? selectedTopicId)
  const topics = useQuery({ queryKey: ["chat-groups"], refetchOnWindowFocus: true, queryFn: () => client.chatGroups.list(), enabled: groupsEnabled && !isAppDevMode && fixedTopicId === undefined })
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
  } = useResolvedModel(null, true)
  const { reasoningLevelPreference, setReasoningLevelPreference } =
    useReasoningLevelPreference(selectedModel)
  const selectedReasoningLevel =
    (reasoningLevelPreference && reasoningLevels.includes(reasoningLevelPreference)
      ? reasoningLevelPreference
      : "") ||
    (reasoningLevels.includes(defaultReasoningLevel)
      ? defaultReasoningLevel
      : reasoningLevels[0] || "")
  const authEpoch = useAuthStore((state) => state.authEpoch)
  const [pluginSelectionState, setPluginSelectionState] = useState<{
    epoch: number
    items: PluginConnectorSelection[]
  } | null>(null)
  const verifiedPlugins = useMemo(() => ({ epoch: authEpoch, names: new Set<string>() }), [authEpoch]).names
  const [checkingPlugin, setCheckingPlugin] = useState(false)
  const [configuringPluginState, setConfiguringPluginState] = useState<{
    epoch: number
    plugin: PluginConnectorSelection
  } | null>(null)
  const [excludedComputersState, setExcludedComputersState] = useState<{
    epoch: number
    items: string[]
  }>({ epoch: authEpoch, items: [] })
  const catalog = useQuery({
    queryKey: ["home-plugin-catalog", authEpoch],
    queryFn: () => client.plugins.ensureCatalog(),
    enabled: !isAppDevMode,
  })
  const defaultPlugins = (catalog.data?.plugins ?? [])
    .filter((plugin) => plugin.installed && plugin.default_enabled)
    .map((plugin): PluginConnectorSelection => ({
      name: plugin.name,
      displayName: plugin.display_name,
      icon: plugin.icon,
      iconSource: "account",
    }))
  const pendingPlugins =
    pluginSelectionState?.epoch === authEpoch ? pluginSelectionState.items : defaultPlugins
  const configuringPlugin =
    configuringPluginState?.epoch === authEpoch ? configuringPluginState.plugin : null
  const excludedComputers =
    excludedComputersState.epoch === authEpoch ? excludedComputersState.items : []
  const setExcludedComputers = (items: string[]) =>
    setExcludedComputersState({ epoch: authEpoch, items })
  const selectPlugins = async (next: PluginConnectorSelection[]) => {
    const epoch = authEpoch
    const added = next.find(
      (plugin) => !pendingPlugins.some((current) => current.name === plugin.name),
    )
    if (!added || isLocalConnectorName(added.name)) {
      setPluginSelectionState({ epoch, items: next })
      return
    }
    setCheckingPlugin(true)
    try {
      const { config } = await client.sessions.prepareSessionPluginConfig("_account", added.name)
      if (useAuthStore.getState().authEpoch !== epoch) return
      if (config.state === "required") setConfiguringPluginState({ epoch, plugin: added })
      else if (config.state === "configured" || config.state === "not_required") {
        verifiedPlugins.add(added.name)
        setPluginSelectionState({ epoch, items: next })
      } else {
        toast.error(`「${added.displayName || added.name}」的配置暂不可用`)
      }
    } catch {
      if (useAuthStore.getState().authEpoch === epoch) {
        toast.error(`无法检查「${added.displayName || added.name}」的配置，请重试`)
      }
    } finally {
      setCheckingPlugin(false)
    }
  }
  const pendingPluginKey = pendingPlugins.map((plugin) => plugin.name).join(",")
  const referenceCandidates = useReferenceCandidates(
    () => [client, client.token, pendingPluginKey, topicId],
    {
      plugins: isAppDevMode
        ? undefined
        : (query) =>
            getPluginSuggestionItems(
              client,
              null,
              query,
              pendingPlugins.map((plugin) => plugin.name),
            ),
      topics: getTopicSuggestions,
      files: (query) => getUserHomeSuggestionItems(client, query),
    },
  )

  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const [actionMenuOpen, setActionMenuOpen] = useState(false)
  const [isEditorFocused, setIsEditorFocused] = useState(false)
  const [isComposing, setIsComposing] = useState(false)
  const editorRef = useRef<TiptapEditor | null>(null)
  const isControlled = value !== undefined
  const draft = value ?? uncontrolledValue
  const [editorText, setEditorText] = useState(draft)
  const [isEditorEmpty, setIsEditorEmpty] = useState(() => draft.length === 0)
  const [promptIndex, setPromptIndex] = useState(0)
  const [leavingPromptIndex, setLeavingPromptIndex] = useState<number | null>(null)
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
              renderMode: resolveSkillVisibilityMode(useRenderModeStore.getState()),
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
      setIsEditorEmpty(editorInstance.isEmpty)
      syncValue(getEditorText(editorInstance))
    },
    onDestroy: () => {
      editorRef.current = null
    },
    onUpdate: ({ editor: editorInstance }) => {
      setIsEditorEmpty(editorInstance.isEmpty)
      syncValue(getEditorText(editorInstance))
    },
    onTransaction: ({ editor: editorInstance }) => {
      setIsEditorEmpty(editorInstance.isEmpty)
    },
    onFocus: () => setIsEditorFocused(true),
    onBlur: () => setIsEditorFocused(false),
    editorProps: {
      attributes: {
        "aria-label": "输入任务",
        class:
          "min-h-[68px] max-h-[220px] w-full overflow-y-auto py-1 text-[15px] leading-[1.55] text-foreground outline-none [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_.file-mention-pill]:inline-flex [&_.file-mention-pill]:items-center [&_.file-mention-pill]:rounded-full [&_.file-mention-pill]:bg-accent [&_.file-mention-pill]:px-2 [&_.file-mention-pill]:py-0.5 [&_.file-mention-pill]:font-medium [&_.file-mention-pill]:text-primary [&_.file-mention-pill]:select-none [&_.file-mention-pill]:whitespace-nowrap [&_.skill-mention-pill]:inline-flex [&_.skill-mention-pill]:items-center [&_.skill-mention-pill]:rounded-full [&_.skill-mention-pill]:bg-muted [&_.skill-mention-pill]:px-2 [&_.skill-mention-pill]:py-0.5 [&_.skill-mention-pill]:font-medium [&_.skill-mention-pill]:text-muted-foreground [&_.skill-mention-pill]:select-none [&_.skill-mention-pill]:whitespace-nowrap",
      },
      handleDOMEvents: {
        compositionstart: () => {
          setIsComposing(true)
          return false
        },
        compositionend: () => {
          setIsComposing(false)
          return false
        },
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

  const consumedSuggestion = useRef<HomeSuggestionDraft | null>(null)
  useEffect(() => {
    if (!editor || !suggestionDraft || consumedSuggestion.current === suggestionDraft) return
    consumedSuggestion.current = suggestionDraft
    const { skill, prompt } = suggestionDraft
    const chain = editor.chain()
    if (prompt !== undefined) {
      chain.setContent(prompt.split("\n").map((line) => ({
        type: "paragraph",
        ...(line ? { content: [{ type: "text", text: line }] } : {}),
      })))
    }
    if (skill) {
      const first = editor.state.doc.firstChild?.firstChild
      if (prompt === undefined && first?.type.name === "skillMention") {
        chain.deleteRange({ from: 1, to: 1 + first.nodeSize })
      }
      chain.insertContentAt(1, [
        { type: "skillMention", attrs: {
          skillId: skill.id,
          displayName: skill.name,
          description: skill.description || "",
          local: skill.local ?? false,
          installed: skill.installed ?? true,
        }},
        { type: "text", text: " " },
      ])
    }
    chain.focus("end").run()
  }, [editor, suggestionDraft])

  // Read the router's raw query so encoded percent signs in drafts are decoded once.
  const router = useRouter()
  const search = router.searchHook(router)
  const [location, navigate] = useLocation()
  const prefillKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!editor) return
    const params = new URLSearchParams(search)
    const library = params.get("library")
    const skill = params.get("skill")
    const prompt = params.get("draft")
    const validLibrary = library && /^[1-9]\d*$/.test(library) ? library : null
    if (!validLibrary && !skill && !prompt) {
      prefillKeyRef.current = null
      return
    }
    if (prefillKeyRef.current === search) return
    prefillKeyRef.current = search
    const mentions: JSONContent[] = []
    if (validLibrary) {
      mentions.push(
        {
          type: "pluginMention",
          attrs: {
            provider: "plugin",
            plugin: "knowledge-library",
            server: "library",
            id: validLibrary,
            label: params.get("library_name") || "知识库",
          },
        },
        { type: "text", text: " " },
      )
    }
    if (skill) {
      mentions.push(
        {
          type: "skillMention",
          attrs: {
            skillId: skill,
            displayName: params.get("skill_name") || skill,
            description: "",
            local: false,
            installed: params.get("installed") !== "0",
          },
        },
        { type: "text", text: " " },
      )
    }
    if (prompt) {
      editor.commands.setContent({
        type: "doc",
        content: prompt.split(/\r?\n/).map((line, index) => ({
          type: "paragraph",
          content: [...(index === 0 ? mentions : []), ...(line ? [{ type: "text", text: line }] : [])],
        })),
      })
      let blank: number | undefined
      if (params.get("select_blank") === "1") {
        editor.state.doc.descendants((node, pos) => {
          const index = node.text?.lastIndexOf(SKILL_DRAFT_BLANK) ?? -1
          if (index >= 0) blank = pos + index
        })
      }
      if (blank === undefined) editor.commands.focus("end")
      else editor.chain().setTextSelection({ from: blank, to: blank + SKILL_DRAFT_BLANK.length }).focus().run()
    } else {
      editor.chain().insertContentAt(0, mentions).focus("end").run()
    }
    for (const name of ["library", "library_name", "skill", "skill_name", "installed", "draft", "select_blank"]) {
      params.delete(name)
    }
    const query = params.toString()
    navigate(query ? `${location}?${query}` : location, { replace: true })
  }, [editor, location, navigate, search])

  const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}
  const asrEnabled = useRuntimeFeaturesStore((s) => s.asrEnabled)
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
  const placeholder = useCopy("home.composer.placeholder")
  const guidingPrompts = [placeholder, ...GUIDING_PLACEHOLDERS]
  const showGuidingPlaceholder =
    isEditorEmpty && !isComposing && draft.length === 0 && !isRecording

  useEffect(() => {
    if (!showGuidingPlaceholder) {
      setLeavingPromptIndex(null)
      return
    }
    const reduceMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    if (reduceMotion) return

    let clearLeaveTimer: number | null = null
    const interval = window.setInterval(() => {
      setPromptIndex((current) => {
        const currentBounded = current % guidingPrompts.length
        setLeavingPromptIndex(currentBounded)
        if (clearLeaveTimer !== null) window.clearTimeout(clearLeaveTimer)
        clearLeaveTimer = window.setTimeout(() => {
          setLeavingPromptIndex(null)
        }, 400)
        return (currentBounded + 1) % guidingPrompts.length
      })
    }, 4200)

    return () => {
      window.clearInterval(interval)
      if (clearLeaveTimer !== null) window.clearTimeout(clearLeaveTimer)
    }
  }, [guidingPrompts.length, showGuidingPlaceholder])

  const handleSend = async () => {
    if (isSubmitting || (!isAppDevMode && (checkingPlugin || configuringPlugin))) {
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
      if (!isAppDevMode) {
        for (const plugin of pendingPlugins) {
          if (isLocalConnectorName(plugin.name) || verifiedPlugins.has(plugin.name)) continue
          const { config } = await client.sessions.prepareSessionPluginConfig("_account", plugin.name)
          if (useAuthStore.getState().authEpoch !== authEpoch) return
          if (config.state === "required") {
            setConfiguringPluginState({ epoch: authEpoch, plugin })
            toast.info(`请先完成「${plugin.displayName || plugin.name}」的配置`)
            return
          }
          if (config.state === "configured" || config.state === "not_required") {
            verifiedPlugins.add(plugin.name)
          }
        }
      }
      const enabledPluginIds = pendingPlugins.map((plugin) => plugin.name)
      const outcome = await onSend(
        text,
        attachments,
        isPlanningMode,
        isAppDevMode,
        selectedModel || null,
        thinkingAvailable && selectedReasoningLevel ? true : undefined,
        thinkingAvailable ? selectedReasoningLevel || undefined : undefined,
        (progress) => setUploadProgress(progress),
        {
          refs,
          topicAssetRefs: topicAssetRefs.length > 0 ? topicAssetRefs : undefined,
          chatGroupId: topicId || undefined,
          enabledPluginIds,
          disabledPluginIds: defaultPlugins
            .map((plugin) => plugin.name)
            .filter((id) => !enabledPluginIds.includes(id)),
          excludedComputers,
        },
      )
      if (outcome?.status === "discarded") return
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

  const hasReadyPayload = Boolean(editorText.trim()) || attachments.length > 0
  const hasTopAddon =
    ((!isModelLoading || bannerModelPickerOpen) && !hasAvailableModel) ||
    attachments.length > 0 ||
    isAppDevMode
  const showWorkspaceTray = groupsEnabled && !isAppDevMode && fixedTopicId === undefined
  const visibleTopics = (topics.data ?? []).filter((topic) => topic.initiator !== "sdk")
  const selectedTopicName = selectedTopicId
    ? visibleTopics.find((topic) => topic.id === selectedTopicId)?.name
    : undefined
  const uploadControls = (<><button
                      type="button"
                      onClick={() => {
                        setActionMenuOpen(false)
                        fileInputRef.current?.click()
                      }}
                      disabled={isSubmitting}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Paperclip size={16} aria-hidden="true" className="text-muted-foreground" />
                      上传文件
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActionMenuOpen(false)
                        folderInputRef.current?.click()
                      }}
                      disabled={isSubmitting}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left text-sm transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <FolderUp size={16} aria-hidden="true" className="text-muted-foreground" />
                      上传文件夹
                    </button></>)
  const modeControls = (<><PlanningToggle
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
                          ) : null}</>)
  const presentation = controlPlacement?.presentation
  const modelControl = (<><div className="flex items-center gap-2 px-3 py-2">
                            {presentation?.model?.icon ?? <Sparkles size={14} className="shrink-0" aria-hidden="true" />}
                            <span className="shrink-0">{presentation?.model?.label ?? "模型"}</span>
                            <ModelSelector
                              value={selectedModel}
                              onValueChange={(model) => {
                                setPreferredModel(model)
                              }}
                              disabled={isSubmitting}
                              compact
                              placement="top"
                            />
                          </div></>)
  const voiceControl = (asrEnabled && !isSubmitting ? (
                <button
                  type="button"
                  onClick={voice.toggle}
                  disabled={isSubmitting}
                  aria-label={isRecording ? "停止语音输入" : presentation?.voice?.label ?? "开始语音输入"}
                  title={isRecording ? "停止语音输入" : presentation?.voice?.label ?? "语音输入"}
                  className={`flex h-8 ${presentation?.voice?.label ? "gap-1 px-2 text-xs" : "w-8"} items-center justify-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                    isRecording
                      ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  {isRecording ? (
                    <VoiceWaveform level={voiceLevel} size={17} />
                  ) : (
                    presentation?.voice?.icon ?? <Mic size={17} aria-hidden="true" />
                  )}
                  {presentation?.voice?.label}
                </button>
              ) : null)
  const workspaceControl = (showWorkspaceTray ? (
          <div className="flex min-h-7 flex-wrap items-center gap-2 px-2.5 pt-1 pb-0.5 text-xs text-muted-foreground">
            {presentation?.workspace?.label ? <span>{presentation.workspace.label}</span> : null}
            <Select
              value={selectedTopicId || "none"}
              disabled={isSubmitting || topics.isLoading}
              onValueChange={(value) => {
                if (value === "__create_workspace__") {
                  setCreateWorkspaceOpen(true)
                  return
                }
                setSelectedTopicId(value === "none" ? "" : value)
              }}
            >
              <SelectTrigger
                id="home-topic-select"
                aria-label={presentation?.workspace?.label ?? "选择工作空间"}
                size="sm"
                className={`h-6 max-w-64 gap-1.5 rounded-full border-0 bg-transparent px-2 text-xs shadow-none hover:bg-foreground/[0.06] dark:bg-transparent dark:hover:bg-foreground/[0.08] [&>svg:last-child]:size-3.5 [&>svg:last-child]:opacity-70 ${
                  selectedTopicId
                    ? "font-medium text-foreground/90"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {presentation?.workspace?.icon ?? <Folder className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />}
                <SelectValue>
                  {selectedTopicId ? (selectedTopicName ?? "工作空间") : "工作空间"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectItem value="none">不选择工作空间</SelectItem>
                {visibleTopics.map((topic) => (
                  <SelectItem key={topic.id} value={topic.id}>
                    {topic.name}
                  </SelectItem>
                ))}
                <SelectSeparator />
                <SelectItem
                  value="__create_workspace__"
                  className="font-medium text-primary focus:text-primary"
                >
                  <Plus className="size-3.5 text-primary" aria-hidden="true" />
                  创建工作空间
                </SelectItem>
              </SelectContent>
            </Select>
            {topics.isError ? (
              <button
                type="button"
                className="underline transition-colors hover:text-foreground"
                onClick={() => void topics.refetch()}
              >
                工作空间加载失败，重试
              </button>
            ) : null}
          </div>
        ) : null)

  const activePrompt = guidingPrompts[promptIndex % guidingPrompts.length]
  const leavingPrompt =
    leavingPromptIndex !== null ? guidingPrompts[leavingPromptIndex % guidingPrompts.length] : null

  return (
    <>
      <div
        className={
          showWorkspaceTray
            ? "home-input-tray flex w-full flex-col rounded-[26px] border border-border/60 bg-muted/50 p-1 shadow-[0_10px_30px_-18px_rgba(15,23,42,0.15)] transition-colors dark:border-border/50 dark:bg-muted/35"
            : "flex w-full flex-col gap-2"
        }
      >
        <div
          className={`home-input-card flex w-full flex-col border bg-background px-4 pt-3 pb-2.5 transition-[box-shadow,border-color,background-color] duration-200 ${
            showWorkspaceTray ? "rounded-[22px]" : "rounded-[24px]"
          } ${
            isRecording
              ? "border-[hsl(var(--swf-success))]!"
              : isEditorFocused
                ? "border-ring/55 shadow-[0_6px_20px_-10px_rgba(15,23,42,0.18)]"
                : "border-border/75 shadow-[0_2px_8px_-4px_rgba(15,23,42,0.08)]"
          }`}
        >
          {hasTopAddon ? (
            <div className="mb-2 flex flex-col gap-2 border-b border-border/60 px-1 pb-2">
              {(!isModelLoading || bannerModelPickerOpen) && !hasAvailableModel ? (
                <div className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-1.5 text-xs text-destructive">
                  <span className="min-w-0 flex-1 leading-5">
                    {modelAvailabilityMessage || "模型服务暂时不可用，请稍后重试或重新选择模型"}
                  </span>
                  <ModelSelector
                    variant="banner"
                    value={selectedModel}
                    onValueChange={(model) => {
                      setPreferredModel(model)
                    }}
                    onOpenChange={setBannerModelPickerOpen}
                    disabled={isSubmitting || (isModelLoading && !bannerModelPickerOpen)}
                    placement="top"
                  />
                </div>
              ) : null}
              {isAppDevMode ? (
                <div className="flex items-center">
                  <div className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground">
                    <Code2 size={13} aria-hidden="true" />
                    <span>{softwareFactoryTitle}</span>
                    <button
                      type="button"
                      onClick={onClearAppDevMode}
                      className="ml-0.5 rounded-full transition-colors hover:text-foreground"
                      aria-label={`取消${softwareFactoryTitle}模式`}
                      title={`取消${softwareFactoryTitle}模式`}
                    >
                      <X size={12} />
                    </button>
                  </div>
                </div>
              ) : null}
              {attachments.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <ComposerAttachmentViewport>
                    <div className="flex flex-wrap gap-2">
                      {attachments.map((attachment) => (
                        <div
                          key={attachment.id}
                          className="flex max-w-full items-center gap-2 rounded-full border border-border bg-accent px-3 py-1 text-xs text-foreground"
                        >
                          <span className="truncate">{attachment.name}</span>
                          <span className="shrink-0 text-muted-foreground">
                            {formatFileSize(attachment.size)}
                          </span>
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
                        <span className="font-mono tabular-nums">
                          {Math.round(uploadProgress * 100)}%
                        </span>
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
              ) : null}
            </div>
          ) : null}

          <div className="relative min-w-0 cursor-text">
            {showGuidingPlaceholder ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-0 top-0 overflow-hidden py-1 text-[15px] leading-[1.55] text-muted-foreground/60 select-none"
              >
                {suggestionPreview ? <div data-slot="case-prompt-preview" className="line-clamp-2 whitespace-pre-line break-words">{suggestionPreview}</div> : <>
                {leavingPrompt !== null ? (
                  <div
                    key={`leave-${leavingPromptIndex}`}
                    className="ba-placeholder-slide-out absolute inset-x-0 top-1 truncate"
                  >
                    {leavingPrompt}
                  </div>
                ) : null}
                <div
                  key={`enter-${promptIndex}`}
                  className={leavingPrompt !== null ? "ba-placeholder-slide-in truncate" : "truncate"}
                >
                  {activePrompt}
                </div>
                </>}
              </div>
            ) : null}
            <EditorContent editor={editor} className="w-full bg-transparent" />
          </div>

          <div className="mt-1.5 flex items-center justify-between gap-2">
            <div className="flex shrink-0 items-center">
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
              <ComposerControls placement={controlPlacement} controls={{
                upload: <ComposerControlMenu label={presentation?.upload?.label ?? "上传"} icon={presentation?.upload?.icon ?? <Paperclip size={16} />}>                    {uploadControls}
</ComposerControlMenu>,
                reference: <ComposerControlMenu label={presentation?.reference?.label ?? "引用与技能"} icon={presentation?.reference?.icon ?? <Sparkles size={16} />}>                    <ConnectButton
                      variant="submenu"
                      sessionId={null}
                      open={actionSubmenu === "connectors"}
                      onOpenChange={(open) => {
                        setSubmenuOpen("connectors", open)
                      }}
                      pendingPlugins={pendingPlugins}
                      onPendingPluginsChange={(next) => void selectPlugins(next)}
                      pendingPluginsDisabledReason={
                        isAppDevMode
                          ? disabledPluginHint
                          : checkingPlugin || configuringPlugin
                            ? "正在检查插件配置"
                            : null
                      }
                      excludedComputers={excludedComputers}
                      onExcludedComputersChange={setExcludedComputers}
                    />
                    <SkillActionMenu
                      open={actionSubmenu === "skills"}
                      onOpenChange={(open) => setSubmenuOpen("skills", open)}
                      renderMode={resolveSkillVisibilityMode(useRenderModeStore.getState())}
                      disabled={isSubmitting}
                      onManage={() => {
                        setActionMenuOpen(false)
                        navigate("/skills")
                      }}
                      onSelect={(item) => {
                        if (item.type !== "skill") return
                        setActionMenuOpen(false)
                        editorRef.current
                          ?.chain()
                          .insertContent([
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
                            { type: "text", text: " " },
                          ])
                          .run()
                      }}
                    />

                  <button type="button" onClick={() => editorRef.current?.chain().focus().insertContent("@").run()} className="block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-accent">引用文件</button>
                </ComposerControlMenu>,
                  mode: <ComposerControlMenu label={presentation?.mode?.label ?? "模式"} icon={presentation?.mode?.icon ?? <Settings2 size={16} />}>{modeControls}</ComposerControlMenu>,
                model: modelControl,
                workspace: workspaceControl,
                voice: (voiceControl),
              }}>
              {shown("upload") || shown("reference") || shown("mode") || shown("model") || fixedTopicId === undefined ? <PopoverPrimitive.Root
                open={actionMenuOpen}
                onOpenChange={(open) => {
                  setActionMenuOpen(open)
                  if (!open) setActionSubmenu(null)
                }}
              >
                <PopoverPrimitive.Trigger asChild>
                  <button
                    type="button"
                    aria-label="添加内容"
                    title="添加内容"
                    className="-ml-1 flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <Plus size={19} aria-hidden="true" />
                  </button>
                </PopoverPrimitive.Trigger>
                <PopoverPrimitive.Portal>
                  <PopoverPrimitive.Content
                    side="top"
                    align="start"
                    sideOffset={8}
                    onCloseAutoFocus={(event) => {
                      event.preventDefault()
                      editorRef.current?.commands.focus()
                    }}
                    className="z-30 w-[min(240px,calc(100vw-2rem))] origin-(--radix-popover-content-transform-origin) overflow-visible rounded-2xl border border-border bg-popover p-1.5 text-sm text-popover-foreground shadow-[var(--swf-shadow-overlay)] outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
                  >
                    {shown("upload") ? uploadControls : null}
                    {shown("reference") ? (<>
                    <ConnectButton
                      variant="submenu"
                      sessionId={null}
                      open={actionSubmenu === "connectors"}
                      onOpenChange={(open) => {
                        setSubmenuOpen("connectors", open)
                      }}
                      pendingPlugins={pendingPlugins}
                      onPendingPluginsChange={(next) => void selectPlugins(next)}
                      pendingPluginsDisabledReason={
                        isAppDevMode
                          ? disabledPluginHint
                          : checkingPlugin || configuringPlugin
                            ? "正在检查插件配置"
                            : null
                      }
                      excludedComputers={excludedComputers}
                      onExcludedComputersChange={setExcludedComputers}
                    />
                    <SkillActionMenu
                      open={actionSubmenu === "skills"}
                      onOpenChange={(open) => setSubmenuOpen("skills", open)}
                      renderMode={resolveSkillVisibilityMode(useRenderModeStore.getState())}
                      disabled={isSubmitting}
                      onManage={() => {
                        setActionMenuOpen(false)
                        navigate("/skills")
                      }}
                      onSelect={(item) => {
                        if (item.type !== "skill") return
                        setActionMenuOpen(false)
                        editorRef.current
                          ?.chain()
                          .insertContent([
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
                            { type: "text", text: " " },
                          ])
                          .run()
                      }}
                    />
                    </>) : null}
                    {shown("mode") || shown("model") ? <InputActionSubmenu
                      label="更多选项"
                      icon={<Settings2 size={16} aria-hidden="true" />}
                      open={actionSubmenu === "mode"}
                      onOpenChange={(open) => setSubmenuOpen("mode", open)}
                      disabled={isSubmitting}
                    >
                      <div className="flex flex-col gap-0.5 py-0.5 text-xs">
                        {shown("mode") ? modeControls : null}
                        {shown("model") ? modelControl : null}
                      </div>
                    </InputActionSubmenu> : null}
                    {fixedTopicId === undefined ? (
                      <>
                        {shown("upload") || shown("reference") || shown("mode") || shown("model") ? <div className="my-1 border-t border-border" /> : null}
                        <CreateAnonymousSessionButton />
                      </>
                    ) : null}
                  </PopoverPrimitive.Content>
                </PopoverPrimitive.Portal>
              </PopoverPrimitive.Root> : null}
              </ComposerControls>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {!customPlacement && shown("voice") ? (voiceControl) : null}
              <button
                type="button"
                onClick={() => void handleSend()}
                disabled={
                  !hasReadyPayload || isSubmitting || isModelLoading || !hasAvailableModel || isRecording
                }
                aria-label={isSubmitting ? "正在发送" : "发送"}
                title={
                  !isModelLoading && !hasAvailableModel
                    ? modelAvailabilityMessage
                    : isSubmitting
                      ? "正在发送…"
                      : "发送"
                }
                className={`flex h-8 w-8 items-center justify-center rounded-full transition-[background-color,color,opacity,box-shadow] ${
                  isSubmitting
                    ? "bg-primary text-primary-foreground opacity-90"
                    : hasReadyPayload && !isModelLoading && hasAvailableModel && !isRecording
                      ? "bg-primary text-primary-foreground shadow-sm hover:opacity-90"
                      : "bg-primary/20 text-primary/70"
                } disabled:cursor-not-allowed`}
              >
                {isSubmitting ? (
                  <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                ) : (
                  <ArrowUp size={16} aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
        </div>

        {!customPlacement && shown("workspace") ? workspaceControl : null}
      </div>
      {configuringPlugin ? (
        <SessionPluginConfigDialog
          client={client}
          sessionId="_account"
          plugin={{
            name: configuringPlugin.name,
            display_name: configuringPlugin.displayName,
            icon: null,
          }}
          onSaved={(config) => {
            if (config.state === "configured") {
              verifiedPlugins.add(configuringPlugin.name)
              if (!pendingPlugins.some((plugin) => plugin.name === configuringPlugin.name)) {
                setPluginSelectionState({
                  epoch: authEpoch,
                  items: [...pendingPlugins, configuringPlugin],
                })
              }
              setConfiguringPluginState(null)
            }
          }}
          onClose={() => setConfiguringPluginState(null)}
        />
      ) : null}
      <CreateChatGroupDialog
        open={groupsEnabled && createWorkspaceOpen}
        onOpenChange={setCreateWorkspaceOpen}
        onCreated={async (created) => {
          await queryClient.invalidateQueries({ queryKey: ["chat-groups"] })
          if (created?.id) {
            setSelectedTopicId(created.id)
          }
        }}
      />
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
