import type { ApplyProbeRequest, ProbeReport } from "@/agent"

// 自动检测的纯逻辑：判定何时显示进度、如何把检测结果变成表单建议与写回请求。
// 组件在 ModelProbeReport.tsx，证据展示在 ModelProbeEvidence.tsx。

export function probeReportMatchesModel(
  report: ProbeReport | null,
  modelId: string,
): report is ProbeReport {
  return report?.model === modelId
}

export function shouldShowProbeProgress(
  report: ProbeReport | null,
  isStarting: boolean,
  runId: string | null,
): boolean {
  return report === null && (isStarting || runId !== null)
}

export function hasPendingProbeStart(startRequestId: number, handledStartRequestId: number) {
  return startRequestId > handledStartRequestId
}

export interface ProbeCurrentValues {
  dialect: string
  maxTokensField: string
  sendToolChoice: boolean
  supportsText: boolean
  supportsVision: boolean
  supportsReasoning?: boolean
  supportsStreamUsage: boolean
  reasoningEffortMap: Record<string, string | null>
}

/** 勾选的建议只写入左侧表单草稿，由页面顶部的“保存”统一持久化。 */
export interface ProbeDraftPatch {
  dialect?: string
  maxTokensField?: string
  sendToolChoice?: boolean
  supportsText?: boolean
  supportsVision?: boolean
  supportsReasoning?: boolean
  supportsStreamUsage?: boolean
  reasoningEffortMap?: Record<string, string>
}

export interface ProbeDraftMetadata {
  summary: string
  chatAvailability?: "available" | "unsupported" | "unhealthy"
  reasoningCapabilityProbed?: boolean
}

export function shouldPersistProbeImmediately(availableSuggestionCount: number): boolean {
  return availableSuggestionCount === 0
}

export function shouldRecordReasoningCapability(
  detected: boolean | null,
  selected: Set<string>,
  hasSuggestion: boolean,
): true | undefined {
  if (detected === null) return undefined
  return !hasSuggestion || selected.has("supports_reasoning") ? true : undefined
}

export function buildImmediateProbeApplyRequest(
  report: ProbeReport,
  modelId: string,
  dialectReasoningMaps: Record<string, Record<string, string | null>>,
): ApplyProbeRequest {
  return {
    model_id: modelId,
    summary: summarize(report),
    supports_reasoning: asBoolean(report.suggested_config.supports_reasoning),
    reasoning_effort_map:
      resolveDetectedReasoningMap(report, dialectReasoningMaps) ?? undefined,
    chat_availability: probeChatAvailability(report, new Set(), []),
  }
}

export interface ProbeSuggestionView {
  id:
    | "dialect"
    | "max_tokens_field"
    | "send_tool_choice"
    | "supports_text"
    | "supports_vision"
    | "supports_reasoning"
    | "supports_stream_usage"
    | "reasoning_effort_map"
  label: string
  before: unknown
  after: unknown
  evidence: string
}

