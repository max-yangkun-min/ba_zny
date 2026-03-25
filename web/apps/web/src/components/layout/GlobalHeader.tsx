import { useAuthStore, useSessionStore, useUiStore } from "@agent/core"
import { Lightbulb, Settings, Zap } from "lucide-react"

export function GlobalHeader() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore((state) =>
    state.sessions.find((item) => item.id === activeSessionId),
  )
  const mode = useSessionStore((state) =>
    activeSessionId ? (state.modes[activeSessionId] ?? "planning") : "planning",
  )
  const user = useAuthStore((state) => state.user)
  const leftCollapsed = useUiStore((state) => state.leftPanelCollapsed)
  const setLeftPanelCollapsed = useUiStore((state) => state.setLeftPanelCollapsed)

  const title = session?.intent?.trim() || "Blade"

  return (
    <header className="flex h-11 items-center justify-between border-b border-[hsl(var(--border))] bg-black px-5">
      <div className="flex items-center gap-2.5">
        <div className="flex items-center gap-2 text-[hsl(var(--foreground))]">
          <Zap size={15} className="text-emerald-400" fill="currentColor" aria-hidden="true" />
          <span className="font-mono text-sm font-semibold tracking-tight">Blade</span>
        </div>
      </div>

      <div className="flex min-w-0 items-center gap-2 px-4">
        {activeSessionId && mode === "planning" && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2.5 py-1 font-mono text-[10px] text-amber-300">
            <Lightbulb size={10} />
            规划模式
          </span>
        )}
        <div className="truncate font-mono text-[12px] text-[hsl(var(--muted-foreground))]">
          {title}
        </div>
      </div>

      <div className="flex items-center gap-3 text-[12px] text-[hsl(var(--foreground))]">
        <span className="font-mono text-[11px] text-[hsl(var(--foreground))]">
          {user?.username || "未登录"}
        </span>
        <button
          type="button"
          onClick={() => {
            if (leftCollapsed) {
              setLeftPanelCollapsed(false)
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          title="设置入口位于左侧面板底部"
        >
          <Settings size={12} />
          设置
        </button>
      </div>
    </header>
  )
}
