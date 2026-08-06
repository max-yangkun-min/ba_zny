import { ModelConfigPanel } from "@/components/settings/ModelConfigPanel"
import { useAuthStore } from "@/agent"
import { ArrowLeft, ShieldCheck } from "lucide-react"
import { Redirect, useLocation } from "wouter"

export function ModelServicePage() {
  const isAdmin = useAuthStore((state) => state.user?.is_admin ?? false)
  const [, navigate] = useLocation()

  if (!isAdmin) return <Redirect to="/chat" />

  return (
    <div className="min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <header className="sticky top-0 z-30 border-b border-[hsl(var(--border))] bg-[hsl(var(--background)/0.96)] backdrop-blur">
        <div className="flex h-12 items-center gap-2.5 px-4">
          <button
            type="button"
            aria-label="返回聊天"
            onClick={() => navigate("/chat")}
            className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <ArrowLeft size={18} />
          </button>
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--primary))] text-xs font-semibold text-[hsl(var(--primary-foreground))]">
            B
          </div>
          <div className="flex min-w-0 flex-1 items-baseline gap-3">
            <h1 className="shrink-0 text-base font-bold">模型服务</h1>
            <p className="truncate text-[11px] text-[hsl(var(--muted-foreground))] max-[640px]:hidden">
              连接 Provider，管理模型，并确认运行时配置
            </p>
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
            <ShieldCheck size={14} />
            仅管理员
          </div>
        </div>
      </header>
      <main>
        <ModelConfigPanel />
      </main>
    </div>
  )
}
