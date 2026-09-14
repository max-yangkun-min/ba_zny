import {
  dryRunModelRequest,
  modelConfigApi,
  type ModelAuthMode,
  type RuntimeModelConfig,
  type RuntimeModelConfigCollection,
  type RuntimeProviderConfig,
  type ThinkingOffMode,
  type ThinkingRequestFormat,
  type UpdateRuntimeModelConfig,
  type UpdateRuntimeProvider,
  type UpdateRuntimeModelService,
} from "@/agent"
import { setPanelResizeDragging } from "@/components/layout/ResizeHandle"
import * as AlertDialog from "@radix-ui/react-alert-dialog"
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileJson,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react"
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { toast } from "sonner"

import { reasoningLevelLabel } from "@/agent/lib/reasoning-levels"
import { copyToClipboard } from "@/agent/lib/utils"
import { filterModelCandidates } from "./model-candidate-search"
import { diffLines } from "./json-line-diff"
import {
  ModelProbeReport,
  type ProbeDraftMetadata,
  type ProbeDraftPatch,
} from "./ModelProbeReport"
import {
  EMPTY_REQUEST_PARAMS,
  isValidJsonObject,
  requestParamsFromModel,
  type RequestParamsFormState,
} from "./ModelRequestParamsCard"

const QUERY_KEY = ["admin-model-config"] as const

interface ServiceFormState {
  baseUrl: string
  apiKey: string
  thinkingRequestFormat: ThinkingRequestFormat
  authMode: ModelAuthMode
}

interface ModelFormState {
  model: string
  displayName: string
  enabled: boolean
  contextWindow: string
  supportsText: boolean
  supportsVision: boolean
  supportsReasoning: boolean
  reasoningCapabilityProbed: boolean
  reasoningEffortMap: Record<string, string>
  supportsDeveloperRole: boolean
  supportsReasoningEffort: boolean
  supportsStreamUsage: boolean
  params: RequestParamsFormState
}

type ModelSettingsTab = "basic" | "request" | "compat"
type InspectorTab = "config" | "request"
type ResizablePanel = "catalog" | "inspector"

interface PanelWidths {
  catalog: number
  inspector: number
}

const DEFAULT_PANEL_WIDTHS: PanelWidths = { catalog: 304, inspector: 340 }
const PANEL_WIDTH_LIMITS: Record<ResizablePanel, { min: number; max: number }> = {
  catalog: { min: 240, max: 460 },
  inspector: { min: 280, max: 560 },
}

export function clampModelPanelWidth(panel: ResizablePanel, width: number): number {
  const limits = PANEL_WIDTH_LIMITS[panel]
  return Math.min(limits.max, Math.max(limits.min, Math.round(width)))
}

const EMPTY_MODEL_FORM: ModelFormState = {
  model: "",
  displayName: "",
  enabled: true,
  contextWindow: "",
  supportsText: true,
  supportsVision: true,
  supportsReasoning: false,
  reasoningCapabilityProbed: false,
  reasoningEffortMap: {},
  supportsDeveloperRole: true,
  supportsReasoningEffort: true,
  supportsStreamUsage: true,
  params: EMPTY_REQUEST_PARAMS,
}

const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const

/** 「关」在各方言下实际发送到请求里的内容，供管理员核对。 */
const OFF_MODE_REQUEST_SUMMARY: Record<ThinkingOffMode, string> = {
  disable: "thinking: disabled",
  effort_none: "effort: none",
  omit: "（不发送）",
  unsupported: "（不提供）",
}

/** 「关」在各方言下的实际含义，用于把区别直接标在界面上。 */
const OFF_MODE_NOTICES: Record<ThinkingOffMode, string> = {
  disable: "关闭：向服务端发送明确的关闭指令。",
  effort_none: "关闭：仅请求最低思考强度，部分服务仍可能输出思考内容。",
  omit: "该服务没有可用的关闭开关，选择关闭也无法保证生效。",
  unsupported: "该服务强制开启思考，无法关闭。",
}
function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs)
    return () => clearTimeout(timer)
  }, [value, delayMs])
  return debounced
}

export function toggleProviderExpanded(
  expanded: Record<string, boolean>,
  providerId: string,
): Record<string, boolean> {
  return { ...expanded, [providerId]: !(expanded[providerId] ?? true) }
}

export function serializeReasoningEffortMap(
  values: Record<string, string>,
): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(values).map(([level, value]) => {
      const normalized = value.trim()
      return [level, !normalized || normalized.toLowerCase() === "null" ? null : normalized]
    }),
  )
}

export function resolveReasoningEffortMap(
  explicit: Record<string, string>,
  inherited: Record<string, string | null> | undefined,
  dialect: Record<string, string | null> | undefined,
): Record<string, string | null> {
  if (Object.keys(explicit).length > 0) return serializeReasoningEffortMap(explicit)
  if (inherited && Object.keys(inherited).length > 0) return { ...inherited }
  return { ...(dialect || {}) }
}

/**
 * 「关」是开关语义，不是思考强度档位。
 *
 * 它能不能选、选下去发什么，取决于方言的 `thinking_off_mode`，与
 * `thinking_level_map` 无关——后者只描述开启思考后的各档强度。
 * 早期实现按「映射值非空」过滤，导致所有方言的「关」都被隐藏，
 * 管理员只能选最低档强度，看上去就像关不掉思考。
 */
export function resolveThinkingOffPresentation(
  offMode: ThinkingOffMode | undefined,
): { mode: ThinkingOffMode; selectable: boolean; notice: string; requestSummary: string } {
  const mode: ThinkingOffMode = offMode ?? "omit"
  return {
    mode,
    selectable: mode !== "omit" && mode !== "unsupported",
    notice: OFF_MODE_NOTICES[mode],
    requestSummary: OFF_MODE_REQUEST_SUMMARY[mode],
  }
}

interface ModelAvailabilityPresentation {
  label: string
  listLabel: string | null
  probePassed: boolean
  canEnable: boolean
}

/** “运行过检测”和“检测通过”是两个不同状态。 */
export function getModelAvailabilityPresentation(
  model: Pick<
    RuntimeModelConfig["model"],
    "chat_availability" | "disabled_reason" | "enabled" | "probed_at"
  >,
): ModelAvailabilityPresentation {
  if (model.chat_availability === "unsupported") {
    const label = model.disabled_reason || "该模型不能用于即时对话"
    return { label, listLabel: label, probePassed: false, canEnable: false }
  }
  if (model.chat_availability === "unhealthy") {
    const label = "当前暂不可用，请重新检测"
    return { label, listLabel: label, probePassed: false, canEnable: false }
  }
  if (model.chat_availability === "unknown") {
    const label = model.probed_at ? "检测结果未确认，仍可使用" : "尚未检测，仍可使用"
    return { label, listLabel: model.enabled ? null : label, probePassed: false, canEnable: true }
  }

  const probePassed = Boolean(model.probed_at)
  if (model.enabled) {
    return { label: "已启用，可供用户选择", listLabel: null, probePassed, canEnable: true }
  }
  return {
    label: probePassed ? "检测通过，可启用" : "已停用，不出现在模型选择器",
    listLabel: probePassed ? "检测通过，可启用" : null,
    probePassed,
    canEnable: true,
  }
}

/** 不可用于即时对话的模型即使收到旧的 enabled=true，也必须显示为关闭。 */
export function isModelEnabledForDisplay(
  model: Pick<RuntimeModelConfig["model"], "chat_availability" | "enabled">,
): boolean {
  return model.enabled && !["unsupported", "unhealthy"].includes(model.chat_availability)
}

export function withOptimisticDefaultModel(
  collection: RuntimeModelConfigCollection,
  modelId: string,
): RuntimeModelConfigCollection {
  return {
    ...collection,
    default_model_id: modelId,
    admin_default_model_id: modelId,
    admin_default_available: true,
    default_source: "admin",
  }
}

export function modelFormFromConfig(config: RuntimeModelConfig): ModelFormState {
  return {
    model: config.model.id,
    displayName: config.model.display_name || config.model.label,
    enabled: config.model.enabled ?? true,
    contextWindow: config.model.context_window > 0 ? String(config.model.context_window) : "",
    supportsText: config.model.supports_text ?? true,
    supportsVision: config.model.supports_vision,
    supportsReasoning: config.model.supports_reasoning ?? false,
    reasoningCapabilityProbed: config.model.reasoning_capability_probed ?? false,
    reasoningEffortMap: Object.fromEntries(
      Object.entries(config.model.reasoning_effort_map || {}).map(([key, value]) => [
        key,
        value ?? "",
      ]),
    ),
    supportsDeveloperRole: config.model.supports_developer_role ?? true,
    supportsReasoningEffort:
      config.model.supports_reasoning_effort ??
      config.model.supported_reasoning_levels.length > 0,
    supportsStreamUsage: config.model.supports_stream_usage ?? true,
    params: requestParamsFromModel(config.model),
  }
}

export function runtimeProvidersFromCollection(
  collection: RuntimeModelConfigCollection,
): RuntimeProviderConfig[] {
  if (collection.providers?.length) return collection.providers
  return [
    {
      id: "default",
      name: collection.service.name || "默认 Provider",
      service: collection.service,
      enabled: true,
      headers: {},
      model_count: collection.items.length,
      last_synced_at: null,
      last_sync_error: null,
    },
  ]
}

