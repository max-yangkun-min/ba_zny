import { useCapabilities } from "@blade-hq/agent-react"
import { useBladeClient } from "@/agent"
import { apiFetch } from "@/agent"
import {
  BROWSER_HEALTH_RETRY_LIMIT,
  browserHealthRetryable,
  browserHealthShowsTab,
  statusOf,
} from "@/components/browser/browser-probe"
import { useQuery } from "@tanstack/react-query"
import { useRef } from "react"

export function useBrowserMirrorAvailable(activeSessionId: string | null | undefined): boolean {
  const client = useBladeClient()
  const capability = useCapabilities(client)
  const presentation = useRef({ client, token: client.token, visible: false })
  if (presentation.current.client !== client || presentation.current.token !== client.token) {
    presentation.current = { client, token: client.token, visible: false }
  }
  // A pending refresh keeps the mounted panel, not an authorization grant.
  // Confirmed denial/failure updates it; actual operations always reach BSS.
  if (capability) presentation.current.visible = capability.status === "known" && capability.capabilities.includes("browser.use")
  const permitted = presentation.current.visible
  // 浏览器镜像是否对本会话可用：探测 /browser/health。
  // 200 = 可用；503 = 沙盒还在起；410 = 已休眠，仍挂标签好让用户点重连。
  // 404 才是本会话没有浏览器。502 常见于端口已落盘、进程还没起来，先重试再判定。
  const { data: hasBrowserMirror = false } = useQuery({
    queryKey: ["browser-mirror-available", activeSessionId],
    queryFn: async () => {
      try {
        await apiFetch<unknown>(`/api/sessions/${activeSessionId}/browser/health`, {
          method: "GET",
        })
        return true
      } catch (err: unknown) {
        if (browserHealthShowsTab(false, statusOf(err))) return true
        if (browserHealthRetryable(statusOf(err))) throw err
        return false
      }
    },
    enabled: Boolean(activeSessionId) && permitted,
    retry: (failureCount, error) => (
      browserHealthRetryable(statusOf(error)) && failureCount < BROWSER_HEALTH_RETRY_LIMIT
    ),
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 4000),
    staleTime: 30_000,
    refetchInterval: 30_000,
  })
  return permitted && hasBrowserMirror
}
