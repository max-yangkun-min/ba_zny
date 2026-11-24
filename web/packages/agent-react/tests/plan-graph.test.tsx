import type { AgentSession, PlanDocument, PlanNode, QueuedMessage, SessionQueueSnapshot } from "@blade-hq/agent-client"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import React from "react"
import { describe, expect, it, vi } from "vitest"
import { createPlanGraph, isFlatPlan, layoutPlan } from "../src/chat/plan/PlanGraph"
import { PlanHistoryCard, SessionPlan } from "../src/chat/plan/PlanSurface"
import { PlanSummaryCard } from "../src/chat/plan/PlanSummaryCard"
import { deriveParentStatus, hasRealBranching, selectPlanPresentation } from "../src/chat/plan/presentation"
import { ChatEnvironmentProvider } from "../src/chat/runtime/environment"
import { ChatTestProviders, registerFakeSession } from "./chat/test-harness"

const Graph = createPlanGraph(React)
const draft: PlanDocument = {
  plan_id: "p", title: "核对账单", phase: "draft", revision: 1,
  nodes: [{ id: "a", label: "收集账单" }, { id: "b", label: "复核差异", depends_on: ["a"] }],
}
const executing: PlanDocument = { ...draft, phase: "executing" }

describe("shared plan presentation", () => {
  it("uses a compact bar only for short, independent-of-agent linear progress", () => {
    expect(selectPlanPresentation(draft)).toBe("graph")
    expect(selectPlanPresentation(executing)).toBe("compact-bar")
    expect(hasRealBranching([{ ...draft.nodes[0] }, { ...draft.nodes[1], depends_on: [] }])).toBe(true)
    expect(hasRealBranching([...draft.nodes, { id: "c", label: "另一分支", depends_on: ["a"] }])).toBe(true)
    expect(hasRealBranching([...draft.nodes, { id: "c", label: "汇总", depends_on: ["a", "b"] }])).toBe(true)
    expect(selectPlanPresentation({ ...executing, nodes: [
      { ...draft.nodes[0], agent_ref: { agent: "/root/核对" } }, draft.nodes[1],
    ] })).toBe("graph")
    expect(selectPlanPresentation({ ...executing, nodes: [
      draft.nodes[0], { ...draft.nodes[1], parent_id: "a", depends_on: [] },
    ] })).toBe("graph")
    expect(selectPlanPresentation({ ...executing, nodes: Array.from({ length: 5 }, (_, i) => ({
      id: String(i), label: String(i), depends_on: i ? [String(i - 1)] : [],
    })) })).toBe("graph")
  })

  it.each([
    [["done", "running", "failed"], "running"],
    [["pending", "failed"], "failed"],
    [["skipped", "skipped"], "skipped"],
    [["done", "skipped"], "done"],
    [["pending", "done"], "pending"],
  ] as const)("derives stage status for %j", (statuses, expected) => {
    expect(deriveParentStatus(statuses.map((status, index) => ({
      id: String(index), label: String(index), status,
    })))).toBe(expected)
  })

  it("lays out a merge after both branches, with a stage enclosing its children", () => {
    const nodes: PlanNode[] = [
      { id: "stage", label: "核对" },
      { id: "a", label: "银行流水", parent_id: "stage" },
      { id: "b", label: "发票", parent_id: "stage" },
      { id: "merge", label: "总览", depends_on: ["a", "b", "stage"] },
    ]
    const { positions, groups } = layoutPlan(nodes)
    expect(positions.get("a")?.x).toBe(positions.get("b")?.x)
    expect(positions.get("a")?.y).not.toBe(positions.get("b")?.y)
    expect(positions.get("merge")!.x).toBeGreaterThan(positions.get("stage")!.x)
    expect(groups[0].top).toBeLessThan(positions.get("a")!.y)
    expect(groups[0].top + groups[0].height).toBeGreaterThan(positions.get("b")!.y)
  })

  it("renders flat plans without edges or stages as a responsive grid instead of a single narrow column", () => {
    const flatNodes: PlanNode[] = [
      { id: "m1", label: "M1 契约层", status: "done" },
      { id: "m2", label: "M2 物理计算", status: "running" },
      { id: "m3", label: "M3 图形界面", status: "pending" },
    ]
    expect(isFlatPlan(flatNodes)).toBe(true)
    expect(isFlatPlan(draft.nodes)).toBe(false)
    expect(isFlatPlan([{ id: "s", label: "阶段" }, { id: "c", label: "子步", parent_id: "s" }])).toBe(false)

    const { container } = render(<Graph plan={{ ...executing, nodes: flatNodes }} />)
    const canvas = container.querySelector(".blade-plan-canvas")
    expect(canvas?.getAttribute("data-layout")).toBe("grid")
    expect(container.querySelector(".blade-plan-edges")).toBeNull()
    const items = container.querySelectorAll(".blade-plan-node")
    expect(items).toHaveLength(3)
    expect((items[0] as HTMLElement).style.transform).toBe("")
  })

  it("draws a new checkmark only after a live node becomes done", () => {
    const done: PlanDocument = { ...executing, nodes: executing.nodes.map((node) => ({ ...node, status: "done" })) }
    const { container, rerender } = render(<Graph plan={done} />)
    expect(container.querySelector(".blade-plan-check")).toBeNull()
    rerender(<Graph plan={executing} />)
    rerender(<Graph plan={done} />)
    expect(container.querySelectorAll(".blade-plan-check")).toHaveLength(2)
    rerender(<Graph key="history" plan={done} historical />)
    expect(container.querySelector(".blade-plan-check")).toBeNull()
  })

  it("lights only the exact confirmed agent execution of a live non-terminal node", () => {
    const ref = { agent: "/root/核对", execution_id: "run-b", request_id: "b" }
    const bound = { ...executing, nodes: [{ ...executing.nodes[0], agent_ref: ref }] }
    const openExecution = vi.fn()
    const execution = { ...ref, child_session_id: "child", status: "running" }
    const { container, rerender } = render(
      <Graph plan={bound} agentActions={{ findExecution: () => ({ ...execution, execution_id: "run-a" }), openExecution }} />,
    )
    expect(screen.getByText("核对 · 已绑定")).toBeTruthy()
    expect(container.querySelector("[data-agent-running]")).toBeNull()
    const actions = { findExecution: () => execution, openExecution }
    rerender(<Graph plan={bound} agentActions={actions} />)
    expect(container.querySelector("[data-agent-running]")).not.toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "核对 · 运行中" }))
    expect(openExecution).toHaveBeenCalledWith(execution)
    rerender(<Graph plan={bound} historical agentActions={actions} />)
    expect(container.querySelector("[data-agent-running]")).toBeNull()
    rerender(<Graph plan={{ ...bound, nodes: [{ ...bound.nodes[0], status: "done" }] }} agentActions={actions} />)
    expect(container.querySelector("[data-agent-running]")).toBeNull()
    const requestOnly = { ...bound, nodes: [{ ...bound.nodes[0], agent_ref: { agent: ref.agent, request_id: "b" } }] }
    rerender(<Graph plan={requestOnly} agentActions={actions} />)
    expect(container.querySelector("[data-agent-running]")).toBeNull()
  })

  it("opens graph history read-only and keeps legacy workspace-plan snapshots readable", async () => {
    const { container } = render(<>
      <PlanHistoryCard plan={draft} />
      <PlanSummaryCard isHistorical messages={[{
        role: "tool", kind: "plan_status", content: JSON.stringify({
          plan_yaml: "title: 旧账单\nobjective: 完成复核\nsteps:\n  - label: 旧账单整理\n    status: done\n",
        }),
      }]} />
      <PlanSummaryCard isHistorical messages={[]} />
    </>)
    expect(container.querySelector(".blade-plan-canvas")).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: /核对账单/ }))
    await waitFor(() => expect(screen.getByRole("dialog", { name: "核对账单" })).toBeTruthy())
    expect(await screen.findByText("收集账单")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "确认并开始执行" })).toBeNull()
    expect(screen.getByText("旧账单整理")).toBeTruthy()
    expect(screen.getByText("旧版工作区计划无历史快照")).toBeTruthy()
  })

  it("keeps composer plan compact and opens the right panel when host provides openPlanPanel", () => {
    const openPlanPanel = vi.fn()
    const fake = registerFakeSession("plan-host-panel", { activePlan: draft })
    try {
      const { container, unmount } = render(
        <ChatTestProviders>
          <ChatEnvironmentProvider value={{ openPlanPanel }}>
            <SessionPlan sessionId="plan-host-panel" />
            <SessionPlan sessionId="plan-host-panel" sidebar />
          </ChatEnvironmentProvider>
        </ChatTestProviders>,
      )
      try {
        const surfaces = container.querySelectorAll(".blade-plan-surface")
        expect(surfaces).toHaveLength(2)
        expect(surfaces[0].querySelector(".blade-plan-inline")).toBeNull()
        expect(surfaces[0].querySelector(".blade-plan-header-actions .blade-plan-approve-btn")).not.toBeNull()
        expect(surfaces[0].querySelector(".blade-plan-header-toggle")).toBeNull()
        expect(surfaces[0].querySelector(".blade-plan-approval")).toBeNull()
        expect(surfaces[1].querySelector(".blade-plan-inline")).not.toBeNull()
        expect(surfaces[1].querySelector(".blade-plan-approval .blade-plan-approve-btn")).not.toBeNull()
        fireEvent.click(surfaces[0].querySelector(".blade-plan-header")!)
        expect(openPlanPanel).toHaveBeenCalledExactlyOnceWith("plan-host-panel")
        expect(surfaces[0].querySelector("dialog")).toBeNull()
      } finally {
        unmount()
      }
    } finally {
      fake.dispose()
    }
  })
})