export function ModelConfigPanel({ active = true, compactAtAdmin = false }: { active?: boolean; compactAtAdmin?: boolean }) {
  const queryClient = useQueryClient()
  const loadedSelectionRef = useRef<string | null | undefined>(undefined)
  const [selectedId, setSelectedId] = useState<string | null | undefined>()
  const [serviceForm, setServiceForm] = useState<ServiceFormState>({
    baseUrl: "",
    apiKey: "",
    thinkingRequestFormat: "auto",
    authMode: "fixed_key",
  })
  const [serviceDirty, setServiceDirty] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [clearKey, setClearKey] = useState(false)
  const [serviceMessage, setServiceMessage] = useState("")
  const [candidateModels, setCandidateModels] = useState<string[]>([])
  const [candidateService, setCandidateService] = useState("")
  const [candidateSearch, setCandidateSearch] = useState("")
  const [modelForm, setModelForm] = useState(EMPTY_MODEL_FORM)
  const [defaultSearch, setDefaultSearch] = useState("")
  const [defaultOpen, setDefaultOpen] = useState(false)
  const [catalogSearch, setCatalogSearch] = useState("")
  const [settingsTab, setSettingsTab] = useState<ModelSettingsTab>("basic")
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("config")
  const [serviceDrawerOpen, setServiceDrawerOpen] = useState(false)
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null)
  const [providerEnabledForm, setProviderEnabledForm] = useState(true)
  const [providerNameForm, setProviderNameForm] = useState("")
  const [providerHeadersForm, setProviderHeadersForm] = useState("{}")
  const [modelProviderId, setModelProviderId] = useState("default")
  const [providerExpanded, setProviderExpanded] = useState<Record<string, boolean>>({})
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false)
  const [probeStartRequestId, setProbeStartRequestId] = useState(0)
  const [pendingProbeMetadata, setPendingProbeMetadata] =
    useState<ProbeDraftMetadata | null>(null)
  const [panelWidths, setPanelWidths] = useState(DEFAULT_PANEL_WIDTHS)
  const [resizingPanel, setResizingPanel] = useState<ResizablePanel | null>(null)
  const panelResizeCleanupRef = useRef<(() => void) | null>(null)

  useEffect(
    () => () => {
      panelResizeCleanupRef.current?.()
    },
    [],
  )

  const setPanelWidth = (panel: ResizablePanel, width: number) => {
    setPanelWidths((current) => ({
      ...current,
      [panel]: clampModelPanelWidth(panel, width),
    }))
  }

  const beginPanelResize = (
    panel: ResizablePanel,
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    if (window.innerWidth <= (compactAtAdmin ? 1360 : 1120)) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    panelResizeCleanupRef.current?.()
    const startX = event.clientX
    const startWidth = panelWidths[panel]
    const direction = panel === "catalog" ? 1 : -1
    const previousCursor = document.body.style.cursor
    const previousUserSelect = document.body.style.userSelect
    document.body.style.cursor = "ew-resize"
    document.body.style.userSelect = "none"
    setResizingPanel(panel)
    // 手写把手不经过 ResizeHandle.tsx，要自己成对调用，接入全站拖拽遮罩（app.css）。
    setPanelResizeDragging(true)

    const handlePointerMove = (pointerEvent: PointerEvent) => {
      setPanelWidth(panel, startWidth + (pointerEvent.clientX - startX) * direction)
    }
    const cleanup = () => {
      window.removeEventListener("pointermove", handlePointerMove)
      window.removeEventListener("pointerup", cleanup)
      window.removeEventListener("pointercancel", cleanup)
      document.body.style.cursor = previousCursor
      document.body.style.userSelect = previousUserSelect
      setResizingPanel(null)
      panelResizeCleanupRef.current = null
      setPanelResizeDragging(false)
    }
    panelResizeCleanupRef.current = cleanup
    window.addEventListener("pointermove", handlePointerMove)
    window.addEventListener("pointerup", cleanup)
    window.addEventListener("pointercancel", cleanup)
  }

  const handlePanelResizeKey = (
    panel: ResizablePanel,
    event: KeyboardEvent<HTMLDivElement>,
  ) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
    event.preventDefault()
    const physicalDelta = event.key === "ArrowRight" ? 20 : -20
    const widthDelta = panel === "catalog" ? physicalDelta : -physicalDelta
    setPanelWidth(panel, panelWidths[panel] + widthDelta)
  }

  const visibleCandidateModels = useMemo(
    () => filterModelCandidates(candidateModels, candidateSearch),
    [candidateModels, candidateSearch],
  )

  const query = useQuery({
    queryKey: QUERY_KEY,
    queryFn: modelConfigApi.getRuntimeModelConfigs,
    enabled: active,
    // 运行中的聊天可能触发模型自动停用；模型服务页需要及时同步该状态。
    refetchInterval: active ? 3_000 : false,
    refetchIntervalInBackground: false,
  })

  const runtimeProviders = useMemo(() => {
    if (!query.data) return []
    return runtimeProvidersFromCollection(query.data)
  }, [query.data])

  const selectedItem =
    selectedId == null ? undefined : query.data?.items.find((item) => item.id === selectedId)
  const editingProvider = runtimeProviders.find((provider) => provider.id === editingProviderId)
  const currentProvider = runtimeProviders.find(
    (provider) => provider.id === (selectedItem?.provider_id || modelProviderId || "default"),
  )
  const savedModelForm = selectedItem ? modelFormFromConfig(selectedItem) : EMPTY_MODEL_FORM
  const modelDirty =
    selectedId === null
      ? Boolean(modelForm.model.trim())
      : Boolean(selectedItem && JSON.stringify(savedModelForm) !== JSON.stringify(modelForm))

  useEffect(() => {
    if (!query.data) return
    if (selectedId === undefined) {
      setSelectedId(query.data.default_model_id)
      return
    }
    if (selectedId === null) return
    const selected = query.data.items.find((item) => item.id === selectedId)
    if (!selected) {
      setSelectedId(query.data.default_model_id)
      return
    }
    if (loadedSelectionRef.current === selectedId) {
      // 运行期隔离是服务端的强制状态。保留其他未保存表单内容，只把旧的
      // enabled=true 收敛为关闭，避免出现“开着但不可点击”。
      if (!selected.model.enabled && modelForm.enabled) {
        setModelForm((value) => ({ ...value, enabled: false }))
      }
      return
    }
    setModelForm(modelFormFromConfig(selected))
    setPendingProbeMetadata(null)
    setModelProviderId(selected.provider_id ?? "default")
    setCandidateSearch("")
    loadedSelectionRef.current = selectedId
  }, [modelForm.enabled, query.data, selectedId])

  const selected = selectedItem
  const selectedAvailability = selected
    ? getModelAvailabilityPresentation({ ...selected.model, enabled: modelForm.enabled })
    : null
  const selectedEnabled = selected
    ? isModelEnabledForDisplay({ ...selected.model, enabled: modelForm.enabled })
    : modelForm.enabled

  const applyCollection = (collection: RuntimeModelConfigCollection) => {
    queryClient.setQueryData(QUERY_KEY, collection)
    // 管理配置和聊天模型目录来自两个接口。保存后连未挂载页面的缓存也
    // 主动刷新，避免回到聊天页时继续使用保存前的思考档位。
    void queryClient.refetchQueries({ queryKey: ["model-config"], type: "all" })
    void queryClient.invalidateQueries({ queryKey: ["model-dryrun"] })
  }

  const applyProbeDraft = (patch: ProbeDraftPatch, metadata: ProbeDraftMetadata) => {
    setModelForm((value) => ({
      ...value,
      ...(patch.supportsText !== undefined ? { supportsText: patch.supportsText } : {}),
      ...(patch.supportsVision !== undefined ? { supportsVision: patch.supportsVision } : {}),
      ...(patch.supportsReasoning !== undefined
        ? { supportsReasoning: patch.supportsReasoning }
        : {}),
      ...(patch.supportsReasoning !== undefined
        ? { reasoningCapabilityProbed: true }
        : {}),
      ...(metadata.reasoningCapabilityProbed !== undefined
        ? { reasoningCapabilityProbed: metadata.reasoningCapabilityProbed }
        : {}),
      ...(patch.supportsStreamUsage !== undefined
        ? { supportsStreamUsage: patch.supportsStreamUsage }
        : {}),
      ...(patch.reasoningEffortMap
        ? { reasoningEffortMap: patch.reasoningEffortMap }
        : {}),
      params: {
        ...value.params,
        ...(patch.dialect ? { dialect: patch.dialect } : {}),
        ...(patch.maxTokensField ? { maxTokensField: patch.maxTokensField } : {}),
        ...(patch.sendToolChoice !== undefined
          ? {
              sendToolChoice: patch.sendToolChoice,
              // 运行时只要 tool_choice 非 omit 就会发送；探测判定不支持时
              // 必须一并清掉，与开关行为一致。
              toolChoice: patch.sendToolChoice ? ("auto" as const) : ("omit" as const),
            }
          : {}),
      },
    }))
    setPendingProbeMetadata(metadata)
  }

  const servicePayload = (): UpdateRuntimeModelService | null => {
    if (!serviceForm.baseUrl.trim()) {
      toast.error("请填写模型服务地址")
      return null
    }
    const service: UpdateRuntimeModelService = {
      base_url: serviceForm.baseUrl.trim(),
      thinking_request_format: serviceForm.thinkingRequestFormat,
      auth_mode: serviceForm.authMode,
    }
    if (clearKey) service.api_key = ""
    else if (serviceForm.apiKey.trim()) service.api_key = serviceForm.apiKey.trim()
    return service
  }

  const serviceTestMutation = useMutation({
    mutationFn: modelConfigApi.listModelCandidates,
    onSuccess: (result) => {
      setCandidateModels(result.models)
      setCandidateService(result.service_name)
      setCandidateSearch("")
      setServiceMessage(`连接正常，已读取 ${result.models.length} 个模型`)
    },
    onError: (error: Error) => {
      setCandidateModels([])
      setCandidateService("")
      setServiceMessage(error.message || "模型服务连接失败")
    },
  })

  const serviceSaveMutation = useMutation({
    mutationFn: ({
      providerId,
      payload,
    }: {
      providerId: string | null
      payload: UpdateRuntimeProvider
    }) =>
      providerId
        ? modelConfigApi.updateRuntimeProvider(providerId, payload)
        : modelConfigApi.createRuntimeProvider(payload),
    onSuccess: (collection, variables) => {
      applyCollection(collection)
      const savedProvider = variables.providerId
        ? collection.providers?.find((item) => item.id === variables.providerId)
        : collection.providers?.find((item) => item.name === variables.payload.name)
      if (savedProvider) setModelProviderId(savedProvider.id)
      setServiceDirty(false)
      setClearKey(false)
      setShowKey(false)
      setServiceDrawerOpen(false)
      toast.success("模型服务连接已保存")
    },
    onError: (error: Error) => toast.error(error.message || "模型服务连接保存失败"),
  })

  const providerDeleteMutation = useMutation({
    mutationFn: modelConfigApi.deleteRuntimeProvider,
    onSuccess: (collection) => {
      applyCollection(collection)
      setSelectedId(collection.default_model_id)
      setServiceDrawerOpen(false)
      setServiceDirty(false)
      toast.success("Provider 已删除")
    },
    onError: (error: Error) => toast.error(error.message || "Provider 删除失败"),
  })

  const providerSyncMutation = useMutation({
    mutationFn: modelConfigApi.syncAllRuntimeProviders,
    onSuccess: (collection) => {
      applyCollection(collection)
      toast.success("所有 Provider 模型目录已刷新")
    },
    onError: (error: Error) => toast.error(error.message || "模型目录刷新失败"),
  })

  const modelSaveMutation = useMutation({
    mutationFn: async ({
      payload,
      id,
    }: {
      payload: UpdateRuntimeModelConfig
      id: string | null
    }) => {
      const collection = id
        ? modelConfigApi.updateRuntimeModelConfig(id, payload)
        : modelConfigApi.createRuntimeModelConfig(payload)
      let resolved = await collection
      if (!pendingProbeMetadata) return resolved
      const savedId =
        id ??
        resolved.items.find(
          (item) =>
            item.model.id === payload.model.id &&
            (item.provider_id ?? "default") === payload.model.provider_id,
        )?.id
      if (!savedId) return resolved
      resolved = await modelConfigApi.applyModelProbeSuite({
        model_id: savedId,
        summary: pendingProbeMetadata.summary,
        chat_availability: pendingProbeMetadata.chatAvailability,
      })
      return resolved
    },
    onSuccess: (collection, variables) => {
      applyCollection(collection)
      const saved = variables.id
        ? collection.items.find((item) => item.id === variables.id)
        : collection.items.find(
            (item) =>
              item.model.id === variables.payload.model.id &&
              (item.provider_id ?? "default") === variables.payload.model.provider_id,
          )
      if (saved) {
        setModelForm(modelFormFromConfig(saved))
        loadedSelectionRef.current = saved.id
      }
      setPendingProbeMetadata(null)
      setSelectedId(saved?.id ?? collection.default_model_id)
      toast.success(variables.id ? "模型配置已更新" : "模型配置已新建")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const modelEnabledMutation = useMutation({
    mutationFn: ({ item, enabled }: { item: RuntimeModelConfig; enabled: boolean }) =>
      modelConfigApi.updateRuntimeModelConfig(item.id, {
        model: {
          id: item.model.id,
          provider_id: item.provider_id,
          display_name: item.model.display_name || item.model.label,
          enabled,
          context_window: item.model.context_window || null,
          supports_text: item.model.supports_text,
          supports_vision: item.model.supports_vision,
          supports_reasoning: item.model.supports_reasoning,
          reasoning_capability_probed: item.model.reasoning_capability_probed,
          dialect: item.model.dialect,
          reasoning_level: item.model.reasoning_level,
          reasoning_effort_map: item.model.reasoning_effort_map,
          supports_developer_role: item.model.supports_developer_role,
          supports_reasoning_effort: item.model.supports_reasoning_effort,
          supports_stream_usage: item.model.supports_stream_usage,
          max_tokens: item.model.max_tokens,
          max_tokens_field: item.model.max_tokens_field,
          temperature: item.model.temperature,
          top_p: item.model.top_p,
          send_tool_choice: item.model.send_tool_choice,
          tool_choice: item.model.tool_choice,
          extra_body: item.model.extra_body,
        },
      }),
    onSuccess: (collection, variables) => {
      applyCollection(collection)
      if (selectedId === variables.item.id) {
        setModelForm((value) => ({ ...value, enabled: variables.enabled }))
      }
      toast.success(variables.enabled ? "模型已启用" : "模型已停用")
    },
    onError: (error: Error) => toast.error(error.message || "模型状态更新失败"),
  })

  const defaultMutation = useMutation({
    mutationFn: (modelId: string) =>
      modelId
        ? modelConfigApi.setDefaultRuntimeModelConfig(modelId)
        : modelConfigApi.clearDefaultRuntimeModelConfig(),
    onMutate: async (modelId) => {
      await queryClient.cancelQueries({ queryKey: QUERY_KEY })
      const previous = queryClient.getQueryData<RuntimeModelConfigCollection>(QUERY_KEY)
      if (previous && modelId) {
        queryClient.setQueryData(QUERY_KEY, withOptimisticDefaultModel(previous, modelId))
      }
      return { previous }
    },
    onSuccess: (collection) => {
      applyCollection(collection)
      toast.success("已设为新会话默认模型")
    },
    onError: (error: Error, _modelId, context) => {
      if (context?.previous) queryClient.setQueryData(QUERY_KEY, context.previous)
      toast.error(error.message || "设置默认模型失败，已恢复原默认模型")
    },
  })

  const draftRequestParams = useMemo(
    () => ({
      dialect: modelForm.params.dialect,
      reasoning_level: modelForm.params.reasoningLevel,
      ...(Object.keys(modelForm.reasoningEffortMap).length > 0
        ? {
            reasoning_effort_map: serializeReasoningEffortMap(modelForm.reasoningEffortMap),
          }
        : {}),
      supports_developer_role: modelForm.supportsDeveloperRole,
      supports_reasoning_effort: modelForm.supportsReasoningEffort,
      supports_stream_usage: modelForm.supportsStreamUsage,
      max_tokens: modelForm.params.maxTokens.trim() ? Number(modelForm.params.maxTokens) : null,
      max_tokens_field: modelForm.params.maxTokensField,
      temperature: modelForm.params.temperature.trim()
        ? Number(modelForm.params.temperature)
        : null,
      top_p: modelForm.params.topP.trim() ? Number(modelForm.params.topP) : null,
      send_tool_choice: modelForm.params.sendToolChoice,
      tool_choice: modelForm.params.toolChoice,
      extra_body:
        modelForm.params.extraBody.trim() && isValidJsonObject(modelForm.params.extraBody)
          ? JSON.parse(modelForm.params.extraBody)
          : null,
      context_window: modelForm.contextWindow.trim() ? Number(modelForm.contextWindow) : null,
      supports_vision: modelForm.supportsVision,
    }),
    [modelForm],
  )
  const debouncedDraftParams = useDebouncedValue(draftRequestParams, 500)

  const savedPreviewQuery = useQuery({
    queryKey: ["model-dryrun", selectedId, "saved"],
    enabled: active && inspectorTab === "request" && Boolean(selectedId),
    queryFn: () => dryRunModelRequest({ model_id: selectedId as string }),
  })
  const draftPreviewQuery = useQuery({
    queryKey: ["model-dryrun", selectedId, "draft", debouncedDraftParams],
    enabled: active && inspectorTab === "request" && Boolean(selectedId) && modelDirty,
    queryFn: () =>
      dryRunModelRequest({ model_id: selectedId as string, draft_params: debouncedDraftParams }),
    placeholderData: keepPreviousData,
  })

  const markServiceChanged = (update: (value: ServiceFormState) => ServiceFormState) => {
    setServiceForm(update)
    setServiceDirty(true)
    setServiceMessage("")
  }

  const resetModelMessages = () => {
    setPendingProbeMetadata(null)
  }

  const confirmDiscardDraft = () =>
    !modelDirty || window.confirm("当前模型有未保存的修改，切换后将丢失。确定切换吗？")

  const choose = (id: string) => {
    if (id === selectedId) return
    if (!confirmDiscardDraft()) return
    const item = query.data?.items.find((value) => value.id === id)
    if (item) setModelProviderId(item.provider_id ?? "default")
    loadedSelectionRef.current = null
    setSelectedId(id)
    setSettingsTab("basic")
    resetModelMessages()
  }

  const createNew = (providerId = modelProviderId || query.data?.active_provider_id || "default") => {
    if (!confirmDiscardDraft()) return
    setModelProviderId(providerId)
    loadedSelectionRef.current = null
    setSelectedId(null)
    setModelForm(EMPTY_MODEL_FORM)
    setSettingsTab("basic")
    setCandidateSearch("")
    resetModelMessages()
  }

  const openProvider = (providerId: string | null) => {
    setEditingProviderId(providerId)
    const provider = runtimeProviders.find((item) => item.id === providerId)
    setProviderEnabledForm(provider?.enabled ?? true)
    setProviderNameForm(provider?.name ?? "")
    setProviderHeadersForm(JSON.stringify(provider?.headers || {}, null, 2))
    setServiceForm({
      baseUrl: provider?.service.base_url ?? "",
      apiKey: "",
      thinkingRequestFormat: provider?.service.thinking_request_format ?? "auto",
      authMode: provider?.service.auth_mode ?? "fixed_key",
    })
    setClearKey(false)
    setServiceDirty(false)
    setServiceMessage("")
    setServiceDrawerOpen(true)
  }

  const closeProviderDrawer = () => {
    setServiceDrawerOpen(false)
    setServiceDirty(false)
    setServiceMessage("")
    setShowKey(false)
  }

  const providerPayload = (): UpdateRuntimeProvider | null => {
    const service = servicePayload()
    if (!service) return null
    if (!providerNameForm.trim()) {
      toast.error("请填写 Provider 名称")
      return null
    }
    if (!isValidJsonObject(providerHeadersForm)) {
      toast.error("Provider 请求头必须是合法的 JSON 对象")
      return null
    }
    return {
      name: providerNameForm.trim(),
      service,
      headers: JSON.parse(providerHeadersForm),
      enabled: providerEnabledForm,
    }
  }

  const saveModel = () => {
    if (!currentProvider?.service.base_url.trim()) {
      toast.error("请先保存 Provider 连接")
      return
    }
    const modelId = modelForm.model.trim()
    const rawContextWindow = modelForm.contextWindow.trim()
    const contextWindow = rawContextWindow ? Number(rawContextWindow) : null
    const catalogModel = query.data?.items.find(
        (item) =>
          item.model.id === modelId && (item.provider_id ?? "default") === modelProviderId,
    )
    if (
      !modelId ||
      (contextWindow !== null && (!Number.isInteger(contextWindow) || contextWindow <= 0)) ||
      (contextWindow === null && !catalogModel)
    ) {
      toast.error("新增模型时请填写有效的上下文上限")
      return
    }
    const params = modelForm.params
    if (params.extraBody.trim() && !isValidJsonObject(params.extraBody)) {
      toast.error("请求体覆盖必须是合法的 JSON 对象")
      return
    }
    modelSaveMutation.mutate({
      id: selectedId ?? null,
      payload: {
        model: {
          id: modelId,
          provider_id: modelProviderId,
          display_name: modelForm.displayName.trim(),
          enabled: modelForm.enabled,
          context_window: contextWindow,
          supports_text: modelForm.supportsText,
          supports_vision: modelForm.supportsVision,
          supports_reasoning: modelForm.supportsReasoning,
          reasoning_capability_probed: modelForm.reasoningCapabilityProbed,
          dialect: params.dialect,
          reasoning_level: params.reasoningLevel,
          reasoning_effort_map: serializeReasoningEffortMap(modelForm.reasoningEffortMap),
          supports_developer_role: modelForm.supportsDeveloperRole,
          supports_reasoning_effort: modelForm.supportsReasoningEffort,
          supports_stream_usage: modelForm.supportsStreamUsage,
          max_tokens: params.maxTokens.trim() ? Number(params.maxTokens) : null,
          max_tokens_field: params.maxTokensField,
          temperature: params.temperature.trim() ? Number(params.temperature) : null,
          top_p: params.topP.trim() ? Number(params.topP) : null,
          send_tool_choice: params.sendToolChoice,
          tool_choice: params.toolChoice,
          extra_body: params.extraBody.trim() ? JSON.parse(params.extraBody) : null,
        },
      },
    })
  }

  if (query.isLoading)
    return (
      <div className="flex min-h-64 items-center justify-center">
        <Loader2 className="animate-spin" size={20} />
      </div>
    )
  if (query.isError || !query.data)
    return (
      <div className="p-6 text-center text-sm text-[hsl(var(--destructive))]">
        模型服务配置加载失败
      </div>
    )

  const modelBusy = modelSaveMutation.isPending || defaultMutation.isPending
  const normalizedDefaultSearch = defaultSearch.trim().toLowerCase()
  const matchingDefaultOptions = query.data.items.filter(
    (item) =>
      item.model.enabled &&
      (!normalizedDefaultSearch ||
        item.model.id.toLowerCase().includes(normalizedDefaultSearch) ||
        item.model.label.toLowerCase().includes(normalizedDefaultSearch)),
  )
  const defaultOptions = matchingDefaultOptions
  const normalizedCatalogSearch = catalogSearch.trim().toLowerCase()
  const visibleCatalogItems = query.data.items
    .filter(
      (item) =>
        !normalizedCatalogSearch ||
        item.model.id.toLowerCase().includes(normalizedCatalogSearch) ||
        item.model.label.toLowerCase().includes(normalizedCatalogSearch),
    )
  const unavailableAdminDefault =
    query.data.admin_default_model_id && !query.data.admin_default_available
      ? query.data.admin_default_model_id
      : null
  const providerName = candidateService || currentProvider?.name || "默认 Provider"
  const currentDefault = query.data.items.find(
    (item) => item.id === query.data.default_model_id,
  )
  const editingProviderOwnsAdminDefault = query.data.items.some(
    (item) =>
      item.id === query.data.admin_default_model_id &&
      item.provider_id === editingProviderId,
  )
  const providerDeleteBlockedReason =
    (query.data.providers?.length ?? 1) <= 1
      ? "至少需要保留一个 Provider"
      : editingProviderOwnsAdminDefault
        ? "该 Provider 包含当前平台默认模型，请先更换默认模型"
        : undefined
  const effectiveDialectId =
    modelForm.params.dialect || selected?.model.effective_dialect || "default"
  const effectiveDialectOption = query.data.dialects.find(
    (item) => item.id === effectiveDialectId,
  )
  const effectiveReasoningEffortMap = resolveReasoningEffortMap(
    modelForm.reasoningEffortMap,
    selected?.model.effective_reasoning_effort_map,
    effectiveDialectOption?.reasoning_effort_map,
  )
  // 「关」不是普通档位：能不能关、关下去发什么，由后端解析出的 off_mode 决定，
  // 与 thinking_level_map 无关。旧逻辑按映射是否非空来过滤，导致所有方言
  // 的「关」都被隐藏，用户只能选最低档强度，看起来就像关不掉。
  //
  // 优先用模型级的 effective_thinking_off_mode：Provider 覆盖了
  // thinking_request_format 时，它会与服务级方言不同（如 DeepSeek 方言配了
  // none 覆盖），只读方言静态值会和后端实际发出的请求不一致。
  const offPresentation = resolveThinkingOffPresentation(
    selected?.model.effective_thinking_off_mode ?? effectiveDialectOption?.thinking_off_mode,
  )
  const offSelectable = offPresentation.selectable
  const buildEffectiveConfig = (form: ModelFormState) => {
    const dialectId = form.params.dialect || selected?.model.effective_dialect || "default"
    const reasoningMap = resolveReasoningEffortMap(
      form.reasoningEffortMap,
      selected?.model.effective_reasoning_effort_map,
      query.data.dialects.find((item) => item.id === dialectId)?.reasoning_effort_map,
    )
    return {
      provider: {
        id: modelProviderId,
        name: providerName,
        base_url: currentProvider?.service.base_url ?? "",
        auth_mode: currentProvider?.service.auth_mode ?? "fixed_key",
        thinking_request_format: currentProvider?.service.thinking_request_format ?? "auto",
      },
      model: {
        id: form.model,
        display_name: form.displayName || selected?.model.label || form.model,
        enabled: form.enabled,
        context_window: form.contextWindow ? Number(form.contextWindow) : null,
        input: { text: form.supportsText, image: form.supportsVision },
        reasoning: form.supportsReasoning,
        request_defaults: {
          dialect: dialectId,
          reasoning_level: form.params.reasoningLevel || null,
          max_tokens: form.params.maxTokens ? Number(form.params.maxTokens) : null,
          max_tokens_field:
            form.params.maxTokensField ||
            selected?.model.effective_max_tokens_field ||
            "max_completion_tokens",
          temperature: form.params.temperature ? Number(form.params.temperature) : null,
          top_p: form.params.topP ? Number(form.params.topP) : null,
          send_tool_choice: form.params.sendToolChoice,
          extra_body: parseJsonObject(form.params.extraBody),
        },
        thinking_level_map: reasoningMap,
        compat: {
          dialect: dialectId,
          max_tokens_field:
            form.params.maxTokensField ||
            selected?.model.effective_max_tokens_field ||
            "max_completion_tokens",
          supports_developer_role: form.supportsDeveloperRole,
          supports_reasoning_effort: form.supportsReasoningEffort,
          supports_stream_usage: form.supportsStreamUsage,
        },
      },
    }
  }
  const effectiveConfig = buildEffectiveConfig(modelForm)
  const savedEffectiveConfig =
    modelDirty && selected ? buildEffectiveConfig(savedModelForm) : null

  // 未保存的新模型探测/预览时要带上 Provider 前缀路由 ID，
  // 否则后端会把裸模型名归到默认 Provider，探错服务。
  const draftModelId = modelForm.model.trim()
  const probeModelId =
    selectedId ??
    (draftModelId && modelProviderId && modelProviderId !== "default"
      ? `${modelProviderId}::${draftModelId}`
      : draftModelId)

  const requestPreview =
    (modelDirty ? draftPreviewQuery.data : savedPreviewQuery.data) ?? null
  const previewBaseline = modelDirty ? savedPreviewQuery.data : undefined
  const previewLoading =
    !requestPreview && (modelDirty ? draftPreviewQuery.isFetching : savedPreviewQuery.isFetching)
  const previewError = modelDirty ? draftPreviewQuery.error : savedPreviewQuery.error

  return (
    <div className="relative isolate min-h-[calc(100vh-3rem)] bg-[hsl(var(--muted)/0.28)]">
      <div
        className={`grid h-[calc(100vh-3rem)] grid-cols-[var(--model-catalog-width)_6px_minmax(420px,1fr)_6px_var(--model-inspector-width)] ${compactAtAdmin ? "max-[1360px]:h-auto max-[1360px]:grid-cols-[270px_minmax(0,1fr)] max-[1000px]:grid-cols-1" : "max-[1120px]:h-auto max-[1120px]:grid-cols-[270px_minmax(0,1fr)] max-[760px]:grid-cols-1"}`}
        style={
          {
            "--model-catalog-width": `${panelWidths.catalog}px`,
            "--model-inspector-width": `${panelWidths.inspector}px`,
          } as CSSProperties
        }
      >
        <aside className={`flex min-h-0 flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--background))] ${compactAtAdmin ? "max-[1000px]:max-h-[46vh] max-[1000px]:border-b max-[1000px]:border-r-0" : "max-[760px]:max-h-[46vh] max-[760px]:border-b max-[760px]:border-r-0"}`}>
          <div className="relative p-3 pb-0">
            <button
              type="button"
              disabled={defaultMutation.isPending}
              aria-expanded={defaultOpen}
              title={
                defaultMutation.isPending
                  ? "正在切换新会话默认模型"
                  : "更换新会话默认使用的模型，选中后立即生效"
              }
              onClick={() => {
                setDefaultOpen((value) => !value)
                setDefaultSearch("")
              }}
              className="w-full rounded-xl border border-[hsl(var(--primary)/0.35)] bg-[hsl(var(--primary)/0.08)] px-3.5 py-3 text-left transition-colors hover:border-[hsl(var(--primary)/0.55)] disabled:cursor-wait disabled:opacity-80"
            >
              <span className="flex items-center gap-1.5 text-[11px] font-semibold text-[hsl(var(--primary))]">
                <Star size={12} className="fill-[hsl(var(--swf-warning))] text-[hsl(var(--swf-warning))]" />
                新会话默认模型
                <span className="ml-auto inline-flex items-center gap-0.5">
                  {defaultMutation.isPending ? (
                    <>
                      <Loader2 size={12} className="animate-spin" /> 正在切换
                    </>
                  ) : (
                    <>
                      更换 <ChevronDown size={12} />
                    </>
                  )}
                </span>
              </span>
              <span className="mt-1.5 block truncate text-[13px] font-bold">
                {currentDefault
                  ? currentDefault.model.label || currentDefault.model.id
                  : "请选择默认模型"}
              </span>
              <span className="mt-0.5 block truncate font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                {currentDefault
                  ? `${currentDefault.provider_name} · ${currentDefault.model.id}`
                  : "仅可选择已启用的模型"}
              </span>
            </button>
            {defaultOpen ? (
              <div className="absolute left-3 right-3 top-full z-40 mt-1 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-2 shadow-xl">
                <label className="relative block">
                  <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
                  <input
                    value={defaultSearch}
                    placeholder="搜索模型名称或 ID"
                    onChange={(event) => setDefaultSearch(event.target.value)}
                    className="h-9 w-full rounded-lg border border-[hsl(var(--border))] bg-transparent pl-8 pr-3 text-xs"
                  />
                </label>
                <div className="mt-2 max-h-64 overflow-y-auto">
                  {defaultOptions.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      disabled={defaultMutation.isPending}
                      onClick={() => {
                        setDefaultOpen(false)
                        if (item.id !== query.data.default_model_id) defaultMutation.mutate(item.id)
                      }}
                      className={`block w-full rounded-lg px-3 py-2 text-left hover:bg-[hsl(var(--accent))] disabled:opacity-50 ${item.id === query.data.default_model_id ? "bg-[hsl(var(--primary)/0.08)]" : ""}`}
                    >
                      <span className="block text-xs font-semibold">{item.model.label}</span>
                      <span className="mt-0.5 block text-[10px] text-[hsl(var(--primary))]">
                        {item.provider_name}
                      </span>
                      <span className="mt-0.5 block truncate font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
                        {item.model.id}
                      </span>
                    </button>
                  ))}
                </div>
                <p className="mt-1 border-t border-[hsl(var(--border))] px-3 pt-2 text-[10px] text-[hsl(var(--muted-foreground))]">
                  仅列出已启用的模型；选中后立即生效。
                </p>
              </div>
            ) : null}
            {unavailableAdminDefault ? (
              <p className="mt-2 text-[11px] text-[hsl(var(--destructive))]">
                管理员设置的“{unavailableAdminDefault}”当前不可用，现已使用下一级默认模型。
              </p>
            ) : null}
          </div>

          <div className="border-b border-[hsl(var(--border))] p-4 pt-3.5">
            <div className="mb-1.5 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Provider 与模型</h2>
              <button
                type="button"
                title="添加一个模型服务连接"
                onClick={() => openProvider(null)}
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2.5 text-xs font-semibold hover:bg-[hsl(var(--accent))]"
              >
                <Plus size={13} /> Provider
              </button>
            </div>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
                <b className="font-semibold text-[hsl(var(--foreground))]">{runtimeProviders.length}</b> 个 Provider ·{" "}
                <b className="font-semibold text-[hsl(var(--foreground))]">{query.data.items.length}</b> 个模型 ·{" "}
                <b className="font-semibold text-[hsl(var(--foreground))]">{query.data.items.filter((item) => isModelEnabledForDisplay(item.model)).length}</b> 个可用
              </p>
              <button
                type="button"
                disabled={providerSyncMutation.isPending}
                onClick={() => providerSyncMutation.mutate()}
                title="重新读取所有 Provider 的 /models"
                className="inline-flex shrink-0 items-center gap-1 text-[11px] font-semibold text-[hsl(var(--primary))] disabled:opacity-50"
              >
                <RefreshCw size={11} className={providerSyncMutation.isPending ? "animate-spin" : ""} />
                刷新目录
              </button>
            </div>
            <label className="relative block">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
              <input
                value={catalogSearch}
                placeholder="搜索 Provider 或模型"
                onChange={(event) => setCatalogSearch(event.target.value)}
                className="h-10 w-full rounded-xl border border-[hsl(var(--border))] bg-transparent pl-9 pr-3 text-xs"
              />
            </label>
          </div>

          <div className="flex-1 overflow-y-auto py-2">
            {runtimeProviders.map((provider) => {
              const isProviderExpanded = providerExpanded[provider.id] ?? true
              const providerItems = visibleCatalogItems.filter(
                (item) => (item.provider_id ?? "default") === provider.id,
              )
              return (
                <div key={provider.id} className="border-b border-[hsl(var(--border)/0.6)]">
                  <div className="flex items-start gap-2 bg-[hsl(var(--muted)/0.38)] px-4 py-3">
                    <button type="button" onClick={() => setProviderExpanded((value) => toggleProviderExpanded(value, provider.id))} className="mt-0.5 text-[hsl(var(--muted-foreground))]">
                      {isProviderExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </button>
                    <button type="button" onClick={() => { setModelProviderId(provider.id); setProviderExpanded((value) => ({ ...value, [provider.id]: true })) }} className="min-w-0 flex-1 text-left">
                      <span className="flex items-center gap-2">
                        <span className={`h-2 w-2 rounded-full ${provider.enabled ? "bg-[hsl(var(--swf-success))]" : "bg-slate-400"}`} />
                        <span className="truncate text-xs font-semibold">{provider.name}</span>
                        <span className="ml-auto rounded bg-[hsl(var(--background))] px-1.5 py-0.5 text-[10px]">{provider.model_count}</span>
                      </span>
                      <span className="mt-1 block truncate font-mono text-[10px] text-[hsl(var(--muted-foreground))]">{provider.service.base_url || "尚未设置服务地址"}</span>
                    </button>
                    {provider.enabled ? (
                      <button type="button" title="添加模型到此 Provider" aria-label={`添加模型到 ${provider.name}`} onClick={() => { setProviderExpanded((value) => ({ ...value, [provider.id]: true })); createNew(provider.id) }} className="rounded p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]">
                        <Plus size={13} />
                      </button>
                    ) : null}
                    <button type="button" title="编辑 Provider" aria-label={`编辑 ${provider.name}`} onClick={() => openProvider(provider.id)} className="rounded p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]">
                      <Pencil size={13} />
                    </button>
                  </div>
                  {isProviderExpanded ? (
                    <div>
                      {!provider.enabled ? (
                        <p className="px-5 py-2.5 pl-11 text-[10px] leading-4 text-[hsl(var(--muted-foreground))]">已停用：其下模型暂不出现在此列表和模型选择器中，重新启用后恢复。</p>
                      ) : null}
                      {selectedId === null && modelProviderId === provider.id ? <div className="border-l-[3px] border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.08)] px-5 py-3 pl-11 text-xs font-semibold">新模型</div> : null}
                      {providerItems.map((item) => {
                        const isSelected = selectedId === item.id
                        const isDefault = query.data.default_model_id === item.id
                        const availability = getModelAvailabilityPresentation(item.model)
                        return (
                          <div key={item.id} className={`flex w-full items-center gap-2 border-l-[3px] px-4 py-3 pl-11 transition-colors ${isSelected ? "border-[hsl(var(--primary))] bg-[hsl(var(--primary)/0.08)]" : "border-transparent hover:bg-[hsl(var(--muted)/0.55)]"}`}>
                            <button type="button" onClick={() => choose(item.id)} className="min-w-0 flex-1 text-left">
                              <span className="flex items-center gap-2">
                                <span className="min-w-0 flex-1 truncate text-xs font-semibold">{item.model.label || item.model.id}</span>
                                {isDefault ? <span title="新会话默认模型" className="shrink-0"><Star size={12} className="fill-[hsl(var(--swf-warning))] text-[hsl(var(--swf-warning))]" /></span> : null}
                                {availability.probePassed ? <span title="自动检测已通过" className="shrink-0"><Check size={12} className="text-[hsl(var(--swf-success))]" /></span> : null}
                              </span>
                              <span className="mt-1 block truncate font-mono text-[10px] text-[hsl(var(--muted-foreground))]">{item.model.id}</span>
                              {availability.listLabel ? (
                                <span className={`mt-1 block truncate text-[10px] ${availability.probePassed ? "text-[hsl(var(--swf-success))]" : "text-[hsl(var(--swf-warning))]"}`}>
                                  {availability.listLabel}
                                </span>
                              ) : null}
                            </button>
                            <span className="shrink-0">
                              <ModelEnabledSwitch
                                enabled={isModelEnabledForDisplay(item.model)}
                                disabled={
                                  modelEnabledMutation.isPending ||
                                  !availability.canEnable
                                }
                                label={item.model.label || item.model.id}
                                unavailableReason={availability.canEnable ? undefined : availability.label}
                                onChange={(enabled) => modelEnabledMutation.mutate({ item, enabled })}
                              />
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>

          <div className="border-t border-[hsl(var(--border))] p-4">
            <p className="text-[10px] leading-4 text-[hsl(var(--muted-foreground))]">模型目录来自 Provider 的 /models。停用或修改只影响 Blade 中的使用方式，不会改动服务端。</p>
          </div>
        </aside>

        <PanelWidthHandle
          label="调整模型目录宽度"
          compactAtAdmin={compactAtAdmin}
          active={resizingPanel === "catalog"}
          onPointerDown={(event) => beginPanelResize("catalog", event)}
          onKeyDown={(event) => handlePanelResizeKey("catalog", event)}
        />

        <main className="min-w-0 overflow-y-auto p-5 max-[640px]:p-3">
          <div className="mb-3 flex flex-wrap items-center gap-2.5 px-1 text-[11px] text-[hsl(var(--muted-foreground))]">
            <span className="shrink-0">
              Provider：<b className="font-semibold text-[hsl(var(--foreground))]">{currentProvider?.name || "默认 Provider"}</b>
            </span>
            <span className="text-[hsl(var(--border))] max-[640px]:hidden">|</span>
            <span className="min-w-0 flex-1 truncate font-mono text-[10px] max-[640px]:basis-full">{currentProvider?.service.base_url || "尚未设置服务地址"}</span>
            {currentProvider?.last_sync_error ? (
              <span className="shrink-0 font-semibold text-[hsl(var(--swf-warning))]">连接需要检查</span>
            ) : null}
            <button
              type="button"
              onClick={() => openProvider(currentProvider?.id ?? query.data.active_provider_id ?? "default")}
              className="ml-auto inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-semibold text-[hsl(var(--primary))] hover:underline"
            >
              <Pencil size={11} /> 编辑 Provider
            </button>
          </div>
          <section className="mb-4 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-sm">
            <div className="flex items-start justify-between gap-4 p-5 max-[760px]:flex-col max-[640px]:p-4">
              <div className="min-w-0">
                <p className="truncate text-[11px] font-semibold text-[hsl(var(--primary))]">{providerName} / {modelForm.model || "新模型"}</p>
                <div className="mt-1 flex items-center gap-2">
                  <h2 className="min-w-0 flex-1 truncate text-2xl font-bold max-[640px]:text-xl">{selectedId === null ? "添加模型" : modelForm.displayName || selected?.model.label || modelForm.model || "配置模型"}</h2>
                  <span className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-semibold ${selectedEnabled ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]" : "bg-slate-500/10 text-slate-600"}`}>{selectedEnabled ? "已启用" : "已停用"}</span>
                </div>
                <p className="mt-1 truncate text-xs text-[hsl(var(--muted-foreground))]">模型 ID 与目录信息来自 Provider · {selectedAvailability?.probePassed ? "自动检测已通过" : selected?.model.probed_at ? "自动检测未通过" : "尚未检测"}</p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 max-[760px]:w-full max-[760px]:justify-start">
                {modelDirty ? (
                  <span className="text-[11px] font-semibold text-[hsl(var(--swf-warning))]">有未保存的修改</span>
                ) : null}
                <button
                  type="button"
                  disabled={!modelForm.model.trim()}
                  title="向模型发起 9 项检测请求并给出兼容设置建议，可能产生少量费用"
                  onClick={() => {
                    setSettingsTab("request")
                    setProbeStartRequestId((value) => value + 1)
                  }}
                  className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg px-4 text-xs font-semibold disabled:opacity-50 bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))]"
                >
                  <Sparkles size={13} /> 自动检测兼容设置
                </button>
                <button
                  type="button"
                  disabled={!modelDirty || modelBusy}
                  title={modelDirty ? "保存当前模型的修改，不影响 Provider 连接" : "当前没有未保存的修改"}
                  onClick={saveModel}
                  className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[hsl(var(--primary))] px-5 text-xs font-semibold text-[hsl(var(--primary-foreground))] disabled:opacity-45"
                >
                  {modelSaveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
                  保存
                </button>
              </div>
            </div>
            <div
              role="tablist"
              aria-label="模型设置"
              className="relative flex shrink-0 gap-8 border-b border-[hsl(var(--border))] px-5"
            >
              {([
                ["basic", "基本信息"],
                ["request", "思考与请求"],
                ["compat", "兼容设置"],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={settingsTab === value}
                  onClick={() => setSettingsTab(value)}
                  className={`relative shrink-0 whitespace-nowrap px-0.5 py-3 text-xs font-semibold transition-colors ${settingsTab === value ? "text-[hsl(var(--primary))] after:absolute after:inset-x-0 after:-bottom-px after:z-10 after:h-0.5 after:bg-[hsl(var(--primary))]" : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"}`}
                >
                  {label}
                </button>
              ))}
            </div>

            <ModelProbeReport
            key={probeModelId}
            modelId={probeModelId}
            disabled={serviceDirty || !modelForm.model.trim()}
            onApplied={applyCollection}
            onApplyDraft={applyProbeDraft}
            startRequestId={probeStartRequestId}
            hideActions
            showReport={settingsTab === "request"}
            currentValues={{
              dialect: modelForm.params.dialect,
              maxTokensField: modelForm.params.maxTokensField,
              sendToolChoice: modelForm.params.toolChoice === "auto",
              supportsText: modelForm.supportsText,
              supportsVision: modelForm.supportsVision,
              supportsReasoning: modelForm.supportsReasoning,
              supportsStreamUsage: modelForm.supportsStreamUsage,
              reasoningEffortMap: effectiveReasoningEffortMap,
            }}
            dialectReasoningMaps={Object.fromEntries(
              query.data.dialects.map((item) => [item.id, item.reasoning_effort_map]),
            )}
          />

          {settingsTab === "basic" ? (
            <div>
              <Card title="模型身份" description="模型 ID 来自 Provider；显示名称和启用状态属于本地配置。">
                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="space-y-1.5 text-xs font-medium">
                    模型 ID
                    <input
                      value={modelForm.model}
                      readOnly={selectedId !== null}
                      placeholder="选择候选模型或手动输入"
                      onChange={(event) => setModelForm((value) => ({ ...value, model: event.target.value }))}
                      className="h-10 w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.25)] px-3 font-mono text-xs read-only:text-[hsl(var(--muted-foreground))]"
                    />
                    <span className="block text-[10px] font-normal text-[hsl(var(--muted-foreground))]">由 /models 返回，不在这里改写。</span>
                  </label>
                  <label className="space-y-1.5 text-xs font-medium">
                    显示名称
                    <input
                      value={modelForm.displayName}
                      placeholder={modelForm.model || "模型显示名称"}
                      onChange={(event) => setModelForm((value) => ({ ...value, displayName: event.target.value }))}
                      className="h-10 w-full rounded-lg border border-[hsl(var(--border))] bg-transparent px-3 text-xs"
                    />
                  </label>
                  <label className="space-y-1.5 text-xs font-medium">
                    上下文上限
                    <div className="flex">
                      <input
                        value={modelForm.contextWindow}
                        inputMode="numeric"
                        placeholder="留空则沿用服务返回值"
                        onChange={(event) => setModelForm((value) => ({ ...value, contextWindow: event.target.value }))}
                        className="h-10 min-w-0 flex-1 rounded-l-lg border border-[hsl(var(--border))] bg-transparent px-3 text-xs"
                      />
                      <span className="flex items-center rounded-r-lg border border-l-0 border-[hsl(var(--border))] px-3 text-[10px] text-[hsl(var(--muted-foreground))]">tokens</span>
                    </div>
                  </label>
                  <div className="space-y-1.5 text-xs font-medium">
                    模型状态
                    <button
                      type="button"
                      disabled={
                        !modelForm.model.trim() || Boolean(selectedAvailability && !selectedAvailability.canEnable)
                      }
                      onClick={() => setModelForm((value) => ({ ...value, enabled: !value.enabled }))}
                      className="flex h-10 w-full items-center justify-between rounded-lg border border-[hsl(var(--border))] px-3 text-left text-xs font-normal disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      <span>
                        {selectedId === null
                          ? modelForm.enabled
                            ? "保存后可供用户选择"
                            : "保存后保持停用"
                          : selectedAvailability?.label}
                      </span>
                      <SwitchVisual enabled={selectedEnabled} />
                    </button>
                  </div>
                </div>
                {candidateModels.length > 0 && selectedId === null ? (
                  <div className="rounded-xl border border-[hsl(var(--border))]">
                    <label className="relative block border-b border-[hsl(var(--border))]">
                      <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
                      <input value={candidateSearch} placeholder={`搜索 ${candidateModels.length} 个候选模型`} onChange={(event) => setCandidateSearch(event.target.value)} className="h-9 w-full bg-transparent pl-8 pr-3 text-xs" />
                    </label>
                    <div className="max-h-48 overflow-y-auto p-1">
                      {visibleCandidateModels.map((model) => (
                        <button key={model} type="button" onClick={() => setModelForm((value) => ({ ...value, model }))} className="block w-full rounded-lg px-3 py-2 text-left font-mono text-xs hover:bg-[hsl(var(--accent))]">{model}</button>
                      ))}
                    </div>
                  </div>
                ) : null}
              </Card>

              <Card title="能力" description="这些字段描述模型本身能接收或生成什么。">
                <div className="grid gap-3 sm:grid-cols-3">
                  <CapabilityCard label="文本输入" checked={modelForm.supportsText} onChange={(checked) => setModelForm((value) => ({ ...value, supportsText: checked }))} />
                  <CapabilityCard label="图片输入" checked={modelForm.supportsVision} onChange={(checked) => setModelForm((value) => ({ ...value, supportsVision: checked }))} />
                  {modelForm.supportsReasoning ? (
                    <CapabilityCard label="思考能力（已检测或由服务声明）" checked readOnly />
                  ) : null}
                </div>
              </Card>
            </div>
          ) : null}

          {settingsTab === "request" ? (
            <div>
              <Card title="每次请求的默认值" description="会话可以临时覆盖；这里定义当前模型的起始值。">
                <div className="grid gap-5 sm:grid-cols-2">
                  <SelectField label="默认思考强度" value={modelForm.params.reasoningLevel} onChange={(reasoningLevel) => updateParams(setModelForm, { reasoningLevel })} options={[{ value: "", label: "跟随服务默认" }, ...(offSelectable ? [{ value: "off", label: reasoningLevelLabel("off") }] : []), ...REASONING_LEVELS.filter((level) => {
                    // 「关」不参与映射表过滤，它由方言 off_mode 决定（见上）。
                    if (level === "off") return false
                    const mapped = effectiveReasoningEffortMap[level]
                    return typeof mapped === "string" && mapped.trim() && mapped.trim().toLowerCase() !== "null"
                  }).map((value) => ({ value, label: reasoningLevelLabel(value) }))]} />
                    <TextField label="最大回复长度" value={modelForm.params.maxTokens} inputMode="numeric" onChange={(maxTokens) => updateParams(setModelForm, { maxTokens })} />
                  <TextField label="Temperature" value={modelForm.params.temperature} inputMode="decimal" placeholder="留空：不发送" onChange={(temperature) => updateParams(setModelForm, { temperature })} />
                  <TextField label="Top P" value={modelForm.params.topP} inputMode="decimal" placeholder="留空：不发送" onChange={(topP) => updateParams(setModelForm, { topP })} />
                  <SelectField label="工具选择" value={modelForm.params.toolChoice} onChange={(toolChoice) => updateParams(setModelForm, { toolChoice: toolChoice as RequestParamsFormState["toolChoice"] })} options={[{ value: "omit", label: "不发送（默认）" }, { value: "auto", label: "auto" }, { value: "required", label: "required" }, { value: "none", label: "none" }]} />
                </div>
                <p className={`mt-4 rounded-lg border px-3 py-2 text-xs ${offSelectable ? "border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))]" : "border-[hsl(var(--destructive)/0.4)] text-[hsl(var(--destructive))]"}`} data-testid="off-mode-notice">
                  <b className="font-medium">关闭思考的方式：</b>
                  {offPresentation.notice}
                </p>
                <label className="mt-5 block space-y-1.5 text-xs font-medium">
                  额外请求体 JSON
                  <textarea value={modelForm.params.extraBody} rows={5} onChange={(event) => updateParams(setModelForm, { extraBody: event.target.value })} className="w-full rounded-lg border border-[hsl(var(--border))] bg-transparent p-3 font-mono text-xs" />
                  <span className="block text-[10px] font-normal text-[hsl(var(--muted-foreground))]">用于兼容代理自定义参数；与标准字段冲突时，以标准表单字段为准。</span>
                </label>
              </Card>
              <Card title="思考强度映射" description="只有填写了实际发送值的档位才会提供给用户；留空表示该模型不支持。这里只描述开启思考后的档位，「关」由上面的关闭思考方式决定。">
                <div className="grid grid-cols-3 gap-3 px-3 pb-2 text-[10px] font-bold uppercase text-[hsl(var(--muted-foreground))]"><span>应用档位</span><span>发送给 API</span><span>运行结果</span></div>
                <div className="divide-y divide-[hsl(var(--border))] overflow-hidden rounded-xl border border-[hsl(var(--border))]">
                  <div className="grid grid-cols-3 items-center gap-3 bg-[hsl(var(--accent)/0.4)] p-3" data-testid="off-mode-row">
                    <span className="text-xs"><b>{reasoningLevelLabel("off")}</b><span className="ml-1.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">off</span></span>
                    <span className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]">{offPresentation.requestSummary}</span>
                    <span className="text-xs text-[hsl(var(--muted-foreground))]">{offSelectable ? "用户可选择" : "用户不可选择"}</span>
                  </div>
                  {REASONING_LEVELS.filter((level) => level !== "off").map((level) => {
                    const customized = Object.hasOwn(modelForm.reasoningEffortMap, level)
                    const mapped = effectiveReasoningEffortMap[level] ?? ""
                    const unavailable = !mapped || mapped.trim().toLowerCase() === "null"
                    return <div key={level} className="grid grid-cols-3 items-center gap-3 p-3"><span className="text-xs"><b>{reasoningLevelLabel(level)}</b><span className="ml-1.5 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">{level}</span></span><input value={mapped} placeholder="不支持（留空或 null）" onChange={(event) => setModelForm((value) => ({ ...value, reasoningEffortMap: { ...(Object.keys(value.reasoningEffortMap).length > 0 ? value.reasoningEffortMap : Object.fromEntries(Object.entries(effectiveReasoningEffortMap).map(([key, inherited]) => [key, inherited ?? ""]))), [level]: event.target.value } }))} className="h-9 rounded-lg border border-[hsl(var(--border))] bg-transparent px-3 font-mono text-xs" /><span className="text-xs text-[hsl(var(--muted-foreground))]">{unavailable ? "用户不可选择" : mapped === level ? customized ? "原样映射" : "沿用当前映射" : customized ? `映射为 ${mapped}` : `当前映射为 ${mapped}`}</span></div>
                  })}
                </div>
              </Card>
            </div>
          ) : null}

          {settingsTab === "compat" ? (
            <div>
              <Card title="API 字段兼容" description="通常由自动检测给出建议；你仍可手动修改。仅影响当前模型。">
                <div className="grid gap-5 sm:grid-cols-2">
                  <SelectField label="思考内容格式" value={modelForm.params.dialect} onChange={(dialect) => updateParams(setModelForm, { dialect })} options={[{ value: "", label: `自动（${selected?.model.effective_dialect || "default"}）` }, ...query.data.dialects.map((item) => ({ value: item.id, label: item.label }))]} />
                  <SelectField label="回复上限字段" value={modelForm.params.maxTokensField} onChange={(maxTokensField) => updateParams(setModelForm, { maxTokensField })} options={[{ value: "", label: `自动（${selected?.model.effective_max_tokens_field || "max_completion_tokens"}）` }, { value: "max_completion_tokens", label: "max_completion_tokens" }, { value: "max_tokens", label: "max_tokens" }]} />
                </div>
                <div className="mt-5 grid gap-4 sm:grid-cols-2">
                  <CapabilityCard label="支持 developer 角色" checked={modelForm.supportsDeveloperRole} onChange={(checked) => setModelForm((value) => ({ ...value, supportsDeveloperRole: checked }))} />
                  <CapabilityCard label="支持 reasoning_effort" checked={modelForm.supportsReasoningEffort} onChange={(checked) => setModelForm((value) => ({ ...value, supportsReasoningEffort: checked }))} />
                  <CapabilityCard label="支持流式用量统计（stream_options）" checked={modelForm.supportsStreamUsage} onChange={(checked) => setModelForm((value) => ({ ...value, supportsStreamUsage: checked }))} />
                </div>
              </Card>
              <Card title="连接级设置" description="请求头、访问方式、思考接口格式属于 Provider 连接，对其下所有模型生效。">
                <div className="rounded-lg bg-[hsl(var(--muted)/0.4)] p-3 text-xs text-[hsl(var(--muted-foreground))]">
                  在{" "}
                  <button
                    type="button"
                    onClick={() => openProvider(currentProvider?.id ?? query.data.active_provider_id ?? "default")}
                    className="font-semibold text-[hsl(var(--primary))] hover:underline"
                  >
                    编辑 Provider
                  </button>{" "}
                  中修改连接配置。
                </div>
              </Card>
            </div>
          ) : null}
          </section>
        </main>

        <PanelWidthHandle
          label="调整结果面板宽度"
          compactAtAdmin={compactAtAdmin}
          active={resizingPanel === "inspector"}
          onPointerDown={(event) => beginPanelResize("inspector", event)}
          onKeyDown={(event) => handlePanelResizeKey("inspector", event)}
        />

        <aside className={`min-w-0 overflow-y-auto border-l border-[hsl(var(--border))] bg-[hsl(var(--background))] ${compactAtAdmin ? "max-[1360px]:col-span-2 max-[1360px]:border-l-0 max-[1360px]:border-t max-[1000px]:col-span-1" : "max-[1120px]:col-span-2 max-[1120px]:border-l-0 max-[1120px]:border-t max-[760px]:col-span-1"}`}>
          <div className="sticky top-0">
            <div className="border-b border-[hsl(var(--border))] p-4">
              <div className="flex rounded-xl bg-[hsl(var(--muted))] p-1">
                <button type="button" onClick={() => setInspectorTab("config")} className={`flex-1 rounded-lg px-3 py-2 text-xs font-semibold ${inspectorTab === "config" ? "bg-[hsl(var(--background))] shadow-sm" : "text-[hsl(var(--muted-foreground))]"}`}><FileJson size={13} className="mr-1 inline" />配置 JSON</button>
                <button type="button" onClick={() => setInspectorTab("request")} className={`flex-1 rounded-lg px-3 py-2 text-xs font-semibold ${inspectorTab === "request" ? "bg-[hsl(var(--background))] shadow-sm" : "text-[hsl(var(--muted-foreground))]"}`}><SlidersHorizontal size={13} className="mr-1 inline" />请求预览</button>
              </div>
              <div className="mt-3 flex flex-wrap items-start justify-between gap-3">
                <p className="min-w-0 flex-1 text-[10px] leading-4 text-[hsl(var(--muted-foreground))]">{inspectorTab === "config" ? "当前表单保存后，运行时读取的完整配置。" : "与真实请求同源构造，随表单实时更新；只预览，不产生调用费用。"}</p>
                {modelDirty ? <span className="shrink-0 rounded-full bg-[hsl(var(--swf-warning-soft))] px-2 py-1 text-[9px] font-semibold text-[hsl(var(--swf-warning))]">未保存的模型修改</span> : null}
              </div>
            </div>

            {inspectorTab === "config" ? (
              <JsonInspector value={effectiveConfig} baseline={savedEffectiveConfig ?? undefined} onCopy={async () => { const copied = await copyToClipboard(JSON.stringify(effectiveConfig, null, 2)); toast[copied ? "success" : "error"](copied ? "已复制配置 JSON" : "复制失败，请手动选择文本") }} />
            ) : (
              <div>
                <div className="border-b border-[hsl(var(--border))] p-4">
                  <div className="mb-2 flex items-center justify-between"><span className="text-[10px] font-semibold">POST</span>{draftPreviewQuery.isFetching || savedPreviewQuery.isFetching ? <Loader2 size={11} className="animate-spin text-[hsl(var(--muted-foreground))]" /> : null}</div>
                  <div className="overflow-x-auto rounded-lg border border-[hsl(var(--border))] p-3 font-mono text-[10px]">{requestPreview?.request_url || (selectedId ? "正在构造请求预览" : "保存模型后生成请求预览")}</div>
                </div>
                {previewLoading ? <div className="flex items-center justify-center gap-2 p-10 text-xs text-[hsl(var(--muted-foreground))]"><Loader2 size={15} className="animate-spin" />正在构造请求</div> : null}
                {previewError ? <p className="p-4 text-xs text-[hsl(var(--destructive))]">{previewError.message || "无法生成请求预览"}</p> : null}
                {requestPreview ? (
                  <>
                    <details open className="border-b border-[hsl(var(--border))]"><summary className="cursor-pointer p-4 text-xs font-semibold">请求体</summary><JsonInspector value={requestPreview.request_body} baseline={previewBaseline?.request_body} compact onCopy={async () => { const copied = await copyToClipboard(JSON.stringify(requestPreview.request_body, null, 2)); toast[copied ? "success" : "error"](copied ? "已复制请求体" : "复制失败，请手动选择文本") }} /></details>
                    <details className="border-b border-[hsl(var(--border))]"><summary className="cursor-pointer p-4 text-xs font-semibold">构造依据</summary><JsonInspector value={requestPreview.decision_trace} baseline={previewBaseline?.decision_trace} compact onCopy={async () => { const copied = await copyToClipboard(JSON.stringify(requestPreview.decision_trace, null, 2)); toast[copied ? "success" : "error"](copied ? "已复制构造依据" : "复制失败，请手动选择文本") }} /></details>
                    <div className="bg-[hsl(var(--muted))] p-4 text-[10px] leading-4 text-[hsl(var(--muted-foreground))]"><b>构造说明</b><p className="mt-1">应用身份与会话亲和性请求头由运行时加入；真实密钥不会显示在预览中。</p></div>
                  </>
                ) : null}
              </div>
            )}
          </div>
        </aside>
      </div>

      {serviceDrawerOpen ? (
        <div className="fixed inset-x-0 bottom-0 top-12 z-[60] flex justify-end bg-black/45" onMouseDown={(event) => { if (event.target === event.currentTarget) closeProviderDrawer() }}>
          <section className="flex h-full w-full max-w-xl flex-col bg-[hsl(var(--background))] shadow-2xl">
            <div className="flex items-start justify-between border-b border-[hsl(var(--border))] p-6">
              <div><h2 className="text-lg font-bold">{editingProviderId ? "编辑 Provider" : "添加 Provider"}</h2><p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">保存连接后自动刷新模型目录。</p></div>
              <button type="button" aria-label="关闭 Provider 设置" onClick={closeProviderDrawer} className="rounded-lg p-2 hover:bg-[hsl(var(--accent))]"><X size={18} /></button>
            </div>
            <div className="flex-1 space-y-5 overflow-y-auto p-6">
              <Field label="显示名称" value={providerNameForm} placeholder="例如：OpenRouter 内网代理" help="用于区分提供同名模型的不同服务。" onChange={(name) => { setProviderNameForm(name); setServiceDirty(true) }} />
              {editingProviderId ? (
                <div className="space-y-1.5 text-xs font-medium">
                  Provider 状态
                  <button
                    type="button"
                    onClick={() => { setProviderEnabledForm((value) => !value); setServiceDirty(true) }}
                    className="flex min-h-10 w-full items-center justify-between gap-3 rounded-md border border-[hsl(var(--border))] px-3 py-2 text-left text-xs font-normal hover:border-[hsl(var(--ring))]"
                  >
                    <span className="min-w-0 leading-5">{providerEnabledForm ? "已启用，其下模型可供选择" : "已停用，其下模型整组隐藏（各模型开关状态保留）"}</span>
                    <SwitchVisual enabled={providerEnabledForm} />
                  </button>
                  <span className="block text-[11px] font-normal text-[hsl(var(--muted-foreground))]">保存连接后生效；重新启用即恢复原有模型。</span>
                </div>
              ) : null}
              <Field label="服务地址" value={serviceForm.baseUrl} placeholder="https://example.com/v1" help="支持 OpenAI 兼容的模型服务。" onChange={(baseUrl) => markServiceChanged((value) => ({ ...value, baseUrl }))} />
              <label className="block space-y-1.5 text-xs font-medium">
                访问方式
                <select value={serviceForm.authMode} onChange={(event) => markServiceChanged((value) => ({ ...value, authMode: event.target.value as ModelAuthMode }))} className="h-10 w-full rounded-lg border border-[hsl(var(--border))] bg-transparent px-3 text-xs font-normal">
                  <option value="current_user">使用当前用户身份（Blade Gateway）</option><option value="fixed_key">使用固定 API Key</option><option value="none">无需鉴权</option>
                </select>
              </label>
              {serviceForm.authMode === "fixed_key" ? (
                <div className="space-y-1.5"><label className="text-xs font-medium" htmlFor="runtime-model-api-key">API Key</label><div className="flex flex-wrap gap-2"><div className="relative min-w-48 flex-1"><input id="runtime-model-api-key" type={showKey ? "text" : "password"} value={serviceForm.apiKey} disabled={clearKey} placeholder={editingProvider?.service.api_key_configured ? "已保存，留空则保持不变" : "请输入 API Key"} onChange={(event) => markServiceChanged((value) => ({ ...value, apiKey: event.target.value }))} className="h-10 w-full rounded-lg border border-[hsl(var(--border))] bg-transparent px-3 pr-9 text-xs" /><button type="button" aria-label={showKey ? "隐藏 API Key" : "显示 API Key"} onClick={() => setShowKey((value) => !value)} className="absolute right-3 top-1/2 -translate-y-1/2">{showKey ? <EyeOff size={14} /> : <Eye size={14} />}</button></div>{editingProvider?.service.api_key_configured ? <ActionButton onClick={() => { setClearKey((value) => !value); setServiceDirty(true) }}>{clearKey ? "取消清除" : "清除密钥"}</ActionButton> : null}</div></div>
              ) : null}
              <ThinkingFormatField value={serviceForm.thinkingRequestFormat} effectiveValue={editingProvider?.service.effective_thinking_request_format ?? "none"} onChange={(thinkingRequestFormat) => markServiceChanged((value) => ({ ...value, thinkingRequestFormat }))} />
              <label className="block space-y-1.5 text-xs font-medium">
                请求头
                <textarea
                  value={providerHeadersForm}
                  rows={4}
                  placeholder='{"X-Tenant": "team-a"}'
                  onChange={(event) => { setProviderHeadersForm(event.target.value); setServiceDirty(true) }}
                  className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3 font-mono text-xs font-normal"
                />
                <span className="block text-[11px] font-normal text-[hsl(var(--muted-foreground))]">随发往此 Provider 的每个请求发送；X-Title、X-Session-ID 与认证头由运行时补充。</span>
              </label>
              {serviceMessage ? <p className="rounded-lg bg-[hsl(var(--muted))] p-3 text-xs text-[hsl(var(--muted-foreground))]">{serviceMessage}</p> : null}
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[hsl(var(--border))] p-5 max-[640px]:p-4">
              <ActionButton title="测试连接并读取该服务的模型列表，不会保存配置" disabled={serviceTestMutation.isPending || serviceSaveMutation.isPending} onClick={() => { const service = servicePayload(); if (service && isValidJsonObject(providerHeadersForm)) serviceTestMutation.mutate({ service, headers: JSON.parse(providerHeadersForm), provider_id: editingProviderId }); else if (service) toast.error("Provider 请求头必须是合法的 JSON 对象") }}>{serviceTestMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : <Server size={13} />}<span className="whitespace-nowrap">测试并获取模型</span></ActionButton>
              {editingProviderId ? (
                <>
                  {providerDeleteBlockedReason ? (
                    <span className="order-first w-full text-left text-[10px] leading-4 text-[hsl(var(--swf-warning))]">
                      {providerDeleteBlockedReason}
                    </span>
                  ) : null}
                  <ActionButton
                    danger
                    disabled={providerDeleteMutation.isPending}
                    onClick={() => setDeleteConfirmOpen(true)}
                  >
                    <Trash2 size={13} /> <span className="whitespace-nowrap">删除</span>
                  </ActionButton>
                </>
              ) : null}
              <button type="button" disabled={serviceSaveMutation.isPending} onClick={() => { const payload = providerPayload(); if (payload) serviceSaveMutation.mutate({ providerId: editingProviderId, payload }) }} className="inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[hsl(var(--primary))] px-5 text-xs font-semibold text-[hsl(var(--primary-foreground))] disabled:opacity-50">{serviceSaveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}保存连接</button>
            </div>
          </section>
        </div>
      ) : null}

      <AlertDialog.Root open={deleteConfirmOpen} onOpenChange={setDeleteConfirmOpen}>
          <AlertDialog.Overlay className="fixed inset-0 z-[70] bg-black/35 backdrop-blur-[1px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
          <AlertDialog.Content
            onEscapeKeyDown={(event) => event.preventDefault()}
            className="fixed left-1/2 top-1/2 z-[71] w-[calc(100%_-_2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-6 shadow-2xl focus:outline-none max-[480px]:p-5 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
          >
            <AlertDialog.Title className="text-base font-bold">
              {providerDeleteBlockedReason
                ? `无法删除 Provider“${providerNameForm}”`
                : `删除 Provider“${providerNameForm}”？`}
            </AlertDialog.Title>
            <AlertDialog.Description className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              {providerDeleteBlockedReason
                ? providerDeleteBlockedReason
                : "它下面的模型配置会一并移除。正在使用这些模型的会话将无法继续使用该模型，此操作无法撤销。"}
            </AlertDialog.Description>
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <AlertDialog.Cancel className="inline-flex h-9 items-center rounded-md border border-[hsl(var(--border))] px-4 text-xs font-semibold hover:bg-[hsl(var(--accent))]">
                {providerDeleteBlockedReason ? "关闭" : "取消"}
              </AlertDialog.Cancel>
              {!providerDeleteBlockedReason ? (
                <AlertDialog.Action
                  disabled={providerDeleteMutation.isPending}
                  onClick={() => {
                    if (editingProviderId) providerDeleteMutation.mutate(editingProviderId)
                  }}
                  className="inline-flex h-9 items-center gap-1.5 rounded-md bg-[hsl(var(--destructive))] px-4 text-xs font-semibold text-[hsl(var(--destructive-foreground))] disabled:opacity-50"
                >
                  确认删除
                </AlertDialog.Action>
              ) : null}
            </div>
          </AlertDialog.Content>
      </AlertDialog.Root>
    </div>
  )
}

function PanelWidthHandle({
  label,
  active,
  onPointerDown,
  onKeyDown,
  compactAtAdmin,
}: {
  label: string
  active: boolean
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void
  compactAtAdmin?: boolean
}) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title="拖动调整宽度；也可使用左右方向键"
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      data-active={active ? "true" : undefined}
      style={{ cursor: "ew-resize" }}
      className={`resize-line-edge z-10 border-0 bg-transparent p-0 outline-none ${compactAtAdmin ? "max-[1360px]:hidden" : "max-[1120px]:hidden"}`}
    />
  )
}

function CapabilityCard({
  label,
  checked,
  readOnly = false,
  onChange,
}: {
  label: string
  checked: boolean
  readOnly?: boolean
  onChange?: (checked: boolean) => void
}) {
  return (
    <label
      className={`flex items-center gap-3 rounded-xl border border-[hsl(var(--border))] p-4 text-xs font-semibold ${readOnly ? "cursor-default" : "cursor-pointer hover:bg-[hsl(var(--accent))]"}`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={readOnly}
        onChange={(event) => onChange?.(event.target.checked)}
        className="accent-[hsl(var(--primary))]"
      />
      {label}
    </label>
  )
}

function SwitchVisual({ enabled }: { enabled: boolean }) {
  return (
    <span className={`flex h-[22px] w-[38px] shrink-0 rounded-full p-[3px] transition-colors ${enabled ? "bg-[hsl(var(--primary))]" : "bg-slate-300"}`}>
      <span className={`h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${enabled ? "translate-x-4" : "translate-x-0"}`} />
    </span>
  )
}

function ModelEnabledSwitch({ enabled, disabled, label, unavailableReason, onChange }: { enabled: boolean; disabled: boolean; label: string; unavailableReason?: string; onChange: (enabled: boolean) => void }) {
  return <button type="button" role="switch" aria-checked={enabled} aria-label={`${enabled ? "停用" : "启用"} ${label}`} title={unavailableReason || (enabled ? "停用后将从模型选择器中隐藏" : "启用后可供用户选择")} disabled={disabled} onClick={(event) => { event.stopPropagation(); onChange(!enabled) }} className="disabled:opacity-50"><SwitchVisual enabled={enabled} /></button>
}

function TextField({ label, value, inputMode = "text", placeholder, onChange }: { label: string; value: string; inputMode?: "text" | "numeric" | "decimal"; placeholder?: string; onChange: (value: string) => void }) {
  return <label className="space-y-1.5 text-xs font-medium">{label}<input value={value} inputMode={inputMode} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} className="h-10 w-full rounded-lg border border-[hsl(var(--border))] bg-transparent px-3 text-xs" /></label>
}

function SelectField({ label, value, options, onChange }: { label: string; value: string; options: Array<{ value: string; label: string }>; onChange: (value: string) => void }) {
  return <label className="space-y-1.5 text-xs font-medium">{label}<select value={value} onChange={(event) => onChange(event.target.value)} className="h-10 w-full rounded-lg border border-[hsl(var(--border))] bg-transparent px-3 text-xs">{options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
}

function updateParams(
  setModelForm: (updater: (value: ModelFormState) => ModelFormState) => void,
  patch: Partial<RequestParamsFormState>,
) {
  setModelForm((value) => ({ ...value, params: { ...value.params, ...patch } }))
}

function JsonInspector({
  value,
  baseline,
  onCopy,
  compact = false,
}: {
  value: unknown
  baseline?: unknown
  onCopy: () => void
  compact?: boolean
}) {
  const currentText = JSON.stringify(value, null, 2)
  const diff =
    baseline === undefined
      ? null
      : diffLines(JSON.stringify(baseline, null, 2).split("\n"), currentText.split("\n"))
  const hasChanges = diff?.some((line) => line.type !== "same") ?? false
  return (
    <div className="bg-slate-950 text-slate-100">
      <div className="flex items-center justify-between border-b border-slate-800 px-4 py-2.5">
        <span className="text-[9px] text-slate-400">
          {hasChanges ? "高亮为未保存的修改，保存后恢复普通视图" : "只读 · 随表单更新"}
        </span>
        <button
          type="button"
          onClick={onCopy}
          className="inline-flex items-center gap-1 text-[9px] font-semibold text-slate-300 hover:text-white"
        >
          <Copy size={11} /> 复制 JSON
        </button>
      </div>
      <pre
        className={`overflow-auto p-4 font-mono text-[10px] leading-5 ${compact ? "max-h-[360px]" : "max-h-[calc(100vh-16rem)]"}`}
      >
        {hasChanges && diff
          ? diff.map((line, index) => (
              <div
                key={`${index}-${line.type}`}
                className={
                  line.type === "added"
                    ? "-mx-4 bg-[hsl(var(--swf-success-soft))] px-4 text-[hsl(var(--swf-success))]"
                    : line.type === "removed"
                      ? "-mx-4 bg-[hsl(var(--swf-danger-soft))] px-4 text-[hsl(var(--swf-danger))]"
                      : undefined
                }
              >
                {line.type === "added" ? "+ " : line.type === "removed" ? "- " : "  "}
                {line.text}
              </div>
            ))
          : currentText}
      </pre>
    </div>
  )
}

function Card({
  title,
  description,
  badge,
  children,
}: { title: string; description: string; badge?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4 px-5 pb-6 pt-5">
      <div className="flex justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{description}</p>
        </div>
        {badge ? (
          <span className="h-fit shrink-0 rounded-full bg-[hsl(var(--muted))] px-2.5 py-1 text-[11px]">
            {badge}
          </span>
        ) : null}
      </div>
      {children}
    </section>
  )
}

function ActionButton({
  children,
  onClick,
  disabled,
  danger = false,
  title,
}: { children: React.ReactNode; onClick: () => void; disabled?: boolean; danger?: boolean; title?: string }) {
  return (
    <button
      type="button"
      disabled={disabled}
      title={title}
      onClick={onClick}
      className={`inline-flex h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-3 text-xs font-medium disabled:opacity-50 ${danger ? "border-[hsl(var(--destructive))] text-[hsl(var(--destructive))]" : "border-[hsl(var(--border))] hover:bg-[hsl(var(--accent))]"}`}
    >
      {children}
    </button>
  )
}

function Field({
  label,
  value,
  placeholder,
  help,
  readOnly = false,
  onChange,
}: {
  label: string
  value: string
  placeholder: string
  help: string
  readOnly?: boolean
  onChange: (value: string) => void
}) {
  return (
    <label className="block space-y-1.5 text-xs font-medium">
      {label}
      <input
        value={value}
        readOnly={readOnly}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs font-normal"
      />
      <span className="block text-[11px] font-normal text-[hsl(var(--muted-foreground))]">
        {help}
      </span>
    </label>
  )
}

const THINKING_OPTIONS: Array<{ value: ThinkingRequestFormat; label: string; help: string }> = [
  { value: "auto", label: "自动识别（推荐）", help: "根据服务地址和模型名称选择接口格式" },
  { value: "none", label: "不发送思考开关", help: "适用于固定思考模式的服务" },
  { value: "openai_reasoning_effort", label: "OpenAI", help: "写入 reasoning_effort" },
  { value: "openrouter_reasoning", label: "OpenRouter", help: "写入 reasoning.effort" },
  { value: "deepseek_thinking", label: "DeepSeek", help: "写入 thinking.type" },
  { value: "together_reasoning", label: "Together", help: "写入 reasoning.enabled" },
  { value: "zai_thinking", label: "智谱 Z.AI", help: "写入 thinking.type" },
  { value: "qwen_enable_thinking", label: "通义千问", help: "写入 enable_thinking" },
  {
    value: "sglang_chat_template",
    label: "SGLang / vLLM",
    help: "写入 chat_template_kwargs.enable_thinking",
  },
]

/** 与后端 OpenAICompat.off_mode 的推导规则保持一致（见 host/llm/compat.py）。 */
const THINKING_FORMAT_OFF_MODE: Record<
  Exclude<ThinkingRequestFormat, "auto">,
  ThinkingOffMode
> = {
  none: "omit",
  openai_reasoning_effort: "effort_none",
  openrouter_reasoning: "effort_none",
  deepseek_thinking: "disable",
  together_reasoning: "disable",
  zai_thinking: "disable",
  qwen_enable_thinking: "disable",
  sglang_chat_template: "disable",
}

function ThinkingFormatField({
  value,
  effectiveValue,
  onChange,
}: {
  value: ThinkingRequestFormat
  effectiveValue?: Exclude<ThinkingRequestFormat, "auto">
  onChange: (value: ThinkingRequestFormat) => void
}) {
  const effective = THINKING_OPTIONS.find((item) => item.value === effectiveValue)
  const selected = THINKING_OPTIONS.find((item) => item.value === value)
  // 所选格式决定了「关」是怎么关的，这里直接标出来，避免管理员以为
  // 所有格式的关闭效果都一样。
  //
  // 优先用待保存的 value（管理员刚选的），只在 value 是 auto 时才回退到
  // effectiveValue：后者在保存/重拉完成前仍是旧值，否则把 OpenRouter 改成
  // 不发送开关时会继续显示旧的关闭方式。
  const offModeSource = value === "auto" ? effective?.value : value
  const effectiveOffMode =
    offModeSource && offModeSource !== "auto"
      ? THINKING_FORMAT_OFF_MODE[offModeSource]
      : undefined
  return (
    <label className="block space-y-1.5 text-xs font-medium">
      思考接口格式
      <select
        value={value}
        onChange={(event) => onChange(event.target.value as ThinkingRequestFormat)}
        className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 text-xs font-normal"
      >
        {THINKING_OPTIONS.map((item) => (
          <option key={item.value} value={item.value}>
            {item.label}
          </option>
        ))}
      </select>
      <span className="block text-[11px] font-normal text-[hsl(var(--muted-foreground))]">
        {value === "auto" && effective
          ? `当前识别为：${effective.label}；${effective.help}`
          : selected?.help}
      </span>
      {effectiveOffMode ? (
        <span className="block text-[11px] font-normal text-[hsl(var(--muted-foreground))]" data-testid="format-off-mode">
          关闭思考：{OFF_MODE_NOTICES[effectiveOffMode]}
        </span>
      ) : null}
    </label>
  )
}

function parseJsonObject(value: string): Record<string, unknown> {
  if (!value.trim()) return {}
  try {
    const parsed = JSON.parse(value)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
