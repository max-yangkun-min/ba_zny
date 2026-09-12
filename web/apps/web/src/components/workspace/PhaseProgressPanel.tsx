import { apiFetchText, cn, useSessionStore } from "@/agent"
import { BladeApiError } from "@blade-hq/agent-client"
import { useQuery } from "@tanstack/react-query"

type PhaseStatus = "pending" | "running" | "success" | "failed"

interface PhaseStep {
  id: string
  name: string
  status: PhaseStatus
  message: string
}

interface PhaseGroup {
  id: string
  name: string | null
  steps: PhaseStep[]
}

interface PhaseStage {
  id: string
  name: string
  summary: string
  status: PhaseStatus
  editable: boolean
  groups: PhaseGroup[]
}

interface PhaseProgress {
  version: 2
  current_stage_id: string
  stages: PhaseStage[]
}

const STAGE_LABELS: Record<PhaseStatus, string> = {
  pending: "待启",
  running: "进行中",
  success: "已完成",
  failed: "失败",
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function toStatus(value: unknown): PhaseStatus {
  return value === "running" || value === "success" || value === "failed" ? value : "pending"
}

function toText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback
}

function normalizePhaseProgress(value: unknown): PhaseProgress | null {
  if (!isRecord(value) || value.version !== 2 || !Array.isArray(value.stages)) return null

  const stages = value.stages.flatMap((stage, stageIndex): PhaseStage[] => {
    if (!isRecord(stage) || !Array.isArray(stage.groups)) return []

    const groups = stage.groups.flatMap((group, groupIndex): PhaseGroup[] => {
      if (!isRecord(group) || !Array.isArray(group.steps)) return []

      const steps = group.steps.flatMap((step, stepIndex): PhaseStep[] => {
        if (!isRecord(step)) return []
        return [
          {
            id: toText(step.id, `${stageIndex + 1}.${groupIndex + 1}.${stepIndex + 1}`),
            name: toText(step.name, `步骤 ${stepIndex + 1}`),
            status: toStatus(step.status),
            message: typeof step.message === "string" ? step.message : "",
          },
        ]
      })

      return [
        {
          id: toText(group.id, `${stageIndex + 1}.${groupIndex + 1}`),
          name: typeof group.name === "string" && group.name.trim() ? group.name : null,
          steps,
        },
      ]
    })

    return [
      {
        id: toText(stage.id, `${stageIndex + 1}`),
        name: toText(stage.name, `阶段 ${stageIndex + 1}`),
        summary: toText(stage.summary, ""),
        status: toStatus(stage.status),
        editable: Boolean(stage.editable),
        groups,
      },
    ]
  })

  if (stages.length === 0) return null

  return {
    version: 2,
    current_stage_id: toText(value.current_stage_id, stages[0]?.id ?? "1"),
    stages,
  }
}

async function fetchPhaseProgress(sessionId: string, signal?: AbortSignal): Promise<PhaseProgress | null> {
  try {
    const raw = await apiFetchText(
      `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent("PHASE.json")}`,
      { signal },
    )
    return normalizePhaseProgress(JSON.parse(raw))
  } catch (error) {
    if (error instanceof BladeApiError && error.status === 404) {
      return null
    }
    if (error instanceof SyntaxError) {
      return null
    }
    throw error
  }
}

function countSteps(stage: PhaseStage): { done: number; total: number } {
  let done = 0
  let total = 0
  for (const group of stage.groups) {
    for (const step of group.steps) {
      total += 1
      if (step.status === "success") done += 1
    }
  }
  return { done, total }
}

function groupStatus(group: PhaseGroup): PhaseStatus {
  if (group.steps.some((step) => step.status === "failed")) return "failed"
  if (group.steps.some((step) => step.status === "running")) return "running"
  if (group.steps.length > 0 && group.steps.every((step) => step.status === "success")) return "success"
  return "pending"
}

function stageCardClass(status: PhaseStatus, isCurrent: boolean): string {
  if (status === "failed") return "border-red-400 bg-red-50"
  if (isCurrent || status === "running") return "border-blue-500 bg-white shadow-[0_4px_16px_rgba(37,99,235,0.12)]"
  if (status === "success") return "border-slate-200 bg-slate-50"
  return "border-dashed border-slate-300 bg-slate-50"
}

