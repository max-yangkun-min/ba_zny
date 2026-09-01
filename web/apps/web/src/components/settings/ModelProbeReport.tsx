import {
  applyModelProbeSuite,
  type ApplyProbeRequest,
  createModelProbeRun,
  dryRunModelRequest,
  getModelProbeRun,
  type DryRunResult,
  type ProbeReport,
  type ProbeResult,
  type RuntimeModelConfigCollection,
} from "@/agent"
import { useMutation, useQuery } from "@tanstack/react-query"
import { AlertTriangle, Check, Copy, Loader2, Minus, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { copyToClipboard } from "@/agent/lib/utils"

const STATUS_STYLES = {
  pass: { icon: Check, className: "text-[hsl(var(--swf-success))]", label: "通过" },
  warn: { icon: AlertTriangle, className: "text-[hsl(var(--swf-warning))]", label: "注意" },
  fail: { icon: X, className: "text-[hsl(var(--destructive))]", label: "失败" },
  skip: { icon: Minus, className: "text-[hsl(var(--muted-foreground))]", label: "跳过" },
} as const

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

interface ProbeSuggestionView {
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

/**
 * 自动测试：发一组真实的小请求，看服务实际接受什么。
 * 结果不会自动生效——探测也会误判，必须管理员确认后应用。
 */
export function ModelProbeReport({
  modelId,
  disabled,
  onApplied,
  onApplyDraft,
  startRequestId = 0,
  currentValues,
  dialectReasoningMaps,
  hideActions = false,
  showReport = true,
}: {
  modelId: string
  disabled: boolean
  onApplied: (collection: RuntimeModelConfigCollection) => void
  onApplyDraft: (patch: ProbeDraftPatch, metadata: ProbeDraftMetadata) => void
  startRequestId?: number
  currentValues: ProbeCurrentValues
  dialectReasoningMaps: Record<string, Record<string, string | null>>
  hideActions?: boolean
  showReport?: boolean
}) {
  const [report, setReport] = useState<ProbeReport | null>(null)
  const [dryRun, setDryRun] = useState<DryRunResult | null>(null)
  const [runId, setRunId] = useState<string | null>(null)
  const [selectedSuggestionIds, setSelectedSuggestionIds] = useState<Set<string>>(new Set())
  const [showEvidence, setShowEvidence] = useState(false)
  const handledStartRequestRef = useRef(startRequestId)
  const startingRef = useRef(false)

  const dryRunMutation = useMutation({
    mutationFn: () => dryRunModelRequest({ model_id: modelId }),
    onSuccess: setDryRun,
    onError: (error: Error) => toast.error(error.message || "无法生成请求预览"),
  })

  const runMutation = useMutation({
    mutationFn: () => createModelProbeRun({ model_id: modelId }),
    onSuccess: (run) => {
      startingRef.current = false
      setRunId(run.id)
    },
    onError: (error: Error) => {
      startingRef.current = false
      toast.error(error.message || "自动测试失败")
    },
  })

  const runQuery = useQuery({
    queryKey: ["model-probe-run", runId],
    queryFn: () => getModelProbeRun(runId ?? ""),
    enabled: Boolean(runId),
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === "completed" || status === "failed" ? false : 500
    },
  })

  const applyMutation = useMutation({
    // 有勾选建议时只写表单草稿；没有配置建议时才立即记录检测结论。
    mutationFn: async () => {
      if (!probeReportMatchesModel(report, modelId)) {
        throw new Error("测试结果与当前模型不一致，请重新测试")
      }
      if (!shouldPersistProbeImmediately(suggestions.length)) return null
      return applyModelProbeSuite(
        buildImmediateProbeApplyRequest(report, modelId, dialectReasoningMaps),
      )
    },
    onSuccess: (collection) => {
      if (report && selectedSuggestionIds.size > 0) {
        const selected = selectedSuggestionIds
        onApplyDraft(
          buildProbeDraftPatch(report, selected, suggestions, dialectReasoningMaps),
          {
            summary: summarize(report),
            chatAvailability: probeChatAvailability(report, selected, suggestions),
            reasoningCapabilityProbed: shouldRecordReasoningCapability(
              asBoolean(report.suggested_config.supports_reasoning),
              selected,
              suggestions.some((suggestion) => suggestion.id === "supports_reasoning"),
            ),
          },
        )
        toast.success("检测建议已应用到表单，请核对差异后保存")
      } else {
        if (collection) onApplied(collection)
        toast.success("检测结果已记录")
      }
      setReport(null)
    },
    onError: (error: Error) => toast.error(error.message || "应用探测结果失败"),
  })

  useEffect(() => {
    if (!hasPendingProbeStart(startRequestId, handledStartRequestRef.current)) return
    handledStartRequestRef.current = startRequestId
    if (!disabled && !runMutation.isPending && !runId && !startingRef.current) {
      startingRef.current = true
      setReport(null)
      runMutation.mutate()
    }
  }, [disabled, runId, runMutation, startRequestId])

  useEffect(() => {
    const run = runQuery.data
    if (!run) return
    if (run.status === "completed" && run.report) {
      startingRef.current = false
      setReport(run.report)
      setRunId(null)
      return
    }
    if (run.status === "failed") {
      startingRef.current = false
      toast.error(run.error || "自动测试失败")
      setRunId(null)
    }
  }, [runQuery.data])

  const activeRun = runQuery.data
  const isRunning = shouldShowProbeProgress(report, runMutation.isPending, runId)
  const suggestions = useMemo(
    () => buildProbeSuggestions(report, currentValues, dialectReasoningMaps),
    [currentValues, dialectReasoningMaps, report],
  )

  useEffect(() => {
    setSelectedSuggestionIds(new Set(suggestions.map((suggestion) => suggestion.id)))
  }, [suggestions])

  return (
    <div className="space-y-3">
      {isRunning ? (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/55 p-5">
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 text-slate-900 shadow-2xl dark:bg-slate-950 dark:text-slate-100">
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-bold">正在检测模型能力</h2>
              <span className="font-mono text-xs text-slate-500">
                {activeRun ? `${activeRun.current_step} / ${activeRun.total_steps}` : "准备中"}
              </span>
            </div>
            <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">
              {activeRun?.current_title || "正在准备检测…"}
            </p>
            <div className="mt-5 h-2 overflow-hidden rounded-full bg-[hsl(var(--muted))]">
              <div
                className="h-full rounded-full bg-[hsl(var(--primary))] transition-[width] duration-300"
                style={{
                  width: activeRun
                    ? `${Math.max(4, (activeRun.current_step / activeRun.total_steps) * 100)}%`
                    : "4%",
                }}
              />
            </div>
            <p className="mt-4 rounded-xl bg-[hsl(var(--swf-warning-soft))] p-3 text-sm leading-5 text-[hsl(var(--swf-warning))]">
              将使用当前管理员可用凭据执行 9 项检测，可能产生少量费用。检测不会修改任何配置。
            </p>
          </div>
        </div>
      ) : null}
      {!hideActions ? <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={disabled || isRunning}
          onClick={() => {
            if (startingRef.current || runMutation.isPending || runId) return
            startingRef.current = true
            setReport(null)
            runMutation.mutate()
          }}
          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 text-xs font-medium hover:bg-[hsl(var(--accent))] disabled:opacity-50"
        >
          {isRunning ? <Loader2 size={13} className="animate-spin" /> : null}
          自动测试
        </button>
        <button
          type="button"
          disabled={disabled || dryRunMutation.isPending}
          onClick={() => dryRunMutation.mutate()}
          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-[hsl(var(--border))] px-3 text-xs font-medium hover:bg-[hsl(var(--accent))] disabled:opacity-50"
        >
          {dryRunMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
          查看实际请求
        </button>
        <span className="text-[11px] text-[hsl(var(--muted-foreground))]">
          发送若干条极短的真实请求，检测这个模型实际支持什么。
        </span>
      </div> : null}

      {dryRun ? (
        <div className="space-y-2 rounded-lg border border-[hsl(var(--border))] p-3">
          <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
            按当前配置，以「{dryRun.credential}」发往 {dryRun.request_url} 的请求内容：
          </p>
          <pre className="max-h-72 overflow-auto rounded bg-[hsl(var(--muted))]/40 p-2 font-mono text-[10px] leading-relaxed">
            {JSON.stringify(dryRun.request_body, null, 2)}
          </pre>
        </div>
      ) : null}

      {report && showReport ? (
        <div className="overflow-hidden rounded-xl border border-[hsl(var(--border))]">
          <div className="border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))] p-5">
            <p className="text-[10px] font-bold text-[hsl(var(--muted-foreground))]">
              检测已完成
            </p>
            <h3 className="mt-1 text-lg font-bold">审核 {suggestions.length} 项兼容设置建议</h3>
            <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
              检测没有修改配置。勾选的项目会填入左侧表单，点击上方“保存”后生效。
            </p>
          </div>

          <div className="divide-y divide-[hsl(var(--border))]">
            {suggestions.length > 0 ? (
              suggestions.map((suggestion) => (
                <label
                  key={suggestion.id}
                  className="block cursor-pointer p-5 hover:bg-[hsl(var(--muted)/0.35)]"
                >
                  <div className="flex items-start gap-3">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={selectedSuggestionIds.has(suggestion.id)}
                      onChange={(event) =>
                        setSelectedSuggestionIds((current) => {
                          const next = new Set(current)
                          if (event.target.checked) next.add(suggestion.id)
                          else next.delete(suggestion.id)
                          return next
                        })
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs font-semibold">{suggestion.label}</span>
                        <span className="rounded bg-[hsl(var(--muted))] px-2 py-1 text-[9px] font-semibold text-[hsl(var(--muted-foreground))]">
                          探针验证
                        </span>
                      </div>
                      <div className="mt-3 grid gap-2 font-mono text-[10px] sm:grid-cols-2">
                        <div className="rounded-lg bg-[hsl(var(--swf-danger-soft))] px-3 py-2 text-[hsl(var(--swf-danger))]">
                          − {JSON.stringify(suggestion.before)}
                        </div>
                        <div className="rounded-lg bg-[hsl(var(--swf-success-soft))] px-3 py-2 text-[hsl(var(--swf-success))]">
                          ＋ {JSON.stringify(suggestion.after)}
                        </div>
                      </div>
                      <p className="mt-3 text-[10px] leading-4 text-[hsl(var(--muted-foreground))]">
                        <b>证据：</b>
                        {suggestion.evidence}
                      </p>
                    </div>
                  </div>
                </label>
              ))
            ) : (
              <p className="p-5 text-xs text-[hsl(var(--muted-foreground))]">
                当前配置已经符合检测结果，没有需要修改的项目。确认后仍会记录本次检测时间和结论。
              </p>
            )}
          </div>

          <div className="space-y-3 border-t border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.3)] p-4">
            <BackendKindNotice strict={report.strict_backend} />
            <p className="text-[10px] text-[hsl(var(--muted-foreground))]">
              本次以「{report.credential}」检测；结论对所有用户一致生效。
            </p>
            {report.warnings.map((warning) => (
              <p
                key={warning}
                className="rounded-md border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-3 py-2 text-[10px] text-[hsl(var(--swf-warning))]"
              >
                {warning}
              </p>
            ))}
            <button
              type="button"
              onClick={() => setShowEvidence((value) => !value)}
              className="text-[10px] font-semibold text-[hsl(var(--primary))]"
            >
              {showEvidence ? "收起全部检测证据" : `查看全部 ${report.results.length} 项检测证据`}
            </button>
            {showEvidence ? (
              <ul className="space-y-2">
                {report.results.map((result) => (
                  <ProbeRow key={result.id} result={result} />
                ))}
              </ul>
            ) : null}
          </div>

          <div className="flex items-center justify-between border-t border-[hsl(var(--border))] bg-[hsl(var(--background))] p-4">
            <button
              type="button"
              onClick={() => setReport(null)}
              className="text-xs font-semibold text-[hsl(var(--muted-foreground))]"
            >
              忽略本次结果
            </button>
            <button
              type="button"
              disabled={applyMutation.isPending}
              onClick={() => applyMutation.mutate()}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-5 text-xs font-semibold disabled:opacity-50 bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))]"
            >
              {applyMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
              {selectedSuggestionIds.size > 0
                ? `应用 ${selectedSuggestionIds.size} 项到表单`
                : "确认并记录检测结果"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

/** 判定基准：宽松服务会静默吞掉未知参数，"没报错"不代表"参数生效"。 */
function BackendKindNotice({ strict }: { strict: boolean | null }) {
  if (strict === null) return null
  if (strict) {
    return (
      <p className="rounded-md bg-[hsl(var(--muted))]/50 px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
        这个服务会拒绝它不认识的参数，因此下面各项的判断是可靠的。
      </p>
    )
  }
  return (
    <p className="rounded-md border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-3 py-2 text-[11px] text-[hsl(var(--swf-warning))]">
      这个服务会默默忽略它不认识的参数。因此下面各项不是靠"有没有报错"判断的，
      而是看返回内容里是否真的出现了对应效果。
    </p>
  )
}

function ProbeRow({ result }: { result: ProbeResult }) {
  const [open, setOpen] = useState(false)
  const style = STATUS_STYLES[result.status]
  const Icon = style.icon
  const hasEvidence = result.request != null || result.response != null
  const requests = httpEvidenceItems(result.request)
  const responses = httpEvidenceItems(result.response)

  return (
    <li className="rounded-md border border-[hsl(var(--border))] px-3 py-2 text-xs">
      <div className="flex items-start gap-2">
        <Icon size={14} className={`mt-0.5 shrink-0 ${style.className}`} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{result.title}</span>
            <span className={`text-[11px] ${style.className}`}>{style.label}</span>
          </div>
          <p className="mt-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
            {result.conclusion}
          </p>
          {result.detail ? (
            <p className="mt-0.5 text-[11px] leading-4 text-[hsl(var(--muted-foreground))]">
              {result.detail}
            </p>
          ) : null}
          {hasEvidence ? (
            <button
              type="button"
              onClick={() => setOpen(!open)}
              className="mt-1 text-[11px] text-[hsl(var(--primary))] underline"
            >
              {open ? "收起依据" : "查看依据"}
            </button>
          ) : null}
          {open ? (
            <div className="mt-2 space-y-3">
              {requests.map((request, index) => {
                const response = responses[index] ?? null
                const curl = requestAsCurl(request)
                return (
                  <div
                    key={`${result.id}-${index}`}
                    className="overflow-hidden rounded border border-[hsl(var(--border))]"
                  >
                    <EvidenceBlock
                      title={requests.length > 1 ? `真实请求 ${index + 1}` : "真实请求"}
                      hint="可复制到外部工具复现请求；API_KEY 等凭据已替换为变量。"
                      value={curl || JSON.stringify(request, null, 2)}
                      copyLabel="复制请求"
                    />
                    {response ? (
                      <EvidenceBlock
                        title={requests.length > 1 ? `真实响应 ${index + 1}` : "真实响应"}
                        value={JSON.stringify(response, null, 2)}
                        copyLabel="复制响应"
                      />
                    ) : null}
                  </div>
                )
              })}
              {requests.length === 0 && responses.length > 0 ? (
                <EvidenceBlock
                  title="真实响应"
                  value={JSON.stringify(result.response, null, 2)}
                  copyLabel="复制响应"
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </li>
  )
}

function evidenceItems(value: unknown): unknown[] {
  if (value == null) return []
  return Array.isArray(value) ? value : [value]
}

function httpEvidenceItems(value: unknown): unknown[] {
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

function EvidenceBlock({
  title,
  hint,
  value,
  copyLabel,
}: {
  title: string
  hint?: string
  value: string
  copyLabel: string
}) {
  const copy = async () => {
    try {
      if (!(await copyToClipboard(value))) throw new Error("clipboard unavailable")
      toast.success(`${copyLabel}成功`)
    } catch {
      toast.error("复制失败，请手动选择文本")
    }
  }

  return (
    <section className="border-b border-[hsl(var(--border))] last:border-b-0">
      <div className="flex items-start justify-between gap-3 bg-[hsl(var(--muted))]/30 px-3 py-2">
        <div>
          <div className="text-[10px] font-semibold">{title}</div>
          {hint ? (
            <p className="mt-0.5 text-[9px] leading-4 text-[hsl(var(--muted-foreground))]">
              {hint}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          onClick={copy}
          className="inline-flex shrink-0 items-center gap-1 text-[10px] font-semibold text-[hsl(var(--primary))]"
        >
          <Copy size={11} />
          {copyLabel}
        </button>
      </div>
      <pre className="max-h-72 overflow-auto bg-[hsl(var(--muted))]/15 p-3 font-mono text-[10px] leading-relaxed">
        {value}
      </pre>
    </section>
  )
}

function summarize(report: ProbeReport | null): string {
  if (!report) return ""
  const kind = report.strict_backend === false ? "宽松服务" : "严格服务"
  const format = asString(report.suggested_config.thinking_request_format) || "none"
  return `${kind}；思考格式 ${format}；凭据 ${report.credential}`.slice(0, 500)
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function asBoolean(value: unknown): boolean | null {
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
