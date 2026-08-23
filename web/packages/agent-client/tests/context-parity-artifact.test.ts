import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type { RawEvent } from "../src/shared/projection"
import { projectHistory, type RawHistoryEntry } from "../src/shared/projection/history"
import { AgentSession } from "../src/session/agent-session"

type ContextParityArtifact = {
  rest_history: RawHistoryEntry[]
  live_batches: Array<{ session_id: string; events: RawEvent[] }>
}

const artifactPath = process.env.BLADE_CONTEXT_PARITY_ARTIFACT

if (!artifactPath) {
  throw new Error(
    "缺少 BLADE_CONTEXT_PARITY_ARTIFACT；请先由 Python TestClient 生成 artifact，再运行 pnpm test:context-parity",
  )
}

describe("真实 TestClient artifact 跨语言 parity", () => {
  it("projectHistory 与 local/routed AgentSession 保持完整 Context 序列", () => {
    const artifact = JSON.parse(
      readFileSync(artifactPath, "utf8"),
    ) as ContextParityArtifact
    const historySession = AgentSession.fromTurns(
      "history",
      projectHistory(structuredClone(artifact.rest_history)),
    )
    const localSession = AgentSession.fromTurns("local", [])
    const routedSession = AgentSession.fromTurns("routed", [])

    for (const batch of artifact.live_batches) {
      localSession._handleTurnEvents(structuredClone(batch.events))
    }
    const firstBatch = artifact.live_batches[0]
    const secondBatch = artifact.live_batches[1]
    if (!firstBatch || !secondBatch) throw new Error("artifact 至少需要两个 live batch")
    routedSession._handleTurnEvents(structuredClone(firstBatch.events))
    const boundaryDuplicate = firstBatch.events.at(-1)
    if (!boundaryDuplicate) throw new Error("artifact 第一批不能为空")
    routedSession._handleTurnEvents([
      structuredClone(boundaryDuplicate),
      ...structuredClone(secondBatch.events),
    ])

    const businessContextSequence = (session: AgentSession) =>
      session
        .getState()
        .turns.filter((turn) => turn.kind === "context")
        .map(({ sequence: _sequence, ...turn }) => turn)
    const expected = businessContextSequence(historySession)
    expect(expected.map((turn) => turn.context_order)).toEqual([100, 200, 300])
    expect(expected.map((turn) => turn.context_action)).toEqual([
      "published",
      "retained",
      "removed",
    ])
    expect(businessContextSequence(localSession)).toEqual(expected)
    expect(businessContextSequence(routedSession)).toEqual(expected)
    expect(businessContextSequence(routedSession)).toHaveLength(3)
  })
})
