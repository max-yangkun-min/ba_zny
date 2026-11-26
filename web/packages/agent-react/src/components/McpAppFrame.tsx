import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge"
import { Maximize2, Minimize2 } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"

export interface McpAppFrameProps {
  html?: string
  resourceMeta: Record<string, unknown>
  title?: string
  error?: string | null
  toolInput?: Parameters<AppBridge["sendToolInput"]>[0]
  callTool?: AppBridge["oncalltool"]
  sendMessage?: AppBridge["onmessage"]
  updateModelContext?: AppBridge["onupdatemodelcontext"]
  requestDisplayMode?: AppBridge["onrequestdisplaymode"]
  sizeChange?: AppBridge["onsizechange"]
  openLink?: AppBridge["onopenlink"]
  onLayout?: () => void
  onLoadError?: () => void
  onReady?: (bridge: AppBridge) => void
}

function securedHtml(archive: { html: string; resourceMeta: Record<string, unknown> }): string {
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

/** Sandboxed MCP App surface shared by chat cards and file previews. */
export function McpAppFrame(props: McpAppFrameProps) {
  const { html: sourceHtml, resourceMeta, title = "工具界面" } = props
  const callbacks = useRef(props)
  callbacks.current = props
  const frame = useRef<HTMLIFrameElement>(null)
  const panel = useRef<HTMLDialogElement>(null)
  const bridgeRef = useRef<AppBridge | null>(null)
  const [html, setHtml] = useState<string>()
  const [failure, setError] = useState<string | null>(null)
  const error = props.error ?? failure
  const [ready, setReady] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [height, setHeight] = useState(360)
  useLayoutEffect(() => {
    const dialog = panel.current
    if (!dialog) return
    // Firefox 78 has no native dialog methods. Keep the same iframe mounted.
    if (typeof dialog.close === "function") dialog.close()
    else dialog.removeAttribute("open")
    const show = expanded ? dialog.showModal : dialog.show
    if (typeof show === "function") show.call(dialog)
    else dialog.setAttribute("open", "")
  }, [expanded])
  useEffect(() => {
    setError(null)
    setReady(false)
    setHtml(undefined)
    setExpanded(false)
    setHeight(360)
    if (sourceHtml === undefined) return
    let disposed = false
    let bridge: AppBridge | undefined
    const timer = window.setTimeout(() => {
      if (!disposed && !bridge?.getAppCapabilities()) {
        setError("应用连接超时")
        callbacks.current.onLoadError?.()
      }
    }, 20000)
    const start = async () => {
      if (!frame.current?.contentWindow) throw new Error("应用会话不可用")
      const secured = securedHtml({ html: sourceHtml, resourceMeta })
      bridge = new AppBridge(null, { name: "Blade Agent", version: "1.0.0" }, {
        serverTools: {}, openLinks: {},
      }, { hostContext: { platform: "web", displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] } })
      bridgeRef.current = bridge
      bridge.oninitialized = () => {
        if (disposed || !bridge) return
        window.clearTimeout(timer)
        setError(null)
        setReady(true)
        callbacks.current.onReady?.(bridge)
      }
      bridge.oncalltool = (params, extra) => {
        if (disposed) throw new Error("应用已关闭")
        if (!callbacks.current.callTool) throw new Error("当前位置不支持")
        return callbacks.current.callTool(params, extra)
      }
      bridge.onmessage = (params, extra) => {
        if (disposed) throw new Error("应用已关闭")
        if (!callbacks.current.sendMessage) throw new Error("当前会话不能接收应用消息")
        return callbacks.current.sendMessage(params, extra)
      }
      bridge.onupdatemodelcontext = (params, extra) => {
        if (disposed) throw new Error("应用已关闭")
        if (!callbacks.current.updateModelContext) throw new Error("当前位置不支持")
        return callbacks.current.updateModelContext(params, extra)
      }
      bridge.onrequestdisplaymode = async (params, extra) => {
        if (callbacks.current.requestDisplayMode) return callbacks.current.requestDisplayMode(params, extra)
        const next = params.mode === "fullscreen" ? "fullscreen" : "inline"
        setExpanded(next === "fullscreen")
        bridge?.setHostContext({ displayMode: next })
        return { mode: next }
      }
      bridge.onsizechange = (params) => {
        if (disposed) return
        callbacks.current.onLayout?.()
        if (callbacks.current.sizeChange) return callbacks.current.sizeChange(params)
        if (params.height && Number.isFinite(params.height)) setHeight(Math.max(120, Math.min(1200, params.height)))
      }
      bridge.onopenlink = async (params, extra) => {
        if (callbacks.current.openLink) return callbacks.current.openLink(params, extra)
        const target = new URL(params.url)
        if (!['https:', 'http:'].includes(target.protocol) || target.username || target.password) throw new Error("链接无效")
        window.open(target.href, "_blank", "noopener,noreferrer")
        return {}
      }
      await bridge.connect(new PostMessageTransport(frame.current.contentWindow, frame.current.contentWindow))
      if (!disposed) setHtml(secured)
    }
    void start().catch((error: unknown) => {
      window.clearTimeout(timer)
      if (!disposed) {
        setError(error instanceof Error ? error.message : "应用加载失败")
        callbacks.current.onLoadError?.()
      }
    })
    return () => {
      disposed = true
      window.clearTimeout(timer)
      bridgeRef.current = null
      void bridge?.close()
    }
  }, [sourceHtml, resourceMeta])
  useEffect(() => {
    let disposed = false
    if (ready && props.toolInput) void bridgeRef.current?.sendToolInput(props.toolInput).catch((error: unknown) => {
      if (!disposed) setError(error instanceof Error ? error.message : "应用结果刷新失败")
    })
    return () => { disposed = true }
  }, [props.toolInput, ready])
  const nativeDialog = typeof HTMLDialogElement !== "undefined" && typeof HTMLDialogElement.prototype.showModal === "function"
  const toggle = () => {
    setExpanded(!expanded)
    bridgeRef.current?.setHostContext({ displayMode: expanded ? "inline" : "fullscreen" })
  }
  return <dialog ref={panel} role={nativeDialog ? undefined : "dialog"} aria-modal={expanded || undefined} onKeyDown={(event) => {
    if (!nativeDialog && expanded && event.key === "Escape") {
      event.preventDefault()
      setExpanded(false)
      bridgeRef.current?.setHostContext({ displayMode: "inline" })
    }
  }} onCancel={() => {
    setExpanded(false)
    bridgeRef.current?.setHostContext({ displayMode: "inline" })
  }} className="blade-chat-mcp-app blade-mcp-app"
      part="mcp-app" style={expanded ? {
    position: "fixed", top: 0, right: 0, bottom: 0, left: "auto", margin: 0, padding: 0, border: 0,
    width: "min(100vw, 760px)", height: "100%", maxWidth: "none", maxHeight: "none", zIndex: 80,
    background: "white", boxShadow: "-4px 0 20px #0002", display: "flex", flexDirection: "column",
  } : { position: "relative", margin: 0, padding: 0, width: "100%", maxWidth: "none", maxHeight: "none", border: "1px solid #d4d4d8", borderRadius: 6, overflow: "hidden", background: "white", display: nativeDialog ? undefined : "block" }}>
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
