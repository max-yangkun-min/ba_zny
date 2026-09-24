import { BladeApiError } from "@blade-hq/agent-client"
import type { BladeClient, McpAppArchive } from "@blade-hq/agent-client/internal"
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge"
import { Maximize2, Minimize2 } from "lucide-react"
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react"
import { useOptionalBladeClient } from "../context"
import { randomId } from "../lib/random-id"

export interface McpAppMessage {
  sessionId: string
  sourceId: string
  label: string
  content: string
}

export const McpAppMessageContext = createContext<((message: McpAppMessage) => void) | null>(null)

function securedHtml(archive: McpAppArchive): string {
  const ui = archive.resourceMeta.ui as Record<string, unknown> | undefined
  const csp = (ui?.csp ?? {}) as Record<string, unknown>
  if (typeof csp !== "object" || Array.isArray(csp)) throw new Error("应用安全策略无效")
  const permissions = ui?.permissions
  if (permissions != null && (typeof permissions !== "object" || Array.isArray(permissions))) {
    throw new Error("应用权限声明无效")
  }
  if (permissions && Object.keys(permissions).length) {
    throw new Error("当前环境无法授予此应用请求的设备权限")
  }
  const domains = (key: string) => {
    const values = csp[key] ?? []
    if (!Array.isArray(values)) throw new Error("应用安全策略无效")
    return values.map((value) => {
      if (typeof value !== "string") throw new Error("应用安全策略无效")
      const url = new URL(value)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.origin !== value) {
        throw new Error("应用资源来源无效")
      }
      return url.origin
    }).join(" ")
  }
  const resource = domains("resourceDomains")
  const connect = domains("connectDomains")
  const frame = domains("frameDomains")
  const policy = `default-src 'none'; script-src 'unsafe-inline' ${resource}; style-src 'unsafe-inline' ${resource}; img-src data: ${resource}; font-src ${resource || "'none'"}; connect-src ${connect || "'none'"}; frame-src ${frame || "'none'"}; base-uri 'none'; form-action 'none'; object-src 'none'`
  const doc = new DOMParser().parseFromString(archive.html, "text/html")
  const meta = doc.createElement("meta")
  meta.httpEquiv = "Content-Security-Policy"
  meta.content = policy
  doc.head.prepend(meta)
  return `<!doctype html>${doc.documentElement.outerHTML}`
}

