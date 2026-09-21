import { useSceneBranding } from "@/hooks/use-scene-branding"
import { usePageViewTracking } from "@/hooks/use-page-view-tracking"
import { useSettingsDialogStore } from "@/components/settings/settings-dialog-store"
import {
  ConnectorActionsProvider,
  type ConnectorActions,
} from "@/agent/components/chat/connector-actions"
import { syncRenderModeFromUrl } from "@/stores/render-mode-store"
import { sessionsApi, useAuthStore, useSessionStore } from "@/agent"
import { DEFAULT_REPLAY_SPEED } from "@blade-hq/agent-client"
import { useQuery } from "@tanstack/react-query"
import { useEffect, useMemo, useRef } from "react"
import { Redirect, Route, Switch, useLocation, useParams, useSearch } from "wouter"
import { WeChatBrowserGuide } from "./components/browser-guard/WeChatBrowserGuide"
import { ChatRouteBridge } from "./components/layout/ChatRouteBridge"
import { PageLoadingSkeleton } from "./components/layout/PageLoadingSkeleton"
import { BrandingThemeProvider } from "./components/layout/BrandingThemeProvider"
import { RouteTransition } from "./components/layout/RouteTransition"
import { UserProfileGate } from "./components/profile/UserProfileOnboarding"
import { useAgentAppearance, usePublicConfigAutoRefresh } from "./agent/api/public-config"
import { getSolutionSessionRoute } from "./components/session/session-list-utils"
import { SettingsDialogHost } from "./components/settings/SettingsDialogHost"
import {
  adminPageRoute,
  agentBoardPageRoute,
  agentBoardProjectPageRoute,
  agentCliPageRoute,
  agentMonitorPageRoute,
  appDevPageRoute,
  appMirrorPageRoute,
  appsMarketPageRoute,
  chatDevPageRoute,
  chatGroupPageRoute,
  debugLogPageRoute,
  eliteDesignStudioPageRoute,
  envPageRoute,
  gisLandingPageRoute,
  gisSessionPageRoute,
  groupChatPageRoute,
  historyPageRoute,
  knowledgeBaseDetailPageRoute,
  knowledgeBasesPageRoute,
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
  shipAttackPageRoute,
  skillEditorPageRoute,
  skillTestPageRoute,
  skillsCatalogPageRoute,
  solutionAppCreateRoute,
  solutionAppListRoute,
  solutionEliteDesignStudioPageRoute,
  solutionShellRoute,
  solutionsGeneratePageRoute,
  solutionsPageRoute,
  routeElements,
} from "./lib/route-loaders"
import { useAppReady } from "./lib/bootstrap-app"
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


// 路由表顺序是 `<Switch>` 的匹配顺序。下面的分组只为了摆下夹在中间的重定向，不是
// 匹配规则的一部分，因为模式都带 `$` 锚定、彼此不重叠。
//
// 分组的唯一硬约束：`AppDevPage` 同时服务 `/studio/app-dev` 和 `/projects/*`，必须
// 排在 `/studio/*` 这条兜底重定向之前，否则 `/studio/app-dev` 会被重定向吃掉。
const SHELL_PAGE_ROUTES = [
  planDevPageRoute,
  chatDevPageRoute,
  projectEliteDesignStudioPageRoute,
  eliteDesignStudioPageRoute,
  solutionEliteDesignStudioPageRoute,
]

const MAIN_PAGE_ROUTES = [
  sessionsConsolePageRoute,
  memoriesPageRoute,
  publishedAppsPageRoute,
  skillEditorPageRoute,
  solutionsGeneratePageRoute,
  prodAgentPageRoute,
  prodUserPageRoute,
  prodSolutionPageRoute,
  appDevPageRoute,
  llmObservationPageRoute,
  adminPageRoute,
  agentCliPageRoute,
  roamPageRoute,
  shipAttackPageRoute,
  skillTestPageRoute,
  envPageRoute,
  agentBoardProjectPageRoute,
  agentMonitorPageRoute,
  agentBoardPageRoute,
  historyPageRoute,
  solutionsPageRoute,
  scheduledTasksPageRoute,
  knowledgeBasesPageRoute,
  knowledgeBaseDetailPageRoute,
  skillsCatalogPageRoute,
  appsMarketPageRoute,
  debugLogPageRoute,
  appMirrorPageRoute,
  gisSessionPageRoute,
  gisLandingPageRoute,
  openSolutionRoute,
  solutionAppCreateRoute,
  solutionAppListRoute,
  solutionShellRoute,
  chatGroupPageRoute,
  groupChatPageRoute,
]

