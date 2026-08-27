import { AsrCard } from "@/components/settings/AsrCard"
import { EnvBucketsPanel } from "@/components/settings/EnvBucketsPanel"
import { ModelConfigPanel } from "@/components/settings/ModelConfigPanel"
import { RuntimePanel } from "@/components/settings/RuntimePanel"
import { SentryCard } from "@/components/settings/SentryCard"
import { WebAccessCard } from "@/components/settings/WebAccessCard"
import { useAuthStore } from "@/agent"
import { apiFetch } from "@/agent/api/client"
import { useConfigStore } from "@/stores/config-store"
import { ShieldCheck, Users, Bot, Variable, Server, Globe, Activity, ArrowLeft } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { Redirect, useLocation, useSearch } from "wouter"
import { SessionsConsolePage } from "./SessionsConsolePage"

type Section = "models" | "sessions" | "env" | "runtime" | "capabilities" | "admins" | "observability" | "system"

const sections: Array<{ id: Section; label: string; icon: typeof Bot }> = [
  { id: "models", label: "模型与服务", icon: Bot },
  { id: "sessions", label: "运行会话", icon: Activity },
  { id: "env", label: "平台环境变量", icon: Variable },
  { id: "runtime", label: "运行资源", icon: Server },
  { id: "capabilities", label: "平台能力", icon: Globe },
  { id: "admins", label: "管理员权限", icon: Users },
  { id: "observability", label: "LLM 观测", icon: Activity },
  { id: "system", label: "系统信息", icon: Server },
]

export function AdminPage() {
  const isAdmin = useAuthStore((state) => Boolean(state.user?.is_admin))
  const backendUrl = useConfigStore((state) => state.backendUrl)
  const search = useSearch()
  const [, navigate] = useLocation()
  const requested = new URLSearchParams(search).get("tab") as Section | null
  const section = sections.some((item) => item.id === requested) ? requested! : "models"

  if (!isAdmin) return <Redirect to="/chat" />

  return (
    <div className="flex min-h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <aside className="hidden w-60 shrink-0 border-r border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 sm:block">
        <div className="mb-6 flex items-center gap-2 px-2 text-sm font-semibold"><ShieldCheck size={18} />管理配置</div>
        <nav className="space-y-1">
          {sections.map(({ id, label, icon: Icon }) => (
            <button key={id} type="button" onClick={() => navigate(`/admin?tab=${id}`)} className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm ${section === id ? "bg-[hsl(var(--accent))]" : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent)/0.6)]"}`}>
              <Icon size={15} />{label}
            </button>
          ))}
        </nav>
      </aside>
      <main className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 flex h-12 items-center gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--background)/0.96)] px-4 backdrop-blur">
          <button type="button" onClick={() => navigate("/chat")} aria-label="返回聊天" className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"><ArrowLeft size={18} /></button>
          <h1 className="text-base font-semibold">{sections.find((item) => item.id === section)?.label}</h1>
          <span className="ml-auto flex items-center gap-1 text-xs text-[hsl(var(--muted-foreground))]"><ShieldCheck size={14} />仅管理员</span>
        </header>
        <div className="border-b border-[hsl(var(--border))] p-2 sm:hidden"><select value={section} onChange={(event) => navigate(`/admin?tab=${event.target.value}`)} className="w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm">{sections.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}</select></div>
        <SectionContent section={section} backendUrl={backendUrl} />
      </main>
    </div>
  )
}

function SectionContent({ section, backendUrl }: { section: Section; backendUrl: string }) {
  if (section === "models") return <ModelConfigPanel />
  if (section === "sessions") return <SessionsConsolePage />
  if (section === "env") return <div className="mx-auto max-w-3xl p-4"><EnvBucketsPanel active adminOnly /></div>
  if (section === "runtime") return <div className="mx-auto max-w-3xl p-4"><RuntimePanel backendUrl={backendUrl} /></div>
  if (section === "capabilities") return <div className="mx-auto max-w-3xl space-y-4 p-4"><WebAccessCard /><AsrCard /><SentryCard /></div>
  if (section === "observability") return <div className="mx-auto max-w-3xl space-y-3 p-6"><h2 className="text-lg font-semibold">LLM 观测</h2><p className="text-sm text-[hsl(var(--muted-foreground))]">查看模型调用日志和性能数据。</p><a href="/settings/llm-obs" target="_blank" rel="noreferrer" className="inline-flex rounded-md border border-[hsl(var(--border))] px-3 py-2 text-sm hover:bg-[hsl(var(--accent))]">打开观测面板</a></div>
  if (section === "system") return <SystemInfoPanel />
  return <AdminsPanel />
}

function SystemInfoPanel() {
  const query = useQuery({ queryKey: ["admin-system-info"], queryFn: () => apiFetch<Record<string, unknown>>("/api/system-info") })
  return <div className="mx-auto max-w-3xl space-y-4 p-6"><h2 className="text-lg font-semibold">系统信息</h2>{query.isPending ? <p className="text-sm text-muted-foreground">加载中…</p> : <pre className="max-h-[60vh] overflow-auto rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-xs">{JSON.stringify(query.data, null, 2)}</pre>}</div>
}

function AdminsPanel() {
  const query = useQuery({ queryKey: ["admin-list"], queryFn: () => apiFetch<{ items: Array<{ user_id: string; username: string | null; display_name: string | null; source: string; created_at: string }> }>("/api/admin/admins") })
  const sourceLabels: Record<string, string> = { bootstrap: "首次管理员", oauth: "组织管理员", env: "环境配置", manual: "手动授予" }
  return <div className="mx-auto max-w-3xl space-y-4 p-6"><div><h2 className="text-lg font-semibold">管理员权限</h2><p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">拥有平台配置和运行会话管理权限的账号。</p></div>{query.isPending ? <p className="text-sm text-muted-foreground">加载中…</p> : <div className="divide-y rounded-lg border border-[hsl(var(--border))]">{query.data?.items.map((item) => <div key={item.user_id} className="flex items-center justify-between px-4 py-3 text-sm"><span>{item.display_name || item.username || "管理员账号"}</span><span className="text-xs text-[hsl(var(--muted-foreground))]">{sourceLabels[item.source] ?? "管理员权限"}</span></div>)}</div>}</div>
}
