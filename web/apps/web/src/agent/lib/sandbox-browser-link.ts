import { apiFetch } from "../api/client"
import { useUiStore } from "../stores/ui-store"

const BLADE_OS_DEPLOY_PORT_START = 25001
const BLADE_OS_DEPLOY_PORT_END = 27000
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"])

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(rawUrl).hostname)
  } catch {
    return false
  }
}

export function rewriteForSandboxBrowser(rawUrl: string): string {
  try {
    const url = new URL(rawUrl)
    const port = Number(url.port)
    if (
      LOOPBACK_HOSTS.has(url.hostname) &&
      port >= BLADE_OS_DEPLOY_PORT_START &&
      port <= BLADE_OS_DEPLOY_PORT_END
    ) {
      url.hostname = "host.docker.internal"
    }
    return url.toString()
  } catch {
    return rawUrl
  }
}

/** 在当前会话的沙盒浏览器中新建标签，并切换到浏览器面板。 */
export async function openInSandboxBrowser(sessionId: string, url: string): Promise<void> {
  try {
    await apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/browser/tabs`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: rewriteForSandboxBrowser(url) }),
    })
    const uiStore = useUiStore.getState()
    uiStore.clearRightPanelTabUnread("browser")
    uiStore.setActiveRightTab("browser", sessionId)
  } catch (error) {
    console.warn("open in sandbox browser failed", error)
  }
}
