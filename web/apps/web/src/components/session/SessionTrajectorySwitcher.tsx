import { X } from "lucide-react"
import {
  isSessionTrajectoryAwakened,
  resolveSessionViewMode,
  useRenderModeStore,
} from "@/stores/render-mode-store"

export function SessionTrajectorySwitcher({
  sessionId,
  compact = false,
}: {
  sessionId: string | null | undefined
  compact?: boolean
}) {
  const awakened = useRenderModeStore((state) => isSessionTrajectoryAwakened(state, sessionId))
  const activeView = useRenderModeStore((state) => resolveSessionViewMode(state, sessionId))
  const selectSessionView = useRenderModeStore((state) => state.selectSessionView)
  const closeSessionTrajectory = useRenderModeStore((state) => state.closeSessionTrajectory)

  if (!sessionId || !awakened) return null

  return (
    <div
      role="tablist"
      aria-label="会话视图切换"
      className={`inline-flex shrink-0 items-center rounded-full border border-border/80 bg-muted/60 p-0.5 text-xs ${
        compact ? "h-7" : "h-7"
      }`}
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeView === "chat"}
        onClick={() => selectSessionView(sessionId, "chat")}
        className={`inline-flex h-6 items-center rounded-full px-2.5 text-[11px] font-medium transition-colors ${
          activeView === "chat"
            ? "bg-background text-foreground shadow-xs"
            : "text-muted-foreground hover:text-foreground"
        }`}
      >
        对话
      </button>
      <div
        className={`inline-flex h-6 items-center rounded-full pl-2.5 pr-1 text-[11px] font-medium transition-colors ${
          activeView === "trajectory"
            ? "bg-background text-foreground shadow-xs"
            : "text-muted-foreground hover:text-foreground"
        }`}
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeView === "trajectory"}
          onClick={() => selectSessionView(sessionId, "trajectory")}
          className="cursor-pointer"
        >
          轨迹
        </button>
        <button
          type="button"
          aria-label="关闭轨迹视图"
          title="关闭轨迹视图"
          onClick={(event) => {
            event.stopPropagation()
            closeSessionTrajectory(sessionId)
          }}
          className="ml-1 inline-flex h-4 w-4 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <X size={11} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
