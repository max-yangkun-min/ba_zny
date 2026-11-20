import { describe, expect, it } from "vitest"
import { ClientProjectionBuilder } from "../src/shared/projection/builder"
import { AgentSession } from "../src/session/agent-session"
import { makeTurn, textBlock } from "./factories"
import { createInitialSessionState, withTurns, addUserMessage } from "../src/session/state"
import type { TurnProjection } from "../src/schemas/projection"

const evidence = [{ n: 1, id: "same", title: "制度", text: "住宿上限600元", plugin: "library",
  server: "main", source: "plugin:library/main", digest: "old", tool_call_id: "call", loop: "root", branch: "tip" }]

describe("plugin evidence in replay tool results", () => {
  it.each(["plugin_run", "lazy_tool_run", "code_mode_run"].flatMap(name =>
    ["ok", '{"error":0.25}', '{"result":{"error":"预测误差"}}'].map(content => [name, content])))
  ("retains %s business data %s in replay tool results", (toolName, content) => {
    const builder = new ClientProjectionBuilder()
    builder.processEvent({ type: "loop:turn", payload: { loop_name: "root", turn_id: "assistant" } })
    builder.processEvent({ type: "llm:tool_call:created", payload: { id: "call", function: { name: toolName, arguments: "{}" } } })
    const updates = builder.processEvent({ type: "tool:result:done", payload: { tool_call_id: "call", content, evidence } }) ?? []
    const live = updates.find((update) => update.kind === "upsert")?.turn as TurnProjection
    expect(live.tool_calls[0].status).toBe("done")
    expect(live.tool_calls[0].evidence).toEqual(evidence)
  })
  it("keeps confirmed evidence when the enclosing program fails", () => {
    const builder = new ClientProjectionBuilder()
    builder.processEvent({ type: "loop:turn", payload: { loop_name: "root", turn_id: "assistant" } })
    builder.processEvent({ type: "llm:tool_call:created", payload: { id: "call", function: { name: "code_mode_run", arguments: "{}" } } })
    const updates = builder.processEvent({ type: "tool:result:done", payload: { tool_call_id: "call", content: "failed", evidence, is_error: true } }) ?? []
    const live = updates.find((update) => update.kind === "upsert")?.turn as TurnProjection
    expect(live.tool_calls[0].evidence).toEqual(evidence)
    expect(live.tool_calls[0].status).toBe("error")
  })

})


it("keeps mixed skill and plugin refs identical in live, history and optimistic messages", () => {
  const refs = [
    { provider: "skill" as const, id: "develop-skill", label: "开发技能" },
    { provider: "plugin" as const, plugin: "directory", server: "main", id: "one", label: "通讯录" },
  ]
  const content = "@开发技能 这是什么？"
  const historical = makeTurn({ turn_id: "user", role: "user", blocks: [textBlock(content)], refs })
  const session = AgentSession.fromTurns("s1", [])
  session._handleTurnEvents([{ type: "turn:snapshot", payload: { turn: historical } }])
  const live = session.getState().turns[0]
  session.dispose()
  expect(addUserMessage(createInitialSessionState("s"), content, "request", undefined, refs).turns[0].refs).toEqual(refs)
  expect(live.refs).toEqual(refs)
  expect(historical.refs).toEqual(refs)
  const { messages } = withTurns(createInitialSessionState("s"), [historical])
  expect(messages[0].refs).toEqual(refs)
  expect(messages[0].content).toBe(content)
})
