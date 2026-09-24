import { useRef } from "react"
import { useResourceIframeBridge } from "../../lib/use-resource-iframe-bridge"
import { McpAppCard } from "@blade-hq/agent-react/internal"
import { getBootstrappedClient } from "../../bootstrap"
import { useUiBridgeStore } from "../../stores/ui-bridge-store"
import { resolveBrowserResourceUri, type UiMeta } from "../../lib/ui-meta"
import { useSessionStore } from "../../stores/session-store"

export function ResourceIframe({ ui, sessionId }: { ui: UiMeta; sessionId: string }) {
  if (ui.mcpApp) return <McpAppCard sessionId={sessionId} sourceId={ui.mcpApp.sourceId}
    client={getBootstrappedClient()} onMessage={({ label, content }) => {
      if (useSessionStore.getState().activeSessionId !== sessionId) throw new Error("会话已切换")
      useUiBridgeStore.getState().addPendingContext(sessionId, { label, content })
    }} />
  return <LegacyResourceIframe ui={ui} sessionId={sessionId} />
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
