import type { AgentSession, DeliveryReceipt, PlanDocument } from "@blade-hq/agent-client"
import { Maximize2, X } from "lucide-react"
import React, { lazy, type ReactNode, Suspense, useId, useLayoutEffect, useRef, useState } from "react"
import { RenderErrorBoundary } from "../RenderErrorBoundary"
import { useChatEnvironment, useChatSessionDetail } from "../runtime/environment"
import { useSessionHandle, useSessionState } from "../runtime/session-source"
import { type PlanAgentActions, selectPlanPresentation } from "./presentation"

const PlanGraph = lazy(async () => {
  const { createPlanGraph } = await import("./PlanGraph")
  return { default: await createPlanGraph(React) }
})

const STALE_APPROVAL_ERROR = "计划已更新，请重新确认"

function PlanCanvas({ plan, historical, agentActions }: {
  plan: PlanDocument
  historical: boolean
  agentActions?: PlanAgentActions
}) {
  return (
    <RenderErrorBoundary label="计划">
      <Suspense fallback={<output className="blade-plan-loading">正在加载计划…</output>}>
        <PlanGraph key={plan.plan_id} plan={plan} historical={historical} agentActions={agentActions} />
      </Suspense>
    </RenderErrorBoundary>
  )
}

function ActivePlanSurface({ plan, sidebar, session, agentActions, onOpenPanel }: {
  plan: PlanDocument
  sidebar: boolean
  session?: AgentSession
  agentActions?: PlanAgentActions
  onOpenPanel?: () => void
}) {
  const queue = useSessionState(session?.sessionId, (state) =>
    plan.phase === "draft" && session ? state.queue : undefined)
  const [submitting, setSubmitting] = useState(false)
  const [receipt, setReceipt] = useState<DeliveryReceipt | null>(null)
  const [error, setError] = useState<string | null>(null)
  const queued = receipt?.itemId ? queue?.items.find((item) => item.id === receipt.itemId) : undefined
  const pendingApproval = Boolean(queued && !queued.error)
  const stale = queued?.error ? queued : queue?.items.find((item) => item.error === STALE_APPROVAL_ERROR)
  const approvalError = error ?? stale?.error

  async function approve() {
    if (!session) return
    setSubmitting(true)
    setError(null)
    try {
      if (stale) {
        const cancelled = await session.cancelQueuedMessage(stale.id, stale.version)
        if (!cancelled.ok && session.getState().queue.items.some((item) => item.id === stale.id)) {
          setError(cancelled.message ?? "暂时无法取消旧审批，请重试")
          return
        }
        setReceipt(null)
      }
      const result = await session.approvePlan(plan)
      setReceipt(result)
      if (result.status !== "accepted") {
        setError(result.message ?? "暂时无法确认计划，请重试")
        return
      }
      const currentQueue = session.getState().queue
      if (currentQueue.paused && currentQueue.pause_reason === "run_failed" && !currentQueue.items.some((item) => item.error)) {
        const resumed = await session.resumeQueue()
        if (!resumed.ok) setError(resumed.message ?? "暂时无法继续执行队列")
      }
    } catch {
      setError("暂时无法确认计划，请重试")
    } finally {
      setSubmitting(false)
    }
  }

  const approvalButton = plan.phase === "draft" && session ? (
    <button type="button" className="blade-plan-approve-btn" onClick={() => void approve()} disabled={submitting || pendingApproval}>
      {submitting ? "正在提交…" : "确认并开始执行"}
    </button>
  ) : null
  const approvalStatus = plan.phase === "draft" && session ? (
    approvalError ? (
      <span role="alert">{approvalError}</span>
    ) : receipt?.status === "accepted" ? (
      <output>已提交，等待开始执行</output>
    ) : null
  ) : null
  const approval = approvalButton && (
    <div className="blade-plan-approval">
      {approvalButton}
      {approvalStatus}
    </div>
  )
  return (
    <PlanSurface
      plan={plan}
      sidebar={sidebar}
      approval={approval}
      approvalButton={approvalButton}
      approvalStatus={approvalStatus}
      agentActions={agentActions}
      onOpenPanel={onOpenPanel}
    />
  )
}

