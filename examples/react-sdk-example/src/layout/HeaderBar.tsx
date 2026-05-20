import {
  getSocket,
  sessionsApi,
  useConnectionStore,
  useSession,
  useSessionStore,
} from "@bladeai/agent-kit"
import { toast } from "sonner"

export function HeaderBar() {
  const status = useConnectionStore((s) => s.status)
  const { activeSessionId } = useSession()
  const mode = useSessionStore((s) =>
    activeSessionId ? (s.modes[activeSessionId] ?? "executing") : null,
  )
  const togglePlanningMode = useSessionStore((s) => s.togglePlanningMode)

  const handleCompact = async () => {
    if (!activeSessionId) return
    try {
      const result = await getSocket().compact(activeSessionId)
      if (result.status === "skipped") {
        toast.info(String(result.message || "无需整理"))
      }
    } catch (error) {
      toast.error((error as Error).message)
    }
  }

  const handleTogglePlanning = () => {
    if (!activeSessionId) return
    togglePlanningMode(activeSessionId)
  }

  const handleExport = async () => {
    if (!activeSessionId) return
    await sessionsApi.exportSession(activeSessionId)
  }

  return (
    <header className="flex items-center gap-3 border-b border-[hsl(var(--border))] px-4 py-2 text-xs">
      <span className="font-semibold">AgentKit SDK 集成示例</span>
      <span
        className={
          status === "connected"
            ? "text-emerald-600"
            : status === "connecting"
              ? "text-amber-600"
              : "text-rose-600"
        }
      >
        Socket: {status}
      </span>
      {mode ? (
        <span className="text-[hsl(var(--muted-foreground))]">mode: {mode}</span>
      ) : null}
      <div className="ml-auto flex gap-2">
        <button
          type="button"
          className="rounded border px-2 py-1"
          disabled={!activeSessionId}
          onClick={handleTogglePlanning}
        >
          切换规划/执行
        </button>
        <button
          type="button"
          className="rounded border px-2 py-1"
          disabled={!activeSessionId}
          onClick={() => void handleCompact()}
        >
          整理上下文
        </button>
        <button
          type="button"
          className="rounded border px-2 py-1"
          disabled={!activeSessionId}
          onClick={() => void handleExport()}
        >
          导出会话
        </button>
      </div>
    </header>
  )
}