export function buildProbeDraftPatch(
  report: ProbeReport,
  selected: Set<string>,
  suggestions: ProbeSuggestionView[],
  dialectReasoningMaps: Record<string, Record<string, string | null>>,
): ProbeDraftPatch {
  const detectedReasoningMap = resolveDetectedReasoningMap(report, dialectReasoningMaps)
  const hasReasoningMapSuggestion = suggestions.some(
    (suggestion) => suggestion.id === "reasoning_effort_map",
  )
  const shouldApplyReasoningMap =
    selected.has("reasoning_effort_map") ||
    (detectedReasoningMap !== null && !hasReasoningMapSuggestion)

  return {
    dialect: selected.has("dialect") ? report.suggested_dialect : undefined,
    maxTokensField: selected.has("max_tokens_field")
      ? asString(report.suggested_config.max_tokens_field)
      : undefined,
    sendToolChoice: selected.has("send_tool_choice")
      ? (asBoolean(report.suggested_config.supports_tool_choice) ?? undefined)
      : undefined,
    supportsText: selected.has("supports_text")
      ? (asBoolean(report.suggested_config.supports_text) ?? undefined)
      : undefined,
    supportsVision: selected.has("supports_vision")
      ? (asBoolean(report.suggested_config.supports_vision) ?? undefined)
      : undefined,
    supportsReasoning: selected.has("supports_reasoning")
      ? (asBoolean(report.suggested_config.supports_reasoning) ?? undefined)
      : undefined,
    supportsStreamUsage: selected.has("supports_stream_usage")
      ? (asBoolean(report.suggested_config.supports_stream_usage) ?? undefined)
      : undefined,
    reasoningEffortMap:
      shouldApplyReasoningMap && detectedReasoningMap
        ? Object.fromEntries(
            Object.entries(detectedReasoningMap).map(([level, effort]) => [
              level,
              effort ?? "",
            ]),
          )
        : undefined,
  }
}
function evidenceItems(value: unknown): unknown[] {
  if (value == null) return []
  return Array.isArray(value) ? value : [value]
}

export function httpEvidenceItems(value: unknown): unknown[] {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "http")) {
    return evidenceItems((value as Record<string, unknown>).http)
  }
  return evidenceItems(value)
}

export function requestAsCurl(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return ""
  const request = value as Record<string, unknown>
  if (typeof request.method !== "string" || typeof request.url !== "string") return ""
  const parts = [`curl --request ${request.method}`, `--url '${escapeShellText(request.url)}'`]
  if (request.headers && typeof request.headers === "object" && !Array.isArray(request.headers)) {
    for (const [name, headerValue] of Object.entries(request.headers)) {
      if (typeof headerValue === "string") {
        parts.push(`--header '${escapeShellText(`${name}: ${headerValue}`)}'`)
      }
    }
  }
  if (Object.hasOwn(request, "body")) {
    parts.push(`--data-raw '${escapeShellText(JSON.stringify(request.body))}'`)
  }
  return parts.join(" \\\n  ")
}

function escapeShellText(value: string): string {
  return value.replaceAll("'", "'\\''")
}

export function summarize(report: ProbeReport | null): string {
  if (!report) return ""
  const kind = report.strict_backend === false ? "宽松服务" : "严格服务"
  const format = asString(report.suggested_config.thinking_request_format) || "none"
  return `${kind}；思考格式 ${format}；凭据 ${report.credential}`.slice(0, 500)
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

export function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null
}

function asReasoningMap(value: unknown): Record<string, string | null> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const entries = Object.entries(value)
  if (
    entries.some(
      ([level, effort]) => !level || (typeof effort !== "string" && effort !== null),
    )
  ) {
    return null
  }
  return Object.fromEntries(entries) as Record<string, string | null>
}

export function probeChatAvailability(
  report: ProbeReport,
  selected: Set<string>,
  suggestions: ProbeSuggestionView[],
): "available" | "unsupported" | "unhealthy" | undefined {
  const availability = asString(report.suggested_config.chat_availability)
  if (
    availability !== "available" &&
    availability !== "unsupported" &&
    availability !== "unhealthy"
  ) {
    return undefined
  }
  const requiredSuggestionIds = new Set([
    "reasoning_effort_map",
    "max_tokens_field",
    "supports_stream_usage",
  ])
  const hasUnappliedRequiredSuggestion = suggestions.some(
    (suggestion) =>
      requiredSuggestionIds.has(suggestion.id) && !selected.has(suggestion.id),
  )
  if (
    availability === "available" &&
    hasUnappliedRequiredSuggestion
  ) {
    return undefined
  }
  return availability
}

function resolveDetectedReasoningMap(
  report: ProbeReport,
  dialectReasoningMaps: Record<string, Record<string, string | null>>,
): Record<string, string | null> | null {
  const dialectMap = dialectReasoningMaps[report.suggested_dialect]
  const probedMap = asReasoningMap(report.suggested_config.reasoning_effort_map)
  if (!dialectMap && !probedMap) return null
  return { ...(dialectMap || {}), ...(probedMap || {}) }
}

