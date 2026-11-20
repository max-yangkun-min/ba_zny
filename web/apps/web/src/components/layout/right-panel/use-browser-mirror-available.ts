import { useBladeClient, useUiStore } from "@/agent"
import { useBrowserCapability } from "@/components/browser/use-browser-capability"
import { useEffect, useRef } from "react"
import { useCapabilities } from "@blade-hq/agent-react"

// Forget the old selection too: re-enabling only restores the entrance and
// must not reopen Chrome because a hidden panel was still remembered.
export function clearDisabledBrowserSelection(sessionId: string) {
  const state = useUiStore.getState()
  if (state.browserSelectedSessionId !== sessionId) return
  state.clearBrowserSelection()
  if (state.activeRightTab === "browser") state.revealRightTab("preview", sessionId)
}

export function useBrowserMirrorAvailable(activeSessionId: string | null | undefined, isStreaming: boolean): boolean {
  const client = useBladeClient()
  const capability = useCapabilities(client)
  const presentation = useRef({ client, token: client.token, visible: false })
  if (presentation.current.client !== client || presentation.current.token !== client.token) {
    presentation.current = { client, token: client.token, visible: false }
  }
  if (capability) presentation.current.visible = capability.status === "known" && capability.capabilities.includes("browser.use")
  const permitted = presentation.current.visible
  const denied = capability !== undefined && capability !== null && !permitted
  const policy = useBrowserCapability(activeSessionId, permitted, isStreaming)
  const selectedSession = useUiStore((state) => state.browserSelectedSessionId)
  useEffect(() => {
    if (activeSessionId && selectedSession === activeSessionId && (denied || policy.data?.enabled === false)) clearDisabledBrowserSelection(activeSessionId)
  }, [activeSessionId, denied, policy.data?.enabled, selectedSession])
  return permitted && policy.data?.enabled === true
}
