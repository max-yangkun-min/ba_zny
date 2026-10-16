
import type { TurnProjection } from "../../schemas/projection"

export type DeveloperRow =
  | { key: string; showDivider: boolean; contextTurns: TurnProjection[]; turn?: undefined }
  | { key: string; showDivider: boolean; contextTurns?: undefined; turn: TurnProjection }

export interface DeveloperRowIndex {
  turnIdsByRowKey: Map<string, Set<string>>
  toolCallIdsByRowKey: Map<string, Set<string>>
}

export function buildDeveloperRowIndex({
  rows,
  childTurnsByToolCallId,
}: {
  rows: DeveloperRow[]
  childTurnsByToolCallId: ReadonlyMap<string, TurnProjection[]>
}): DeveloperRowIndex {
  const turnIdsByRowKey = new Map<string, Set<string>>()
  const toolCallIdsByRowKey = new Map<string, Set<string>>()
  for (const row of rows) {
    const rowTurnIds = new Set<string>()
    const rowToolCallIds = new Set<string>()
    const queue = [...(row.contextTurns ?? (row.turn ? [row.turn] : []))]
    const seen = new Set<string>()
    while (queue.length > 0) {
      const turn = queue.pop()!
      if (seen.has(turn.turn_id)) continue
      seen.add(turn.turn_id)
      rowTurnIds.add(turn.turn_id)
      for (const toolCall of turn.tool_calls) {
        rowToolCallIds.add(toolCall.id)
        queue.push(...(childTurnsByToolCallId.get(toolCall.id) ?? []))
      }
    }
    turnIdsByRowKey.set(row.key, rowTurnIds)
    toolCallIdsByRowKey.set(row.key, rowToolCallIds)
  }
  return { turnIdsByRowKey, toolCallIdsByRowKey }
}

export interface RowFilter {
  visibleKeys: Set<string>
}

export function filterDeveloperRows(
  rows: DeveloperRow[],
  index: DeveloperRowIndex,
  hit: { turnIds: Iterable<string>; toolCallIds: Iterable<string> },
): RowFilter {
  const hitTurnIds = new Set(hit.turnIds)
  const hitToolCallIds = new Set(hit.toolCallIds)
  if (hitTurnIds.size === 0 && hitToolCallIds.size === 0) {
    return { visibleKeys: new Set(rows.map((row) => row.key)) }
  }

  const visibleKeys = new Set<string>()
  for (const row of rows) {
    const rowTurnIds = index.turnIdsByRowKey.get(row.key)
    const rowToolCallIds = index.toolCallIdsByRowKey.get(row.key)
    if (!rowTurnIds || !rowToolCallIds) continue
    const turnHit = [...hitTurnIds].some((turnId) => rowTurnIds.has(turnId))
    const toolHit = [...hitToolCallIds].some((toolCallId) =>
      rowToolCallIds.has(toolCallId),
    )
    if (turnHit || toolHit) visibleKeys.add(row.key)
  }
  return { visibleKeys }
}

export function openAncestorDetails(element: HTMLElement | null): void {
  let current: HTMLElement | null = element
  while (current) {
    if (current instanceof HTMLDetailsElement && !current.open) {
      current.open = true
    }
    current = current.parentElement
  }
}
