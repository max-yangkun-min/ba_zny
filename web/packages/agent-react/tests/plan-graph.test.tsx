import type { PlanDocument, PlanNode } from "@blade-hq/agent-client"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import React from "react"
import { describe, expect, it, vi } from "vitest"
import { createPlanGraph, layoutPlan } from "../src/chat/plan/PlanGraph"
import { PlanHistoryCard } from "../src/chat/plan/PlanSurface"
import { PlanSummaryCard } from "../src/chat/plan/PlanSummaryCard"
import { deriveParentStatus, hasRealBranching, selectPlanPresentation } from "../src/chat/plan/presentation"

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
})
