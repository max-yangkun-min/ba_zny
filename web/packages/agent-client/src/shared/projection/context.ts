import { contextProjectionData } from "../../schemas/context"
import type { TurnProjection } from "../../schemas/projection"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Build one Context turn from the canonical entry used by live and history paths. */
export function buildContextTurn(
  entry: Record<string, unknown>,
  sequence: number,
): TurnProjection | null {
  if (entry.kind !== "context" || !isRecord(entry.source) || !isRecord(entry.data)) {
    return null
  }
  const display = isRecord(entry.data.display) ? entry.data.display : {}
  const message = isRecord(entry.message) ? entry.message : {}
  const context = contextProjectionData({
    context_kind: typeof entry.source.kind === "string" ? entry.source.kind : null,
    context_key: typeof entry.source.key === "string" ? entry.source.key : null,
    context_name: typeof entry.data.contribution_name === "string" ? entry.data.contribution_name : null,
    context_order: typeof entry.data.order === "number" ? entry.data.order : null,
    context_action:
      entry.data.action === "published" || entry.data.action === "retained" || entry.data.action === "removed"
        ? entry.data.action
        : null,
    context_revision: typeof entry.data.revision === "string" ? entry.data.revision : null,
    display_title: typeof display.title === "string" ? display.title : null,
    display_summary: typeof display.summary === "string" ? display.summary : null,
    sources: Array.isArray(display.sources) ? display.sources.filter(isRecord) : [],
  })
  if (!context) return null
  const turnId = typeof entry.id === "string" && entry.id ? entry.id : `context-${sequence}`
  return {
    id: turnId,
    sequence,
    turn_id: turnId,
    loop_id: typeof entry.loop_name === "string" && entry.loop_name ? entry.loop_name : "root",
    kind: "context",
    role: "system",
    status: "completed",
    blocks: [],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
    context_content: Object.hasOwn(message, "content") ? message.content : null,
    ...context,
  }
}
