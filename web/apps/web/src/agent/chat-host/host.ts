/**
 * 内置 Web 的宿主动作：聊天组件里「打开文件」「打开预览」等按钮的内置 Web 实现。
 */
import type { BladeHost } from "@blade-hq/agent-react/internal"
import { isLoopbackUrl, openInSandboxBrowser } from "../lib/sandbox-browser-link"
import { resolveSessionFilePreviewTarget } from "../lib/session-file-preview"
import { useUiStore } from "../stores/ui-store"

export const builtinHost: BladeHost = {
  async openWorkspaceFile({ sessionId, path, name }) {
    const target = await resolveSessionFilePreviewTarget(sessionId, path, name ?? path.split(/[\\/]/).pop() ?? path)
    const uiStore = useUiStore.getState()
    // pushArtifact 默认就会展开面板并切到预览页签
    uiStore.pushArtifact(target, "user")
    // 移动端（≤767px）：打开全屏预览。断点与 use-is-mobile 保持一致。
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
