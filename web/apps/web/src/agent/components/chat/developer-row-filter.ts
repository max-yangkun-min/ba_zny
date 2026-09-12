/**
 * 开发者记录表的过滤判定。
 *
 * 关键顺序：先由**未过滤**的完整 turn 列表建立行与父子归属，再按瀑布选区算出
 * 命中集合保留行。先按 rootTurns 预筛再重新合并 context 会破坏归属与分组
 * （#2581 C1）。
 */

import type { TurnProjection } from "../../schemas/projection"

export type DeveloperRow =
  | { key: string; showDivider: boolean; contextTurns: TurnProjection[]; turn?: undefined }
  | { key: string; showDivider: boolean; contextTurns?: undefined; turn: TurnProjection }

export interface DeveloperRowIndex {
  /** 行 key → 该行渲染的全部 turn（含父工具卡片内的子 loop turn）。 */
  turnIdsByRowKey: Map<string, Set<string>>
  /** 行 key → 该行内出现的全部 tool call id。 */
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
        // 子 loop 的 turn 渲染在父工具卡片内部，归属同一个行。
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

/**
 * 命中集合 → 可见行。
 *
 * 行的归属是传递的：子 loop 的 turn 渲染在父工具卡片内部，因此它所属的行同时
 * 就是渲染该记录的行——保留它属于直接命中，不是"仅作结构保留"，不需要额外的
 * 祖先标记；没有命中的行一律不保留。
 *
 * 判定用的是 `hitRecords` 给出的记录集合，不是 min/max 范围，所以 context 合并
 * 行里只有中间一条命中时，两侧空档不会被当成活跃。
 */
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

/**
 * 点击深层记录：向上逐层展开被折叠的祖先 `<details>`。
 */
export function openAncestorDetails(element: HTMLElement | null): void {
  let current: HTMLElement | null = element
  while (current) {
    if (current instanceof HTMLDetailsElement && !current.open) {
      current.open = true
    }
    current = current.parentElement
  }
}
