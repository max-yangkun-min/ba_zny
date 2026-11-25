import {
  applyModelProbeSuite,
  createModelProbeRun,
  dryRunModelRequest,
  getModelProbeRun,
  type DryRunResult,
  type ProbeReport,
  type RuntimeModelConfigCollection,
} from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { useMutation, useQuery } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { BackendKindNotice, ProbeRow } from "./ModelProbeEvidence"
import { ModelProbeProgressDialog } from "./ModelProbeProgressDialog"
import {
  asBoolean,
  buildImmediateProbeApplyRequest,
  buildProbeDraftPatch,
  buildProbeSuggestions,
  hasPendingProbeStart,
  probeChatAvailability,
  probeReportMatchesModel,
  shouldPersistProbeImmediately,
  shouldRecordReasoningCapability,
  shouldShowProbeProgress,
  summarize,
  type ProbeCurrentValues,
  type ProbeDraftMetadata,
  type ProbeDraftPatch,
} from "./model-probe-logic"

export type { ProbeCurrentValues, ProbeDraftMetadata, ProbeDraftPatch } from "./model-probe-logic"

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
    queryKey: queryKeys.models.probeRun(runId),
    queryFn: () => getModelProbeRun(runId ?? ""),
    enabled: Boolean(runId),
    refetchInterval: (query) => {
      if (query.state.status === "error") return false
      const status = query.state.data?.status
      return status === "completed" || status === "failed" ? false : 500
    },
  })

  const applyMutation = useMutation({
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

  const isRunning = shouldShowProbeProgress(report, runMutation.isPending, runId)
  const progressError = runQuery.isError
    ? runQuery.error.message || "无法查询检测进度，请重试"
    : runQuery.data?.status === "completed" && !runQuery.data.report
      ? "检测已结束，但没有收到检测报告"
      : null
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
        <ModelProbeProgressDialog
          run={runQuery.data}
          error={progressError}
          onRetry={runQuery.isFetching ? undefined : () => void runQuery.refetch()}
          onClose={() => setRunId(null)}
        />
      ) : null}
      {!hideActions ? <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          disabled={disabled || isRunning}
          onClick={() => {
            if (startingRef.current || runMutation.isPending || runId) return
            startingRef.current = true
            setReport(null)
            runMutation.mutate()
          }}
          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium hover:bg-accent disabled:opacity-50"
        >
          {isRunning ? <Loader2 size={13} className="animate-spin" /> : null}
          自动测试
        </Button>
        <Button
          type="button"
          disabled={disabled || dryRunMutation.isPending}
          onClick={() => dryRunMutation.mutate()}
          className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 text-xs font-medium hover:bg-accent disabled:opacity-50"
        >
          {dryRunMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
          查看实际请求
        </Button>
        <span className="text-[11px] text-muted-foreground">
          发送若干条极短的真实请求，检测这个模型实际支持什么。
        </span>
      </div> : null}

      {dryRun ? (
        <div className="space-y-2 rounded-lg border border-border p-3">
          <p className="text-[11px] text-muted-foreground">
            按当前配置，以「{dryRun.credential}」发往 {dryRun.request_url} 的请求内容：
          </p>
          <pre className="max-h-72 overflow-auto rounded bg-muted/40 p-2 font-mono text-[10px] leading-relaxed">
            {JSON.stringify(dryRun.request_body, null, 2)}
          </pre>
        </div>
      ) : null}

      {report && showReport ? (
        <div className="overflow-hidden rounded-xl border border-border">
          <div className="border-b border-border bg-muted p-5">
            <p className="text-[10px] font-bold text-muted-foreground">
              检测已完成
            </p>
            <h3 className="mt-1 text-lg font-bold">审核 {suggestions.length} 项兼容设置建议</h3>
            <p className="mt-1 text-xs text-muted-foreground">
              检测没有修改配置。勾选的项目会填入左侧表单，点击上方“保存”后生效。
            </p>
          </div>

          <div className="divide-y divide-border">
            {suggestions.length > 0 ? (
              suggestions.map((suggestion) => (
                <label
                  key={suggestion.id}
                  className="block cursor-pointer p-5 hover:bg-muted/35"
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
                        <span className="rounded bg-muted px-2 py-1 text-[9px] font-semibold text-muted-foreground">
                          探针验证
                        </span>
                      </div>
                      <div className="mt-3 grid gap-2 font-mono text-[10px] sm:grid-cols-2">
                        <div className="rounded-lg bg-swf-danger-soft px-3 py-2 text-swf-danger">
                          − {JSON.stringify(suggestion.before)}
                        </div>
                        <div className="rounded-lg bg-swf-success-soft px-3 py-2 text-swf-success">
                          ＋ {JSON.stringify(suggestion.after)}
                        </div>
                      </div>
                      <p className="mt-3 text-[10px] leading-4 text-muted-foreground">
                        <b>证据：</b>
                        {suggestion.evidence}
                      </p>
                    </div>
                  </div>
                </label>
              ))
            ) : (
              <p className="p-5 text-xs text-muted-foreground">
                当前配置已经符合检测结果，没有需要修改的项目。确认后仍会记录本次检测时间和结论。
              </p>
            )}
          </div>

          <div className="space-y-3 border-t border-border bg-muted/30 p-4">
            <BackendKindNotice strict={report.strict_backend} />
            <p className="text-[10px] text-muted-foreground">
              本次以「{report.credential}」检测；结论对所有用户一致生效。
            </p>
            {report.warnings.map((warning) => (
              <p
                key={warning}
                className="rounded-md border border-swf-warning/30 bg-swf-warning-soft px-3 py-2 text-[10px] text-swf-warning"
              >
                {warning}
              </p>
            ))}
            <Button
              type="button"
              onClick={() => setShowEvidence((value) => !value)}
              className="text-[10px] font-semibold text-primary"
            >
              {showEvidence ? "收起全部检测证据" : `查看全部 ${report.results.length} 项检测证据`}
            </Button>
            {showEvidence ? (
              <ul className="space-y-2">
                {report.results.map((result) => (
                  <ProbeRow key={result.id} result={result} />
                ))}
              </ul>
            ) : null}
          </div>

          <div className="flex items-center justify-between border-t border-border bg-background p-4">
            <Button
              type="button"
              onClick={() => setReport(null)}
              className="text-xs font-semibold text-muted-foreground"
            >
              忽略本次结果
            </Button>
            <Button
              type="button"
              disabled={applyMutation.isPending}
              onClick={() => applyMutation.mutate()}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-5 text-xs font-semibold disabled:opacity-50 bg-primary text-primary-foreground transition-colors duration-[120ms] ease-out hover:bg-swf-primary-hover"
            >
              {applyMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
              {selectedSuggestionIds.size > 0
                ? `应用 ${selectedSuggestionIds.size} 项到表单`
                : "确认并记录检测结果"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

