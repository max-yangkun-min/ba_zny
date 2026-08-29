import type { TurnProjection } from "../schemas/projection"

export interface LiveRevisionState {
  current: number
  byTurnId: ReadonlyMap<string, number>
}

function sortedUnique(turns: TurnProjection[]): TurnProjection[] {
  const byId = new Map<string, TurnProjection>()
  for (const turn of turns) byId.set(turn.turn_id, turn)
  return [...byId.values()].sort((left, right) => left.sequence - right.sequence)
}

/** Add an older authoritative slice without allowing it to roll back live content. */
export function prependOlder(
  current: TurnProjection[],
  page: TurnProjection[],
): TurnProjection[] {
  const currentById = new Map(current.map((turn) => [turn.turn_id, turn]))
  return sortedUnique([
    ...current,
    ...page.map((turn) => {
      const live = currentById.get(turn.turn_id)
      return live ? { ...live, sequence: turn.sequence } : turn
    }),
  ])
}

/** Install a new authoritative window, retaining only live writes newer than the request. */
export function replaceWindow(
  current: TurnProjection[],
  page: TurnProjection[],
  liveRevisionAtStart: number,
  liveRevisions: LiveRevisionState,
): TurnProjection[] {
  const pageById = new Map(page.map((turn) => [turn.turn_id, turn]))
  const newerLive = current.filter(
    (turn) =>
      turn.turn_id.startsWith("local-user-") ||
      (liveRevisions.byTurnId.get(turn.turn_id) ?? 0) > liveRevisionAtStart,
  )
  return sortedUnique([
    ...page,
    ...newerLive.map((turn) => {
      const snapshot = pageById.get(turn.turn_id)
      return snapshot ? { ...turn, sequence: snapshot.sequence } : turn
    }),
  ])
}
