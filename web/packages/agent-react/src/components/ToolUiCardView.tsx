import { resolveToolUiCardContent, type ToolUiCard } from "@blade-hq/agent-client/internal"
import { McpAppCard } from "./lazy-mcp-app-card"
import { useBladeClient } from "../context"
import { Suspense, useEffect, useState } from "react"

/**
 * MCP Apps 使用 SDK/Web 共享的 AppBridge；恢复只消费留档，不重读资源。
 * 普通资源卡片仍使用 agent-client 的共享内容判定。
 */
export function ToolUiCardView({ card, sessionId }: { card: ToolUiCard; sessionId?: string }) {
  if (card.mcpApp) return sessionId ? (
    <Suspense fallback={null}>
      <McpAppCard sessionId={sessionId} sourceId={card.mcpApp.sourceId} />
    </Suspense>
  ) : null
  const resolved = resolveToolUiCardContent(card)
  if (!resolved) return null
  if (resolved.type === "resource-file") {
    return sessionId ? <FileCard key={`${sessionId}:${resolved.content}`} card={card} sessionId={sessionId} path={resolved.content} /> : null
  }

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

function FileCard({ card, sessionId, path }: { card: ToolUiCard; sessionId: string; path: string }) {
  const client = useBladeClient()
  const [html, setHtml] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [refreshVersion, setRefreshVersion] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: manual refresh is an explicit reload trigger
  useEffect(() => {
    const abort = new AbortController()
    setHtml(null)
    setFailed(false)
    void client.textFromInit(
      `/api/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(path)}`,
      { signal: abort.signal },
    ).then((content) => {
      if (!abort.signal.aborted) setHtml(content)
    }).catch(() => {
      if (!abort.signal.aborted) setFailed(true)
    })
    return () => abort.abort()
  }, [client, sessionId, path, refreshVersion])
  // Only the parent performs authenticated reads. Never give executable HTML
  // a token URL or the parent origin. Relative assets get a token-free base.
  const filePath = path.split("/").map(encodeURIComponent).join("/").replace(/^\//, "%2F")
  const baseUrl = new URL(
    `api/sessions/${encodeURIComponent(sessionId)}/serve/${filePath}`,
    `${client.options.baseUrl.replace(/\/$/, "")}/`,
  ).href
  return <div>
    <div className="flex justify-end py-2">
      <button type="button" disabled={html === null && !failed} onClick={() => setRefreshVersion((value) => value + 1)}
        className="rounded-md bg-[hsl(var(--primary))] px-3 py-1 text-sm text-[hsl(var(--primary-foreground))]">
        刷新
      </button>
    </div>
    {failed ? <p role="alert">无法打开文件，文件可能已移动或删除。</p>
      : html === null ? <p>正在打开文件…</p> : <iframe
    title={card.title ?? "文件预览"}
    srcDoc={injectBaseTag(html, baseUrl)}
    sandbox="allow-scripts"
    loading="lazy"
    referrerPolicy="no-referrer"
    className="w-full rounded-xl border border-[hsl(var(--border))] bg-white"
    style={{ height: card.height }}
  />}
  </div>
}

function injectBaseTag(html: string, baseUrl = `${window.location.origin}/`): string {
  const base = `<base href="${baseUrl.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}">`
  const headIdx = html.toLowerCase().indexOf("<head")
  if (headIdx >= 0) {
    const closeIdx = html.indexOf(">", headIdx)
    if (closeIdx >= 0) {
      return `${html.slice(0, closeIdx + 1)}\n${base}\n${html.slice(closeIdx + 1)}`
    }
  }
  return `${base}\n${html}`
}
