import { ReplayBar } from "../components/ReplayBar"
import { useSessionReplay } from "./runtime/use-session-replay"

/**
 * 回放会话的状态条：说明"现在是在重现之前的对话"，并给出倍速和退出。
 *
 * 没有它的话，带方案的回放会话（软件工厂、Solution 会话）看起来和普通对话一模一样——
 * 既不知道自己在回放，也退不出来。只读身份也显示（控件禁用）。
 */
export function SessionReplayBar({
  sessionId,
  className,
  onExit,
}: {
  sessionId: string
  className?: string
  /** 宿主自己接管了「输入对不上录制内容」的处理时传入：退出要先了结那次待定的决定。 */
  onExit?: () => void
}) {
  const { isReplay, canControl, speed, setSpeed, exitToAutonomous } = useSessionReplay(sessionId)
  return (
    <ReplayBar
      isReplay={isReplay}
      speed={speed}
      canControl={canControl}
      onSpeedChange={(next) => void setSpeed(next)}
      onExit={onExit ?? (() => void exitToAutonomous())}
      className={className}
    />
  )
}
