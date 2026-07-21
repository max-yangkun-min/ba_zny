import type {
  ContentBlock,
  PatchEnvelope,
  ToolCallProjection,
  TurnProjection,
} from "../src/schemas/projection"

let idCounter = 0

export function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  idCounter += 1
  const turnId = overrides.turn_id ?? `turn-${idCounter}`
  return {
    id: turnId,
    sequence: 1,
    turn_id: turnId,
    loop_id: "root",
    role: "assistant",
    status: "completed",
    blocks: [],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
    ...overrides,
  }
}

export function textBlock(content: unknown): ContentBlock {
  return { type: "text", content }
}

export function thinkingBlock(content: string): ContentBlock {
  return { type: "thinking", content }
}

export function makeToolCall(overrides: Partial<ToolCallProjection> = {}): ToolCallProjection {
  idCounter += 1
  return {
    id: overrides.id ?? `tc-${idCounter}`,
    tool_name: "bash:Bash",
    display_name: "Bash",
    arguments: "{}",
    status: "done",
    ...overrides,
  }
}

export function makePatch(turn: TurnProjection, sequence: number): PatchEnvelope {
  return {
    sequence,
    turn_id: turn.turn_id,
    loop_id: turn.loop_id,
    patch_type: "turn",
    data: { turn },
  }
}