const staleApprovalMessage = "计划已更新，请重新确认"
const approvalItem: QueuedMessage = {
  id: "approval", content: "确认计划并开始执行。", position: 0, version: 1, status: "pending",
  created_at: "2026-11-20T00:00:00Z", updated_at: "2026-11-20T00:00:00Z",
}
const staleApproval = { ...approvalItem, version: 2, error: staleApprovalMessage }
const updatedDraft = { ...draft, revision: 2 }
const queueOK = { ok: true, conflict: false, snapshot: null, message: null }

function renderApproval(initialItems: QueuedMessage[]) {
  const approvePlan = vi.fn<AgentSession["approvePlan"]>()
  const cancelQueuedMessage = vi.fn<AgentSession["cancelQueuedMessage"]>()
  const resumeQueue = vi.fn<AgentSession["resumeQueue"]>().mockResolvedValue(queueOK)
  const sessionId = "plan-approval"
  const queue: SessionQueueSnapshot = {
    session_id: sessionId, revision: 1, items: initialItems,
    paused: Boolean(initialItems.length), pause_reason: initialItems.length ? "run_failed" : null,
  }
  const fake = registerFakeSession(sessionId, {
    activePlan: initialItems.length ? updatedDraft : draft,
    queue,
  }, { approvePlan, cancelQueuedMessage, resumeQueue })
  const view = render(<SessionPlan sessionId={sessionId} />, { wrapper: ChatTestProviders })
  const button = () => screen.getByRole<HTMLButtonElement>("button", { name: "确认并开始执行" })
  return { ...fake, ...view, button, approvePlan, cancelQueuedMessage, resumeQueue }
}

