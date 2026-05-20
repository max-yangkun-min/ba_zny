import { apiFetch, getBaseUrl } from "@blade-hq/agent-kit"
import { useAuthStore } from "@blade-hq/agent-kit"
import { useQuery } from "@tanstack/react-query"
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Loader2,
  PlayCircle,
  RefreshCw,
  SkipForward,
  X,
  XCircle,
} from "lucide-react"
import { useCallback, useState } from "react"
import { useLocation } from "wouter"

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface EnvItem {
  env_var: string
  value: unknown
  default: unknown
  remark: string
}

interface EnvGroup {
  group: string
  items: EnvItem[]
}

type CheckStatus = "pending" | "running" | "pass" | "fail" | "skip" | "warn"

interface ModeDetail {
  accepted: boolean
  understood: boolean
  response: string
}

interface ProbeAttempt {
  attempt: number
  probe_tokens?: number
  probe_units?: number
  phase?: string
  ok: boolean
  overflow?: boolean
  reason?: string
  latency_ms?: number
  latency?: string
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
  actual_prompt_tokens?: number
  actual_total_tokens?: number
}

interface CheckItem {
  id: string
  name: string
  status: CheckStatus
  env_vars: string[]
  message?: string
  config?: Record<string, unknown>
  recommendation?: string
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export function EnvPage() {
  const [, navigate] = useLocation()

  const { data, isLoading, error } = useQuery({
    queryKey: ["env-config"],
    queryFn: () => apiFetch<EnvGroup[]>("/api/env"),
  })

  const [dialogOpen, setDialogOpen] = useState(false)
  const [checks, setChecks] = useState<CheckItem[]>([])
  const [checking, setChecking] = useState(false)

  const runChecks = useCallback(() => {
    setChecks([])
    setChecking(true)
    setDialogOpen(true)
    const token = useAuthStore.getState().token
    const url = `${getBaseUrl()}/api/env/check`
    const headers: Record<string, string> = {}
    if (token) headers.Authorization = `Bearer ${token}`

    fetch(url, { headers })
      .then((res) => {
        if (!res.ok || !res.body) {
          setChecking(false)
          return
        }
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ""

        function pump(): Promise<void> {
          return reader.read().then(({ done, value }) => {
            if (done) {
              setChecking(false)
              return
            }
            buffer += decoder.decode(value, { stream: true })
            const parts = buffer.split("\n\n")
            buffer = parts.pop() ?? ""
            for (const part of parts) {
              for (const line of part.split("\n")) {
                if (!line.startsWith("data: ")) continue
                const payload = line.slice(6).trim()
                if (payload === "[DONE]") {
                  setChecking(false)
                  return
                }
                try {
                  const evt = JSON.parse(payload)
                  if (evt.type === "init" && Array.isArray(evt.items)) {
                    setChecks(
                      evt.items.map((it: Record<string, unknown>) => ({
                        id: it.id,
                        name: it.name,
                        status: "pending" as const,
                        env_vars: it.env_vars ?? [],
                      })),
                    )
                  } else if (evt.type === "update" && evt.id) {
                    setChecks((prev) =>
                      prev.map((item) =>
                        item.id === evt.id
                          ? {
                              ...item,
                              status: evt.status ?? item.status,
                              ...(evt.message != null && { message: evt.message }),
                              ...(evt.config != null && { config: evt.config }),
                              ...(evt.recommendation != null && {
                                recommendation: evt.recommendation,
                              }),
                            }
                          : item,
                      ),
                    )
                  }
                } catch {
                  /* ignore malformed JSON */
                }
              }
            }
            return pump()
          })
        }
        return pump()
      })
      .catch(() => setChecking(false))
  }, [])

  const recheckItem = useCallback((checkId: string) => {
    setChecks((prev) =>
      prev.map((item) =>
        item.id === checkId
          ? { ...item, status: "running" as const, message: undefined, recommendation: undefined }
          : item,
      ),
    )
    if (checkId === "context_window") {
      const token = useAuthStore.getState().token
      const url = `${getBaseUrl()}/api/env/check/${checkId}`
      const headers: Record<string, string> = {}
      if (token) headers.Authorization = `Bearer ${token}`
      fetch(url, { method: "POST", headers })
        .then((res) => {
          if (!res.ok || !res.body) {
            throw new Error(`请求失败: HTTP ${res.status}`)
          }
          const reader = res.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ""

          function pump(): Promise<void> {
            return reader.read().then(({ done, value }) => {
              if (done) return
              buffer += decoder.decode(value, { stream: true })
              const parts = buffer.split("\n\n")
              buffer = parts.pop() ?? ""
              for (const part of parts) {
                for (const line of part.split("\n")) {
                  if (!line.startsWith("data: ")) continue
                  const payload = line.slice(6).trim()
                  if (payload === "[DONE]") return
                  try {
                    const evt = JSON.parse(payload)
                    if (evt.type === "update" && evt.id === checkId) {
                      setChecks((prev) =>
                        prev.map((item) =>
                          item.id === checkId
                            ? {
                                ...item,
                                status: (evt.status ?? item.status) as CheckStatus,
                                ...(evt.message != null && { message: evt.message }),
                                ...(evt.config != null && { config: evt.config }),
                                ...(evt.recommendation != null && {
                                  recommendation: evt.recommendation,
                                }),
                              }
                            : item,
                        ),
                      )
                    }
                  } catch {
                    /* ignore malformed JSON */
                  }
                }
              }
              return pump()
            })
          }
          return pump()
        })
        .catch((err) => {
          setChecks((prev) =>
            prev.map((item) =>
              item.id === checkId
                ? { ...item, status: "fail" as const, message: String(err) }
                : item,
            ),
          )
        })
      return
    }

    apiFetch<CheckItem>(`/api/env/check/${checkId}`, { method: "POST" })
      .then((result) => {
        setChecks((prev) =>
          prev.map((item) =>
            item.id === checkId
              ? {
                  ...item,
                  status: (result.status ?? "fail") as CheckStatus,
                  message: result.message,
                  config: result.config,
                  recommendation: result.recommendation,
                }
              : item,
          ),
        )
      })
      .catch((err) => {
        setChecks((prev) =>
          prev.map((item) =>
            item.id === checkId
              ? { ...item, status: "fail" as const, message: String(err) }
              : item,
          ),
        )
      })
  }, [])

  return (
    <div className="fixed inset-0 overflow-y-auto bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <div className="mx-auto max-w-[1200px] px-6 py-8">
        {/* Header */}
        <div className="mb-6 flex items-center gap-3">
          <button
            type="button"
            onClick={() => navigate("/chat")}
            className="rounded-lg p-1.5 text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <h1 className="text-2xl font-bold text-[hsl(var(--foreground))]">环境配置</h1>
          <button
            type="button"
            onClick={runChecks}
            disabled={checking}
            className="ml-auto flex items-center gap-1.5 rounded-lg bg-[hsl(var(--secondary))] px-4 py-2 text-sm text-[hsl(var(--secondary-foreground))] transition hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            {checking ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <PlayCircle className="h-4 w-4" />
            )}
            环境检查
          </button>
        </div>

