import type {
  ModelAuthMode,
  RuntimeModelConfig,
  RuntimeModelConfigCollection,
  RuntimeProviderConfig,
  ThinkingOffMode,
  ThinkingRequestFormat,
  UpdateRuntimeModelConfig,
} from "@/agent"
import { useEffect, useState } from "react"
import {
  EMPTY_REQUEST_PARAMS,
  isValidJsonObject,
  requestParamsFromModel,
  type RequestParamsFormState,
} from "./model-request-params"

// 模型配置页的类型、常量与纯函数。组件拆在同目录的 ModelConfigPanel / ModelCatalogSidebar /
// ModelEditor / ModelInspectorPanel / ModelProviderSheet / ModelConfigFields 里。

export interface ServiceFormState {
  baseUrl: string
  apiKey: string
  thinkingRequestFormat: ThinkingRequestFormat
  authMode: ModelAuthMode
}

export interface ModelFormState {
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

export type ModelSettingsTab = "basic" | "request" | "compat"
export type InspectorTab = "config" | "request"
export type ResizablePanel = "catalog" | "inspector"

export interface PanelWidths {
  catalog: number
  inspector: number
}

export const DEFAULT_PANEL_WIDTHS: PanelWidths = { catalog: 304, inspector: 340 }
const PANEL_WIDTH_LIMITS: Record<ResizablePanel, { min: number; max: number }> = {
  catalog: { min: 240, max: 460 },
  inspector: { min: 280, max: 560 },
}

export function clampModelPanelWidth(panel: ResizablePanel, width: number): number {
  const limits = PANEL_WIDTH_LIMITS[panel]
  return Math.min(limits.max, Math.max(limits.min, Math.round(width)))
}

export const EMPTY_MODEL_FORM: ModelFormState = {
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

export const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const

/** 「关」在各方言下实际发送到请求里的内容，供管理员核对。 */
const OFF_MODE_REQUEST_SUMMARY: Record<ThinkingOffMode, string> = {
  disable: "thinking: disabled",
  effort_none: "effort: none",
  omit: "（不发送）",
  unsupported: "（不提供）",
}

/** 「关」在各方言下的实际含义，用于把区别直接标在界面上。 */
export const OFF_MODE_NOTICES: Record<ThinkingOffMode, string> = {
  disable: "关闭：向服务端发送明确的关闭指令。",
  effort_none: "关闭：仅请求最低思考强度，部分服务仍可能输出思考内容。",
  omit: "该服务没有可用的关闭开关，选择关闭也无法保证生效。",
  unsupported: "该服务强制开启思考，无法关闭。",
}
export function useDebouncedValue<T>(value: T, delayMs: number): T {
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


export function updateParams(
  setModelForm: (updater: (value: ModelFormState) => ModelFormState) => void,
  patch: Partial<RequestParamsFormState>,
) {
  setModelForm((value) => ({ ...value, params: { ...value.params, ...patch } }))
}


export const THINKING_OPTIONS: Array<{ value: ThinkingRequestFormat; label: string; help: string }> = [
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
export const THINKING_FORMAT_OFF_MODE: Record<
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


export function parseJsonObject(value: string): Record<string, unknown> {
  if (!value.trim()) return {}
  try {
    const parsed = JSON.parse(value)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 列表里的启停开关：沿用已保存的全部字段，只改 enabled。 */
export function modelTogglePayload(
  item: RuntimeModelConfig,
  enabled: boolean,
): UpdateRuntimeModelConfig {
  return {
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
  }
}

/** 保存表单：调用方已校验过模型 ID、上下文上限与请求体 JSON。 */
export function modelSavePayload(
  modelId: string,
  providerId: string,
  form: ModelFormState,
  contextWindow: number | null,
): UpdateRuntimeModelConfig {
  const params = form.params
  return {
    model: {
      id: modelId,
      provider_id: providerId,
      display_name: form.displayName.trim(),
      enabled: form.enabled,
      context_window: contextWindow,
      supports_text: form.supportsText,
      supports_vision: form.supportsVision,
      supports_reasoning: form.supportsReasoning,
      reasoning_capability_probed: form.reasoningCapabilityProbed,
      dialect: params.dialect,
      reasoning_level: params.reasoningLevel,
      reasoning_effort_map: serializeReasoningEffortMap(form.reasoningEffortMap),
      supports_developer_role: form.supportsDeveloperRole,
      supports_reasoning_effort: form.supportsReasoningEffort,
      supports_stream_usage: form.supportsStreamUsage,
      max_tokens: params.maxTokens.trim() ? Number(params.maxTokens) : null,
      max_tokens_field: params.maxTokensField,
      temperature: params.temperature.trim() ? Number(params.temperature) : null,
      top_p: params.topP.trim() ? Number(params.topP) : null,
      send_tool_choice: params.sendToolChoice,
      tool_choice: params.toolChoice,
      extra_body: params.extraBody.trim() ? JSON.parse(params.extraBody) : null,
    },
  }
}

/** 请求预览用的草稿参数（表单未保存时发给 dry-run）。 */
export function draftRequestParamsFromForm(form: ModelFormState) {
  return {
    dialect: form.params.dialect,
    reasoning_level: form.params.reasoningLevel,
    ...(Object.keys(form.reasoningEffortMap).length > 0
      ? {
          reasoning_effort_map: serializeReasoningEffortMap(form.reasoningEffortMap),
        }
      : {}),
    supports_developer_role: form.supportsDeveloperRole,
    supports_reasoning_effort: form.supportsReasoningEffort,
    supports_stream_usage: form.supportsStreamUsage,
    max_tokens: form.params.maxTokens.trim() ? Number(form.params.maxTokens) : null,
    max_tokens_field: form.params.maxTokensField,
    temperature: form.params.temperature.trim() ? Number(form.params.temperature) : null,
    top_p: form.params.topP.trim() ? Number(form.params.topP) : null,
    send_tool_choice: form.params.sendToolChoice,
    tool_choice: form.params.toolChoice,
    extra_body:
      form.params.extraBody.trim() && isValidJsonObject(form.params.extraBody)
        ? JSON.parse(form.params.extraBody)
        : null,
    context_window: form.contextWindow.trim() ? Number(form.contextWindow) : null,
    supports_vision: form.supportsVision,
  }
}

/** 检查器「配置 JSON」：当前表单保存后运行时读到的完整配置。 */
export function buildEffectiveConfig(
  form: ModelFormState,
  {
    selected,
    collection,
    providerId,
    providerName,
    provider,
  }: {
    selected: RuntimeModelConfig | undefined
    collection: RuntimeModelConfigCollection
    providerId: string
    providerName: string
    provider: RuntimeProviderConfig | undefined
  },
) {
  const dialectId = form.params.dialect || selected?.model.effective_dialect || "default"
  const reasoningMap = resolveReasoningEffortMap(
    form.reasoningEffortMap,
    selected?.model.effective_reasoning_effort_map,
    collection.dialects.find((item) => item.id === dialectId)?.reasoning_effort_map,
  )
  return {
    provider: {
      id: providerId,
      name: providerName,
      base_url: provider?.service.base_url ?? "",
      auth_mode: provider?.service.auth_mode ?? "fixed_key",
      thinking_request_format: provider?.service.thinking_request_format ?? "auto",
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
