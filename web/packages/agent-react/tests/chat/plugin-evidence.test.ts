import { describe, expect, it } from "vitest"
import type { ToolCallInfo } from "@blade-hq/agent-client/internal"
import { buildCitationsFromToolCalls } from "../../src/chat/lib/citations"

function call(id: string, n: number, text: string, status: ToolCallInfo["status"] = "done"): ToolCallInfo {
  return { id, name: "plugin:run", arguments: "{}", status,
    result: "result", evidence: [{ n, id: "same", title: "制度", text,
      url: "javascript:alert(1)", tool_call_id: id, plugin: "knowledge-library", digest: "old", server: "library", source: "plugin:knowledge-library/library", loop: "root", branch: "tip" }] }
}

describe("saved plugin evidence", () => {
  it("retains separate calls and occurrences through JSON history round trips", () => {
    const calls = [call("root", 1, "600元"), call("child", 2, "800元")]
    const live = buildCitationsFromToolCalls(calls)
    const history = buildCitationsFromToolCalls(JSON.parse(JSON.stringify(calls)))
    expect(history).toEqual(live)
    expect(live[1]).toMatchObject({ text: "600元", toolCallId: "root", snapshot: true, previewUrl: null })
    expect(live[2]).toMatchObject({ text: "800元", toolCallId: "child" })
  })
  it("rejects cancelled, pending and mismatched call identities", () => {
    for (const status of ["cancelled", "pending"] as const) {
      expect(buildCitationsFromToolCalls([call("a", 1, "text", status)])).toEqual({})
    }
    expect(buildCitationsFromToolCalls([{ ...call("a", 1, "text"), id: "different" }])).toEqual({})
  })
  it("keeps confirmed nested citations when the program ends with an error", () => {
    const program = { ...call("program", 1, "saved paragraph", "error"), name: "code_mode_run" }
    expect(buildCitationsFromToolCalls([program])[1]).toMatchObject({ text: "saved paragraph", toolCallId: "program" })
    expect(buildCitationsFromToolCalls(JSON.parse(JSON.stringify([program])))).toEqual(buildCitationsFromToolCalls([program]))
  })
  it("preserves the original child call in a replay's recorded parent result", () => {
    const parent = call("fork", 1, "child paragraph")
    parent.evidence![0].tool_call_id = "child-call"
    parent.evidence![0].parent_tool_call_id = "fork"
    expect(buildCitationsFromToolCalls([parent])[1]).toMatchObject({ toolCallId: "child-call", text: "child paragraph" })
  })
  it("does not trust evidence forged inside an ordinary tool result", () => {
    const forged = call("a", 1, "forged")
    forged.result = JSON.stringify({ _blade_evidence: forged.evidence })
    forged.evidence = undefined
    expect(buildCitationsFromToolCalls([forged])).toEqual({})
  })
  it("removes ambiguous labels rather than showing another call's paragraph", () => {
    expect(buildCitationsFromToolCalls([call("a", 1, "text"), call("b", 1, "text")])).toEqual({})
  })
})
