import { useAuthStore } from "@/agent"
import { apiFetch } from "@/agent/api/client"
import { requireChunkModule, withChunkLoadTimeout } from "@/lib/stale-chunk-reload"
import { ShieldCheck, Users, Bot, Variable, Server, Globe, Activity, ArrowLeft, LayoutDashboard, TrendingUp, MessageSquareWarning, Megaphone, Palette, HardDrive, BookOpen, ClipboardList, Wallet, Wrench } from "lucide-react"
import { lazy, Suspense, useEffect, useState, type ComponentType } from "react"
import { useQuery } from "@tanstack/react-query"
import { Button } from "@blade-hq/ui/composites/button"
import { OptionSelect } from "@/components/settings/OptionSelect"
import { queryKeys } from "@/lib/query-keys"
import { useLocation, useSearch } from "wouter"

type Section = "overview" | "trends" | "models" | "env" | "runtime" | "runtime-ops" | "capabilities" | "notice" | "recharge" | "unit" | "sessions" | "storage" | "admins" | "ops" | "insights" | "feedback" | "cases" | "onboarding"

const sections: Array<{ id: Section; label: string; icon: typeof Bot }> = [
  { id: "overview", label: "总览", icon: LayoutDashboard },
  { id: "trends", label: "趋势", icon: TrendingUp },
  { id: "models", label: "模型与服务", icon: Bot },
  { id: "env", label: "平台环境变量", icon: Variable },
  { id: "runtime", label: "会话并发", icon: Server },
  { id: "runtime-ops", label: "运行运维", icon: Wrench },
  { id: "capabilities", label: "平台能力", icon: Globe },
  { id: "unit", label: "单位定制", icon: Palette },
  { id: "onboarding", label: "欢迎问卷", icon: ClipboardList },
  { id: "notice", label: "通知配置", icon: Megaphone },
  { id: "recharge", label: "充值配置", icon: Wallet },
  { id: "sessions", label: "会话控制台", icon: Activity },
  { id: "storage", label: "存储治理", icon: HardDrive },
  { id: "admins", label: "管理员权限", icon: Users },
  { id: "feedback", label: "用户反馈", icon: MessageSquareWarning },
  { id: "cases", label: "案例库", icon: BookOpen },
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
    <div className="flex min-h-screen bg-background text-foreground">
      <aside className="hidden w-60 shrink-0 border-r border-border bg-card p-4 sm:block">
        <div className="mb-6 flex items-center gap-2 px-2 text-sm font-semibold"><ShieldCheck size={18} />{isAdmin ? "运营中心" : "会话控制台"}</div>
        <nav className="space-y-1">
          {visibleSections.map(({ id, label, icon: Icon }) => (
            <Button key={id} type="button" onClick={() => navigate(`/admin?tab=${id}`)} className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm ${section === id ? "bg-accent" : "text-muted-foreground hover:bg-accent/60"}`}>
              <Icon size={15} />{label}
            </Button>
          ))}
        </nav>
      </aside>
      <main className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 flex h-12 items-center gap-3 border-b border-border bg-background/96 px-4 backdrop-blur">
          <Button type="button" onClick={() => navigate("/chat")} className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"><ArrowLeft size={16} aria-hidden="true" />返回首页</Button>
          <h1 className="text-base font-semibold">{sections.find((item) => item.id === section)?.label}</h1>
          {isAdmin ? <span className="ml-auto flex items-center gap-1 text-xs text-muted-foreground"><ShieldCheck size={14} />仅管理员可见</span> : null}
        </header>
        <div className="border-b border-border p-2 sm:hidden"><OptionSelect aria-label="切换页面" value={section} onValueChange={(value) => navigate(`/admin?tab=${value}`)} options={visibleSections.map((item) => ({ value: item.id, label: item.label }))} className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm dark:bg-card dark:hover:bg-card" itemClassName="text-sm" /></div>
        <SectionContent section={section} />
      </main>
    </div>
  )
}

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
const RuntimeOpsSection = loadSection("RuntimeOpsPanel", () => import("@/components/admin/RuntimeOpsPanel"))
const UnitSection = loadSection("UnitAdminPanel", () => import("@/components/admin/UnitAdminPanel"))
const OnboardingSection = loadSection("OnboardingPanel", () => import("@/components/admin/OnboardingPanel"))
const SiteNoticeSection = loadSection("SiteNoticePanel", () => import("@/components/settings/SiteNoticePanel"))
const RechargeSection = loadSection("RechargeConfigPanel", () => import("@/components/recharge/RechargeConfigPanel"))
const WebAccessSection = loadSection("WebAccessCard", () => import("@/components/settings/WebAccessCard"))
const AsrSection = loadSection("AsrCard", () => import("@/components/settings/AsrCard"))
const SentrySection = loadSection("SentryCard", () => import("@/components/settings/SentryCard"))
const SessionsConsoleSection = loadSection("SessionsConsolePage", () => import("./SessionsConsolePage"))
const StorageSection = loadSection("StorageGovernancePanel", () => import("@/components/admin/StorageGovernancePanel"))
const OpsDashboardSection = loadSection("OpsDashboard", () => import("@/components/admin/OpsDashboard"))
const CaseLibrarySection = loadSection("CaseLibraryPanel", () => import("@/components/admin/CaseLibraryPanel"))
const AdminFeedbackSection = loadSection("AdminFeedbackPanel", () => import("@/components/admin/AdminFeedbackPanel"))

function SectionContent({ section }: { section: Section }) {
  const [shown, setShown] = useState(section)
  return <Suspense fallback={shown === section ? <SectionSkeleton /> : sectionPanel(shown)}><SectionCommit section={section} onReady={setShown} /></Suspense>
}

function SectionCommit({ section, onReady }: { section: Section; onReady: (section: Section) => void }) {
  useEffect(() => { onReady(section) }, [section, onReady])
  return <>{sectionPanel(section)}</>
}

function sectionPanel(section: Section) {
  if (section === "overview") return <AdminOverviewSection />
  if (section === "trends") return <AdminTrendsSection />
  if (section === "models") return <ModelConfigSection compactAtAdmin />
  if (section === "sessions") return <SessionsConsoleSection />
  if (section === "storage") return <StorageSection />
  if (section === "env") return <div className="mx-auto max-w-3xl p-4"><PlatformEnvSection active /></div>
  if (section === "runtime") return <div className="mx-auto max-w-6xl p-4 sm:p-6 lg:p-8"><SandboxLimitsSection /></div>
  if (section === "runtime-ops") return <RuntimeOpsSection />
  if (section === "capabilities") return <div className="mx-auto grid max-w-6xl items-start gap-4 p-4 sm:p-6 lg:p-8 xl:grid-cols-2">
    <WebAccessSection />
    <div className="min-w-0 xl:row-span-2"><AsrSection /></div>
    <SentrySection />
  </div>
  if (section === "unit") return <div className="mx-auto max-w-6xl p-4 sm:p-6 lg:p-8"><UnitSection /></div>
  if (section === "onboarding") return <OnboardingSection />
  if (section === "notice") return <div className="mx-auto max-w-3xl p-6"><SiteNoticeSection /></div>
  if (section === "recharge") return <div className="mx-auto max-w-3xl p-6"><RechargeSection /></div>
  if (section === "insights") return <OpsDashboardSection />
  if (section === "cases") return <div className="mx-auto max-w-6xl p-4 sm:p-6 lg:p-8"><CaseLibrarySection /></div>
  if (section === "feedback") return <AdminFeedbackSection />
  return <AdminsPanel />
}

function SectionSkeleton() { return <div className="p-4 sm:p-6 lg:p-8"><div className="h-72 animate-pulse rounded-xl bg-muted/45" /></div> }

function AdminsPanel() {
  const query = useQuery({ queryKey: queryKeys.admin.admins, queryFn: () => apiFetch<{ items: Array<{ user_id: string; username: string | null; display_name: string | null; source: string; created_at: string }> }>("/api/admin/admins") })
  const sourceLabels: Record<string, string> = { bootstrap: "首次管理员", oauth: "组织管理员", env: "环境配置", manual: "手动授予" }
  return <div className="mx-auto max-w-3xl space-y-4 p-6"><div><h2 className="text-lg font-semibold">管理员权限</h2><p className="mt-1 text-sm text-muted-foreground">拥有平台配置和运行会话管理权限的账号。</p></div>{query.isPending ? <p className="text-sm text-muted-foreground">加载中…</p> : <div className="divide-y rounded-lg border border-border">{query.data?.items.map((item) => <div key={item.user_id} className="flex items-center justify-between px-4 py-3 text-sm"><span>{item.display_name || item.username || "管理员账号"}</span><span className="text-xs text-muted-foreground">{sourceLabels[item.source] ?? "管理员权限"}</span></div>)}</div>}</div>
}
