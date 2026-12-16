import { StyleThemeProvider } from "./components/layout/StyleThemeProvider"
import { usePackProfileSync } from "./agent/hooks/use-pack-profile-sync"
import { useSceneBranding } from "@/hooks/use-scene-branding"
import { usePageViewTracking } from "@/hooks/use-page-view-tracking"
import { useSettingsDialogStore } from "@/components/settings/settings-dialog-store"
import {
  ConnectorActionsProvider,
  type ConnectorActions,
} from "@/agent/components/chat/connector-actions"
import { syncRenderModeFromUrl } from "@/stores/render-mode-store"
import { sessionsApi, useAuthStore, } from "@/agent"
import { DEFAULT_REPLAY_SPEED } from "@blade-hq/agent-client"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useMemo, } from "react"
import { Redirect, Route, Switch, useLocation, useParams, useSearch } from "wouter"
import { WeChatBrowserGuide } from "./components/browser-guard/WeChatBrowserGuide"
import { DesktopTitleBar } from "./components/desktop/DesktopTitleBar"
import { ChatRouteBridge } from "./components/layout/ChatRouteBridge"
import { PageLoadingSkeleton } from "./components/layout/PageLoadingSkeleton"
import { BrandingThemeProvider } from "./components/layout/BrandingThemeProvider"
import { RouteTransition } from "./components/layout/RouteTransition"
import { ShellFrame } from "./components/layout/ShellFrame"
import { UserProfileGate } from "./components/profile/UserProfileOnboarding"
import { useAgentAppearance, usePublicConfigAutoRefresh } from "./agent/api/public-config"
import { getSolutionSessionRoute } from "./components/session/session-list-utils"
import { RechargeDialogHost } from "./components/recharge/RechargeDialogHost"
import { SettingsDialogHost } from "./components/settings/SettingsDialogHost"
import { NetworkStatusBanner } from "./components/layout/NetworkStatusBanner"
import {
  packPageRoute,
  adminPageRoute,
  anonymousSessionPageRoute,
  agentBoardProjectPageRoute,
  agentCliPageRoute,
  appDevPageRoute,
  appsMarketPageRoute,
  chatDevPageRoute,
  chatGroupPageRoute,
  debugLogPageRoute,
  eliteDesignStudioPageRoute,
  feedbackPageRoute,
  gisLandingPageRoute,
  gisSessionPageRoute,
  groupChatPageRoute,
  historyPageRoute,
  knowledgeBasesPageRoute,
  knowledgeBaseDetailPageRoute,
  liteChatPageRoute,
  llmObservationPageRoute,
  memoriesPageRoute,
  openSolutionRoute,
  planDevPageRoute,
  prodAgentPageRoute,
  prodSolutionPageRoute,
  prodUserPageRoute,
  projectEliteDesignStudioPageRoute,
  publishedAppsPageRoute,
  roamPageRoute,
  scheduledTasksPageRoute,
  sessionsConsolePageRoute,
  connectorAuthorizationPageRoute,
  connectorsPageRoute,
  modelSettingsPageRoute,
  skillEditorPageRoute,
  skillTestPageRoute,
  skillsCatalogPageRoute,
  solutionAppCreateRoute,
  solutionAppListRoute,
  solutionEliteDesignStudioPageRoute,
  solutionShellRoute,
  solutionsPageRoute,
  routeElements,
} from "./lib/route-loaders"
import { useAppReady } from "./lib/bootstrap-app"
import { isEmbeddedAuthFrame } from "./lib/embed-auth-wait"
import { solutionIdFromRoute } from "./lib/solution-route"
import { EmbedView } from "./pages/EmbedView"
import { HomePage } from "./pages/HomePage"
import { LoginPage } from "./pages/LoginPage"
import { SharePage } from "./pages/SharePage"

const params = new URLSearchParams(location.search)
const isEmbed = params.get("mode") === "embed"
const embedSessionId = params.get("session_id")

const LEGACY_PROJECT_TAB_PATHS: Record<string, string> = {
  chat: "chat",
  board: "tasks",
  code: "files",
  git: "git",
  publish: "publish",
  service: "publish",
  services: "publish",
}


const SHELL_PAGE_ROUTES = [
  planDevPageRoute,
  chatDevPageRoute,
  liteChatPageRoute,
  projectEliteDesignStudioPageRoute,
  eliteDesignStudioPageRoute,
  solutionEliteDesignStudioPageRoute,
]

const MAIN_PAGE_ROUTES = [
  packPageRoute,
  connectorAuthorizationPageRoute,
  connectorsPageRoute,
  modelSettingsPageRoute,
  sessionsConsolePageRoute,
  memoriesPageRoute,
  feedbackPageRoute,
  publishedAppsPageRoute,
  skillEditorPageRoute,
  prodAgentPageRoute,
  prodUserPageRoute,
  prodSolutionPageRoute,
  appDevPageRoute,
  llmObservationPageRoute,
  adminPageRoute,
  agentCliPageRoute,
  roamPageRoute,
  skillTestPageRoute,
  agentBoardProjectPageRoute,
  historyPageRoute,
  knowledgeBasesPageRoute,
  knowledgeBaseDetailPageRoute,
  solutionsPageRoute,
  scheduledTasksPageRoute,
  skillsCatalogPageRoute,
  appsMarketPageRoute,
  debugLogPageRoute,
  gisSessionPageRoute,
  gisLandingPageRoute,
  openSolutionRoute,
  solutionAppCreateRoute,
  solutionAppListRoute,
  solutionShellRoute,
  chatGroupPageRoute,
  groupChatPageRoute,
]

