import { useIsMobile } from "@/hooks/use-is-mobile"
import type { ReactNode } from "react"
import { matchRoute, useLocation, useRouter } from "wouter"
import { UnifiedShell } from "./UnifiedShell"

interface ShellRoute {
  path: string
  /** 移动端这页有自己的整页布局（MobileHomePage / MobileChatPage），不套外壳。 */
  desktopOnly?: boolean
}

/**
 * 用左侧栏外壳的页面。外壳挂在路由外层常驻，这些页面之间切换（含会话之间）只换主区，
 * 侧栏不重挂载、不重拉列表。页面自己不再渲染 `UnifiedShell`。
 *
 * 布局要等数据返回才确定的页面（`/sol/.../sess/...` 按 Solution 的布局类型分流）不能进
 * 这张表，由对应布局自己套外壳。
 */
const SHELL_ROUTES: readonly ShellRoute[] = [
  { path: "/chat", desktopOnly: true },
  { path: "/chat/groups/:groupId" },
  { path: "/chat/:sessionId", desktopOnly: true },
  { path: "/scheduled" },
  { path: "/app-market" },
  { path: "/skills" },
  { path: "/knowledge" },
  { path: "/knowledge/:id" },
]

/**
 * 路由外层的外壳宿主：按已提交的路由地址（`RouteTransition` 冻结的 location）同步决定
 * 当前页要不要套外壳。判断在渲染前完成，从外壳页切到非外壳页时新页面只挂载一次，
 * 不会先挂进外壳再挪出来。
 */
export function ShellFrame({ children }: { children: ReactNode }) {
  const [path] = useLocation()
  const { parser } = useRouter()
  const isMobile = useIsMobile()
  const route = SHELL_ROUTES.find((item) => matchRoute(parser, item.path, path)[0])
  if (!route || (route.desktopOnly && isMobile)) return children
  return <UnifiedShell>{children}</UnifiedShell>
}
