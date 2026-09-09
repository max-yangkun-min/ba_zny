import { resolveToolUiCardContent, type ToolUiCard } from "@blade-hq/agent-client"

/**
 * MCP App 卡片的 SDK 渲染组件：静态 sandbox iframe。
 *
 * 卡片的实例、守卫、内容解析与终态规则统一由 agent-client 的 shared/tool-ui-card
 * 判定（判定逻辑不许各写一份）；本组件只负责 SDK 自己的样式。archived 卡片按留档
 * HTML 静态渲染，绝不回退 resourceUri（刷新不重放 MCP 资源读取）。
 *
 * 不实现 `__resourceBridge` 动作分发——AppBridge 交互仍只在内置 Web（#2285 非目标）。
 */
export function ToolUiCardView({ card }: { card: ToolUiCard }) {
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
