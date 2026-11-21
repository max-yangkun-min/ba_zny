import * as sessionsApi from "../api/sessions"
import { DEFAULT_REPLAY_SPEED } from "@blade-hq/agent-client"
import type { ReplaySpeed } from "@blade-hq/agent-client"

const replayCreating = new Set<string>()

export async function startReplaySessionOnce(
  sessionId: string,
  speed: ReplaySpeed = DEFAULT_REPLAY_SPEED,
  options?: Parameters<typeof sessionsApi.startReplaySession>[2],
): Promise<string | null> {
  if (replayCreating.has(sessionId)) return null
  replayCreating.add(sessionId)
  try {
    const result = await sessionsApi.startReplaySession(sessionId, speed, options)
    return result.session_id
  } finally {
    replayCreating.delete(sessionId)
  }
}

export const REPLAY_SPEED_OPTIONS: ReplaySpeed[] = [1, 2, 5]

export { useSessionReplay, type UseSessionReplayResult } from "@blade-hq/agent-react/internal"
