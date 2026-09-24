import * as sessionsApi from "../api/sessions"
import { useSessionHandle, useSessionState } from "../runtime/use-agent-session"
import { DEFAULT_REPLAY_SPEED } from "@blade-hq/agent-client"
import type { ReplaySpeed } from "@blade-hq/agent-client"
import { useCallback } from "react"
import { toast } from "sonner"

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

export interface UseSessionReplayResult {
  isReplay: boolean
  /** 能不能改回放（owner 专属）。只读身份仍然看得到"在回放"，但不能操作。 */
  canControl: boolean
  speed: ReplaySpeed
  setSpeed: (speed: ReplaySpeed) => Promise<void>
  exitToAutonomous: () => Promise<void>
}

/**
 * 回放会话的状态与控制，只服务于回放条。
 *
 * 状态与控制都来自 AgentSession（`state.replay`、`setReplaySpeed` / `exitReplay`，控制请求在会话实例里
 * 串行执行，晚到的旧响应不会把已经退出的会话又显示成回放中）。开启回放走 `startReplaySessionOnce`。
 */
export function useSessionReplay(sessionId: string | null | undefined): UseSessionReplayResult {
  const session = useSessionHandle(sessionId)
  const replay = useSessionState(sessionId, (state) => state.replay)
  const viewerRole = useSessionState(sessionId, (state) => state.viewerRole)
  const isReplay = replay?.isReplay ?? false
  const canControl = viewerRole !== "viewer"

  const setSpeed = useCallback(
    async (next: ReplaySpeed) => {
      if (!session || !isReplay || !canControl) return
      try {
        await session.setReplaySpeed(next)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "调整回放速度失败")
      }
    },
    [session, isReplay, canControl],
  )

  const exitToAutonomous = useCallback(async () => {
    if (!session || !isReplay || !canControl) return
    try {
      await session.exitReplay()
      toast.success("已退出回放，接下来会真的运行")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "退出回放失败")
    }
  }, [session, isReplay, canControl])

  return {
    isReplay,
    canControl,
    speed: replay?.speed ?? DEFAULT_REPLAY_SPEED,
    setSpeed,
    exitToAutonomous,
  }
}
