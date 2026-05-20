import {
  ChatView,
  sessionsApi,
  solutionsApi,
  useSessionStore,
} from "@blade-hq/agent-kit"
import type { BizRole, SessionInfo, Solution } from "@blade-hq/agent-kit"
import { useQuery } from "@tanstack/react-query"
import {
  ChevronRight,
  FolderTree,
  MessageSquare,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightOpen,
  Plus,
  RefreshCw,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  type ImperativePanelHandle,
  Panel,
  PanelGroup,
  PanelResizeHandle,
} from "react-resizable-panels"
import { cn } from "@/lib/utils"
import { BizRoleSelectDialog } from "@/components/session/BizRoleSelectDialog"
import {
  type IntegrationConfig,
  type NavGroup,
  type NavItem,
  parseIntegrationTarget,
  parseWorkspaceNav,
  type WorkspaceNav,
} from "./blade-coa-nav"

type BladeCoaLayoutProps = {
  sessionId: string
  solution: Solution
}

type NavState =
  | { kind: "loading" }
  | { kind: "ready"; nav: WorkspaceNav }
  | { kind: "error"; errors: string[] }

export function BladeCoaLayout({ sessionId, solution }: BladeCoaLayoutProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const sessions = useSessionStore((state) => state.sessions)
  const fetchSessions = useSessionStore((state) => state.fetchSessions)
  const registerCreatedSession = useSessionStore((state) => state.registerCreatedSession)
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const [navCollapsed, setNavCollapsed] = useState(false)
  const [roleChoices, setRoleChoices] = useState<BizRole[] | null>(null)
  const navPanelRef = useRef<ImperativePanelHandle>(null)
  const [, navigate] = useLocation()

  useEffect(() => {
    if (activeSessionId !== sessionId) {
      setActiveSession(sessionId)
    }
  }, [activeSessionId, sessionId, setActiveSession])

  useEffect(() => {
    void fetchSessions().catch(() => {})
  }, [fetchSessions])

  useEffect(() => {
    const panel = navPanelRef.current
    if (!panel) return
    if (navCollapsed) {
      panel.collapse()
    } else if (panel.isCollapsed()) {
      panel.expand(18)
    }
  }, [navCollapsed])

  const navQuery = useQuery({
    queryKey: ["solution-workspace-nav", solution.id],
    queryFn: async () => {
      const raw = await solutionsApi.fetchSolutionFile(solution.id, getNavigationPath(solution))
      const parsed = JSON.parse(raw) as unknown
      const { nav, errors } = parseWorkspaceNav(parsed)
      if (!nav) {
        throw new Error(errors.join("；") || "导航配置解析失败")
      }
      return mergeManifestIntegrations(nav, solution)
    },
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  })

  const navState: NavState = navQuery.isLoading
    ? { kind: "loading" }
    : navQuery.isError
      ? { kind: "error", errors: [(navQuery.error as Error).message] }
      : navQuery.data
        ? { kind: "ready", nav: navQuery.data }
        : { kind: "loading" }
  const [activeItem, setActiveItem] = useState<{ label: string; url: string } | null>(null)
  const defaultItem = useMemo(
    () => (navState.kind === "ready" ? firstIntegrationItem(navState.nav) : null),
    [navState],
  )
  const iframeUrl = activeItem?.url ?? defaultItem?.url ?? "about:blank"
  const iframeTitle = activeItem?.label ?? defaultItem?.label ?? solution.name
  const solutionSessions = useMemo(
    () => sessions.filter((session) => session.solution_id === solution.id),
    [sessions, solution.id],
  )

  const openSession = (targetSessionId: string) => {
    if (targetSessionId === sessionId) return
    setActiveSession(targetSessionId)
    navigate(`/sol/${solution.id}/sess/${targetSessionId}`)
  }

  const createSolutionSession = async (bizRoleId?: string | null) => {
    const resolvedBizRoleId = bizRoleId ?? null
    if (bizRoleId === undefined) {
      const roles = await solutionsApi.fetchSolutionBizRoles(solution.id)
      if (roles.length === 1) {
        return createSolutionSession(roles[0]?.id ?? null)
      }
      if (roles.length > 1) {
        setRoleChoices(roles)
        return
      }
    }
    const { session_id: nextSessionId } = await sessionsApi.createSessionWithRequest({
      intent: solution.name,
      solution_id: solution.id,
      biz_role_id: resolvedBizRoleId,
    })
    const now = new Date().toISOString()
    registerCreatedSession({
      id: nextSessionId,
      intent: solution.name,
      status: "created",
      created_at: now,
      updated_at: now,
      solution_id: solution.id,
      biz_role_id: resolvedBizRoleId,
      solution,
    })
    openSession(nextSessionId)
    void fetchSessions().catch(() => {})
  }

  if (activeSessionId !== sessionId) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <p>加载会话中...</p>
      </div>
    )
  }

  return (
    <div className="flex h-screen min-h-0 bg-[hsl(var(--background))]">
      <PanelGroup direction="horizontal" className="h-full">
        <Panel
          ref={navPanelRef}
          defaultSize={18}
          minSize={14}
          maxSize={28}
          collapsedSize={3}
          collapsible
          onCollapse={() => setNavCollapsed(true)}
          onExpand={() => setNavCollapsed(false)}
        >
          {navCollapsed ? (
            <CollapsedNavRail onExpand={() => setNavCollapsed(false)} />
          ) : (
            <BladeCoaNavPanel
              solutionName={solution.name}
              navState={navState}
              activeLabel={iframeTitle}
              sessions={solutionSessions}
              currentSessionId={sessionId}
              onRefresh={() => void navQuery.refetch()}
              onOpen={(item) => setActiveItem(item)}
              onOpenSession={openSession}
              onCreateSession={() => void createSolutionSession()}
              onCollapse={() => setNavCollapsed(true)}
            />
          )}
        </Panel>
        <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors hover:bg-[hsl(var(--ring)/0.6)]" />
        <Panel defaultSize={57} minSize={36}>
          <BladeCoaFrame title={iframeTitle} url={iframeUrl} />
        </Panel>
        <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors hover:bg-[hsl(var(--ring)/0.6)]" />
        <Panel defaultSize={25} minSize={22} maxSize={38}>
          <aside className="flex h-full min-h-0 flex-col border-l border-[hsl(var(--border))] bg-[hsl(var(--card))]">
            <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[hsl(var(--border))] px-3 text-sm font-medium">
              <PanelRightOpen size={15} className="text-[hsl(var(--muted-foreground))]" />
              对话
            </div>
            <ChatView sessionId={sessionId} />
          </aside>
        </Panel>
      </PanelGroup>
      {roleChoices ? (
        <BizRoleSelectDialog
          roles={roleChoices}
          onClose={() => setRoleChoices(null)}
          onSelect={(bizRoleId) => {
            setRoleChoices(null)
            void createSolutionSession(bizRoleId)
          }}
        />
      ) : null}
    </div>
  )
}

