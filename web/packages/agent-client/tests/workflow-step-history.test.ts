import { describe, expect, it } from "vitest"
import { projectHistory, type RawHistoryEntry } from "../src/shared/projection/history"
import { workflowEntriesFromSteps } from "../src/shared/projection/workflow"
import { applyWorkflowEvent, rebuildWorkflowRuns, workflowNameFromArguments } from "../src/session/workflow"

const step = (stepId: string, status: string, extra: Record<string, unknown> = {}): RawHistoryEntry => ({
  id: `ws-${stepId}-${status}`,
  kind: "workflow_step",
  loop_name: "root",
  data: {
    workflow_run_id: "r1",
    tool_call_id: "call_wf",
    step_id: stepId,
    desc: `步骤${stepId}`,
    step_kind: "step",
    status,
    output: "",
    ...extra,
  },
})

const cancelledRun = (): RawHistoryEntry[] => [
  { id: "u1", kind: "message", loop_name: "root", message: { role: "user", content: "/周报生成" } },
  {
    id: "a1",
    kind: "message",
    loop_name: "root",
    message: {
      role: "assistant",
      content: "",
      tool_calls: [
        {
          id: "call_wf",
          type: "function",
          function: { name: "workflow:run", arguments: '{"skill_id":"org/weekly","flow":"main"}' },
        },
      ],
    },
  },
  step("git", "done", { output: "hi" }),
  step("sum", "cancelled", { step_kind: "agent" }),
  {
    id: "t1",
    kind: "message",
    loop_name: "root",
    message: { role: "tool", tool_call_id: "call_wf", content: "工具调用已取消" },
  },
]

describe("workflow_step history", () => {
  it("attaches steps to the workflow:run tool call in order", () => {
    const turns = projectHistory(cancelledRun())
    const call = turns.flatMap((turn) => turn.tool_calls).find((tc) => tc.id === "call_wf")
    expect(call?.workflow_steps?.map((s) => [s.step_id, s.status, s.step_kind])).toEqual([
      ["git", "done", "step"],
      ["sum", "cancelled", "agent"],
    ])
  })

  it("rebuilds a cancelled run's timeline from steps, not from the tool result text", () => {
    const turns = projectHistory(cancelledRun())
    const call = turns.flatMap((turn) => turn.tool_calls).find((tc) => tc.id === "call_wf")
    const finished = turns.map((turn) => ({
      ...turn,
      tool_calls: turn.tool_calls.map((tc) => (tc.id === "call_wf" ? { ...tc, status: "error" as const } : tc)),
    }))
    const runs = rebuildWorkflowRuns(finished, {})
    expect(call).toBeDefined()
    expect(runs.call_wf.status).toBe("cancelled")
    expect(runs.call_wf.name).toBe("技能「org/weekly」")
    expect(runs.call_wf.entries).toEqual([
      { kind: "step", stepId: "git", desc: "步骤git", stepKind: "step", status: "done" },
      { kind: "log", text: "  └ 输出: hi", stepId: "git" },
      { kind: "step", stepId: "sum", desc: "步骤sum", stepKind: "agent", status: "cancelled" },
    ])
  })

  it("matches the live log wording for outputs and failures", () => {
    const long = "x".repeat(320)
    expect(
      workflowEntriesFromSteps([
        { step_id: "a", desc: "d", step_kind: "step", status: "done", output: long },
        { step_id: "b", desc: "d", step_kind: "step", status: "error", output: "命令步骤失败 (exit 3): boom" },
        { step_id: "p", desc: "d", step_kind: "parallel", status: "error", output: "" },
        { step_id: "e", desc: "d", step_kind: "end", status: "done", output: "结束了" },
      ]),
    ).toEqual([
      { kind: "step", stepId: "a", desc: "d", stepKind: "step", status: "done" },
      { kind: "log", text: `  └ 输出: ${"x".repeat(300)}…(共320字)`, stepId: "a" },
      { kind: "step", stepId: "b", desc: "d", stepKind: "step", status: "error" },
      { kind: "log", text: "失败: 命令步骤失败 (exit 3): boom", stepId: "b" },
      { kind: "step", stepId: "p", desc: "d", stepKind: "parallel", status: "error" },
      { kind: "step", stepId: "e", desc: "d", stepKind: "end", status: "done" },
    ])
  })

  it("counts output length in code points like the Go runner", () => {
    const emoji = "😀".repeat(301)
    expect(
      workflowEntriesFromSteps([{ step_id: "a", desc: "d", step_kind: "step", status: "done", output: emoji }])[1],
    ).toEqual({ kind: "log", text: `  └ 输出: ${"😀".repeat(300)}…(共301字)`, stepId: "a" })
  })

  it("titles the run from skill_id / flow arguments", () => {
    expect(workflowNameFromArguments('{"skill_id":"org/x"}')).toBe("技能「org/x」")
    expect(workflowNameFromArguments('{"skill_id":"org/x","flow":"risk-scan"}')).toBe("技能「org/x」 · 流程 risk-scan")
    expect(workflowNameFromArguments('{"skill_id":')).toBe("")
  })
})

describe("workflow_step ordering", () => {
  it("replays the live order from seq / log_seq, not the persistence order", () => {
    const persisted = [
      { step_id: "b", desc: "B", step_kind: "step", status: "done", output: "2", seq: 3, log_seq: 4 },
      { step_id: "a", desc: "A", step_kind: "step", status: "done", output: "1", seq: 2, log_seq: 5 },
      { step_id: "fan", desc: "并行", step_kind: "parallel", status: "done", output: "", seq: 1 },
    ]
    expect(workflowEntriesFromSteps(persisted)).toEqual([
      { kind: "step", stepId: "fan", desc: "并行", stepKind: "parallel", status: "done" },
      { kind: "step", stepId: "a", desc: "A", stepKind: "step", status: "done" },
      { kind: "step", stepId: "b", desc: "B", stepKind: "step", status: "done" },
      { kind: "log", text: "  └ 输出: 2", stepId: "b" },
      { kind: "log", text: "  └ 输出: 1", stepId: "a" },
    ])
  })

  it("a failed branch with cancelled siblings is a failure, not a cancellation", async () => {
    const { workflowRunCancelled } = await import("../src/shared/projection/workflow")
    expect(workflowRunCancelled([{ step_id: "a", status: "cancelled" }])).toBe(true)
    expect(
      workflowRunCancelled([
        { step_id: "a", status: "cancelled" },
        { step_id: "b", status: "error", output: "boom" },
      ]),
    ).toBe(false)
  })
})

describe("live workflow log events", () => {
  it("keep the step they belong to", () => {
    const started = applyWorkflowEvent(undefined, "c1", "workflow:run:start", {})
    const logged = applyWorkflowEvent(started ?? undefined, "c1", "workflow:log", { text: "  └ 输出: 0", step_id: "files" })
    expect(logged?.entries).toEqual([{ kind: "log", text: "  └ 输出: 0", stepId: "files" }])
  })

  it("a live terminal status updates the announced step instead of adding a card", () => {
    let state = applyWorkflowEvent(undefined, "c1", "workflow:run:start", {})!
    state = applyWorkflowEvent(state, "c1", "workflow:step", { step_id: "gate", desc: "有异常吗", kind: "choice" })!
    state = applyWorkflowEvent(state, "c1", "workflow:step", { step_id: "gate", status: "done" })!
    expect(state.entries).toEqual([{ kind: "step", stepId: "gate", desc: "有异常吗", stepKind: "choice", status: "done" }])
    expect(applyWorkflowEvent(state, "c1", "workflow:step", { step_id: "nope", status: "done" })).toBeNull()
  })
})
