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
      setCommitted(next)
      return
    }
    let cancelled = false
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
