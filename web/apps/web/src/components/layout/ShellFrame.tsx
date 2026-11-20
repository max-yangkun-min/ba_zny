import { useIsMobile } from "@/hooks/use-is-mobile"
import type { ReactNode } from "react"
import { matchRoute, useLocation, useRouter } from "wouter"
import { UnifiedShell } from "./UnifiedShell"

interface ShellRoute {
  path: string
  desktopOnly?: boolean
}

const SHELL_ROUTES: readonly ShellRoute[] = [
  { path: "/", desktopOnly: true },
  { path: "/pack/:name/:component" },
  { path: "/chat", desktopOnly: true },
  { path: "/chat/groups/:groupId" },
  { path: "/chat/:sessionId", desktopOnly: true },
  { path: "/tasks/scheduled/:taskId" },
  { path: "/app-market" },
  { path: "/skills" },
  { path: "/knowledge" },
  { path: "/knowledge/:id" },
  { path: "/connectors" },
]

export function ShellFrame({ children }: { children: ReactNode }) {
  const [path] = useLocation()
  const { parser } = useRouter()
  const isMobile = useIsMobile()
  const route = SHELL_ROUTES.find((item) => matchRoute(parser, item.path, path)[0])
  if (!route || (route.desktopOnly && isMobile)) return children
  return <UnifiedShell>{children}</UnifiedShell>
}
