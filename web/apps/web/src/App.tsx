import { useSceneBranding } from "@/hooks/use-scene-branding"
import { usePageViewTracking } from "@/hooks/use-page-view-tracking"
import { useConfigStore } from "@/stores/config-store"
import { useSettingsDialogStore } from "@/components/settings/settings-dialog-store"
import {
  ConnectorActionsProvider,
  type ConnectorActions,
} from "@/agent/components/chat/connector-actions"
import { syncRenderModeFromUrl } from "@/stores/render-mode-store"
import { sessionsApi, useAuthStore, useSessionStore } from "@/agent"
import { DEFAULT_REPLAY_SPEED } from "@blade-hq/agent-client"
import { useQuery } from "@tanstack/react-query"
import type { ComponentType } from "react"
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react"
import { Redirect, Route, Switch, useLocation, useParams, useSearch } from "wouter"
import { WeChatBrowserGuide } from "./components/browser-guard/WeChatBrowserGuide"
import { PageLoadingSkeleton } from "./components/layout/PageLoadingSkeleton"
import { UserProfileGate } from "./components/profile/UserProfileOnboarding"
import { getSolutionSessionRoute } from "./components/session/session-list-utils"
import { solutionIdFromRoute } from "./lib/solution-route"
import { HomePageRoute } from "./pages/HomePageRoute"
import { RoamPage } from "./pages/RoamPage"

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

// biome-ignore lint/suspicious/noExplicitAny: ComponentType generic requires any for dynamic module loading
function lazyNamed<TModule extends Record<string, ComponentType<any>>, TName extends keyof TModule>(
  loader: () => Promise<TModule>,
  name: TName,
) {
  return lazy(async () => ({ default: (await loader())[name] }))
}

