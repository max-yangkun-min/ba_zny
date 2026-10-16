import { DEFAULT_REPLAY_SPEED } from "@blade-hq/agent-client/internal"
import type { AgentSession, ReplaySpeed, SessionState } from "@blade-hq/agent-client/internal"
import { useCallback, useEffect, useState } from "react"
import { useBladeClient } from "../context"

/** 回放中用户说的话和录制内容对不上，需要当场决定往哪走。 */
export interface ReplayMismatch {
  /** 用户这次实际发出的内容。 */
  actualMessage: string
  /** 源会话里录制的下一句。 */
  expectedMessage: string
  /** keep_replay：按录制内容继续；continue_replay：从这里转为真实运行。 */
  resolve: (decision: "keep_replay" | "continue_replay") => void
}

export interface UseReplayResult {
  /** 当前会话是不是正在回放（转自主运行后为 false）。 */
  isReplay: boolean
  /** 当前播放倍速，非回放会话固定为 1。 */
  speed: ReplaySpeed
  setSpeed: (speed: ReplaySpeed) => Promise<void>
  /** 退出回放，之后的对话交给真实模型运行。 */
  exitToAutonomous: () => Promise<void>
  /** 待决策的输入冲突；处理完自动清空。 */
  mismatch: ReplayMismatch | null
  /** 能不能改回放（改回放是 owner 专属）。只读身份下仍然显示"在回放"，但不能操作。 */
  canControl: boolean

  /** 当前会话能否作为回放来源（并行子智能体等场景不支持）。 */
  canReplay: boolean
  /** canReplay 为 false 时的原因，可直接展示。 */
  unsupportedReason: string | null
  /** 从当前会话派生一个回放会话，返回新会话 id。 */
  startReplay: (speed?: ReplaySpeed) => Promise<string>
  isStarting: boolean
  /** 最近一次回放操作失败的原因。 */
  error: Error | null
}

const replayCreating = new Set<string>()

/**
 * 会话回放（演示 / 彩排模式）。
 *
 * 回放会话不会自动播放：用户照常发消息，只要这句和源会话录制的下一句意图一致，
 * 服务端就按倍速重放当时的回复和工具调用，完全不调用模型；对不上就抛出
 * `mismatch` 交给界面决定。
 *
 * 同一个 hook 覆盖两种身份——传入的会话既可能是回放会话（isReplay / setSpeed /
 * exitToAutonomous / mismatch），也可能是准备被回放的源会话（canReplay /
 * startReplay）。
 *
 * 回放状态本身住在 `SessionState.replay` 里（非 React 宿主直接订阅它即可），
 * 这里只做 React 绑定：订阅快照 + 接管冲突 + 拉一次 preview。
 *
 * **注册即接管**：底层的 `replayMismatch` 只交给最先注册的处理器。调用本 hook
 * 就意味着由它接管冲突；不调用则维持 SDK 默认行为——直接转为真实运行。
 */
export function useReplay(session: AgentSession | null): UseReplayResult {
  const client = useBladeClient()
  const sessionId = session?.sessionId ?? null

  const [replay, setReplay] = useState<SessionState["replay"]>(null)
  const [viewerRole, setViewerRole] = useState<SessionState["viewerRole"]>(null)
  const [sourceRunning, setSourceRunning] = useState(false)
  const [mismatch, setMismatch] = useState<ReplayMismatch | null>(null)
  const [preview, setPreview] = useState<
    { status: "loading" } | { status: "ready"; supported: boolean; reason: string | null }
  >({ status: "loading" })
  const [isStarting, setIsStarting] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [draftSpeed, setDraftSpeed] = useState<ReplaySpeed>(DEFAULT_REPLAY_SPEED)

  useEffect(() => {
    if (!session) {
      setReplay(null)
      setViewerRole(null)
      setSourceRunning(false)
      return
    }
    const pull = () => {
      const state = session.getState()
      setReplay(state.replay)
      setViewerRole(state.viewerRole)
      setSourceRunning(state.isStreaming || state.status === "running")
    }
    pull()
    return session.subscribe(pull)
  }, [session])

  const [lastSessionId, setLastSessionId] = useState(sessionId)
  if (sessionId !== lastSessionId) {
    setLastSessionId(sessionId)
    setMismatch(null)
    setError(null)
    setDraftSpeed(DEFAULT_REPLAY_SPEED)
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: sourceRunning 跨过"运行中"这条线就是重新查询的触发条件——这一轮跑完了本该能回放，新一轮开始了就不该再放行
  useEffect(() => {
    setPreview({ status: "loading" })
    if (!sessionId) return
    let alive = true
    client.sessions
      .getReplayPreview(sessionId)
      .then((result) => {
        if (!alive) return
        setPreview({
          status: "ready",
          supported: result.supported,
          reason: result.reason ?? null,
        })
      })
      .catch(() => {
        if (alive) setPreview({ status: "ready", supported: true, reason: null })
      })
    return () => {
      alive = false
    }
  }, [client, sessionId, sourceRunning])

  useEffect(() => {
    if (!session) return
    return session.on("replayMismatch", ({ actualMessage, expectedMessage, respond }) => {
      setMismatch({
        actualMessage: actualMessage ?? "",
        expectedMessage: expectedMessage ?? "",
        resolve: (decision) => {
          setMismatch(null)
          respond(decision)
        },
      })
    })
  }, [session])

  const isReplay = replay?.isReplay ?? false

  const setSpeed = useCallback(
    async (next: ReplaySpeed) => {
      setDraftSpeed(next)
      if (!session) return
      setError(null)
      try {
        await session.setReplaySpeed(next)
      } catch (err) {
        setError(err instanceof Error ? err : new Error(String(err)))
      }
    },
    [session],
  )

  const exitToAutonomous = useCallback(async () => {
    if (!session) return
    setError(null)
    const pending = mismatch
    if (pending) {
      pending.resolve("continue_replay")
      return
    }
    try {
      await session.exitReplay()
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)))
    }
  }, [session, mismatch])

  const startReplay = useCallback(
    async (speed?: ReplaySpeed) => {
      if (!sessionId) throw new Error("当前没有可回放的会话")
      if (replayCreating.has(sessionId)) throw new Error("正在创建回放会话，请稍候")
      replayCreating.add(sessionId)
      setIsStarting(true)
      setError(null)
      try {
        const result = await client.sessions.startReplaySession(sessionId, speed ?? draftSpeed)
        return result.session_id
      } catch (err) {
        const failure = err instanceof Error ? err : new Error(String(err))
        setError(failure)
        throw failure
      } finally {
        replayCreating.delete(sessionId)
        setIsStarting(false)
      }
    },
    [client, sessionId, draftSpeed],
  )

  return {
    isReplay,
    speed: isReplay ? (replay?.speed ?? 1) : draftSpeed,
    setSpeed,
    exitToAutonomous,
    mismatch,
    canControl: viewerRole !== "viewer",
    canReplay:
      Boolean(sessionId) &&
      preview.status === "ready" &&
      preview.supported &&
      viewerRole !== "viewer",
    unsupportedReason:
      preview.status === "ready" && !preview.supported ? preview.reason : null,
    startReplay,
    isStarting,
    error,
  }
}
