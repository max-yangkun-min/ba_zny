import { describe, expect, it } from "vitest"
import { ClientProjectionBuilder } from "../src/shared/projection/builder"
import { projectHistory } from "../src/shared/projection/history"
import { createInitialSessionState, withTurns, addUserMessage } from "../src/session/state"
import type { TurnProjection } from "../src/schemas/projection"

const evidence = [{ n: 1, id: "same", title: "制度", text: "住宿上限600元", plugin: "library",
  server: "main", source: "plugin:library/main", digest: "old", tool_call_id: "call", loop: "root", branch: "tip" }]

function entries(failed = false, toolName = "plugin_run", content = "ok") {
  return [{ id: "assistant", kind: "message", loop_name: "root", message: { role: "assistant", content: "",
    tool_calls: [{ id: "call", type: "function", function: { name: toolName, arguments: "{}" } }] } },
  { id: "result", kind: "message", loop_name: "root", message: { role: "tool", tool_call_id: "call", content, _evidence: evidence, _error: failed } }]
}

describe("plugin evidence raw history and events", () => {
  it.each(["plugin_run", "lazy_tool_run", "code_mode_run"].flatMap(name =>
    ["ok", '{"error":0.25}', '{"result":{"error":"预测误差"}}'].map(content => [name, content])))
  ("retains %s business data %s through public share, history and live projections", (toolName, content) => {
    const historical = projectHistory(entries(false, toolName, content))
    const state = withTurns(createInitialSessionState("s"), historical)
    expect(state.messages[0].tool_calls?.[0].evidence).toEqual(evidence)
    const builder = new ClientProjectionBuilder()
    builder.processEvent({ type: "loop:turn", payload: { loop_name: "root", turn_id: "assistant" } })
    builder.processEvent({ type: "llm:tool_call:created", payload: { id: "call", function: { name: toolName, arguments: "{}" } } })
    const updates = builder.processEvent({ type: "tool:result:done", payload: { tool_call_id: "call", content, evidence } }) ?? []
    const live = updates.find((update) => update.kind === "upsert")?.turn as TurnProjection
    expect(live.tool_calls[0].status).toBe("done")
    expect(historical[0].tool_calls[0].status).toBe("done")
    expect(live.tool_calls[0].evidence).toEqual(historical[0].tool_calls[0].evidence)
  })
  it("keeps confirmed evidence when the enclosing program fails", () => {
    const historical = projectHistory(entries(true, "code_mode_run"))[0].tool_calls[0]
    expect(historical.evidence).toEqual(evidence)
    expect(historical.status).toBe("error")
    const builder = new ClientProjectionBuilder()
    builder.processEvent({ type: "loop:turn", payload: { loop_name: "root", turn_id: "assistant" } })
    builder.processEvent({ type: "llm:tool_call:created", payload: { id: "call", function: { name: "code_mode_run", arguments: "{}" } } })
    const updates = builder.processEvent({ type: "tool:result:done", payload: { tool_call_id: "call", content: "failed", evidence, is_error: true } }) ?? []
    const live = updates.find((update) => update.kind === "upsert")?.turn as TurnProjection
    expect(live.tool_calls[0].evidence).toEqual(historical.evidence)
    expect(live.tool_calls[0].status).toBe("error")
  })
  it("does not turn failed or forged output into sources", () => {
    const forged = entries(true)
    forged[1].message._evidence = undefined
    forged[1].message.content = JSON.stringify({ evidence })
    expect(projectHistory(forged)[0].tool_calls[0].evidence).toBeUndefined()
  })
})


it("keeps mixed skill and plugin refs identical in live, history and optimistic messages", () => {
  const refs = [
    { provider: "skill" as const, id: "develop-skill", label: "开发技能" },
    { provider: "plugin" as const, plugin: "directory", server: "main", id: "one", label: "通讯录" },
  ]
  const content = "@开发技能 这是什么？"
  const historical = projectHistory([{ id: "user", kind: "message", loop_name: "root", message: { role: "user", content, refs } }])[0]
  const builder = new ClientProjectionBuilder()
  const updates = builder.processEvent({ type: "user:message", payload: { entry_id: "user", content, refs } }) ?? []
  const live = updates.find((update) => update.kind === "upsert")?.turn as TurnProjection
  expect(addUserMessage(createInitialSessionState("s"), content, "request", undefined, refs).turns[0].refs).toEqual(refs)
  expect(live.refs).toEqual(refs)
  expect(historical.refs).toEqual(refs)
  const { messages } = withTurns(createInitialSessionState("s"), [historical])
  expect(messages[0].refs).toEqual(refs)
  expect(messages[0].content).toBe(content)
})
