import { useRef } from "react"
import { McpAppCard } from "@blade-hq/agent-react/internal"
import { getBootstrappedClient } from "../bootstrap"
import { resolveBrowserResourceUri, type UiMeta } from "../lib/ui-meta"
import { useResourceIframeBridge } from "../lib/use-resource-iframe-bridge"
import { useSessionStore } from "../stores/session-store"
import { useUiBridgeStore } from "../stores/ui-bridge-store"

/**
 * 内置 Web 的 tool_ui 卡片：MCP 应用走共享的 McpAppCard；老式资源 HTML 走内置 Web 的资源桥接
 * （页面动作、主题同步、桥接调试工具），这部分只有内置 Web 有。经聊天环境注入给 agent-react，
 * 也从 `@/agent` 导出给方案布局用（方案布局按 `ui` 传，聊天环境按 `card` 传）。
 */
export function ResourceIframe({ ui, card, sessionId }: { ui?: UiMeta; card?: UiMeta; sessionId: string }) {
  const resolved = ui ?? card
  if (!resolved) return null
  if (resolved.mcpApp) return <McpAppCard sessionId={sessionId} sourceId={resolved.mcpApp.sourceId}
    client={getBootstrappedClient()} onMessage={({ label, content }) => {
      if (useSessionStore.getState().activeSessionId !== sessionId) throw new Error("会话已切换")
      useUiBridgeStore.getState().addPendingContext(sessionId, { label, content })
    }} />
  return <LegacyResourceIframe ui={resolved} sessionId={sessionId} />
}

function LegacyResourceIframe({ ui, sessionId }: { ui: UiMeta; sessionId: string }) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const rawResourceUri = ui.archived ? undefined : ui.resourceUri ?? ui.resourceURI
  const resourceUri = rawResourceUri ? resolveBrowserResourceUri(rawResourceUri) : undefined
  const { autoHeight, onLoad } = useResourceIframeBridge({ iframeRef, sessionId, ui, resourceUri })

  if (!ui.resourceHTML && !resourceUri) {
    return null
  }

  const inlineHeight = autoHeight ?? ui.height
  const sandbox = resourceUri ? "allow-scripts allow-same-origin" : "allow-scripts"

  const srcDoc = ui.resourceHTML ? injectBaseTag(ui.resourceHTML) : undefined

  return (
    <iframe
      ref={iframeRef}
      title={ui.title ?? "工具界面"}
      src={resourceUri}
      srcDoc={srcDoc}
      sandbox={sandbox}
      scrolling={ui.target === "preview" ? undefined : "no"}
      className="w-full rounded-xl border border-[hsl(var(--border))] bg-white"
      referrerPolicy="no-referrer"
      style={{ height: ui.target === "preview" ? "100%" : inlineHeight }}
      onLoad={onLoad}
    />
  )
}

function injectBaseTag(html: string): string {
  const base = `<base href="${window.location.origin}/">`
  const headIdx = html.toLowerCase().indexOf("<head")
  if (headIdx >= 0) {
    const closeIdx = html.indexOf(">", headIdx)
    if (closeIdx >= 0) {
      return `${html.slice(0, closeIdx + 1)}\n${base}\n${html.slice(closeIdx + 1)}`
    }
  }
  return `${base}\n${html}`
}