        {/* Config Tables */}
        {isLoading ? (
          <div className="flex items-center justify-center py-20">
            <Loader2 className="h-6 w-6 animate-spin text-[hsl(var(--muted-foreground))]" />
          </div>
        ) : error ? (
          <div className="py-20 text-center text-sm text-red-400">
            加载失败: {error instanceof Error ? error.message : "未知错误"}
          </div>
        ) : data && data.length > 0 ? (
          <div className="space-y-6">
            {data.map((group) => (
              <section key={group.group}>
                <h2 className="mb-3 text-lg font-semibold text-[hsl(var(--foreground))]">{group.group}</h2>
                {group.items.length > 0 ? (
                  <div className="overflow-hidden rounded-lg border border-[hsl(var(--border))]">
                    <table className="w-full table-fixed text-sm">
                      <colgroup>
                        <col className="w-[240px]" />
                        <col className="w-[280px]" />
                        <col className="w-[280px]" />
                        <col />
                      </colgroup>
                      <thead>
                        <tr className="border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.85]">
                          <th className="px-4 py-3 text-left font-medium text-[hsl(var(--muted-foreground))]">
                            环境变量
                          </th>
                          <th className="px-4 py-3 text-left font-medium text-[hsl(var(--muted-foreground))]">设置值</th>
                          <th className="px-4 py-3 text-left font-medium text-[hsl(var(--muted-foreground))]">默认值</th>
                          <th className="px-4 py-3 text-left font-medium text-[hsl(var(--muted-foreground))]">备注</th>
                        </tr>
                      </thead>
                      <tbody>
                        {group.items.map((item) => (
                          <tr
                            key={item.env_var}
                            className="border-b border-[hsl(var(--border))] transition hover:bg-[hsl(var(--accent))/0.55]"
                          >
                            <td className="truncate px-4 py-3 font-mono text-xs text-[hsl(var(--foreground))]">
                              {item.env_var}
                            </td>
                            <td className="break-all px-4 py-3 font-mono text-xs text-[hsl(var(--muted-foreground))]">
                              {formatValue(item.value)}
                            </td>
                            <td className="break-all px-4 py-3 font-mono text-xs text-[hsl(var(--muted-foreground))]">
                              {formatValue(item.default)}
                            </td>
                            <td className="px-4 py-3 text-xs text-[hsl(var(--muted-foreground))]">
                              {item.remark || "-"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="rounded-lg border border-[hsl(var(--border))] px-4 py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                    暂无配置
                  </div>
                )}
              </section>
            ))}
          </div>
        ) : (
          <div className="py-20 text-center text-sm text-[hsl(var(--muted-foreground))]">暂无配置</div>
        )}
      </div>

      {/* Check Dialog */}
      {dialogOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-full max-w-[960px] rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl">
            {/* Dialog Header */}
            <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-5 py-4">
              <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">环境检查</h3>
              <button
                type="button"
                onClick={() => setDialogOpen(false)}
                className="rounded-lg p-1 text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Dialog Body */}
            <div className="max-h-[70vh] overflow-y-auto px-5 py-4">
              {checks.length === 0 && checking && (
                <div className="flex items-center justify-center py-10">
                  <Loader2 className="h-5 w-5 animate-spin text-[hsl(var(--muted-foreground))]" />
                  <span className="ml-2 text-sm text-[hsl(var(--muted-foreground))]">正在初始化...</span>
                </div>
              )}
              {checks.length > 0 && (
                <div className="space-y-2">
                  {checks.map((c) => (
                    <CheckRow
                      key={c.id}
                      item={c}
                      batchRunning={checking}
                      onRecheck={recheckItem}
                    />
                  ))}
                </div>
              )}
            </div>

            {/* Dialog Footer */}
            {!checking && checks.length > 0 && (
              <div className="border-t border-[hsl(var(--border))] px-5 py-3">
                <CheckSummary checks={checks} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Check row — expandable for config & recommendation, with recheck button
// ---------------------------------------------------------------------------

const TERMINAL_STATUSES = new Set<CheckStatus>(["pass", "fail", "skip", "warn"])
const MANUAL_START_CHECK_IDS = new Set<string>(["context_window"])

function CheckRow({
  item,
  batchRunning,
  onRecheck,
}: {
  item: CheckItem
  batchRunning: boolean
  onRecheck: (id: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const hasDetails =
    (item.config && Object.keys(item.config).length > 0) || item.recommendation
  const isTerminal = TERMINAL_STATUSES.has(item.status)
  const canExpand = hasDetails && (isTerminal || item.status === "running")
  const isPendingManualStart = item.status === "pending" && MANUAL_START_CHECK_IDS.has(item.id)
  const canRecheck = !batchRunning && item.status !== "running" && (isTerminal || isPendingManualStart)

  // Separate mode_details from other config entries
  const modeDetails = item.config?.mode_details as Record<string, ModeDetail> | undefined
  const probeAttempts = item.config?.probe_attempts as ProbeAttempt[] | undefined
  const flatConfig = item.config
    ? Object.fromEntries(
        Object.entries(item.config).filter(
          ([k]) => k !== "mode_details" && k !== "probe_attempts",
        ),
      )
    : undefined
  const hasFlatConfig = flatConfig && Object.keys(flatConfig).length > 0

  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))/0.78]">
      <div className="flex items-start gap-3 px-4 py-3">
        <StatusIcon status={item.status} />
        <button
          type="button"
          onClick={() => canExpand && setExpanded((v) => !v)}
          className={`min-w-0 flex-1 text-left ${canExpand ? "cursor-pointer" : "cursor-default"}`}
        >
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-[hsl(var(--foreground))]">{item.name}</span>
            {item.status === "running" && (
              <span className="text-[10px] text-[hsl(var(--muted-foreground))]">检查中...</span>
            )}
          </div>
          {item.message && <p className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">{item.message}</p>}
        </button>
        <div className="flex shrink-0 items-center gap-1">
          {canRecheck && (
            <button
              type="button"
              title={isPendingManualStart ? "开始检测" : "重新检查"}
              onClick={() => onRecheck(item.id)}
              className="rounded p-1 text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            >
              {isPendingManualStart ? (
                <PlayCircle className="h-3.5 w-3.5" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
            </button>
          )}
          {canExpand && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="rounded p-1 text-[hsl(var(--muted-foreground))] transition hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            >
              {expanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="space-y-2 border-t border-[hsl(var(--border))] px-4 py-3">
          {/* Flat config values */}
          {hasFlatConfig && (
            <div>
              <p className="mb-1 text-[10px] font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
                当前配置
              </p>
              <div className="space-y-0.5">
                {Object.entries(flatConfig).map(([k, v]) => (
                  <div key={k} className="flex items-baseline gap-2 font-mono text-xs">
                    <span className="text-[hsl(var(--muted-foreground))]">{k}</span>
                    <span className="text-[hsl(var(--foreground))]">{formatValue(v)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {/* Mode details table */}
          {modeDetails && <ModeDetailsTable details={modeDetails} />}
          {/* Probe attempts */}
          {Array.isArray(probeAttempts) && probeAttempts.length > 0 && (
            <ProbeAttemptsTable attempts={probeAttempts} />
          )}
          {/* Recommendation */}
          {item.recommendation && (
            <div className="rounded-md bg-amber-500/10 px-3 py-2">
              <p className="mb-0.5 text-[10px] font-medium uppercase tracking-wider text-amber-400/80">
                建议
              </p>
              <p className="text-xs text-amber-300/90">{item.recommendation}</p>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Context window probe table
// ---------------------------------------------------------------------------

function ProbeAttemptsTable({ attempts }: { attempts: ProbeAttempt[] }) {
  const overflowAttempts = attempts.filter((attempt) => attempt.overflow)

  const formatUsage = (attempt: ProbeAttempt): string => {
    const total = attempt.actual_total_tokens ?? attempt.usage?.total_tokens
    const prompt = attempt.actual_prompt_tokens ?? attempt.usage?.prompt_tokens
    const completion = attempt.usage?.completion_tokens
    if (typeof total === "number") return `total=${total.toLocaleString()}`
    if (typeof prompt === "number" && typeof completion === "number") {
      return `prompt=${prompt.toLocaleString()} / completion=${completion.toLocaleString()}`
    }
    if (typeof prompt === "number") return `prompt=${prompt.toLocaleString()}`
    return "-"
  }

  const formatProbeUnits = (attempt: ProbeAttempt): string => {
    const units = attempt.probe_units ?? attempt.probe_tokens
    return typeof units === "number" ? units.toLocaleString() : "-"
  }

  const formatPhase = (phase?: string): string => {
    if (phase === "exponential") return "指数探测"
    if (phase === "target_fast_path") return "偏差快进"
    if (phase === "binary") return "二分逼近"
    if (phase === "target_calibration") return "目标校正"
    return "-"
  }

  const formatLatency = (attempt: ProbeAttempt): string => {
    if (typeof attempt.latency === "string" && attempt.latency.trim().length > 0) {
      return attempt.latency
    }
    const latencyMs = attempt.latency_ms
    if (typeof latencyMs !== "number") return "-"
    return `${latencyMs.toLocaleString()} ms`
  }

  return (
    <div>
      <p className="mb-1.5 text-[10px] font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
        试探记录
      </p>
      {overflowAttempts.length > 0 && (
        <p className="mb-1.5 text-xs text-amber-300/90">
          超限轮次:{" "}
          {overflowAttempts.map((attempt) => `#${attempt.attempt}`).join("、")}
        </p>
      )}
      <div className="overflow-hidden rounded-md border border-[hsl(var(--border))]">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.85]">
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">轮次</th>
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">类型</th>
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">探测规模</th>
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">实际 usage</th>
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">耗时</th>
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">结果</th>
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">说明</th>
            </tr>
          </thead>
          <tbody>
            {attempts.map((attempt) => (
              <tr
                key={`${attempt.attempt}-${attempt.probe_units ?? attempt.probe_tokens ?? "unknown"}`}
                className="border-b border-[hsl(var(--border))] last:border-b-0"
              >
                <td className="px-3 py-1.5 font-mono text-[hsl(var(--foreground))]">{attempt.attempt}</td>
                <td className="px-3 py-1.5 text-[hsl(var(--foreground))]">{formatPhase(attempt.phase)}</td>
                <td className="px-3 py-1.5 font-mono text-[hsl(var(--foreground))]">{formatProbeUnits(attempt)}</td>
                <td className="px-3 py-1.5 font-mono text-[hsl(var(--foreground))]">{formatUsage(attempt)}</td>
                <td className="px-3 py-1.5 font-mono text-[hsl(var(--foreground))]">{formatLatency(attempt)}</td>
                <td className="px-3 py-1.5">
                  <StatusBadge ok={attempt.ok} />
                </td>
                <td className="px-3 py-1.5 text-[hsl(var(--muted-foreground))]">
                  {attempt.reason || <span className="text-[hsl(var(--muted-foreground))]">-</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Mode details sub-table
// ---------------------------------------------------------------------------

function ModeDetailsTable({ details }: { details: Record<string, ModeDetail> }) {
  return (
    <div>
      <p className="mb-1.5 text-[10px] font-medium uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
        各模式检测结果
      </p>
      <div className="overflow-hidden rounded-md border border-[hsl(var(--border))]">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.85]">
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">模式</th>
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">API 接受</th>
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">图片理解</th>
              <th className="px-3 py-1.5 text-left font-medium text-[hsl(var(--muted-foreground))]">模型回复</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(details).map(([mode, d]) => (
              <tr key={mode} className="border-b border-[hsl(var(--border))] last:border-b-0">
                <td className="px-3 py-1.5 font-mono text-[hsl(var(--foreground))]">{mode}</td>
                <td className="px-3 py-1.5">
                  <StatusBadge ok={d.accepted} />
                </td>
                <td className="px-3 py-1.5">
                  {d.accepted ? <StatusBadge ok={d.understood} /> : <span className="text-[hsl(var(--muted-foreground))]">-</span>}
                </td>
                <td className="px-3 py-1.5 text-[hsl(var(--muted-foreground))]">
                  {d.response || <span className="text-[hsl(var(--muted-foreground))]">-</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function StatusBadge({ ok }: { ok: boolean }) {
  return ok ? (
    <span className="inline-flex items-center gap-1 text-emerald-400">
      <CheckCircle2 className="h-3 w-3" /> 是
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-red-400">
      <XCircle className="h-3 w-3" /> 否
    </span>
  )
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function CheckSummary({ checks }: { checks: CheckItem[] }) {
  const pass = checks.filter((c) => c.status === "pass").length
  const fail = checks.filter((c) => c.status === "fail").length
  const warn = checks.filter((c) => c.status === "warn").length
  const skip = checks.filter((c) => c.status === "skip").length
  return (
    <div className="flex items-center gap-4 text-xs">
      <span className="text-emerald-400">{pass} 通过</span>
      {warn > 0 && <span className="text-amber-400">{warn} 警告</span>}
      <span className="text-red-400">{fail} 失败</span>
      <span className="text-[hsl(var(--muted-foreground))]">{skip} 跳过</span>
    </div>
  )
}

function StatusIcon({ status }: { status: CheckStatus }) {
  if (status === "pass")
    return <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
  if (status === "fail") return <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
  if (status === "warn")
    return <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
  if (status === "running")
    return <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-blue-400" />
  if (status === "skip") return <SkipForward className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--muted-foreground))]" />
  // pending
  return <Circle className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--muted-foreground))]" />
}

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "-"
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "string") return value || "(空)"
  return String(value)
}
