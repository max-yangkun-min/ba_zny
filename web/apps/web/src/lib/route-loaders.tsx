import { PageLoadingSkeleton } from "@/components/layout/PageLoadingSkeleton"
import { requireChunkModule, withChunkLoadTimeout } from "@/lib/stale-chunk-reload"
import type { ComponentType, ReactElement } from "react"
import { useEffect, useState, useSyncExternalStore } from "react"
import { Route, matchRoute, type Parser, type RouteComponentProps } from "wouter"

/**
 * 一个按需加载的页面。
 *
 * `paths` / `component` / `load` 是同一条记录：`<Route>` 用它渲染，意图预热和过渡宿主
 * 用它做匹配。拆成「路由表」和「chunk 映射表」两份写，迟早会有一边漏改——那时表现
 * 不是报错，而是某个页面切换时多等一次网络。
 *
 * 表里的 `import()` 不能换成静态 import：静态 import 会让页面模块（以及它背后的
 * Monaco、xterm、recharts、xyflow 等）重新回到入口的静态依赖图，首页冷启动就得下载
 * 全部页面。模块地址写在源码里，只有「什么时候下载」是这里要表达的信息。
 */
export interface RouteLoader {
  paths: readonly string[]
  component: ComponentType<RouteComponentProps>
  isLoaded: () => boolean
  load: () => Promise<void>
}

function createRouteLoader(
  paths: readonly string[],
  importer: () => Promise<Record<string, unknown>>,
  exportName: string,
): RouteLoader {
  let loaded: ComponentType<RouteComponentProps> | null = null
  let pending: Promise<void> | null = null
  const listeners = new Set<() => void>()

  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const getLoaded = () => loaded
  const isLoaded = () => loaded !== null

  const load = () => {
    if (loaded) return Promise.resolve()
    if (!pending) {
      pending = withChunkLoadTimeout(importer().then(requireChunkModule), paths[0] ?? "")
        .then((module) => {
          const component = module[exportName] as ComponentType<RouteComponentProps>
          loaded = requireChunkModule(component)
          for (const listener of listeners) listener()
        })
        .catch((error: unknown) => {
          pending = null
          throw error
        })
    }
    return pending
  }

  function RouteChunk(props: RouteComponentProps) {
    const Component = useSyncExternalStore(subscribe, getLoaded, getLoaded)
    const [error, setError] = useState<unknown>(null)

    useEffect(() => {
      if (Component || error) return
      let cancelled = false
      void load().catch((cause: unknown) => {
        if (!cancelled) setError(cause)
      })
      return () => {
        cancelled = true
      }
    }, [Component, error])

    if (error) throw error
    if (!Component) return <PageLoadingSkeleton label="正在加载页面" />
    return <Component {...props} />
  }

  return { paths, isLoaded, load, component: RouteChunk }
}

export function matchRouteLoaders(
  parser: Parser,
  loaders: readonly RouteLoader[],
  pathname: string,
): RouteLoader[] {
  const matched = loaders.find((loader) =>
    loader.paths.some((path) => matchRoute(parser, path, pathname)[0]),
  )
  return matched ? [matched] : []
}

export function loadRouteModules(
  parser: Parser,
  loaders: readonly RouteLoader[],
  pathname: string,
): Promise<void> {
  return Promise.all(
    matchRouteLoaders(parser, loaders, pathname).map((loader) => loader.load()),
  ).then(() => undefined)
}

export function routeElements(loaders: readonly RouteLoader[]): ReactElement[] {
  return loaders.flatMap((loader) =>
    loader.paths.map((path) => (
      <Route key={path} path={path} component={loader.component} />
    )),
  )
}

export const eliteDesignStudioPageRoute = createRouteLoader(
  ["/elite-design/:sessionId"],
  () => import("@/pages/EliteDesignStudioPage"), "default",
)

export const solutionEliteDesignStudioPageRoute = createRouteLoader(
  ["/sol/elite-design/sess/:sessionId"],
  () => import("@/pages/EliteDesignStudioPage"), "default",
)

export const projectEliteDesignStudioPageRoute = createRouteLoader(
  ["/p/:projectId/elite-design/:sessionId"],
  () => import("@/pages/EliteDesignStudioPage"), "default",
)

export const planDevPageRoute = createRouteLoader(["/plan-dev"], () => import("@/pages/PlanDevPage"), "PlanDevPage",
)

export const chatDevPageRoute = createRouteLoader(["/chat-dev"], () => import("@/pages/ChatDevPage"), "ChatDevPage",
)

export const liteChatPageRoute = createRouteLoader(["/lite-chat"], () => import("@/pages/LiteChatPage"), "LiteChatPage",
)

export const sessionsConsolePageRoute = createRouteLoader(["/sessions"], () => import("@/pages/SessionsConsolePage"), "SessionsConsolePage",
)

export const memoriesPageRoute = createRouteLoader(["/memories"], () => import("@/pages/MemoriesPage"), "MemoriesPage",
)

export const publishedAppsPageRoute = createRouteLoader(["/apps"], () => import("@/pages/PublishedAppsPage"), "PublishedAppsPage",
)

export const skillEditorPageRoute = createRouteLoader(["/studio/skill-editor"], () => import("@/components/studio/skills/SkillsPage"), "SkillsPage",
)

export const prodAgentPageRoute = createRouteLoader(
  ["/studio/prod_agents/:agentId", "/studio/prod_agents"],
  () => import("@/components/studio/prod-agent/ProdAgentPage"), "ProdAgentPage",
)

export const prodUserPageRoute = createRouteLoader(["/studio/prod_users"], () => import("@/components/studio/prod-user/ProdUserPage"), "ProdUserPage",
)