// 过渡宿主和意图预热共用的完整表：两层路由都在这一份里，宿主按 pathname 决定要等哪些模块。
const PAGE_ROUTES = [...SHELL_PAGE_ROUTES, ...MAIN_PAGE_ROUTES]
export function App() {
  // 公开配置轮询的唯一入口：定时器是 per-observer 的，只能挂在全站唯一挂载一次的根上。
  usePublicConfigAutoRefresh()
  useSceneBranding()
  const openSettings = useSettingsDialogStore((state) => state.openSettings)
  const connectorActions = useMemo<ConnectorActions>(
    () => ({
      // 「连接电脑」直接落到设置里的「设备与连接」，不去应用市场。
      onConnectComputer: () => openSettings("runtime"),
    }),
    [openSettings],
  )
  const search = useSearch()
  const appReady = useAppReady()
  const user = useAuthStore((s) => s.user)

  // 未登录（或 embed）时内层路由渲染的是登录页/嵌入视图，等页面模块只会白下载：
  // 深链 /admin 会在登录页出现前把 AdminPage 和它背后的 recharts 拉下来。外层路由
  // 与登录状态无关（/plan-dev、/chat-dev、elite-design 未登录也能直接进），照常等。
  const gateMainRoutes = Boolean(user) && !isEmbed
  const routeLoaders = gateMainRoutes ? PAGE_ROUTES : SHELL_PAGE_ROUTES

  // 全站访问统计的唯一入口：首屏加载与客户端导航共用；不等登录 bootstrap，
  // 分享页、登录页这类入口也必须计入。
  usePageViewTracking()

  useEffect(() => {
    syncRenderModeFromUrl(search)
  }, [search])

  return (
    <BrandingThemeProvider>
      {/* 连接器面板里的「连接电脑 / 添加连接器」需要宿主的路由和设置弹窗：面板本身
          在 agent/ 里，扩展也编译同一份代码但既没有这些路由也没有这个弹窗。挂在这里，
          首页、对话页、移动端共用同一套动作。 */}
      <ConnectorActionsProvider value={connectorActions}>
        {/* 挂在路由外层,分享页等所有入口都能提示换用 Chrome / Edge */}
        <WeChatBrowserGuide />
        {appReady ? (
          <RouteTransition loaders={routeLoaders}>
            <Switch>
              <Route path="/share/:token" component={ShareRoute} />
              {routeElements(SHELL_PAGE_ROUTES)}
              <Route>{() => <MainApp />}</Route>
            </Switch>
          </RouteTransition>
        ) : (
          <AppLoading />
        )}
        {/* 路由外层：首页、对话页、移动端抽屉等各种入口共用同一个设置弹窗实例。 */}
        <SettingsDialogHost />
      </ConnectorActionsProvider>
    </BrandingThemeProvider>
  )
}

/**
 * 重定向路由自己渲染不出内容（wouter 的 `<Redirect>` 返回 null）。骨架留在原地，
 * 否则等待跳转目标的 chunk 期间整屏是空白——「深链首次访问无旧内容时用骨架」这条
 * 就是在这里被满足的。`Redirect` 是挂载时跳一次，反复重渲染不会重复跳。
 */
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