function segmentClass(status: PhaseStatus, isCurrent: boolean): string {
  if (status === "failed") return "bg-red-500"
  if (isCurrent || status === "running") return "bg-gradient-to-r from-blue-600 to-blue-400"
  if (status === "success") return "bg-emerald-500"
  return "bg-[repeating-linear-gradient(45deg,#e2e8f0_0_4px,#f8fafc_4px_8px)]"
}

function chipClass(status: PhaseStatus, isCurrent: boolean): string {
  if (status === "failed") return "bg-red-100 text-red-700"
  if (isCurrent || status === "running")
    return "bg-[hsl(var(--primary))] !text-[hsl(var(--primary-foreground))]"
  if (status === "success") return "bg-emerald-100 text-emerald-700"
  return "border border-dashed border-slate-400 bg-slate-200 text-slate-400"
}

function statusPillClass(status: PhaseStatus, isCurrent: boolean): string {
  if (status === "failed") return "bg-red-100 text-red-700"
  if (isCurrent || status === "running") return "border border-white/60 bg-white/20 !text-white shadow-sm"
  if (status === "success") return "bg-emerald-100 text-emerald-700"
  return "border border-dashed border-slate-300 text-slate-400"
}

function tickClass(status: PhaseStatus): string {
  if (status === "failed") return "bg-red-500 !text-white"
  if (status === "running") return "bg-blue-600 !text-white"
  if (status === "success") return "bg-emerald-500 !text-white"
  return "bg-slate-400 !text-white"
}

function tickText(status: PhaseStatus): string {
  if (status === "failed") return "×"
  if (status === "running") return "●"
  if (status === "success") return "✓"
  return "○"
}

function stepClass(status: PhaseStatus): string {
  if (status === "failed") return "border-red-200 bg-red-50 text-red-700"
  return "border-slate-200 bg-white text-slate-700"
}

function stepMarkClass(status: PhaseStatus): string {
  if (status === "failed") return "text-red-500"
  if (status === "running") return "text-blue-600"
  if (status === "success") return "text-emerald-500"
  return "text-slate-400"
}

interface PhaseProgressPanelProps {
  sessionId: string | null
  className?: string
}

