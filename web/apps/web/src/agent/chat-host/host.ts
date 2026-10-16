import type { BladeHost } from "@blade-hq/agent-react/internal"
import { isLoopbackUrl, openInSandboxBrowser } from "../lib/sandbox-browser-link"
import { resolveSessionFilePreviewTarget } from "../lib/session-file-preview"
import { useUiStore } from "../stores/ui-store"

export const builtinHost: BladeHost = {
  async openWorkspaceFile({ sessionId, path, name }) {
    const target = await resolveSessionFilePreviewTarget(sessionId, path, name ?? path.split(/[\\/]/).pop() ?? path)
    const uiStore = useUiStore.getState()
    uiStore.pushArtifact(target, "user")
    if (typeof window !== "undefined" && window.matchMedia("(max-width: 767px)").matches) {
      uiStore.setMobilePreviewOpen(true)
    }
  },
  async openPreview({ sessionId, url }) {
    if (!url) return
    // 沙盒里的本机地址只能在沙盒浏览器里打开
    if (isLoopbackUrl(url)) await openInSandboxBrowser(sessionId, url)
    else window.open(url, "_blank", "noopener,noreferrer")
  },
}