const ChatRouteBridge = lazyNamed(
  () => import("./components/layout/ChatRouteBridge"),
  "ChatRouteBridge",
)
const ChatGroupPage = lazyNamed(() => import("./pages/ChatGroupPage"), "ChatGroupPage")
const AppMirrorPage = lazyNamed(() => import("./pages/AppMirrorPage"), "AppMirrorPage")
const ChatDevPage = lazyNamed(() => import("./pages/ChatDevPage"), "ChatDevPage")
const EliteDesignStudioPage = lazy(() => import("./pages/EliteDesignStudioPage"))
const DebugLogPage = lazyNamed(() => import("./pages/DebugLogPage"), "DebugLogPage")
const EmbedView = lazyNamed(() => import("./pages/EmbedView"), "EmbedView")
const GisSessionRouteComponent = lazyNamed(() => import("./pages/GisPage"), "GisSessionRoute")
const GisLandingRouteComponent = lazyNamed(() => import("./pages/GisPage"), "GisLandingRoute")
const LoginPage = lazyNamed(() => import("./pages/LoginPage"), "LoginPage")
const SolutionShell = lazyNamed(() => import("./layouts/SolutionShell"), "SolutionShell")
const SolutionAppListRoute = lazyNamed(
  () => import("./layouts/solution-app/SolutionAppLayout"),
  "SolutionAppListRoute",
)
const SolutionAppCreateRoute = lazyNamed(
  () => import("./layouts/solution-app/SolutionAppLayout"),
  "SolutionAppCreateRoute",
)
const OpenSolutionRoute = lazyNamed(
  () => import("./pages/OpenSolutionRoute"),
  "OpenSolutionRoute",
)
const SkillsPage = lazyNamed(
  () => import("./components/studio/skills/SkillsPage"),
  "SkillsPage",
)
const SolutionsGeneratePage = lazyNamed(
  () => import("./components/studio/solutions/SolutionsGeneratePage"),
  "SkillEditorLanding",
)
const ProdSolutionPage = lazyNamed(
  () => import("./components/studio/prod-solution/ProdSolutionPage"),
  "ProdSolutionPage",
)
const ProdAgentPage = lazyNamed(
  () => import("./components/studio/prod-agent/ProdAgentPage"),
  "ProdAgentPage",
)
const ProdUserPage = lazyNamed(
  () => import("./components/studio/prod-user/ProdUserPage"),
  "ProdUserPage",
)
const AppDevPage = lazyNamed(
  () => import("./components/studio/app-dev/AppDevPage"),
  "AppDevPage",
)
const LLMObservationPage = lazyNamed(
  () => import("./components/studio/llm-observation/LLMObservationPage"),
  "LLMObservationPage",
)
const AdminPage = lazyNamed(() => import("./pages/AdminPage"), "AdminPage")
const MemoriesPage = lazyNamed(() => import("./pages/MemoriesPage"), "MemoriesPage")
const SessionsConsolePage = lazyNamed(() => import("./pages/SessionsConsolePage"), "SessionsConsolePage")
const PlanDevPage = lazyNamed(() => import("./pages/PlanDevPage"), "PlanDevPage")
const PublishedAppsPage = lazyNamed(
  () => import("./pages/PublishedAppsPage"),
  "PublishedAppsPage",
)
const SharePage = lazyNamed(() => import("./pages/SharePage"), "SharePage")
const ShipAttackPage = lazyNamed(() => import("./pages/ShipAttackPage"), "ShipAttackPage")
const SolutionsPage = lazyNamed(() => import("./pages/SolutionsPage"), "SolutionsPage")
const ScheduledTasksPage = lazyNamed(
  () => import("./pages/ScheduledTasksPage"),
  "ScheduledTasksPage",
)
const KnowledgeBasesPage = lazyNamed(
  () => import("./pages/KnowledgeBasesPage"),
  "KnowledgeBasesPage",
)
const KnowledgeBaseDetailPage = lazyNamed(
  () => import("./pages/KnowledgeBaseDetailPage"),
  "KnowledgeBaseDetailPage",
)
const SkillsCatalogPage = lazyNamed(
  () => import("./pages/SkillsCatalogPage"),
  "SkillsCatalogPage",
)
const AppsMarketPage = lazyNamed(() => import("./pages/AppsMarketPage"), "AppsMarketPage")
const SkillTestPage = lazyNamed(() => import("./pages/SkillTestPage"), "SkillTestPage")
const EnvPage = lazyNamed(() => import("./pages/EnvPage"), "EnvPage")
const isSharePath = location.pathname.startsWith("/share/")
const AgentBoardPage = lazyNamed(() => import("./pages/AgentBoardPage"), "AgentBoardPage")
const AgentBoardProjectPage = lazyNamed(
  () => import("./pages/AgentBoardProjectPage"),
  "AgentBoardProjectPage",
)
const AgentCliPage = lazyNamed(() => import("./pages/AgentCliPage"), "AgentCliPage")
const AgentMonitorPage = lazyNamed(() => import("./pages/AgentMonitorPage"), "AgentMonitorPage")
const HistoryPage = lazyNamed(() => import("./pages/HistoryPage"), "HistoryPage")
// 设置弹窗的唯一宿主。懒加载避免把设置面板塞进首屏主包；打开时若 chunk 未就绪，
// 入口先把 store 置为 open，宿主挂载后照常按请求的 tab 展开并聚焦。
const SettingsDialogHost = lazyNamed(
  () => import("./components/settings/SettingsDialogHost"),
  "SettingsDialogHost",
)

