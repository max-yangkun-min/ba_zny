import { useConfigStore } from "@/stores/config-store"
import { sessionsApi, useAuthStore } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import type { ComponentType } from "react"
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from "react"
import { Redirect, Route, Switch, useParams, useSearch } from "wouter"

const params = new URLSearchParams(location.search)
const isEmbed = params.get("mode") === "embed"
const embedSessionId = params.get("session_id")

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
const ChatDevPage = lazyNamed(() => import("./pages/ChatDevPage"), "ChatDevPage")
const DebugLogPage = lazyNamed(() => import("./pages/DebugLogPage"), "DebugLogPage")
const EmbedView = lazyNamed(() => import("./pages/EmbedView"), "EmbedView")
const GisSessionRouteComponent = lazyNamed(() => import("./pages/GisPage"), "GisSessionRoute")
const GisLandingRouteComponent = lazyNamed(() => import("./pages/GisPage"), "GisLandingRoute")
const HomePage = lazyNamed(() => import("./pages/HomePage"), "HomePage")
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
const ProdWorkspacePage = lazyNamed(
  () => import("./components/studio/prod-workspace/ProdWorkspacePage"),
  "ProdWorkspacePage",
)
const VibeCodingPage = lazyNamed(
  () => import("./components/studio/vibe-coding/VibeCodingPage"),
  "VibeCodingPage",
)
const AppDevPage = lazyNamed(
  () => import("./components/studio/app-dev/AppDevPage"),
  "AppDevPage",
)
const LLMObservationPage = lazyNamed(
  () => import("./components/studio/llm-observation/LLMObservationPage"),
  "LLMObservationPage",
)
const MemoriesPage = lazyNamed(() => import("./pages/MemoriesPage"), "MemoriesPage")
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
const SkillTestPage = lazyNamed(() => import("./pages/SkillTestPage"), "SkillTestPage")
const EnvPage = lazyNamed(() => import("./pages/EnvPage"), "EnvPage")
const SoftwareFactoryPage = lazyNamed(
  () => import("./pages/SoftwareFactoryPage"),
  "SoftwareFactoryPage",
)
const SoftwareFactoryDetailPage = lazyNamed(
  () => import("./pages/SoftwareFactoryDetailPage"),
  "SoftwareFactoryDetailPage",
)
const SoftwareFactoryBoardPage = lazyNamed(
  () => import("./pages/SoftwareFactoryBoardPage"),
  "SoftwareFactoryBoardPage",
)
const isSharePath = location.pathname.startsWith("/share/")
const FactoryV2Page = lazyNamed(() => import("./pages/FactoryV2Page"), "FactoryV2Page")
const FactoryV2ProjectPage = lazyNamed(
  () => import("./pages/FactoryV2ProjectPage"),
  "FactoryV2ProjectPage",
)
const AgentBoardPage = lazyNamed(() => import("./pages/AgentBoardPage"), "AgentBoardPage")
const AgentBoardProjectPage = lazyNamed(
  () => import("./pages/AgentBoardProjectPage"),
  "AgentBoardProjectPage",
)
const AgentMonitorPage = lazyNamed(() => import("./pages/AgentMonitorPage"), "AgentMonitorPage")
const HistoryPage = lazyNamed(() => import("./pages/HistoryPage"), "HistoryPage")

