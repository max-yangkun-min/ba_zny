import { ReplayBar } from "../components/ReplayBar"
import { useSessionReplay } from "./runtime/use-session-replay"
import { useSessionHandle, useSessionState } from "./runtime/session-source"
import { notifyChat, useChatEnvironment } from "./runtime/environment"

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
  onExit?: () => void
}) {
  const { isReplay, canControl, speed, setSpeed, exitToAutonomous } = useSessionReplay(sessionId)
  const session = useSessionHandle(sessionId)
  const settings = useSessionState(sessionId, (state) => state.replay?.settings)
  const environment = useChatEnvironment()
  return (
    <ReplayBar
      key={sessionId}
      isReplay={isReplay}
      speed={speed}
      canControl={canControl}
      onSpeedChange={(next) => void setSpeed(next)}
      onExit={onExit ?? (() => void exitToAutonomous())}
      settings={settings}
      onSettingsChange={(next) => void session?.setReplaySettings(next).catch((error: unknown) =>
        notifyChat(environment, "error", error instanceof Error ? error.message : "更新回放设置失败"))}
      onHint={(hint) => session?.insertText(hint)}
      onNext={(hint) => void session?.send(hint).catch((error: unknown) =>
        notifyChat(environment, "error", error instanceof Error ? error.message : "发送下一步失败"))}
      onToolAction={async (action) => {
        try {
          await session?.resolveReplayToolFailure(action)
        } catch (error) {
          notifyChat(environment, "error", error instanceof Error ? error.message : "操作失败")
          throw error
        }
      }}
      className={className}
    />
  )
}