export function App() {
  useSceneBranding()
  const [, navigate] = useLocation()
  const openSettings = useSettingsDialogStore((state) => state.openSettings)
  const connectorActions = useMemo<ConnectorActions>(
    () => ({
      // 「连接电脑」直接落到设置里的「设备与连接」，不去应用市场。
      onConnectComputer: () => openSettings("runtime"),
      // 添加 / 管理连接器都去应用市场。本期该页仍是应用市场，不声称已有卸载与凭据管理。
      onOpenAppMarket: () => navigate("/app-market"),
    }),
    [navigate, openSettings],
  )
  const search = useSearch()
  const configInitialized = useConfigStore((s) => s.initialized)
  const hydrateFromCookie = useAuthStore((s) => s.hydrateFromCookie)
  const [bootstrapped, setBootstrapped] = useState(false)
  const bootStartedRef = useRef(false)

  // 全站访问统计的唯一入口：首屏加载与客户端导航共用；不等登录 bootstrap，
  // 分享页、登录页这类入口也必须计入。
  usePageViewTracking()

  useEffect(() => {
    syncRenderModeFromUrl(search)
  }, [search])

  useEffect(() => {
    if (!configInitialized || bootStartedRef.current) {
      return
    }
    bootStartedRef.current = true
    let active = true
    if (isSharePath) {
      setBootstrapped(true)
      return () => {
        active = false
      }
    }
    void hydrateFromCookie()
      .then(() => useConfigStore.getState().hydratePersistentDefault())
      .finally(() => {
        if (active) {
          setBootstrapped(true)
        }
      })
    return () => {
      active = false
    }
  }, [configInitialized, hydrateFromCookie])

  return (
    // 连接器面板里的「连接电脑 / 添加连接器」需要宿主的路由和设置弹窗：面板本身
    // 在 agent/ 里，扩展也编译同一份代码，不能反向 import Web 路由。挂在这里，
    // 首页、对话页、移动端共用同一套动作。
    <ConnectorActionsProvider value={connectorActions}>
      {/* 挂在路由外层,分享页等所有入口都能提示换用 Chrome / Edge */}
      <WeChatBrowserGuide />
      {bootstrapped ? (
        <Suspense fallback={<AppLoading />}>
          <Switch>
            <Route path="/share/:token" component={ShareRoute} />
            <Route path="/plan-dev" component={PlanDevPage} />
            <Route path="/chat-dev" component={ChatDevPage} />
            <Route
              path="/p/:projectId/elite-design/:sessionId"
              component={EliteDesignStudioPage}
            />
            <Route path="/elite-design/:sessionId" component={EliteDesignStudioPage} />
            <Route path="/sol/elite-design/sess/:sessionId" component={EliteDesignStudioPage} />
            <Route>{() => <MainApp />}</Route>
          </Switch>
        </Suspense>
      ) : (
        <AppLoading />
      )}
      {/* 路由外层：首页、对话页、移动端抽屉等各种入口共用同一个设置弹窗实例。 */}
      <Suspense fallback={null}>
        <SettingsDialogHost />
      </Suspense>
    </ConnectorActionsProvider>
  )
}

function ShareRoute() {
  const { token } = useParams<{ token: string }>()

  if (!token) {
    return <Redirect to="/chat" />
  }

  return <SharePage token={token} />
}

