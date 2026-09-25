import { DEFAULT_REPLAY_SPEED, type ReplaySpeed } from "@blade-hq/agent-client/internal"
import { useCallback } from "react"
import { notifyChat, useChatEnvironment } from "./environment"
import { useSessionHandle, useSessionState } from "./session-source"

export interface UseSessionReplayResult {
  isReplay: boolean
  /** 能不能改回放（owner 专属）。只读身份仍然看得到"在回放"，但不能操作。 */
  canControl: boolean
  speed: ReplaySpeed
  setSpeed: (speed: ReplaySpeed) => Promise<void>
  exitToAutonomous: () => Promise<void>
}

/**
 * 回放会话的状态与控制，只服务于回放条（不接管「输入对不上录制内容」的处理）。
 *
 * 状态与控制都来自 AgentSession（`state.replay`、`setReplaySpeed` / `exitReplay`，控制请求在会话实例里
 * 串行执行，晚到的旧响应不会把已经退出的会话又显示成回放中）。
 */
export function useSessionReplay(sessionId: string | null | undefined): UseSessionReplayResult {
  const environment = useChatEnvironment()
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
        notifyChat(environment, "error", error instanceof Error ? error.message : "调整回放速度失败")
      }
    },
    [environment, session, isReplay, canControl],
  )

  const exitToAutonomous = useCallback(async () => {
    if (!session || !isReplay || !canControl) return
    try {
      await session.exitReplay()
      notifyChat(environment, "success", "已退出回放，接下来会真的运行")
    } catch (error) {
      notifyChat(environment, "error", error instanceof Error ? error.message : "退出回放失败")
    }
  }, [environment, session, isReplay, canControl])

  return {
    isReplay,
    canControl,
    speed: replay?.speed ?? DEFAULT_REPLAY_SPEED,
    setSpeed,
    exitToAutonomous,
  }
}
