import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { ClientProjectionBuilder, type RawEvent } from "../src/shared/projection"
import { AgentSession } from "../src/session/agent-session"
import { makeTurn } from "./factories"
import type { TurnProjection } from "../src/schemas/projection"

type Fixture = {
  events: RawEvent[]
  expected_ui: TurnProjection[]
}

function loadFixture(): Fixture {
  return JSON.parse(readFileSync(new URL(
    "../../../../ba/internal/runner/testdata/event_terminal_child.json", import.meta.url,
  ), "utf8")) as Fixture
}

function uiView(turn: TurnProjection) {
  return {
    ...(turn.kind === "context" ? {
      context_name: turn.context_name, context_order: turn.context_order,
      context_action: turn.context_action, context_revision: turn.context_revision,
      context_content: turn.context_content, display_title: turn.display_title,
    } : {}),
    kind: turn.kind,
    turn_id: turn.turn_id, loop_id: turn.loop_id, status: turn.status, role: turn.role,
    blocks: turn.blocks.map(({ type, content }) => ({ type, content })),
  }
}

function checkFixture(fixture: Fixture) {
  const builder = new ClientProjectionBuilder()
  const latest = new Map<string, ReturnType<typeof uiView>>()
  for (const event of fixture.events) {
    for (const update of builder.processEvent(event) ?? []) {
      if (update.kind === "upsert") latest.set(update.turn.turn_id, uiView(update.turn))
    }
  }
  const expected = fixture.expected_ui
  const messages = expected.filter((turn) => turn.kind !== "context")
  expect([...latest.values()]).toEqual(messages)
  const durable = expected.map((turn, index) => makeTurn({ ...turn, sequence: index + 1 }))
  const session = AgentSession.fromTurns("s1", [])
  try {
    session._handleTurnEvents(durable.map((turn) => ({ type: "turn:snapshot", payload: { turn } })))
    expect(session.getState().turns.map(uiView)).toEqual(expected)
  } finally {
    session.dispose()
  }
}

describe("shared event terminal and child-loop fixture", () => {
  it("live and history preserve identity, ordered blocks and duplicate terminal state", () => {
    checkFixture(loadFixture())
  })

  it.each(["delta-order", "terminal-reopen"])("detects %s mutation", (mutation) => {
    const fixture = loadFixture()
    if (mutation === "terminal-reopen") {
      const terminal = fixture.events.at(-1)
      if (!terminal) throw new Error("fixture terminal is missing")
      terminal.type = "loop:turn"
      terminal.payload.turn_id = "phantom-turn"
    } else {
      ;[fixture.events[2], fixture.events[3]] = [fixture.events[3]!, fixture.events[2]!]
      for (const event of fixture.events) {
        if (event.type === "llm:response:done" && event.payload.loop_name === "root") {
          // biome-ignore lint/performance/noDelete: ordered-delta mutation omits the complete payload
          delete event.payload.content
        }
      }
    }
    expect(() => checkFixture(fixture)).toThrow()
  })
})
