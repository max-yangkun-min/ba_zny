import { useAuthStore } from "@/agent"
import { apiFetch } from "@/agent/api/client"
import { requireChunkModule, withChunkLoadTimeout } from "@/lib/stale-chunk-reload"
import { ShieldCheck, Users, Bot, Variable, Server, Globe, Activity, ArrowLeft, PanelLeft, LayoutDashboard, TrendingUp } from "lucide-react"
import { lazy, Suspense, useEffect, useState, type ComponentType } from "react"
import { useQuery } from "@tanstack/react-query"
import { useLocation, useSearch } from "wouter"

type Section = "overview" | "trends" | "models" | "env" | "runtime" | "capabilities" | "nav" | "sessions" | "admins" | "ops" | "insights"

const sections: Array<{ id: Section; label: string; icon: typeof Bot }> = [
  { id: "overview", label: "总览", icon: LayoutDashboard },
  { id: "trends", label: "趋势", icon: TrendingUp },
  { id: "models", label: "模型与服务", icon: Bot },
  { id: "env", label: "平台环境变量", icon: Variable },
  { id: "runtime", label: "运行资源", icon: Server },
  { id: "capabilities", label: "平台能力", icon: Globe },
  { id: "nav", label: "导航配置", icon: PanelLeft },
  { id: "sessions", label: "会话控制台", icon: Activity },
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
        <div className="mb-6 flex items-center gap-2 px-2 text-sm font-semibold"><ShieldCheck size={18} />{isAdmin ? "运营中心" : "会话控制台"}</div>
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

// 每个页签按需加载：运营中心任一页签都不该下载其他页签的实现——趋势页背后的 recharts
// 就有 300 KB。加载失败与超时走和路由 chunk 同一条路径（stale-chunk-reload），不另写一套。
function loadSection(exportName: string, load: () => Promise<Record<string, unknown>>) {
  return lazy(() =>
    withChunkLoadTimeout(load().then(requireChunkModule), exportName).then((module) => ({
      default: module[exportName] as ComponentType<Record<string, unknown>>,
    })),
  )
}

const AdminOverviewSection = loadSection("AdminOverviewPage", () => import("./AdminOverviewPage"))
const AdminTrendsSection = loadSection("AdminTrendsPage", () => import("./AdminTrendsPage"))
const ModelConfigSection = loadSection("ModelConfigPanel", () => import("@/components/settings/ModelConfigPanel"))
const PlatformEnvSection = loadSection("PlatformEnvPanel", () => import("@/components/settings/EnvBucketsPanel"))
const SandboxLimitsSection = loadSection("SandboxLimitsPanel", () => import("@/components/settings/RuntimePanel"))
const NavConfigSection = loadSection("NavConfigPanel", () => import("@/components/settings/NavConfigPanel"))
const WebAccessSection = loadSection("WebAccessCard", () => import("@/components/settings/WebAccessCard"))
const AsrSection = loadSection("AsrCard", () => import("@/components/settings/AsrCard"))
const SentrySection = loadSection("SentryCard", () => import("@/components/settings/SentryCard"))
const SiteVisitsSection = loadSection("SiteVisitsCard", () => import("@/components/settings/SiteVisitsCard"))
const SessionsConsoleSection = loadSection("SessionsConsolePage", () => import("./SessionsConsolePage"))
const OpsDashboardSection = loadSection("OpsDashboard", () => import("@/components/admin/OpsDashboard"))

function SectionContent({ section }: { section: Section }) {
  const [shown, setShown] = useState(section)
  // 目标页签的 chunk 就绪前继续显示已显示的那个页签，切换时不出现空白闪烁；
  // 只有首次深链（没有旧内容）才用骨架。和路由过渡同一套行为，见 CLAUDE.md 首屏与切换连续性。
  return <Suspense fallback={shown === section ? <SectionSkeleton /> : sectionPanel(shown)}><SectionCommit section={section} onReady={setShown} /></Suspense>
}

/** 页面渲染成功（Suspense 已就绪）之后 effect 才会跑，所以这里可以把「已显示」推到目标页签。 */
function SectionCommit({ section, onReady }: { section: Section; onReady: (section: Section) => void }) {
  useEffect(() => { onReady(section) }, [section, onReady])
  return <>{sectionPanel(section)}</>
}

function sectionPanel(section: Section) {
  if (section === "overview") return <AdminOverviewSection />
  if (section === "trends") return <AdminTrendsSection />
  if (section === "models") return <ModelConfigSection compactAtAdmin />
  if (section === "sessions") return <SessionsConsoleSection />
  if (section === "env") return <div className="mx-auto max-w-3xl p-4"><PlatformEnvSection active /></div>
  if (section === "runtime") return <div className="mx-auto max-w-3xl p-4"><SandboxLimitsSection /></div>
  if (section === "capabilities") return <div className="mx-auto max-w-3xl space-y-4 p-4"><WebAccessSection /><AsrSection /><SentrySection /><SiteVisitsSection /></div>
  if (section === "nav") return <div className="mx-auto max-w-3xl p-6"><NavConfigSection /></div>
  if (section === "insights") return <OpsDashboardSection />
  return <AdminsPanel />
}

function SectionSkeleton() { return <div className="p-4 sm:p-6 lg:p-8"><div className="h-72 animate-pulse rounded-xl bg-[hsl(var(--muted)/0.45)]" /></div> }

function AdminsPanel() {
  const query = useQuery({ queryKey: ["admin-list"], queryFn: () => apiFetch<{ items: Array<{ user_id: string; username: string | null; display_name: string | null; source: string; created_at: string }> }>("/api/admin/admins") })
  const sourceLabels: Record<string, string> = { bootstrap: "首次管理员", oauth: "组织管理员", env: "环境配置", manual: "手动授予" }
  return <div className="mx-auto max-w-3xl space-y-4 p-6"><div><h2 className="text-lg font-semibold">管理员权限</h2><p className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">拥有平台配置和运行会话管理权限的账号。</p></div>{query.isPending ? <p className="text-sm text-muted-foreground">加载中…</p> : <div className="divide-y rounded-lg border border-[hsl(var(--border))]">{query.data?.items.map((item) => <div key={item.user_id} className="flex items-center justify-between px-4 py-3 text-sm"><span>{item.display_name || item.username || "管理员账号"}</span><span className="text-xs text-[hsl(var(--muted-foreground))]">{sourceLabels[item.source] ?? "管理员权限"}</span></div>)}</div>}</div>
}