function BladeCoaNavPanel({
  solutionName,
  navState,
  activeLabel,
  sessions,
  currentSessionId,
  onRefresh,
  onOpen,
  onOpenSession,
  onCreateSession,
  onCollapse,
}: {
  solutionName: string
  navState: NavState
  activeLabel: string
  sessions: SessionInfo[]
  currentSessionId: string
  onRefresh: () => void
  onOpen: (item: { label: string; url: string }) => void
  onOpenSession: (sessionId: string) => void
  onCreateSession: () => void
  onCollapse: () => void
}) {
  return (
    <nav className="relative flex h-full min-h-0 flex-col bg-[hsl(var(--card))]">
      <div className="border-b border-[hsl(var(--border))] px-3 py-3">
        <div className="truncate text-sm font-semibold text-[hsl(var(--foreground))]">
          {solutionName}
        </div>
      </div>
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-3 py-2">
        <div className="flex items-center gap-2 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          <FolderTree size={12} />
          工作台
        </div>
        <button
          type="button"
          onClick={onRefresh}
          className="rounded-md p-1 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          title="刷新导航"
        >
          <RefreshCw size={13} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {navState.kind === "loading" ? (
          <PanelMessage text="加载导航中..." />
        ) : navState.kind === "error" ? (
          <NavError errors={navState.errors} />
        ) : (
          <div className="space-y-1">
            {navState.nav.groups.map((group) => (
              <NavGroupView
                key={group.id}
                group={group}
                integrations={navState.nav.integrations}
                activeLabel={activeLabel}
                onOpen={onOpen}
              />
            ))}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1 border-t border-[hsl(var(--border))] px-2 py-2">
        <SessionMenu
          sessions={sessions}
          currentSessionId={currentSessionId}
          onOpenSession={onOpenSession}
          onCreateSession={onCreateSession}
        />
        <button
          type="button"
          onClick={onCollapse}
          className="shrink-0 rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          title="折叠导航栏"
        >
          <PanelLeftClose size={14} />
        </button>
      </div>
    </nav>
  )
}

function CollapsedNavRail({ onExpand }: { onExpand: () => void }) {
  return (
    <div className="flex h-full min-h-0 flex-col items-center border-r border-[hsl(var(--border))] bg-[hsl(var(--card))] py-2">
      <div className="mt-1 text-[10px] font-medium tracking-[0.16em] text-[hsl(var(--muted-foreground))] [writing-mode:vertical-rl]">
        工作台
      </div>
      <div className="flex-1" />
      <button
        type="button"
        onClick={onExpand}
        className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        title="展开导航栏"
      >
        <PanelLeftOpen size={15} />
      </button>
    </div>
  )
}

function SessionMenu({
  sessions,
  currentSessionId,
  onOpenSession,
  onCreateSession,
}: {
  sessions: SessionInfo[]
  currentSessionId: string
  onOpenSession: (sessionId: string) => void
  onCreateSession: () => void
}) {
  const [open, setOpen] = useState(false)
  const sortedSessions = useMemo(
    () =>
      [...sessions].sort(
        (a, b) =>
          new Date(b.updated_at || b.created_at).getTime() -
          new Date(a.updated_at || a.created_at).getTime(),
      ),
    [sessions],
  )

  return (
    <div className="relative min-w-0 flex-1">
      {open ? (
        <div className="absolute bottom-full left-0 mb-2 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1 shadow-lg">
          <button
            type="button"
            onClick={() => {
              setOpen(false)
              onCreateSession()
            }}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
          >
            <Plus size={13} />
            新建对话
          </button>
          <div className="my-1 h-px bg-[hsl(var(--border))]" />
          <div className="max-h-52 overflow-y-auto">
            {sortedSessions.length === 0 ? (
              <div className="px-2 py-2 text-xs text-[hsl(var(--muted-foreground))]">
                暂无对话
              </div>
            ) : (
              sortedSessions.map((session) => (
                <button
                  key={session.id}
                  type="button"
                  onClick={() => {
                    setOpen(false)
                    onOpenSession(session.id)
                  }}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--accent))]",
                    session.id === currentSessionId
                      ? "text-[hsl(var(--foreground))]"
                      : "text-[hsl(var(--muted-foreground))]",
                  )}
                >
                  <MessageSquare size={12} className="shrink-0" />
                  <span className="min-w-0 flex-1 truncate">
                    {session.intent?.trim() || session.id}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
      >
        <span className="flex min-w-0 items-center gap-2">
          <MessageSquare size={13} />
          <span className="truncate">对话</span>
        </span>
        <MoreHorizontal size={14} />
      </button>
    </div>
  )
}

function NavGroupView({
  group,
  integrations,
  activeLabel,
  onOpen,
}: {
  group: NavGroup
  integrations: Record<string, IntegrationConfig>
  activeLabel: string
  onOpen: (item: { label: string; url: string }) => void
}) {
  const [open, setOpen] = useState(group.defaultOpen ?? true)
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs font-medium text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))]"
      >
        <ChevronRight
          size={12}
          className={cn("shrink-0 transition-transform", open && "rotate-90")}
        />
        <span className="truncate">{group.label}</span>
      </button>
      {open ? (
        <div className="ml-4 mt-0.5 space-y-0.5 border-l border-[hsl(var(--border))] pl-2">
          {group.items.map((item, index) => {
            const url = resolveNavItemUrl(item, integrations)
            const active = activeLabel === item.label
            return (
              <button
                key={`${group.id}-${item.label}-${item.target}-${index}`}
                type="button"
                disabled={!url}
                onClick={() => url && onOpen({ label: item.label, url })}
                className={cn(
                  "block w-full truncate rounded-md px-2 py-1 text-left text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                  active
                    ? "bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
                )}
              >
                {item.label}
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function BladeCoaFrame({ title, url }: { title: string; url: string }) {
  return (
    <main className="flex h-full min-h-0 flex-col bg-[hsl(var(--background))]">
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3">
        <div className="truncate text-sm font-medium text-[hsl(var(--foreground))]">{title}</div>
      </div>
      <iframe
        key={url}
        src={url}
        title={title}
        className="min-h-0 flex-1 border-0 bg-white"
      />
    </main>
  )
}

function PanelMessage({ text }: { text: string }) {
  return <div className="px-2 py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">{text}</div>
}

function NavError({ errors }: { errors: string[] }) {
  return (
    <div className="space-y-1 rounded-md border border-[hsl(var(--destructive))/30] bg-[hsl(var(--destructive))/5] px-3 py-2 text-xs text-[hsl(var(--destructive))]">
      <div className="font-medium">导航配置加载失败</div>
      {errors.map((error, index) => (
        <div key={`${error}-${index}`} className="leading-relaxed">
          {error}
        </div>
      ))}
    </div>
  )
}

function firstIntegrationItem(nav: WorkspaceNav): { label: string; url: string } | null {
  for (const group of nav.groups) {
    for (const item of group.items) {
      const url = resolveNavItemUrl(item, nav.integrations)
      if (url) {
        return { label: item.label, url }
      }
    }
  }
  const firstIntegration = Object.values(nav.integrations)[0]
  return firstIntegration ? { label: "工作台", url: firstIntegration.baseUrl } : null
}

function resolveNavItemUrl(
  item: NavItem,
  integrations: Record<string, IntegrationConfig>,
): string | null {
  const parsed = parseIntegrationTarget(item.target)
  if (!parsed) return null
  const integration = integrations[parsed.integrationId]
  if (!integration) return null
  return joinUrl(integration.baseUrl, parsed.path)
}

function joinUrl(base: string, path: string): string {
  const trimmedBase = base.endsWith("/") ? base.slice(0, -1) : base
  if (!path) return `${trimmedBase}/`
  const leading = path.startsWith("/") ? path : `/${path}`
  return trimmedBase + leading
}

function getNavigationPath(solution: Solution): string {
  const data = solution.data
  if (!data || typeof data !== "object" || Array.isArray(data)) return "workspace-nav.json"
  const navigation = data.navigation
  if (!navigation || typeof navigation !== "object" || Array.isArray(navigation)) {
    return "workspace-nav.json"
  }
  return stringValue((navigation as Record<string, unknown>).path) ?? "workspace-nav.json"
}

function mergeManifestIntegrations(nav: WorkspaceNav, solution: Solution): WorkspaceNav {
  const data = solution.data
  const integrations =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>).integrations
      : null
  if (!integrations || typeof integrations !== "object" || Array.isArray(integrations)) return nav
  const nextIntegrations = { ...nav.integrations }
  for (const [id, value] of Object.entries(integrations)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue
    const source = value as Record<string, unknown>
    const baseUrl =
      stringValue(source.baseUrl) ??
      stringValue(source.base_url) ??
      stringValue(source.fallbackBaseUrl) ??
      stringValue(source.fallback_base_url)
    if (!baseUrl) continue
    const bridge = normalizeBridge(source.bridge)
    nextIntegrations[id] = { baseUrl, bridge }
  }
  return { ...nav, integrations: nextIntegrations }
}

function normalizeBridge(value: unknown): IntegrationConfig["bridge"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const source = value as Record<string, unknown>
  const allowedOrigin =
    stringValue(source.allowedOrigin) ??
    stringValue(source.allowed_origin) ??
    stringValue(source.fallbackAllowedOrigin) ??
    stringValue(source.fallback_allowed_origin) ??
    ""
  const capabilities = Array.isArray(source.capabilities)
    ? source.capabilities.filter((item): item is string => typeof item === "string")
    : undefined
  return { allowedOrigin, capabilities }
}

function stringValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.includes("${")) return undefined
  return trimmed
}
