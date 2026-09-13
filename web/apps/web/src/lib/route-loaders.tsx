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
  /** wouter 路径模式。同一页面的多个别名共用一条记录，也共用同一份模块。 */
  paths: readonly string[]
  component: ComponentType<RouteComponentProps>
  /** 模块是否已在内存里——过渡宿主据此同步提交，不再多等一帧。 */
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
      // 取模块对象这一步单独做，导出名在下一跳读：预加载失败被静默刷新兜住时，
      // 动态 import 会 resolve 成 undefined，而 `.then((m) => m.X)` 会抛一个通用
      // TypeError（既不是 chunk 失败、也不可重试）。requireChunkModule 把它翻译成
      // 可识别的加载失败，于是加载状态照旧算「没加载」并能重试。
      //
      // 再加一个上界：半开连接下请求永不 settle 时，重试会复用同一个卡住的 Promise，
      // 没有超时就会一直停在骨架或上一页上。
      pending = withChunkLoadTimeout(importer().then(requireChunkModule), paths[0] ?? "")
        .then((module) => {
          const component = module[exportName] as ComponentType<RouteComponentProps>
          loaded = requireChunkModule(component)
          for (const listener of listeners) listener()
        })
        .catch((error: unknown) => {
          // 成功的模块一直复用；失败清掉 pending，下一次用户意图还能重试。
          pending = null
          throw error
        })
    }
    return pending
  }

  function RouteChunk(props: RouteComponentProps) {
    const Component = useSyncExternalStore(subscribe, getLoaded, getLoaded)
    const [error, setError] = useState<unknown>(null)

    // 正常路径下宿主已经等到模块就绪才提交，这里渲染不到。兜底覆盖宿主被绕过和
    // 加载失败的场景：补一次加载，再失败就把错误交给 AppCrashBoundary 处理——
    // 它认得「旧标签页拉不到新 chunk」，会走一次带防抖的静默刷新，不会死循环。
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

/**
 * pathname 对应的页面模块——**只取第一条命中的记录**，和 `<Switch>` 取第一个匹配
 * 路由是同一个语义。
 *
 * 必须只取第一条：`/sol/elite-design/sess/:id` 同时命中外层路由和
 * `/sol/:solutionId/sess/:sessionId`，全量加载会把外层根本不会渲染的 SolutionShell
 * （外加它背后的 xyflow 一整串）也拉下来，用户白等一次网络。因此这张表的顺序就是
 * `<Switch>` 的渲染顺序：外层路由在前，MainApp 内层路由在后。
 */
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

/** 供过渡宿主和意图预热共用：加载 pathname 需要的模块，已加载的直接复用。 */
export function loadRouteModules(
  parser: Parser,
  loaders: readonly RouteLoader[],
  pathname: string,
): Promise<void> {
  return Promise.all(
    matchRouteLoaders(parser, loaders, pathname).map((loader) => loader.load()),
  ).then(() => undefined)
}

/** 把加载表展开成 `<Route>`，按表里的顺序落进 `<Switch>`。 */
export function routeElements(loaders: readonly RouteLoader[]): ReactElement[] {
  return loaders.flatMap((loader) =>
    loader.paths.map((path) => (
      <Route key={path} path={path} component={loader.component} />
    )),
  )
}

// 外层路由。分享页和开发调试页只有直接访问时才需要，一律按需加载。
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

// 内层路由。首页、对话页、登录页和分享页留在静态入口：它们就是首屏本身，
// 再包一层按需加载只会平白多一次等待。
export const sessionsConsolePageRoute = createRouteLoader(["/sessions"], () => import("@/pages/SessionsConsolePage"), "SessionsConsolePage",
)

export const memoriesPageRoute = createRouteLoader(["/memories"], () => import("@/pages/MemoriesPage"), "MemoriesPage",
)

export const publishedAppsPageRoute = createRouteLoader(["/apps"], () => import("@/pages/PublishedAppsPage"), "PublishedAppsPage",
)

export const skillEditorPageRoute = createRouteLoader(["/studio/skill-editor"], () => import("@/components/studio/skills/SkillsPage"), "SkillsPage",
)

export const solutionsGeneratePageRoute = createRouteLoader(["/studio/solution-generate"], () => import("@/components/studio/solutions/SolutionsGeneratePage"), "SkillEditorLanding",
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

export const agentCliPageRoute = createRouteLoader(
  ["/agent-cli/:daemonId/:runtimeId", "/agent-cli/:daemonId"],
  () => import("@/pages/AgentCliPage"), "AgentCliPage",
)

export const roamPageRoute = createRouteLoader(["/roam/:daemonId"], () => import("@/pages/RoamPage"), "RoamPage",
)

export const shipAttackPageRoute = createRouteLoader(["/ship-attack"], () => import("@/pages/ShipAttackPage"), "ShipAttackPage",
)

export const skillTestPageRoute = createRouteLoader(["/skill_test"], () => import("@/pages/SkillTestPage"), "SkillTestPage",
)

export const envPageRoute = createRouteLoader(["/env"], () => import("@/pages/EnvPage"), "EnvPage",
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

export const agentMonitorPageRoute = createRouteLoader(["/p/:projectId/agent_monitor"], () => import("@/pages/AgentMonitorPage"), "AgentMonitorPage",
)

export const agentBoardPageRoute = createRouteLoader(["/agent-board"], () => import("@/pages/AgentBoardPage"), "AgentBoardPage",
)

export const historyPageRoute = createRouteLoader(["/history/:sessionId"], () => import("@/pages/HistoryPage"), "HistoryPage",
)

export const solutionsPageRoute = createRouteLoader(["/solutions"], () => import("@/pages/SolutionsPage"), "SolutionsPage",
)

export const scheduledTasksPageRoute = createRouteLoader(["/scheduled"], () => import("@/pages/ScheduledTasksPage"), "ScheduledTasksPage",
)

export const knowledgeBasesPageRoute = createRouteLoader(["/knowledge"], () => import("@/pages/KnowledgeBasesPage"), "KnowledgeBasesPage",
)

export const knowledgeBaseDetailPageRoute = createRouteLoader(["/knowledge/:id"], () => import("@/pages/KnowledgeBaseDetailPage"), "KnowledgeBaseDetailPage",
)

export const skillsCatalogPageRoute = createRouteLoader(["/skills"], () => import("@/pages/SkillsCatalogPage"), "SkillsCatalogPage",
)

export const appsMarketPageRoute = createRouteLoader(["/app-market"], () => import("@/pages/AppsMarketPage"), "AppsMarketPage",
)

export const debugLogPageRoute = createRouteLoader(["/debug/:sessionId"], () => import("@/pages/DebugLogPage"), "DebugLogPage",
)

export const appMirrorPageRoute = createRouteLoader(["/app-mirror/:sessionId"], () => import("@/pages/AppMirrorPage"), "AppMirrorPage",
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
