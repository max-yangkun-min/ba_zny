import { describe, expect, it } from "vitest"
import { ClientProjectionBuilder } from "../src/shared/projection/builder"
import { projectHistory } from "../src/shared/projection/history"
import { createInitialSessionState, withTurns } from "../src/session/state"
import type { TurnProjection } from "../src/schemas/projection"

const evidence = [{ n: 1, id: "same", title: "制度", text: "住宿上限600元", plugin: "library",
  server: "main", source: "plugin:library/main", digest: "old", tool_call_id: "call", loop: "root", branch: "tip" }]

function entries(failed = false) {
  return [{ id: "assistant", kind: "message", loop_name: "root", message: { role: "assistant", content: "",
    tool_calls: [{ id: "call", type: "function", function: { name: "plugin_run", arguments: "{}" } }] } },
  { id: "result", kind: "message", loop_name: "root", message: { role: "tool", tool_call_id: "call", content: "ok", _evidence: evidence, _error: failed } }]
}

describe("plugin evidence raw history and events", () => {
  it("retains snapshots through public share, getSessionTurns and live event projections", () => {
    const historical = projectHistory(entries())
    const state = withTurns(createInitialSessionState("s"), historical)
    expect(state.messages[0].tool_calls?.[0].evidence).toEqual(evidence)
    const builder = new ClientProjectionBuilder()
    builder.processEvent({ type: "loop:turn", payload: { loop_name: "root", turn_id: "assistant" } })
    builder.processEvent({ type: "llm:tool_call:created", payload: { id: "call", function: { name: "plugin_run", arguments: "{}" } } })
    const updates = builder.processEvent({ type: "tool:result:done", payload: { tool_call_id: "call", content: "ok", evidence } }) ?? []
    const live = updates.find((update) => update.kind === "upsert")?.turn as TurnProjection
    expect(live.tool_calls[0].evidence).toEqual(historical[0].tool_calls[0].evidence)
  })
  it("does not turn failed or forged output into sources", () => {
    expect(projectHistory(entries(true))[0].tool_calls[0].evidence).toBeUndefined()
    const forged = entries()
    forged[1].message._evidence = undefined
    forged[1].message.content = JSON.stringify({ evidence })
    expect(projectHistory(forged)[0].tool_calls[0].evidence).toBeUndefined()
  })
})