export function McpAppCard({ sessionId, sourceId, client: suppliedClient, onMessage: suppliedOnMessage }: {
  sessionId: string
  sourceId: string
  client?: BladeClient
  onMessage?: (message: McpAppMessage) => void
}) {
  const contextClient = useOptionalBladeClient()
  const contextMessage = useContext(McpAppMessageContext)
  const client = suppliedClient ?? contextClient
  const onMessage = suppliedOnMessage ?? contextMessage
  const onMessageRef = useRef(onMessage)
  onMessageRef.current = onMessage
  const frame = useRef<HTMLIFrameElement>(null)
  const panel = useRef<HTMLDialogElement>(null)
  const bridgeRef = useRef<AppBridge | null>(null)
  const [html, setHtml] = useState<string>()
  const [title, setTitle] = useState("工具界面")
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [height, setHeight] = useState(360)

  useLayoutEffect(() => {
    // A modal dialog escapes transformed chat containers without reparenting
    // the iframe. Non-modal show() keeps the same document inline on collapse.
    const dialog = panel.current
    if (!dialog) return
    dialog.close()
    if (expanded) dialog.showModal()
    else dialog.show()
  }, [expanded])

  useEffect(() => {
    const controller = new AbortController()
    let bridge: AppBridge | undefined
    let disposed = false
    let offChanged: (() => void) | undefined
    let refreshRevision = 0
    setError(null)
    setReady(false)
    setHtml(undefined)
    setExpanded(false)
    setHeight(360)
    const start = async () => {
      if (!client || !frame.current?.contentWindow) throw new Error("应用会话不可用")
      const archive = await client.sessions.getMcpApp(sessionId, sourceId, { signal: controller.signal })
      if (disposed) return
      const secured = securedHtml(archive)
      setTitle(archive.plugin)
      bridge = new AppBridge(null, { name: "Blade Agent", version: "1.0.0" }, {
        serverTools: {}, openLinks: {},
      }, { hostContext: { platform: "web", displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] } })
      bridgeRef.current = bridge
      bridge.oninitialized = () => {
        if (disposed) return
        offChanged?.()
        window.clearTimeout(timer)
        setError(null)
        setReady(true)
        const refresh = (restoreView = false) => {
          const revision = ++refreshRevision
          void client.sessions.getMcpApp(sessionId, sourceId, { signal: controller.signal }).then(async (latest) => {
            if (!disposed && revision === refreshRevision) {
              setError(null)
              if (restoreView && latest.previousToolResult) {
                await bridge?.sendToolInput({ arguments: latest.previousToolInput ?? {} })
                await bridge?.sendToolResult(latest.previousToolResult as Parameters<AppBridge["sendToolResult"]>[0])
              }
              await bridge?.sendToolInput({ arguments: latest.toolInput })
              await bridge?.sendToolResult(latest.toolResult as Parameters<AppBridge["sendToolResult"]>[0])
            }
          }).catch(() => { if (!disposed) setError("应用结果刷新失败") })
        }
        offChanged = client.sessions.onMcpAppChanged(sessionId, sourceId, () => refresh())
        refresh(true)
      }
      // 非安全上下文（http 部署）没有 crypto.randomUUID，必须走兼容实现。
      const instance = randomId()
      const deliveredMessages = new Set<string>()
      bridge.oncalltool = async (params, extra) => {
        if (disposed) throw new Error("应用已关闭")
        const requestId = `${instance}:${String(extra.mcpReq.id)}`
        const callController = new AbortController()
        const abort = () => callController.abort()
        const signals = [controller.signal, extra.mcpReq.signal]
        for (const signal of signals) {
          if (signal.aborted) abort()
          else signal.addEventListener("abort", abort, { once: true })
        }
        try {
          const result = await client.sessions.callMcpApp(sessionId, sourceId, {
            request_id: requestId, name: params.name, arguments: params.arguments ?? {},
          }, { signal: callController.signal })
          return result.response as Awaited<ReturnType<NonNullable<AppBridge["oncalltool"]>>>
        } finally {
          for (const signal of signals) signal.removeEventListener("abort", abort)
        }
      }
      bridge.onmessage = async ({ content }, extra) => {
        if (disposed || !onMessageRef.current) throw new Error("当前会话不能接收应用消息")
        const requestId = String(extra.mcpReq.id)
        if (deliveredMessages.has(requestId)) return {}
        if (JSON.stringify(content).length > 65536 || content.some((part) => part.type !== "text")) {
          throw new Error("应用消息仅支持不超过 64 KiB 的文本")
        }
        const text = content.map((part) => part.type === "text" ? part.text : "").join("\n")
        if (!text.trim()) throw new Error("应用消息为空")
        onMessageRef.current({ sessionId, sourceId, label: archive.plugin, content: text })
        deliveredMessages.add(requestId)
        return {}
      }
      // App 保存的状态只落库，不追加聊天、不触发 agent turn；下一个新的运行才读它。
      const deliveredContextUpdates = new Set<string>()
      let contextUpdates: Promise<unknown> = Promise.resolve()
      bridge.onupdatemodelcontext = async ({ content, structuredContent }, extra) => {
        if (disposed) throw new Error("应用已关闭")
        const requestId = `${instance}:${String(extra.mcpReq.id)}`
        if (deliveredContextUpdates.has(requestId)) return {}
        const parts = content ?? []
        if (parts.some((part) => part.type !== "text")) throw new Error("应用上下文仅支持文本")
        const text = parts.map((part) => part.type === "text" ? part.text : "").join("\n").trim()
        const body = [text, structuredContent ? JSON.stringify(structuredContent) : ""].filter(Boolean).join("\n\n")
        if (!body.trim()) throw new Error("应用上下文为空")
        if (new TextEncoder().encode(body).length > 65536) throw new Error("应用上下文仅支持不超过 64 KiB 的文本")
        const submit = async () => {
          const current = await client.sessions
            .getMcpAppContext(sessionId, sourceId, { signal: controller.signal })
            .catch(() => null)
          return client.sessions.updateMcpAppContext(sessionId, sourceId, {
            request_id: requestId,
            expected_revision: current?.revision ?? null,
            content: body,
          }, { signal: controller.signal })
        }
        // 同一卡片按接收顺序提交，避免旧请求的 CAS 重试覆盖后到的新状态。
        const update = contextUpdates.then(async () => {
          if (disposed) throw new Error("应用已关闭")
          if (deliveredContextUpdates.has(requestId)) return {}
          try {
            await submit()
          } catch (error) {
            if (!(error instanceof BladeApiError) || error.status !== 409) throw error
            await submit()
          }
          deliveredContextUpdates.add(requestId)
          return {}
        })
        // 单次失败仍返回给 App，但不能阻塞后续状态更新。
        contextUpdates = update.catch(() => undefined)
        return update
      }
      bridge.onrequestdisplaymode = async ({ mode }) => {
        const next = mode === "fullscreen" ? "fullscreen" : "inline"
        setExpanded(next === "fullscreen")
        bridge?.setHostContext({ displayMode: next })
        return { mode: next }
      }
      bridge.onsizechange = ({ height: next }) => {
        if (next && Number.isFinite(next)) setHeight(Math.max(120, Math.min(1200, next)))
      }
      bridge.onopenlink = async ({ url }) => {
        const target = new URL(url)
        if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) throw new Error("链接无效")
        window.open(target.href, "_blank", "noopener,noreferrer")
        return {}
      }
      await bridge.connect(new PostMessageTransport(frame.current.contentWindow, frame.current.contentWindow))
      if (!disposed) setHtml(secured)
    }
    void start().catch((failure: unknown) => {
      window.clearTimeout(timer)
      if (!disposed) setError(failure instanceof Error ? failure.message : "应用加载失败")
    })
    const timer = window.setTimeout(() => {
      if (!disposed && !bridge?.getAppCapabilities()) setError("应用连接超时")
    }, 20000)
    return () => {
      disposed = true
      controller.abort()
      offChanged?.()
      window.clearTimeout(timer)
      bridgeRef.current = null
      void bridge?.close()
    }
  }, [client, sessionId, sourceId])

  const toggle = () => {
    setExpanded(!expanded)
    bridgeRef.current?.setHostContext({ displayMode: expanded ? "inline" : "fullscreen" })
  }
  return <dialog ref={panel} onCancel={() => {
    setExpanded(false)
    bridgeRef.current?.setHostContext({ displayMode: "inline" })
  }} className="blade-chat-mcp-app blade-mcp-app"
      part="mcp-app" style={expanded ? {
    position: "fixed", top: 0, right: 0, bottom: 0, left: "auto", margin: 0, padding: 0, border: 0,
    width: "min(100vw, 760px)", height: "100%", maxWidth: "none", maxHeight: "none", zIndex: 80,
    background: "white", boxShadow: "-4px 0 20px #0002", display: "flex", flexDirection: "column",
  } : { position: "relative", margin: 0, padding: 0, width: "100%", maxWidth: "none", maxHeight: "none", border: "1px solid #d4d4d8", borderRadius: 6, overflow: "hidden", background: "white" }}>
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 12px", color: "#27272a" }}>
      <span>{title}</span>
      <button type="button" onClick={toggle} title={expanded ? "收起" : "展开"} aria-label={expanded ? "收起" : "展开"} style={{ width: 32, height: 32, display: "grid", placeItems: "center", background: "transparent", border: 0, padding: 0 }}>
        {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
      </button>
    </div>
    {error ? <p role="alert" style={{ padding: 12, color: "#b91c1c" }}>{error}</p> : !ready ? <output style={{ padding: 12 }}>正在加载</output> : null}
    <iframe ref={frame} title={title} srcDoc={html} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer"
      style={{ width: "100%", height: expanded ? "100%" : height, flex: expanded ? 1 : undefined, border: 0 }} />
  </dialog>
}