const PAGE_ROUTES = [anonymousSessionPageRoute, ...SHELL_PAGE_ROUTES, ...MAIN_PAGE_ROUTES]
export function App() {
  usePublicConfigAutoRefresh()
  useSceneBranding()
  const openSettings = useSettingsDialogStore((state) => state.openSettings)
  const connectorActions = useMemo<ConnectorActions>(
    () => ({
      onConnectComputer: () => openSettings("runtime"),
      // 手机与电脑同在「设备与连接」里；手机区块就在添加电脑下面。
      onAddPhone: () => openSettings("runtime"),
    }),
    [openSettings],
  )
  const [pathname] = useLocation()
  const search = useSearch()
  const appReady = useAppReady()
  usePackProfileSync(appReady)
  const user = useAuthStore((s) => s.user)

  const gateMainRoutes = Boolean(user) && !isEmbed
  const styleEnabled = gateMainRoutes && !/^\/(share|anonymous|debug|admin|studio|projects|p|elite-design|plan-dev|chat-dev|lite-chat)(\/|$)/.test(pathname)
  const routeLoaders = gateMainRoutes ? PAGE_ROUTES : [anonymousSessionPageRoute, ...SHELL_PAGE_ROUTES]

  usePageViewTracking()

  useEffect(() => {
    syncRenderModeFromUrl(search)
  }, [search])

  return (
    <BrandingThemeProvider styleEnabled={styleEnabled}>
      <StyleThemeProvider enabled={styleEnabled} />
      <ConnectorActionsProvider value={connectorActions}>
        <WeChatBrowserGuide />
        <NetworkStatusBanner />
        <DesktopTitleBar />
        {appReady ? (
          <RouteTransition loaders={routeLoaders}>
            <Switch>
              <Route path="/share/:token" component={ShareRoute} />
              {routeElements([anonymousSessionPageRoute])}
              {routeElements(SHELL_PAGE_ROUTES)}
              <Route>{() => <MainApp />}</Route>
            </Switch>
          </RouteTransition>
        ) : (
          <AppLoading />
        )}
        <SettingsDialogHost />
        {gateMainRoutes && <RechargeDialogHost key={user?.id} />}
      </ConnectorActionsProvider>
    </BrandingThemeProvider>
  )
}

function RedirectRoute({ to }: { to: string }) {
  return (
    <>
      <Redirect to={to} />
      <PageLoadingSkeleton label="正在加载页面" />
    </>
  )
}

function StudioFallbackRoute() {
  return <RedirectRoute to="/studio/prod_solution" />
}

function ProjectPublishRedirectRoute({ params }: { params: { projectId?: string } }) {
  return <RedirectRoute to={`/p/${params.projectId}/publish`} />
}

function LegacyProjectChatRoute({ params }: { params: Record<string, string | undefined> }) {
  return (
    <RedirectRoute
      to={`/p/${params.projectId}/chat/${params.sessionId}${window.location.search}`}
    />
  )
}

function LegacyProjectTabRoute({ params }: { params: Record<string, string | undefined> }) {
  const tab = LEGACY_PROJECT_TAB_PATHS[params.tab ?? ""] ?? "chat"
  return <RedirectRoute to={`/p/${params.projectId}/${tab}${window.location.search}`} />
}

function LegacyProjectRoute({ params }: { params: { projectId?: string } }) {
  return <RedirectRoute to={`/p/${params.projectId}/chat${window.location.search}`} />
}

function HistoryRedirectRoute() {
  return <RedirectRoute to="/chat" />
}

function ChatProjectRedirectRoute({ params }: { params: { projectId?: string } }) {
  return <RedirectRoute to={`/chat/groups/${params.projectId}${window.location.search}`} />
}


function ShareRoute() {
  const { token } = useParams<{ token: string }>()

  if (!token) {
    return <Redirect to="/chat" />
  }

  return <SharePage token={token} />
}