function PlanSurface({ plan, historical = false, sidebar = false, approval, approvalButton, approvalStatus, agentActions, onOpenPanel }: {
  plan: PlanDocument
  historical?: boolean
  sidebar?: boolean
  approval?: ReactNode
  approvalButton?: ReactNode
  approvalStatus?: ReactNode
  agentActions?: PlanAgentActions
  onOpenPanel?: () => void
}) {
  const [expanded, setExpanded] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (!dialog || !expanded || dialog.open) return
    if (typeof dialog.showModal === "function") dialog.showModal()
    else dialog.setAttribute("open", "")
  }, [expanded])

  const opensPanel = !sidebar && !historical && Boolean(onOpenPanel)
  const inlineGraph = !historical && (sidebar || (!opensPanel && selectPlanPresentation(plan) === "graph"))
  const inlineApproval = !inlineGraph && !expanded && Boolean(approvalButton)
  const parents = new Set(plan.nodes.map((node) => node.parent_id))
  const leaves = plan.nodes.filter((node) => !parents.has(node.id))
  const done = leaves.filter((node) => node.status === "done").length
  const current = leaves.find((node) => node.status === "running")
  const title = historical ? "进度快照" : plan.phase === "draft" ? "计划草稿" : "执行进度"
  if (!expanded && !historical && !sidebar && plan.phase === "completed") return null
  const handleOpen = () => {
    if (opensPanel) onOpenPanel?.()
    else setExpanded(true)
  }
  return (
    <section className="blade-plan-surface" aria-label={title} data-sidebar={sidebar || undefined}>
      {inlineApproval ? (
        <>
          <div className="blade-plan-header-row">
            <button
              type="button"
              className="blade-plan-header"
              aria-haspopup={opensPanel ? undefined : "dialog"}
              onClick={handleOpen}
            >
              <span className="blade-plan-heading">
                <span className="blade-plan-caption">{title}</span>
                <strong>{plan.title}</strong>
                {current && <span className="blade-plan-current">{current.label}</span>}
              </span>
            </button>
            <div className="blade-plan-header-actions">
              {approvalButton}
              {!opensPanel && (
                <button
                  type="button"
                  className="blade-plan-header-toggle"
                  aria-label="展开计划"
                  aria-haspopup="dialog"
                  onClick={handleOpen}
                >
                  <Maximize2 size={15} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
          {approvalStatus && <div className="blade-plan-approval">{approvalStatus}</div>}
        </>
      ) : (
        <button
          type="button"
          className="blade-plan-header"
          aria-haspopup={opensPanel ? undefined : "dialog"}
          onClick={handleOpen}
        >
          <span className="blade-plan-heading">
            <span className="blade-plan-caption">{title}</span>
            <strong>{plan.title}</strong>
            {!inlineGraph && current && <span className="blade-plan-current">{current.label}</span>}
          </span>
          {plan.phase !== "draft" && (
            <span className="blade-plan-count">
              {done}/{leaves.length} 已完成
              <progress max={Math.max(1, leaves.length)} value={done} aria-label="完成进度" />
            </span>
          )}
          {!opensPanel && <Maximize2 size={15} aria-label="展开计划" />}
        </button>
      )}
      {inlineGraph && (
        <div className="blade-plan-inline">
          <PlanCanvas plan={plan} historical={false} agentActions={agentActions} />
        </div>
      )}
      {!expanded && !inlineApproval && approval}
      {!opensPanel && (
        <dialog ref={dialogRef} className="blade-plan-dialog" aria-labelledby={titleId} onClose={() => setExpanded(false)}>
          {expanded && (
            <>
              <header className="blade-plan-dialog-header">
                <h2 id={titleId}>{plan.title}</h2>
                <button type="button" aria-label="关闭计划" onClick={() => {
                  const dialog = dialogRef.current
                  if (typeof dialog?.close === "function") dialog.close()
                  else dialog?.removeAttribute("open")
                  setExpanded(false)
                }}><X size={20} /></button>
              </header>
              <PlanCanvas plan={plan} historical={historical} agentActions={agentActions} />
              {approval}
            </>
          )}
        </dialog>
      )}
    </section>
  )
}

export function PlanHistoryCard({ plan }: { plan: PlanDocument }) {
  return <PlanSurface plan={plan} historical />
}

export function SessionPlan({ sessionId, sidebar = false, readOnly = false }: {
  sessionId: string
  sidebar?: boolean
  readOnly?: boolean
}) {
  const session = useSessionHandle(sessionId)
  const plan = useSessionState(sessionId, (state) => state.activePlan)
  const viewerRole = useSessionState(sessionId, (state) => state.viewerRole)
  const detail = useChatSessionDetail(sessionId)
  const { getPlanAgentActions, openPlanPanel } = useChatEnvironment()
  if (!plan) return null
  const viewer = readOnly || (viewerRole ?? detail?.viewer_role) === "viewer"
  const onOpenPanel = !sidebar && !viewer && openPlanPanel ? () => openPlanPanel(sessionId) : undefined
  return (
    <ActivePlanSurface
      key={`${sessionId}:${plan.plan_id}`}
      plan={plan}
      sidebar={sidebar}
      session={viewer ? undefined : session ?? undefined}
      agentActions={getPlanAgentActions?.(sessionId)}
      onOpenPanel={onOpenPanel}
    />
  )
}
