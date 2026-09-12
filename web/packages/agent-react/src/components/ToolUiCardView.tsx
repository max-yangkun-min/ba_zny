import { resolveToolUiCardContent, type ToolUiCard } from "@blade-hq/agent-client"
import { McpAppCard } from "./McpAppCard"

/**
 * MCP Apps 使用 SDK/Web 共享的 AppBridge；恢复只消费留档，不重读资源。
 * 普通资源卡片仍使用 agent-client 的共享内容判定。
 */
export function ToolUiCardView({ card, sessionId }: { card: ToolUiCard; sessionId?: string }) {
  if (card.mcpApp) return sessionId ? <McpAppCard sessionId={sessionId} sourceId={card.mcpApp.sourceId} /> : null
  const resolved = resolveToolUiCardContent(card)
  if (!resolved) return null

  const sandbox =
    resolved.type === "resource-uri" ? "allow-scripts allow-same-origin" : "allow-scripts"

  return (
    <iframe
      title={card.title ?? "工具界面"}
      src={resolved.type === "resource-uri" ? resolved.content : undefined}
      srcDoc={resolved.type === "resource-html" ? injectBaseTag(resolved.content) : undefined}
      sandbox={sandbox}
      loading="lazy"
      scrolling="no"
      className="w-full rounded-xl border border-[hsl(var(--border))] bg-white"
      referrerPolicy="no-referrer"
      style={{ height: card.height }}
    />
  )
}

// 与 apps/web ResourceIframe 的同名函数保持一致：让 srcDoc 里的相对地址
// 解析到宿主页面源，而不是 about:srcdoc。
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
