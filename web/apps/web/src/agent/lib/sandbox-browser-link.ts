import { isLoopbackUrl, openInSessionSandboxBrowser } from "@blade-hq/agent-react/internal"
import { getClient } from "../api/client"
import { useUiStore } from "../stores/ui-store"

export { isLoopbackUrl }

/** 在当前会话的沙盒浏览器中新建标签，并切换到浏览器面板。 */
export async function openInSandboxBrowser(sessionId: string, url: string): Promise<void> {
  try {
    await openInSessionSandboxBrowser(getClient(), sessionId, url)
    const uiStore = useUiStore.getState()
    uiStore.clearRightPanelTabUnread("browser")
    uiStore.setActiveRightTab("browser", sessionId)
  } catch (error) {
    console.warn("open in sandbox browser failed", error)
  }
}