export function PhaseProgressPanel({ sessionId, className }: PhaseProgressPanelProps) {
  // PHASE.json 只有 ship-attack 会话会产出；普通会话（如 app-dev 项目）没有这个文件，
  // 无条件请求只会拿到 404。按会话模板 gate，非 ship-attack 会话不再发这次请求。
  const isShipAttack = useSessionStore(
    (s) => s.sessions.find((session) => session.id === sessionId)?.template_id === "ship_attack",
  )
  const { data } = useQuery({
    queryKey: ["session-file", sessionId, "PHASE.json"],
    queryFn: ({ signal }) => fetchPhaseProgress(sessionId!, signal),
    enabled: Boolean(sessionId) && isShipAttack,
    staleTime: 5_000,
  })

  if (!data) return null

  const totals = data.stages.reduce(
    (acc, stage) => {
      const current = countSteps(stage)
      return {
        done: acc.done + current.done,
        total: acc.total + current.total,
      }
    },
    { done: 0, total: 0 },
  )

  return (
    <section
      className={cn(
        "shrink-0 rounded-lg border border-[hsl(var(--border))] bg-slate-100 p-2.5 shadow-sm",
        className,
      )}
    >
      <div className="mb-1.5 flex items-center justify-between gap-2 px-0.5">
        <h2 className="m-0 text-[13px] font-semibold text-slate-900">联合作战筹划 · 全流程</h2>
        <div className="shrink-0 text-[10px] text-slate-500">
          总进度 <strong className="font-semibold text-blue-600">{totals.done}/{totals.total}</strong>
          <span className="mx-1 text-slate-300">·</span>
          当前 <strong className="font-semibold text-blue-600">阶段 {data.current_stage_id}/{data.stages.length}</strong>
        </div>
      </div>

      <div className="mb-2 grid grid-cols-5 gap-[3px]">
        {data.stages.map((stage) => (
          <div
            key={stage.id}
            className={cn(
              "h-[3px] rounded-sm",
              segmentClass(stage.status, stage.id === data.current_stage_id),
            )}
          />
        ))}
      </div>

      <div className="flex max-h-[44vh] flex-col gap-1 overflow-y-auto pr-1">
        {data.stages.map((stage) => {
          const isCurrent = stage.id === data.current_stage_id
          const { done, total } = countSteps(stage)
          const pct = total > 0 ? Math.round((done / total) * 100) : 0
          return (
            <article
              key={stage.id}
              className={cn(
                "overflow-hidden rounded-lg border transition-colors",
                stageCardClass(stage.status, isCurrent),
              )}
            >
              <div
                className={cn(
                  "flex items-center gap-2 px-2.5 py-1.5",
                  isCurrent && "bg-gradient-to-r from-blue-600 to-blue-500 py-2",
                )}
              >
                <div
                  className={cn(
                    "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md text-[11px] font-bold",
                    chipClass(stage.status, isCurrent),
                  )}
                >
                  {stage.id}
                </div>
                <div className="min-w-0 flex-1">
                  <div
                    className={cn(
                      "truncate text-xs font-semibold leading-tight text-slate-700",
                      isCurrent && "text-[13px] !text-white drop-shadow-sm",
                      stage.status === "pending" && "text-slate-400",
                    )}
                  >
                    {stage.name}
                  </div>
                  <div
                    className={cn(
                      "mt-0.5 truncate text-[10px] text-slate-400",
                      isCurrent && "!text-blue-50/95",
                    )}
                  >
                    {total} 步{stage.summary ? ` · ${stage.summary}` : ""}
                  </div>
                </div>
                <div
                  className={cn(
                    "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-snug",
                    statusPillClass(stage.status, isCurrent),
                  )}
                >
                  {stage.status === "success" ? "✓ 完成" : STAGE_LABELS[stage.status]}
                </div>
              </div>

              {isCurrent ? (
                <div className="px-3 pb-2.5 pt-0.5">
                  <div className="mb-1.5 flex items-center justify-between border-slate-200 border-b border-dashed pb-1.5">
                    <div className="text-[10px] text-slate-500">
                      阶段 <b className="font-semibold text-blue-600">{stage.id}/{data.stages.length}</b> · 当前焦点
                    </div>
                    <div className="flex items-center gap-1.5 text-[10px] text-slate-500">
                      <div className="h-[5px] w-20 overflow-hidden rounded bg-slate-200">
                        <div
                          className="h-full rounded bg-gradient-to-r from-blue-600 to-blue-400"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <span className="font-bold text-blue-600">{done}/{total}</span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1">
                    {stage.groups.map((group) => {
                      const doneInGroup = group.steps.filter((step) => step.status === "success").length
                      const currentGroupStatus = groupStatus(group)
                      return (
                        <div
                          key={group.id}
                          className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1.5"
                        >
                          <div className="mb-1 flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold text-slate-900">
                              <span
                                className={cn(
                                  "inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full text-[9px]",
                                  tickClass(currentGroupStatus),
                                )}
                              >
                                {tickText(currentGroupStatus)}
                              </span>
                              <span className="truncate">
                                {group.id}{group.name ? ` ${group.name}` : ""}
                              </span>
                            </div>
                            <span className="shrink-0 text-[10px] text-slate-500">
                              {doneInGroup}/{group.steps.length}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {group.steps.map((step) => (
                              <span
                                key={step.id}
                                className={cn(
                                  "inline-flex items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] leading-snug",
                                  stepClass(step.status),
                                )}
                                title={step.message || step.name}
                              >
                                <span className={cn("text-[9px]", stepMarkClass(step.status))}>
                                  {tickText(step.status)}
                                </span>
                                {step.name}
                              </span>
                            ))}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              ) : null}
            </article>
          )
        })}
      </div>
    </section>
  )
}