export const prodSolutionPageRoute = createRouteLoader(
  ["/studio/prod_solution/:prodSolutionId", "/studio/prod_solution"],
  () => import("@/components/studio/prod-solution/ProdSolutionPage"), "ProdSolutionPage",
)

export const appDevPageRoute = createRouteLoader(
  [
    "/studio/app-dev",
    "/projects/new",
    "/projects/templates/:owner/:slug",
    "/projects/templates",
    "/projects/list",
    "/projects",
  ],
  () => import("@/components/studio/app-dev/AppDevPage"), "AppDevPage",
)

export const llmObservationPageRoute = createRouteLoader(["/settings/llm-obs"], () => import("@/components/studio/llm-observation/LLMObservationPage"), "LLMObservationPage",
)

export const adminPageRoute = createRouteLoader(["/admin"], () => import("@/pages/AdminPage"), "AdminPage",
)

export const feedbackPageRoute = createRouteLoader(["/feedback"], () => import("@/pages/FeedbackPage"), "FeedbackPage",
)

export const agentCliPageRoute = createRouteLoader(
  ["/agent-cli/:daemonId/:runtimeId", "/agent-cli/:daemonId"],
  () => import("@/pages/AgentCliPage"), "AgentCliPage",
)

export const roamPageRoute = createRouteLoader(["/roam/:daemonId"], () => import("@/pages/RoamPage"), "RoamPage",
)

export const skillTestPageRoute = createRouteLoader(["/skill_test"], () => import("@/pages/SkillTestPage"), "SkillTestPage",
)

export const agentBoardProjectPageRoute = createRouteLoader(
  [
    "/p/:projectId/tasks/:taskId",
    "/p/:projectId/tasks",
    "/p/:projectId/members",
    "/p/:projectId/my-todos",
    "/p/:projectId/chat/:sessionId",
    "/p/:projectId/chat",
    "/p/:projectId/git",
    "/p/:projectId/files",
    "/p/:projectId/publish",
    "/p/:projectId",
  ],
  () => import("@/pages/AgentBoardProjectPage"), "AgentBoardProjectPage",
)

export const historyPageRoute = createRouteLoader(["/history/:sessionId"], () => import("@/pages/HistoryPage"), "HistoryPage",
)

export const solutionsPageRoute = createRouteLoader(["/solutions"], () => import("@/pages/SolutionsPage"), "SolutionsPage",
)

export const scheduledTasksPageRoute = createRouteLoader(["/tasks/scheduled/:taskId"], () => import("@/pages/ScheduledTasksPage"), "ScheduledTaskDetailPage",
)

export const skillsCatalogPageRoute = createRouteLoader(["/skills"], () => import("@/pages/SkillsCatalogPage"), "SkillsCatalogPage",
)

export const appsMarketPageRoute = createRouteLoader(["/app-market"], () => import("@/pages/AppsMarketPage"), "AppsMarketPage",
)

export const debugLogPageRoute = createRouteLoader(["/debug/:sessionId"], () => import("@/pages/DebugLogPage"), "DebugLogPage",
)

export const gisSessionPageRoute = createRouteLoader(["/gis/:sessionId"], () => import("@/pages/GisPage"), "GisSessionRoute",
)

export const gisLandingPageRoute = createRouteLoader(["/gis"], () => import("@/pages/GisPage"), "GisLandingRoute",
)

export const openSolutionRoute = createRouteLoader(
  ["/open-solution/:solutionId", "/open-solution"],
  () => import("@/pages/OpenSolutionRoute"), "OpenSolutionRoute",
)

export const solutionAppCreateRoute = createRouteLoader(["/sol/:solutionId/new"], () => import("@/layouts/solution-app/SolutionAppLayout"), "SolutionAppCreateRoute",
)

export const solutionAppListRoute = createRouteLoader(["/sol/:solutionId"], () => import("@/layouts/solution-app/SolutionAppLayout"), "SolutionAppListRoute",
)

export const solutionShellRoute = createRouteLoader(["/sol/:solutionId/sess/:sessionId"], () => import("@/layouts/SolutionShell"), "SolutionShell",
)

export const chatGroupPageRoute = createRouteLoader(["/chat/groups/:groupId"], () => import("@/pages/ChatGroupPage"), "ChatGroupPage",
)

export const groupChatPageRoute = createRouteLoader(
  ["/group-chat/:roomId", "/group-chat"],
  () => import("@/pages/GroupChatPage"), "GroupChatPage",
)

export const anonymousSessionPageRoute = createRouteLoader(
  ["/anonymous/:sessionId"],
  () => import("../pages/AnonymousSessionPage"),
  "AnonymousSessionPage",
)

export const connectorAuthorizationPageRoute = createRouteLoader(["/connector-auth/:name"], () => import("@/pages/ConnectorAuthorizationPage"), "ConnectorAuthorizationPage")

export const connectorsPageRoute = createRouteLoader(["/connectors"], () => import("@/pages/ConnectorsPage"), "ConnectorsPage")

export const modelSettingsPageRoute = createRouteLoader(
  ["/settings/models/:providerId"],
  () => import("@/pages/ModelSettingsPage"),
  "default",
)

export const knowledgeBasesPageRoute = createRouteLoader(["/knowledge"], () => import("@/pages/KnowledgeBasesPage"), "KnowledgeBasesPage",
)

export const knowledgeBaseDetailPageRoute = createRouteLoader(["/knowledge/:id"], () => import("@/pages/KnowledgeBaseDetailPage"), "KnowledgeBaseDetailPage",
)

export const packPageRoute = createRouteLoader(["/pack/:name/:component"], () => import("@/pages/PackPage"), "PackPage")