export function buildProbeSuggestions(
  report: ProbeReport | null,
  current: ProbeCurrentValues,
  dialectReasoningMaps: Record<string, Record<string, string | null>> = {},
): ProbeSuggestionView[] {
  if (!report) return []
  const suggestions: ProbeSuggestionView[] = []
  const evidence = (keys: string[]): string =>
    report.results.find((result) => keys.some((key) => key in result.suggests))?.conclusion ||
    "检测已验证该设置可以控制模型行为。"

  if (report.suggested_dialect && report.suggested_dialect !== current.dialect) {
    suggestions.push({
      id: "dialect",
      label: "思考内容的发送格式",
      before: current.dialect || "自动推断（尚未确认）",
      after: report.suggested_dialect,
      evidence: evidence(["thinking_request_format", "dialect"]),
    })
  }

  const detectedReasoningMap = resolveDetectedReasoningMap(report, dialectReasoningMaps)
  if (
    detectedReasoningMap &&
    JSON.stringify(current.reasoningEffortMap) !== JSON.stringify(detectedReasoningMap)
  ) {
    suggestions.push({
      id: "reasoning_effort_map",
      label: "思考强度映射",
      before: current.reasoningEffortMap,
      after: detectedReasoningMap,
      evidence: evidence(["reasoning_effort_map", "thinking_request_format", "dialect"]),
    })
  }

  const maxTokensField = asString(report.suggested_config.max_tokens_field)
  if (maxTokensField && maxTokensField !== current.maxTokensField) {
    suggestions.push({
      id: "max_tokens_field",
      label: "回复上限字段",
      before: current.maxTokensField || "自动选择（尚未确认）",
      after: maxTokensField,
      evidence: evidence(["max_tokens_field"]),
    })
  }

  const sendToolChoice = asBoolean(report.suggested_config.supports_tool_choice)
  if (sendToolChoice !== null && sendToolChoice !== current.sendToolChoice) {
    suggestions.push({
      id: "send_tool_choice",
      label: "显式发送工具选择",
      before: current.sendToolChoice,
      after: sendToolChoice,
      evidence: evidence(["supports_tool_choice", "send_tool_choice"]),
    })
  }

  const supportsVision = asBoolean(report.suggested_config.supports_vision)
  const supportsText = asBoolean(report.suggested_config.supports_text)
  const supportsReasoning = asBoolean(report.suggested_config.supports_reasoning)
  if (supportsText !== null && supportsText !== current.supportsText) {
    suggestions.push({
      id: "supports_text",
      label: "文本输入能力",
      before: current.supportsText,
      after: supportsText,
      evidence: evidence(["supports_text"]),
    })
  }

  if (supportsVision !== null && supportsVision !== current.supportsVision) {
    suggestions.push({
      id: "supports_vision",
      label: "图片输入能力",
      before: current.supportsVision,
      after: supportsVision,
      evidence: evidence(["supports_vision"]),
    })
  }

  if (supportsReasoning !== null && supportsReasoning !== current.supportsReasoning) {
    suggestions.push({
      id: "supports_reasoning",
      label: "思考能力",
      before: current.supportsReasoning,
      after: supportsReasoning,
      evidence: evidence(["supports_reasoning", "thinking_request_format"]),
    })
  }

  const supportsStreamUsage = asBoolean(report.suggested_config.supports_stream_usage)
  if (supportsStreamUsage !== null && supportsStreamUsage !== current.supportsStreamUsage) {
    suggestions.push({
      id: "supports_stream_usage",
      label: "流式用量统计（stream_options）",
      before: current.supportsStreamUsage,
      after: supportsStreamUsage,
      evidence: evidence(["supports_stream_usage"]),
    })
  }
  return suggestions
}
