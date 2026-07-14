import { ModelConfigPanel } from "@/components/settings/ModelConfigPanel"
import { useAuthStore } from "@blade-hq/agent-kit/react"
import { ArrowLeft, ShieldCheck } from "lucide-react"
import { Redirect, useLocation } from "wouter"

export function ModelServicePage() {
  const isAdmin = useAuthStore((state) => state.user?.is_admin ?? false)
  const [, navigate] = useLocation()

  if (!isAdmin) return <Redirect to="/chat" />

  return (
    <div className="min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <header className="sticky top-0 z-10 border-b border-[hsl(var(--border))] bg-[hsl(var(--background)/0.92)] backdrop-blur">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-3 px-5">
          <button
            type="button"
            aria-label="返回聊天"
            onClick={() => navigate("/chat")}
            className="rounded-md p-2 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <ArrowLeft size={17} />
          </button>
          <div className="min-w-0 flex-1">
            <h1 className="text-base font-semibold">模型服务</h1>
            <p className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
              管理可用模型、供应商连接和新会话默认模型
            </p>
          </div>
          <div className="flex items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
            <ShieldCheck size={14} />
            仅管理员
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-5 py-6">
        <ModelConfigPanel />
      </main>
    </div>
  )
}
