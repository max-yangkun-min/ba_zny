import * as sessionsApi from "../api/sessions"
import { useSessionStore } from "../stores/session-store"
import { DEFAULT_REPLAY_SPEED, toReplaySnapshot } from "@blade-hq/agent-client"
import type { ReplaySpeed, SessionInfo } from "@blade-hq/agent-client"
import { useCallback } from "react"
import { toast } from "sonner"

/**
 * 每个会话一条回放控制队列，请求串行执行。
 *
 * 连着点"5x"再点"退出回放"时，并发发出去的两个请求响应可能乱序回来，晚到的
 * 旧值会把已经退出的会话又显示成回放中。串行执行后每个响应都是当时最新的，
 * 一次失败也只影响它自己。
 */
const replayQueues = new Map<string, Promise<unknown>>()

function enqueueReplayControl(sessionId: string, run: () => Promise<void>): Promise<void> {
  const next = (replayQueues.get(sessionId) ?? Promise.resolve()).then(run)
  // 队列本身不能被一次失败打断，否则后续控制永远排不上。
  replayQueues.set(sessionId, next.catch(() => undefined))
  return next
}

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
 * 判定共用 SDK 的 `toReplaySnapshot()`，不在这里另写一遍——"什么算在回放、
 * 倍速取哪个值"只能有一个定义，否则以后加状态或改默认值，两个聊天界面会静静地
 * 渲染成不一样。开启回放走 `startReplaySessionOnce`，不在这个 hook 里。
 */
export function useSessionReplay(session: SessionInfo | null): UseSessionReplayResult {
  const patchSession = useSessionStore((state) => state.patchSession)
  const sessionId = session?.id ?? null
  const snapshot = toReplaySnapshot(session?.replay_state)
  const isReplay = snapshot?.isReplay ?? false
  const canControl = session?.viewer_role !== "viewer"

  const setSpeed = useCallback(
    async (next: ReplaySpeed) => {
      if (!sessionId || !isReplay || !canControl) return
      try {
        await enqueueReplayControl(sessionId, async () => {
          const result = await sessionsApi.updateReplaySession(sessionId, { speed: next })
          patchSession(sessionId, { replay_state: result.replay_state })
        })
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "调整回放速度失败")
      }
    },
    [sessionId, isReplay, canControl, patchSession],
  )

  const exitToAutonomous = useCallback(async () => {
    if (!sessionId || !isReplay || !canControl) return
    try {
      await enqueueReplayControl(sessionId, async () => {
        const result = await sessionsApi.updateReplaySession(sessionId, { status: "autonomous" })
        patchSession(sessionId, { replay_state: result.replay_state })
      })
      toast.success("已退出回放，接下来会真的运行")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "退出回放失败")
    }
  }, [sessionId, isReplay, canControl, patchSession])

  return {
    isReplay,
    canControl,
    speed: snapshot?.speed ?? DEFAULT_REPLAY_SPEED,
    setSpeed,
    exitToAutonomous,
  }
}