export function App() {
  const configInitialized = useConfigStore((s) => s.initialized)
  const hydrateFromCookie = useAuthStore((s) => s.hydrateFromCookie)
  const [bootstrapped, setBootstrapped] = useState(false)
  const bootStartedRef = useRef(false)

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

  if (!bootstrapped) {
    return <AppLoading />
  }

  return (
    <Suspense fallback={<AppLoading />}>
      <Switch>
        <Route path="/share/:token" component={ShareRoute} />
        <Route path="/plan-dev" component={PlanDevPage} />
        <Route path="/chat-dev" component={ChatDevPage} />
        <Route>{() => <MainApp />}</Route>
      </Switch>
    </Suspense>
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

  if (!user) {
    return <LoginPage />
  }

  if (isEmbed) {
    return <EmbedView sessionId={embedSessionId} />
  }

  return (
    <Switch>
      <Route path="/memories" component={MemoriesPage} />
      <Route path="/apps" component={PublishedAppsPage} />
      <Route path="/studio/skill-editor" component={SkillsPage} />
      <Route path="/studio/solution-generate" component={SolutionsGeneratePage} />
      <Route path="/studio/prod_agents/:agentId" component={ProdAgentPage} />
      <Route path="/studio/prod_agents" component={ProdAgentPage} />
      <Route
        path="/studio/prod_workspaces/:workspaceSlug/issue/:issueId"
        component={ProdWorkspaceIssueRoute}
      />
      <Route path="/studio/prod_workspaces">{() => <ProdWorkspacePage />}</Route>
      <Route path="/studio/prod_users" component={ProdUserPage} />
      <Route path="/studio/prod_solution/:prodSolutionId" component={ProdSolutionPage} />
      <Route path="/studio/prod_solution" component={ProdSolutionPage} />
      <Route path="/studio/vibe-coding" component={VibeCodingPage} />
      <Route path="/studio/app-dev" component={AppDevPage} />
      <Route path="/settings/llm-obs" component={LLMObservationPage} />
      <Route path="/studio">
        <Redirect to="/studio/prod_workspaces" />
      </Route>
      <Route path="/studio/*">
        <Redirect to="/studio/prod_workspaces" />
      </Route>
      <Route path="/ship-attack" component={ShipAttackPage} />
      <Route path="/skill_test" component={SkillTestPage} />
      <Route path="/env" component={EnvPage} />
      <Route
        path="/factory/:softwareId/board/:topicKey/:sessionId"
        component={SoftwareFactoryBoardPage}
      />
      <Route path="/factory/:softwareId/board" component={SoftwareFactoryBoardPage} />
      <Route
        path="/factory/:softwareId/topic/:topicKey/:sessionId"
        component={SoftwareFactoryDetailPage}
      />
      <Route path="/factory/:softwareId/topic/:topicKey" component={SoftwareFactoryDetailPage} />
      <Route path="/factory/:softwareId" component={SoftwareFactoryBoardPage} />
      <Route path="/factory" component={SoftwareFactoryPage} />
      <Route path="/factory-v2/:projectId/chat/:sessionId" component={FactoryV2ProjectPage} />
      <Route path="/factory-v2/:projectId/:tab" component={FactoryV2ProjectPage} />
      <Route path="/factory-v2/:projectId" component={FactoryV2ProjectPage} />
      <Route path="/factory-v2" component={FactoryV2Page} />
      <Route path="/projects/new" component={AppDevPage} />
      <Route path="/projects" component={AppDevPage} />
      <Route path="/p/:projectId/tasks/:taskId" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/tasks" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/chat/:sessionId" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/chat" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/git/pulls/:pullNumber/files" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/git/pulls" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/files" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId/agent_monitor" component={AgentMonitorPage} />
      <Route path="/p/:projectId/service">
        {(params) => <Redirect to={`/p/${params.projectId}/publish`} />}
      </Route>
      <Route path="/p/:projectId/services">
        {(params) => <Redirect to={`/p/${params.projectId}/publish`} />}
      </Route>
      <Route path="/p/:projectId/publish" component={AgentBoardProjectPage} />
      <Route path="/p/:projectId">
        {(params) => <Redirect to={`/p/${params.projectId}/chat`} />}
      </Route>
      <Route path="/agent-board/:projectId/chat/:sessionId" component={AgentBoardProjectPage} />
      <Route path="/agent-board/:projectId/:tab" component={AgentBoardProjectPage} />
      <Route path="/agent-board/:projectId" component={AgentBoardProjectPage} />
      <Route path="/agent-board" component={AgentBoardPage} />
      <Route path="/history">
        <Redirect to="/chat" />
      </Route>
      <Route path="/history/:sessionId" component={HistoryPage} />
      <Route path="/solutions" component={SolutionsPage} />
      <Route path="/scheduled" component={ScheduledTasksPage} />
      <Route path="/debug/:sessionId" component={DebugLogPage} />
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
      <Route path="/chat/:sessionId" component={ChatSessionRoute} />
      <Route path="/chat" component={HomePage} />
      <Route path="/">
        <Redirect to="/chat" />
      </Route>
      <Route component={NotFoundPage} />
    </Switch>
  )
}

function ProdWorkspaceIssueRoute() {
  const params = useParams<{ workspaceSlug: string; issueId: string }>()
  if (!params.workspaceSlug || !params.issueId) {
    return <Redirect to="/studio/prod_workspaces" />
  }
  return (
    <ProdWorkspacePage
      workspaceSlug={decodeURIComponent(params.workspaceSlug)}
      issueId={decodeURIComponent(params.issueId)}
    />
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

  return <ReplayRouteBridge sourceSessionId={sourceSessionId} solutionId={solutionId} />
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
    const nextPath = solutionId
      ? `/sol/${solutionId}/sess/${replaySessionQuery.data.session_id}`
      : `/chat/${replaySessionQuery.data.session_id}`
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
  return 1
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
  return (
    <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
      <p>加载页面中...</p>
    </div>
  )
}
