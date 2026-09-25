import * as sessionsApi from "../api/sessions"
import { DEFAULT_REPLAY_SPEED } from "@blade-hq/agent-client"
import type { ReplaySpeed } from "@blade-hq/agent-client"

/** 正在创建回放会话的源会话，防止连点或多个入口同时发起而建出多个。 */
const replayCreating = new Set<string>()

/**
 * 内置 Web 创建回放会话的唯一入口。
 *
 * 守卫必须跨入口共享：加号菜单的弹窗和将来可能新增的入口各自判断"我没在创建"，
 * 就会给同一个源对话建出两个回放会话。已经在创建时返回 null。
 */
export async function startReplaySessionOnce(
  sessionId: string,
  speed: ReplaySpeed = DEFAULT_REPLAY_SPEED,
): Promise<string | null> {
  if (replayCreating.has(sessionId)) return null
  replayCreating.add(sessionId)
  try {
    const result = await sessionsApi.startReplaySession(sessionId, speed)
    return result.session_id
  } finally {
    replayCreating.delete(sessionId)
  }
}

export const REPLAY_SPEED_OPTIONS: ReplaySpeed[] = [1, 2, 5]

export { useSessionReplay, type UseSessionReplayResult } from "@blade-hq/agent-react/internal"