describe("plan approval retry", () => {
  it.each(["live", "reloaded"])("cancels the stale approval before retrying the latest draft (%s)", async (scenario) => {
    const flow = renderApproval(scenario === "live" ? [] : [staleApproval])
    try {
      if (scenario === "live") {
        flow.approvePlan.mockResolvedValueOnce({ requestId: "initial", itemId: approvalItem.id, status: "accepted" })
        const queue = flow.session.getState().queue
        await act(async () => {
          fireEvent.click(flow.button())
          flow.update({ queue: { ...queue, revision: 2, items: [approvalItem] } })
        })
        expect(flow.button().disabled).toBe(true)
        fireEvent.click(flow.button())
        expect(flow.approvePlan).toHaveBeenCalledExactlyOnceWith(draft)
        act(() => flow.update({
          queue: { ...queue, revision: 3, paused: true, pause_reason: "run_failed", items: [staleApproval] },
        }))
        expect(screen.getByRole("alert").textContent).toBe(staleApprovalMessage)
        expect(flow.button().disabled).toBe(false)
        act(() => flow.update({ activePlan: updatedDraft }))
        flow.approvePlan.mockClear()
      }
      expect(screen.getByRole("alert").textContent).toBe(staleApprovalMessage)
      expect(flow.button().disabled).toBe(false)
      const queue = flow.session.getState().queue
      flow.cancelQueuedMessage.mockImplementation(async () => {
        flow.update({ queue: { ...queue, revision: queue.revision + 1, items: [] } })
        return queueOK
      })
      flow.approvePlan.mockImplementation(async () => {
        flow.update({ queue: { ...queue, revision: queue.revision + 2, items: [{ ...approvalItem, id: "retry" }] } })
        return { requestId: "retry", itemId: "retry", status: "accepted" }
      })
      await act(async () => fireEvent.click(flow.button()))

      expect(flow.cancelQueuedMessage).toHaveBeenCalledExactlyOnceWith(staleApproval.id, staleApproval.version)
      expect(flow.approvePlan).toHaveBeenCalledExactlyOnceWith(updatedDraft)
      expect(flow.resumeQueue).toHaveBeenCalledTimes(1)
      expect(flow.cancelQueuedMessage).toHaveBeenCalledBefore(flow.approvePlan)
      expect(flow.approvePlan).toHaveBeenCalledBefore(flow.resumeQueue)
      expect(flow.button().disabled).toBe(true)
      expect(screen.queryByRole("alert")).toBeNull()
    } finally {
      flow.unmount()
      flow.dispose()
    }
  })

  it("stops retrying when cancellation fails and the stale approval is still queued", async () => {
    const flow = renderApproval([staleApproval])
    try {
      flow.cancelQueuedMessage.mockResolvedValue({ ...queueOK, ok: false, conflict: true, message: "队列已更新" })
      await act(async () => fireEvent.click(flow.button()))

      expect(screen.getByRole("alert").textContent).toBe("队列已更新")
      expect(flow.approvePlan).not.toHaveBeenCalled()
      expect(flow.resumeQueue).not.toHaveBeenCalled()
      expect(flow.button().disabled).toBe(false)
    } finally {
      flow.unmount()
      flow.dispose()
    }
  })

  it("keeps the queue paused when another waiting item failed", async () => {
    const other = { ...approvalItem, id: "other", error: "消息未能开始，请稍后重试" }
    const flow = renderApproval([staleApproval, other])
    try {
      flow.cancelQueuedMessage.mockImplementation(async () => {
        flow.update({ queue: { ...flow.session.getState().queue, revision: 2, items: [other] } })
        return queueOK
      })
      flow.approvePlan.mockResolvedValue({ requestId: "retry", status: "accepted" })
      await act(async () => fireEvent.click(flow.button()))

      expect(flow.approvePlan).toHaveBeenCalledExactlyOnceWith(updatedDraft)
      expect(flow.resumeQueue).not.toHaveBeenCalled()
    } finally {
      flow.unmount()
      flow.dispose()
    }
  })
})
