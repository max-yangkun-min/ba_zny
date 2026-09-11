import { AsrCard } from "@/components/settings/AsrCard"
import { PlatformEnvPanel } from "@/components/settings/EnvBucketsPanel"
import { ModelConfigPanel } from "@/components/settings/ModelConfigPanel"
import { SandboxLimitsPanel } from "@/components/settings/RuntimePanel"
import { SentryCard } from "@/components/settings/SentryCard"
import { WebAccessCard } from "@/components/settings/WebAccessCard"
import { useAuthStore } from "@/agent"
import { apiFetch } from "@/agent/api/client"
import { NavConfigPanel } from "@/components/settings/NavConfigPanel"
import { SiteVisitsCard } from "@/components/settings/SiteVisitsCard"
import { ShieldCheck, Users, Bot, Variable, Server, Globe, Activity, ArrowLeft, PanelLeft, LayoutDashboard, TrendingUp } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { useLocation, useSearch } from "wouter"
import { SessionsConsolePage } from "./SessionsConsolePage"
import { OpsDashboard } from "@/components/admin/OpsDashboard"
import { AdminOverviewPage } from "./AdminOverviewPage"
import { AdminTrendsPage } from "./AdminTrendsPage"

type Section = "overview" | "trends" | "models" | "env" | "runtime" | "capabilities" | "nav" | "sessions" | "admins" | "ops" | "insights"

const sections: Array<{ id: Section; label: string; icon: typeof Bot }> = [
  { id: "overview", label: "总览", icon: LayoutDashboard },
  { id: "trends", label: "趋势", icon: TrendingUp },
  { id: "models", label: "模型与服务", icon: Bot },
  { id: "env", label: "平台环境变量", icon: Variable },
  { id: "runtime", label: "运行资源", icon: Server },
  { id: "capabilities", label: "平台能力", icon: Globe },
  { id: "nav", label: "导航配置", icon: PanelLeft },
  { id: "sessions", label: "运行会话", icon: Activity },
  { id: "admins", label: "管理员权限", icon: Users },
  { id: "insights", label: "会话洞察", icon: Activity },
]

export function AdminPage() {
  const isAdmin = useAuthStore((state) => Boolean(state.user?.is_admin))
  const search = useSearch()
  const [, navigate] = useLocation()
  const requestedTab = new URLSearchParams(search).get("tab")
  const requested = requestedTab === "ops" ? "insights" : requestedTab as Section | null
  const section = isAdmin
    ? (sections.some((item) => item.id === requested) ? requested! : "overview")
    : "sessions"
  const visibleSections = isAdmin ? sections : sections.filter((item) => item.id === "sessions")

  return (
    <div className="flex min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <aside className="hidden w-60 shrink-0 border-r border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 sm:block">
        <div className="mb-6 flex items-center gap-2 px-2 text-sm font-semibold"><ShieldCheck size={18} />{isAdmin ? "运营中心" : "运行会话"}</div>
        <nav className="space-y-1">
          {visibleSections.map(({ id, label, icon: Icon }) => (
            <button key={id} type="button" onClick={() => navigate(`/admin?tab=${id}`)} className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm ${section === id ? "bg-[hsl(var(--accent))]" : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent)/0.6)]"}`}>
              <Icon size={15} />{label}
            </button>
          ))}
        </nav>
      </aside>
      <main className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 flex h-12 items-center gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--background)/0.96)] px-4 backdrop-blur">
          <button type="button" onClick={() => navigate("/chat")} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"><ArrowLeft size={16} aria-hidden="true" />返回首页</button>
          <h1 className="text-base font-semibold">{sections.find((item) => item.id === section)?.label}</h1>
          {isAdmin ? <span className="ml-auto flex items-center gap-1 text-xs text-[hsl(var(--muted-foreground))]"><ShieldCheck size={14} />仅管理员可见</span> : null}
        </header>
        <div className="border-b border-[hsl(var(--border))] p-2 sm:hidden"><select value={section} onChange={(event) => navigate(`/admin?tab=${event.target.value}`)} className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm">{visibleSections.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></div>
        <SectionContent section={section} />
      </main>
    </div>
  )
}

function SectionContent({ section }: { section: Section }) {
  if (section === "overview") return <AdminOverviewPage />
  if (section === "models") return <ModelConfigPanel compactAtAdmin />
  if (section === "sessions") return <SessionsConsolePage />
  if (section === "env") return <div className="mx-auto max-w-3xl p-4"><PlatformEnvPanel active /></div>
  if (section === "runtime") return <div className="mx-auto max-w-3xl p-4"><SandboxLimitsPanel /></div>
  if (section === "capabilities") return <div className="mx-auto max-w-3xl space-y-4 p-4"><WebAccessCard /><AsrCard /><SentryCard /><SiteVisitsCard /></div>
  if (section === "nav") return <div className="mx-auto max-w-3xl p-6"><NavConfigPanel /></div>
  if (section === "trends") return <AdminTrendsPage />
  if (section === "insights") return <OpsDashboard />
  return <AdminsPanel />
}

function AdminsPanel() {
  const query = useQuery({ queryKey: ["admin-list"], queryFn: () => apiFetch<{ items: Array<{ user_id: string; username: string | null; display_name: string | null; source: string; created_at: string }> }>("/api/admin/admins") })
  const sourceLabels: Record<string, string> = { bootstrap: "首次管理员", oauth: "组织管理员", env: "环境配置", manual: "手动授予" }
  return <div className="mx-auto max-w-3xl space-y-4 p-6"><div><h2 className="text-lg font-semibold">管理员权限</h2><p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">拥有平台配置和运行会话管理权限的账号。</p></div>{query.isPending ? <p className="text-sm text-muted-foreground">加载中…</p> : <div className="divide-y rounded-lg border border-[hsl(var(--border))]">{query.data?.items.map((item) => <div key={item.user_id} className="flex items-center justify-between px-4 py-3 text-sm"><span>{item.display_name || item.username || "管理员账号"}</span><span className="text-xs text-[hsl(var(--muted-foreground))]">{sourceLabels[item.source] ?? "管理员权限"}</span></div>)}</div>}</div>
}