function MainApp() {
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
      <Route path="/sessions" component={SessionsConsolePage} />
      <Route path="/memories" component={MemoriesPage} />
      <Route path="/apps" component={PublishedAppsPage} />
      <Route path="/studio/skill-editor" component={SkillsPage} />
      <Route path="/studio/solution-generate" component={SolutionsGeneratePage} />
      <Route path="/studio/prod_agents/:agentId" component={ProdAgentPage} />
      <Route path="/studio/prod_agents" component={ProdAgentPage} />
      <Route path="/studio/prod_users" component={ProdUserPage} />
      <Route path="/studio/prod_solution/:prodSolutionId" component={ProdSolutionPage} />
      <Route path="/studio/prod_solution" component={ProdSolutionPage} />
      <Route path="/studio/app-dev" component={AppDevPage} />
      <Route path="/settings/llm-obs" component={LLMObservationPage} />
      <Route path="/admin" component={AdminPage} />
      <Route path="/agent-cli/:daemonId/:runtimeId" component={AgentCliPage} />
      <Route path="/agent-cli/:daemonId" component={AgentCliPage} />
      <Route path="/roam/:daemonId" component={RoamPage} />
      <Route path="/studio">
        <Redirect to="/studio/prod_solution" />
      </Route>
      <Route path="/studio/*">
        <Redirect to="/studio/prod_solution" />
      </Route>
      <Route path="/ship-attack" component={ShipAttackPage} />
      <Route path="/skill_test" component={SkillTestPage} />
      <Route path="/env" component={EnvPage} />
      <Route path="/projects/new" component={AppDevPage} />
      {/* 模板 id 是 BH 下发的不透明键（当前形如 owner/slug），路由只做转运，
          形状真值与验证方法见 server/.../routes/app_dev_templates.py 模块文档字符串 */}
      <Route path="/projects/templates/:owner/:slug" component={AppDevPage} />
      <Route path="/projects/templates" component={AppDevPage} />
      <Route path="/projects/list" component={AppDevPage} />
      <Route path="/projects" component={AppDevPage} />
      <Route path="/p/:projectId/tasks/:taskId" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/tasks" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/members" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/my-todos" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/chat/:sessionId" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/chat" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/git" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/files" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/agent_monitor" component={AgentMonitorPage} />
      <Route path="/p/:projectId/service">
        {(params) => <Redirect to={`/p/${params.projectId}/publish`} />}
      </Route>
      <Route path="/p/:projectId/services">
        {(params) => <Redirect to={`/p/${params.projectId}/publish`} />}
      </Route>
      <Route path="/p/:projectId/publish" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId" component={AgentBoardProjectPage} />
      {/* 老版项目路由：全部重定向到 /p/:projectId 规范路由，保留 query 参数 */}
      <Route path="/agent-board/:projectId/chat/:sessionId">
        {(params) => (
          <Redirect
            to={`/p/${params.projectId}/chat/${params.sessionId}${window.location.search}`}
          />
        )}
      </Route>
      <Route path="/agent-board/:projectId/:tab">
        {(params) => (
          <Redirect
            to={`/p/${params.projectId}/${LEGACY_PROJECT_TAB_PATHS[params.tab ?? ""] ?? "chat"}${window.location.search}`}
          />
        )}
      </Route>
      <Route path="/agent-board/:projectId">
        {(params) => <Redirect to={`/p/${params.projectId}/chat${window.location.search}`} />}
      </Route>
      <Route path="/agent-board" component={AgentBoardPage} />
      <Route path="/history">
        <Redirect to="/chat" />
      </Route>
      <Route path="/history/:sessionId" component={HistoryPage} />
      <Route path="/solutions" component={SolutionsPage} />
      <Route path="/scheduled" component={ScheduledTasksPage} />
      <Route path="/knowledge" component={KnowledgeBasesPage} />
      <Route path="/knowledge/:id" component={KnowledgeBaseDetailPage} />
      <Route path="/skills" component={SkillsCatalogPage} />
      <Route path="/app-market" component={AppsMarketPage} />
      <Route path="/debug/:sessionId" component={DebugLogPage} />
      {/* 「电脑镜像」独立窗口：从 RightPanel 标签页里"拿出来"单独开一个浏览器
          窗口/标签页，可以拖到另一块显示器全屏看，不受聊天侧边栏宽度限制——
          见 AppMirrorPage.tsx 头注释。 */}
      <Route path="/app-mirror/:sessionId" component={AppMirrorPage} />
      <Route path="/gis/:sessionId" component={GisSessionRoute} />
      <Route path="/gis" component={GisLandingRouteComponent} />
      <Route
        path="/sol/:solutionId/sess/:sourceSessionId/replay/new"
        component={SolutionReplayRoute}
      />
      <Route path="/sess/:sourceSessionId/replay/new" component={DefaultReplayRoute} />
      {/* 深链:给 solution_id 即「建会话 + 进对话页」(外部入口/桌面图标用)。
          路径段 = 本地 id;`?id=<org>/<name>` = 从 skill_registry 下载注册后再进。 */}
      <Route path="/open-solution/:solutionId" component={OpenSolutionRoute} />
      <Route path="/open-solution" component={OpenSolutionRoute} />
      <Route path="/sol/:solutionId/new" component={SolutionAppCreateRoute} />
      <Route path="/sol/:solutionId/sess/:sessionId" component={SolutionShell} />
      <Route path="/sol/:solutionId" component={SolutionAppListRoute} />
      <Route path="/chat/groups/:groupId" component={ChatGroupPage} />
      <Route path="/chat/projects/:projectId">
        {(params) => (
          <Redirect to={`/chat/groups/${params.projectId}${window.location.search}`} />
        )}
      </Route>
      <Route path="/chat/:sessionId" component={ChatSessionRoute} />
      <Route path="/chat" component={HomePageRoute} />
      <Route path="/">
        {/* 保留查询串：blade-os 用 `/?kb=<id>` 跳过来预填 @知识库。 */}
        <Redirect to={`/chat${window.location.search}`} />
      </Route>
      <Route component={NotFoundPage} />
    </Switch>
  )

  if (isProfileOnboardingBypassPath(path)) {
    return routes
  }

  return <UserProfileGate userId={user.id}>{routes}</UserProfileGate>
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

function GisSessionRoute() {
  const { sessionId } = useParams<{ sessionId: string }>()

  if (!sessionId) {
    return <Redirect to="/chat" />
  }

  return <GisSessionRouteComponent />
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
    return <Redirect to={nextPath} />
  }

  const error =
    replaySessionQuery.error instanceof Error ? replaySessionQuery.error.message : null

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