function MainApp() {
  const { productName } = useAgentAppearance()
  const user = useAuthStore((s) => s.user)
  const [path] = useLocation()
  const loggingOut = useAuthStore((s) => s.loggingOut)
  if (loggingOut) {
    return <output className="flex min-h-screen items-center justify-center text-muted-foreground">正在退出登录…</output>
  }
  if (!user) {
    return <LoginPage />
  }

  if (isEmbed) {
    return <EmbedView sessionId={embedSessionId} />
  }

  const routes = (
    <ShellFrame>
      <Switch>
        {routeElements(MAIN_PAGE_ROUTES)}
        <Route
          path="/sol/:solutionId/sess/:sourceSessionId/replay/new"
          component={SolutionReplayRoute}
        />
        <Route path="/sess/:sourceSessionId/replay/new" component={DefaultReplayRoute} />
        <Route path="/studio" component={StudioFallbackRoute} />
        <Route path="/studio/*" component={StudioFallbackRoute} />
        <Route path="/p/:projectId/service" component={ProjectPublishRedirectRoute} />
        <Route path="/p/:projectId/services" component={ProjectPublishRedirectRoute} />
        <Route path="/agent-board/:projectId/chat/:sessionId" component={LegacyProjectChatRoute} />
        <Route path="/agent-board/:projectId/:tab" component={LegacyProjectTabRoute} />
        <Route path="/agent-board/:projectId" component={LegacyProjectRoute} />
        <Route path="/history" component={HistoryRedirectRoute} />
        <Route path="/chat/projects/:projectId" component={ChatProjectRedirectRoute} />
        <Route path="/chat/:sessionId" component={ChatSessionRoute} />
        <Route path="/chat" component={HomePage} />
        <Route path="/" component={HomePage} />
        <Route component={NotFoundPage} />
      </Switch>
    </ShellFrame>
  )

  if (isProfileOnboardingBypassPath(path)) {
    return routes
  }

  return (
    <UserProfileGate userId={user.id} productName={productName}>
      {routes}
    </UserProfileGate>
  )
}

export function isProfileOnboardingBypassPath(path: string): boolean {
  return (
    path === "/debug" ||
    path.startsWith("/debug/")
  )
}

function ChatSessionRoute() {
  const { sessionId } = useParams<{ sessionId: string }>()

  if (!sessionId) {
    return <Redirect to="/chat" />
  }

  return <ChatRouteBridge sessionId={sessionId} />
}

type ReplaySpeed = 1 | 2 | 5

function SolutionReplayRoute() {
  const { solutionId, sourceSessionId } = useParams<{ solutionId: string; sourceSessionId: string }>()

  if (!sourceSessionId || !solutionId) {
    return <Redirect to="/chat" />
  }

  return (
    <ReplayRouteBridge
      sourceSessionId={sourceSessionId}
      solutionId={solutionIdFromRoute(solutionId)}
    />
  )
}

function DefaultReplayRoute() {
  const { sourceSessionId } = useParams<{ sourceSessionId: string }>()

  if (!sourceSessionId) {
    return <Redirect to="/chat" />
  }

  return <ReplayRouteBridge sourceSessionId={sourceSessionId} />
}

function ReplayRouteBridge({
  sourceSessionId,
  solutionId,
}: {
  sourceSessionId: string
  solutionId?: string
}) {
  const searchString = useSearch()
  const replaySpeed = useMemo(() => getReplaySpeedFromSearch(searchString), [searchString])
  const replayOptions = useMemo(() => {
    const search = new URLSearchParams(searchString)
    return {
      mode: search.get("mode") === "live_tools" ? "live_tools" : "sandbox_files_only",
      preset: search.get("preset") === "technical" ? "technical" : "formal",
    } as const
  }, [searchString])
  const replayRequestId = useMemo(
    () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`,
    [],
  )
  const replaySessionQuery = useQuery({
    queryKey: ["replay-session-from-url", sourceSessionId, replaySpeed, replayOptions, replayRequestId],
    queryFn: () => sessionsApi.startReplaySession(sourceSessionId, replaySpeed, replayOptions),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  })

  if (replaySessionQuery.data) {
    const nextPath = getSolutionSessionRoute(solutionId, replaySessionQuery.data.session_id)
    return (
      <>
        <Redirect to={nextPath} />
        <ReplayStatusCard error={null} />
      </>
    )
  }

  const error =
    replaySessionQuery.error instanceof Error ? replaySessionQuery.error.message : null

  return <ReplayStatusCard error={error} />
}

function ReplayStatusCard({ error }: { error: string | null }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-6 text-foreground">
      <div className="w-full max-w-sm rounded-lg border border-border bg-card p-5 text-center shadow-sm">
        <p className="text-sm font-medium">{error ? "无法创建回放会话" : "正在创建回放会话..."}</p>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">
          {error ?? "系统会根据链接中的原始会话创建新的回放会话。"}
        </p>
        {error ? (
          <button
            type="button"
            onClick={() => {
              window.location.href = "/chat"
            }}
            className="mt-4 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            返回会话列表
          </button>
        ) : null}
      </div>
    </div>
  )
}

function getReplaySpeedFromSearch(searchString: string): ReplaySpeed {
  const speed = new URLSearchParams(searchString).get("speed")
  if (speed === "1" || speed === "2" || speed === "5") {
    return Number(speed) as ReplaySpeed
  }
  return DEFAULT_REPLAY_SPEED
}

function NotFoundPage() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-6 text-foreground">
      <div className="text-center">
        <p className="text-4xl font-bold">404</p>
        <p className="mt-2 text-sm text-muted-foreground">页面不存在</p>
        <a
          href="/chat"
          className="mt-4 inline-block rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          返回首页
        </a>
      </div>
    </div>
  )
}

function AppLoading() {
  return <PageLoadingSkeleton label={isEmbeddedAuthFrame() ? "正在等待授权…" : "正在加载页面"} />
}