// 保留查询串：blade-os 用 `/?kb=<id>` 跳过来预填 @知识库。
function RootRedirectRoute() {
  return <RedirectRoute to={`/chat${window.location.search}`} />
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
  const previousPathRef = useRef(path)

  useEffect(() => {
    const previousPath = previousPathRef.current
    const wasHome = previousPath === "/" || previousPath === "/chat"
    const wasAdminPage = previousPath === "/admin" || previousPath.startsWith("/admin/")
    const isHome = path === "/" || path === "/chat"
    const isAdminPage = path === "/admin" || path.startsWith("/admin/")
    previousPathRef.current = path
    const shouldReconcileSessions =
      (wasHome && !isHome && !isAdminPage) || (wasAdminPage && !isHome && !isAdminPage)
    if (user && shouldReconcileSessions) {
      // 首页连接时由侧栏负责分页读取；离开首页后，依赖完整 Zustand
      // session store 的页面需要补一次全量对账。管理页只消费自己的
      // 聚合接口，不额外触发聊天会话列表请求。
      void useSessionStore.getState().fetchAllSessions().catch(() => undefined)
    }
  }, [path, user])

  if (!user) {
    return <LoginPage />
  }

  if (isEmbed) {
    return <EmbedView sessionId={embedSessionId} />
  }

  const routes = (
    <Switch>
      {routeElements(MAIN_PAGE_ROUTES)}
      {/* 回放入口按 URL 里的一次性 sourceSessionId 建会话再跳转，没有独立页面模块 */}
      <Route
        path="/sol/:solutionId/sess/:sourceSessionId/replay/new"
        component={SolutionReplayRoute}
      />
      <Route path="/sess/:sourceSessionId/replay/new" component={DefaultReplayRoute} />
      <Route path="/studio" component={StudioFallbackRoute} />
      <Route path="/studio/*" component={StudioFallbackRoute} />
      <Route path="/p/:projectId/service" component={ProjectPublishRedirectRoute} />
      <Route path="/p/:projectId/services" component={ProjectPublishRedirectRoute} />
      {/* 老版项目路由：全部重定向到 /p/:projectId 规范路由，保留 query 参数 */}
      <Route path="/agent-board/:projectId/chat/:sessionId" component={LegacyProjectChatRoute} />
      <Route path="/agent-board/:projectId/:tab" component={LegacyProjectTabRoute} />
      <Route path="/agent-board/:projectId" component={LegacyProjectRoute} />
      <Route path="/history" component={HistoryRedirectRoute} />
      <Route path="/chat/projects/:projectId" component={ChatProjectRedirectRoute} />
      <Route path="/chat/:sessionId" component={ChatSessionRoute} />
      <Route path="/chat" component={HomePage} />
      <Route path="/" component={RootRedirectRoute} />
      <Route component={NotFoundPage} />
    </Switch>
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
    path.startsWith("/debug/") ||
    path === "/app-mirror" ||
    path.startsWith("/app-mirror/")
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
  const replayRequestId = useMemo(
    () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`,
    [],
  )
  const replaySessionQuery = useQuery({
    queryKey: ["replay-session-from-url", sourceSessionId, replaySpeed, replayRequestId],
    queryFn: () => sessionsApi.startReplaySession(sourceSessionId, replaySpeed),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  })

  if (replaySessionQuery.data) {
    const nextPath = getSolutionSessionRoute(solutionId, replaySessionQuery.data.session_id)
    // 目标会话页是懒加载的：跳转期间保留卡片，否则等待它的 chunk 时整屏空白。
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
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))] px-6 text-[hsl(var(--foreground))]">
      <div className="w-full max-w-sm rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-5 text-center shadow-sm">
        <p className="text-sm font-medium">{error ? "无法创建回放会话" : "正在创建回放会话..."}</p>
        <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
          {error ?? "系统会根据链接中的原始会话创建新的回放会话。"}
        </p>
        {error ? (
          <button
            type="button"
            onClick={() => {
              window.location.href = "/chat"
            }}
            className="mt-4 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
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
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))] px-6 text-[hsl(var(--foreground))]">
      <div className="text-center">
        <p className="text-4xl font-bold">404</p>
        <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">页面不存在</p>
        <a
          href="/chat"
          className="mt-4 inline-block rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          返回首页
        </a>
      </div>
    </div>
  )
}

function AppLoading() {
  return <PageLoadingSkeleton label="正在加载页面" />
}
