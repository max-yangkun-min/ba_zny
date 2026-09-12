import { type RouteLoader, loadRouteModules, matchRouteLoaders } from "@/lib/route-loaders"
import {
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
} from "react"
import { Router, useLocation, useRouter, useSearch } from "wouter"
import { PageLoadingSkeleton } from "./PageLoadingSkeleton"

interface CommittedLocation {
  path: string
  search: string
}

const LiveLocationContext = createContext<CommittedLocation | null>(null)

/**
 * 浏览器当前地址（目标 location），不是展示中页面冻结的地址。
 *
 * 展示中的页面用它自己的 location 读参数是对的，但**写**导航时不行：等待新页面期间，
 * 浏览器地址已经是新目标，此时用旧地址拼出来的目标会把用户刚发起的导航覆盖掉。需要在
 * 冻结子树里发起导航的地方用这个 hook 取路径。
 */
export function useLiveLocation(): CommittedLocation {
  const live = useContext(LiveLocationContext)
  const [path] = useLocation()
  const search = useSearch()
  return live ?? { path, search }
}

/**
 * 页面切换的过渡宿主：把自己和内容一起推迟到目标模块就绪再提交。
 *
 * 为什么不是「先渲染新路由，撞上没下载的 chunk 再显示占位」——那样每次切换都会
 * 用整页骨架替换掉用户正在看的页面，侧栏选中态也跟着跳。这里改成：目标 location
 * 进来说明用户的意图，已提交的 location 继续决定渲染什么，模块就绪后一次性提交，
 * 外壳、导航选中态和正文同时换过去。
 *
 * 已提交的 location 通过嵌套 `<Router>` 冻结，不只是一个 `<Switch location>`：
 * 页面内部也会 `useLocation` / `useSearch`（例如顶栏的 `right_panel` 参数），
 * 只冻结匹配不冻结上下文的话，旧页面仍会读到新地址的 query。
 *
 * 目标模块已经加载过时同步提交——返回、前进和只改 query 的导航不该多等一帧。
 */
export function RouteTransition({
  loaders,
  children,
}: {
  loaders: readonly RouteLoader[]
  children: ReactNode
}) {
  const router = useRouter()
  const [livePath, navigate] = useLocation()
  const liveSearch = useSearch()
  const [committed, setCommitted] = useState<CommittedLocation | null>(() =>
    matchRouteLoaders(router.parser, loaders, livePath).every((loader) => loader.isLoaded())
      ? { path: livePath, search: liveSearch }
      : null,
  )

  useLayoutEffect(() => {
    if (committed && committed.path === livePath && committed.search === liveSearch) return
    const next = { path: livePath, search: liveSearch }
    const required = matchRouteLoaders(router.parser, loaders, livePath)
    if (required.every((loader) => loader.isLoaded())) {
      // 同步提交：多等一个微任务就会多出一帧的旧页面。
      setCommitted(next)
      return
    }
    let cancelled = false
    // 加载失败不拦在这里——让新页面挂上去，由 AppCrashBoundary 走既有的报错与
    // 一次刷新保护。卡在上一页会让用户以为点了没反应。
    void loadRouteModules(router.parser, loaders, livePath)
      .catch(() => undefined)
      .then(() => {
        if (!cancelled) setCommitted(next)
      })
    return () => {
      cancelled = true
    }
  }, [committed, loaders, livePath, liveSearch, router.parser])

  const committedPath = committed?.path ?? ""
  const committedSearch = committed?.search ?? ""
  const frozenRouter = useMemo(
    () => ({
      hook: () => [committedPath, navigate] as [string, typeof navigate],
      searchHook: () => committedSearch,
    }),
    [committedPath, committedSearch, navigate],
  )

  // 预热只由确定的用户意图触发。启动时遍历预热等于把按需加载又还原成一次全量下载，
  // 而且会抢首屏的带宽。挂在文档上而不是每个导航项上：侧栏、首页卡片、分享页返回
  // 之类的入口各有各的写法，漏掉一个的表现就是「只有这个链接点起来慢」。
  useEffect(() => {
    const preloadFromAnchor = (event: Event) => {
      const target = event.target
      if (!(target instanceof Element)) return
      const anchor = target.closest("a[href]")
      if (!(anchor instanceof HTMLAnchorElement)) return
      if (anchor.hasAttribute("download")) return
      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return
      void loadRouteModules(router.parser, loaders, url.pathname).catch(() => undefined)
    }

    document.addEventListener("pointerover", preloadFromAnchor, true)
    document.addEventListener("focusin", preloadFromAnchor, true)
    return () => {
      document.removeEventListener("pointerover", preloadFromAnchor, true)
      document.removeEventListener("focusin", preloadFromAnchor, true)
    }
  }, [loaders, router.parser])

  if (!committed) return <PageLoadingSkeleton label="正在加载页面" />
  return (
    <Router {...frozenRouter}>
      <LiveLocationContext.Provider value={{ path: livePath, search: liveSearch }}>
        {children}
      </LiveLocationContext.Provider>
    </Router>
  )
}
