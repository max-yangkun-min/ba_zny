import type { McpAppToolInfo } from "@blade-hq/agent-client"
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge"
import { Maximize2, Minimize2 } from "lucide-react"
import { useEffect, useLayoutEffect, useRef, useState } from "react"

export type { McpAppToolInfo }

export interface McpAppFrameProps {
  html?: string
  resourceMeta: Record<string, unknown>
  title?: string
  toolInfo?: McpAppToolInfo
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

const CSP_WILDCARD_ORIGIN = /^(https?):\/\/\*\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::([0-9]{1,5}))?$/i
const CSP_FORBIDDEN_CHARS = /[\s;,'"`\\]/

function validateCspSource(value: string): string {
  if (!value || CSP_FORBIDDEN_CHARS.test(value)) {
    throw new Error("应用资源来源无效")
  }
  const wildcard = CSP_WILDCARD_ORIGIN.exec(value)
  if (wildcard) {
    const [, scheme, domain, port] = wildcard
    if (port) {
      const parsedPort = Number(port)
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        throw new Error("应用资源来源无效")
      }
      return `${scheme!.toLowerCase()}://*.${domain!.toLowerCase()}:${parsedPort}`
    }
    return `${scheme!.toLowerCase()}://*.${domain!.toLowerCase()}`
  }
  const url = new URL(value)
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.origin !== value || url.hostname.includes("*")) {
    throw new Error("应用资源来源无效")
  }
  return url.origin
}

function buildCspPolicy(resourceMeta: Record<string, unknown>): string {
  const ui = resourceMeta.ui as Record<string, unknown> | undefined
  const csp = (ui?.csp ?? {}) as Record<string, unknown>
  if (typeof csp !== "object" || Array.isArray(csp)) throw new Error("应用安全策略无效")
  const permissions = ui?.permissions
  if (permissions != null && (typeof permissions !== "object" || Array.isArray(permissions))) {
    throw new Error("应用权限声明无效")
  }
  const domains = (key: string) => {
    const values = csp[key] ?? []
    if (!Array.isArray(values)) throw new Error("应用安全策略无效")
    return values.map((value) => {
      if (typeof value !== "string") throw new Error("应用安全策略无效")
      return validateCspSource(value)
    }).join(" ")
  }
  const resource = domains("resourceDomains")
  const connect = domains("connectDomains")
  const frame = domains("frameDomains")
  return `default-src 'none'; script-src 'unsafe-inline' ${resource}; style-src 'unsafe-inline' ${resource}; img-src data: ${resource}; font-src ${resource || "'none'"}; connect-src ${connect || "'none'"}; frame-src ${frame || "'none'"}; base-uri 'none'; form-action 'none'; object-src 'none'`
}

function securedHtml(archive: { html: string; resourceMeta: Record<string, unknown> }): string {
  const policy = buildCspPolicy(archive.resourceMeta)
  const doc = new DOMParser().parseFromString(archive.html, "text/html")
  const meta = doc.createElement("meta")
  meta.httpEquiv = "Content-Security-Policy"
  meta.content = policy
  doc.head.prepend(meta)
  return `<!doctype html>${doc.documentElement.outerHTML}`
}

function detectHostTheme(element: HTMLElement | null): "light" | "dark" {
  const root = element?.getRootNode()
  const hostEl = root instanceof ShadowRoot ? root.host : document.documentElement
  const candidates = [element, hostEl, document.documentElement, document.body].filter(Boolean) as Element[]
  for (const node of candidates) {
    const attr = node.getAttribute("data-theme")?.toLowerCase()
    if (attr === "dark" || attr === "light") return attr
    if (node.classList.contains("dark")) return "dark"
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      if (window.matchMedia("(prefers-color-scheme: dark)").matches) return "dark"
    } catch {
      // Ignore environments with non-standard matchMedia implementations.
    }
  }
  return "light"
}

function readHostStyleVariables(element: HTMLElement | null, theme: "light" | "dark"): Record<string, string> {
  const dark = theme === "dark"
  const defaults: Record<string, string> = {
    "--color-background-primary": dark ? "#18181b" : "#ffffff",
    "--color-background-secondary": dark ? "#27272a" : "#f4f4f5",
    "--color-text-primary": dark ? "#f4f4f5" : "#18181b",
    "--color-text-secondary": dark ? "#a1a1aa" : "#52525b",
    "--color-border-primary": dark ? "#3f3f46" : "#d4d4d8",
    "--color-accent-primary": dark ? "#60a5fa" : "#2563eb",
    "--border-radius-md": "6px",
  }
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") return defaults
  try {
    const computed = window.getComputedStyle(element ?? document.documentElement)
    const fontSans = computed.fontFamily?.trim()
    if (fontSans) defaults["--font-sans"] = fontSans
  } catch {
    // Fallback to static theme tokens when computed style is unavailable.
  }
  return defaults
}

function sanitizeToolInfo(toolInfo?: McpAppToolInfo): Record<string, unknown> | undefined {
  if (!toolInfo?.tool?.name || typeof toolInfo.tool.inputSchema !== "object" || toolInfo.tool.inputSchema === null) {
    return undefined
  }
  return {
    ...(toolInfo.id ? { id: toolInfo.id } : {}),
    tool: {
      name: toolInfo.tool.name,
      ...(toolInfo.tool.title ? { title: toolInfo.tool.title } : {}),
      ...(toolInfo.tool.description ? { description: toolInfo.tool.description } : {}),
      inputSchema: toolInfo.tool.inputSchema,
    },
  }
}

function buildHostContext(
  element: HTMLElement | null,
  displayMode: "inline" | "fullscreen",
  width?: number,
  toolInfo?: McpAppToolInfo,
): Record<string, unknown> {
  const theme = detectHostTheme(element)
  const locale = typeof navigator !== "undefined" && navigator.language ? navigator.language : "zh-CN"
  let timeZone = "UTC"
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  } catch {
    // Ignore Intl errors in restricted runtimes.
  }
  const safeToolInfo = sanitizeToolInfo(toolInfo)
  return {
    theme,
    styles: { variables: readHostStyleVariables(element, theme) },
    locale,
    timeZone,
    platform: "web",
    displayMode,
    availableDisplayModes: ["inline", "fullscreen"],
    ...(width && width > 0 ? {
      containerDimensions: {
        width: Math.round(width),
        maxHeight: displayMode === "fullscreen" && typeof window !== "undefined" ? window.innerHeight : 1200,
      },
    } : {}),
    ...(safeToolInfo ? { toolInfo: safeToolInfo } : {}),
  }
}

function buildHostCapabilities(props: McpAppFrameProps): Record<string, unknown> {
  return {
    openLinks: {},
    sandbox: { permissions: {} },
    ...(props.callTool ? { serverTools: {} } : {}),
    ...(props.sendMessage ? { message: { text: {} } } : {}),
    ...(props.updateModelContext ? { updateModelContext: { text: {}, structuredContent: {} } } : {}),
  }
}

function prefersBorder(resourceMeta: Record<string, unknown>): boolean {
  const ui = resourceMeta.ui as Record<string, unknown> | undefined
  return ui?.prefersBorder !== false
}

/** Sandboxed MCP App surface shared by chat cards and file previews. */
export function McpAppFrame(props: McpAppFrameProps) {
  const { html: sourceHtml, resourceMeta, title = "工具界面", toolInfo } = props
  const callbacks = useRef(props)
  callbacks.current = props
  const frame = useRef<HTMLIFrameElement>(null)
  const panel = useRef<HTMLDialogElement>(null)
  const bridgeRef = useRef<AppBridge | null>(null)
  const closingRef = useRef<Promise<unknown>>(Promise.resolve())
  const [html, setHtml] = useState<string>()
  const [failure, setError] = useState<string | null>(null)
  const error = props.error ?? failure
  const [ready, setReady] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [height, setHeight] = useState(360)
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const showBorder = prefersBorder(resourceMeta)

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
    let lastContextJson = ""
    let lastWidth = 0
    const timer = window.setTimeout(() => {
      if (!disposed && !bridge?.getAppCapabilities()) {
        setError("应用连接超时")
        callbacks.current.onLoadError?.()
      }
    }, 20000)

    const pushHostContext = (mode: "inline" | "fullscreen", width?: number) => {
      if (disposed || !bridge) return
      const next = buildHostContext(panel.current, mode, width ?? lastWidth, callbacks.current.toolInfo)
      const serialized = JSON.stringify(next)
      if (serialized === lastContextJson) return
      lastContextJson = serialized
      bridge.setHostContext(next as Parameters<AppBridge["setHostContext"]>[0])
    }

    const start = async () => {
      await closingRef.current
      if (disposed) return
      if (!frame.current?.contentWindow) throw new Error("应用会话不可用")
      const secured = securedHtml({ html: sourceHtml, resourceMeta })
      const measuredWidth = panel.current?.getBoundingClientRect?.().width ?? 0
      lastWidth = measuredWidth > 0 ? Math.round(measuredWidth) : 0
      const initialContext = buildHostContext(panel.current, "inline", lastWidth || undefined, toolInfo)
      lastContextJson = JSON.stringify(initialContext)
      const capabilities = buildHostCapabilities(callbacks.current)
      bridge = new AppBridge(
        null,
        { name: "Blade Agent", version: "1.0.0" },
        capabilities as ConstructorParameters<typeof AppBridge>[2],
        { hostContext: initialContext as NonNullable<ConstructorParameters<typeof AppBridge>[3]>["hostContext"] },
      )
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
        if (disposed) throw new Error("应用已关闭")
        if (callbacks.current.requestDisplayMode) return callbacks.current.requestDisplayMode(params, extra)
        const next = params.mode === "fullscreen" ? "fullscreen" : "inline"
        setExpanded(next === "fullscreen")
        pushHostContext(next)
        return { mode: next }
      }
      bridge.onsizechange = (params) => {
        if (disposed) return
        callbacks.current.onLayout?.()
        if (callbacks.current.sizeChange) return callbacks.current.sizeChange(params)
        if (params.height && Number.isFinite(params.height)) setHeight(Math.max(120, Math.min(1200, params.height)))
      }
      bridge.onopenlink = async (params, extra) => {
        if (disposed) throw new Error("应用已关闭")
        if (callbacks.current.openLink) return callbacks.current.openLink(params, extra)
        const target = new URL(params.url)
        if (!["https:", "http:"].includes(target.protocol) || target.username || target.password) throw new Error("链接无效")
        window.open(target.href, "_blank", "noopener,noreferrer")
        return {}
      }
      await bridge.connect(new PostMessageTransport(frame.current.contentWindow, frame.current.contentWindow))
      if (disposed) {
        void bridge.close().catch(() => undefined)
        return
      }
      setHtml(secured)
    }

    // Observe host theme & container width (never height, to avoid sizeChange loops).
    let mutationObserver: MutationObserver | undefined
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      mutationObserver = new MutationObserver(() => {
        pushHostContext(expandedRef.current ? "fullscreen" : "inline")
      })
      mutationObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] })
    }
    let resizeObserver: ResizeObserver | undefined
    let resizeFrame: number | undefined
    if (typeof ResizeObserver !== "undefined" && panel.current) {
      resizeObserver = new ResizeObserver((entries) => {
        const nextWidth = Math.round(entries[0]?.contentRect?.width ?? 0)
        if (nextWidth > 0 && nextWidth !== lastWidth) {
          lastWidth = nextWidth
          if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame)
          resizeFrame = requestAnimationFrame(() => {
            resizeFrame = undefined
            pushHostContext(expandedRef.current ? "fullscreen" : "inline", nextWidth)
          })
        }
      })
      resizeObserver.observe(panel.current)
    }
    let mediaQuery: MediaQueryList | undefined
    const onColorSchemeChange = () => pushHostContext(expandedRef.current ? "fullscreen" : "inline")
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      try {
        mediaQuery = window.matchMedia("(prefers-color-scheme: dark)")
        mediaQuery.addEventListener?.("change", onColorSchemeChange)
      } catch {
        // Ignore matchMedia listener errors.
      }
    }

    void start().catch((err: unknown) => {
      window.clearTimeout(timer)
      if (!disposed) {
        setError(err instanceof Error ? err.message : "应用加载失败")
        callbacks.current.onLoadError?.()
      }
    })
    return () => {
      disposed = true
      window.clearTimeout(timer)
      mutationObserver?.disconnect()
      resizeObserver?.disconnect()
      if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame)
      mediaQuery?.removeEventListener?.("change", onColorSchemeChange)
      bridgeRef.current = null
      const closing = bridge
      if (closing) {
        const previous = closingRef.current
        const done = previous
          .catch(() => undefined)
          .then(() => (
            typeof closing.teardownResource === "function"
              ? Promise.race([
                  closing.teardownResource({}).catch(() => undefined),
                  new Promise((resolve) => window.setTimeout(resolve, 300)),
                ])
              : Promise.resolve()
          ))
          .finally(() => closing.close().catch(() => undefined))
        closingRef.current = done
      }
    }
  }, [sourceHtml, resourceMeta, toolInfo])

  useEffect(() => {
    let disposed = false
    if (ready && props.toolInput) void bridgeRef.current?.sendToolInput(props.toolInput).catch((err: unknown) => {
      if (!disposed) setError(err instanceof Error ? err.message : "应用结果刷新失败")
    })
    return () => { disposed = true }
  }, [props.toolInput, ready])

  const nativeDialog = typeof HTMLDialogElement !== "undefined" && typeof HTMLDialogElement.prototype.showModal === "function"
  const updateDisplayMode = (nextExpanded: boolean) => {
    setExpanded(nextExpanded)
    const mode = nextExpanded ? "fullscreen" : "inline"
    bridgeRef.current?.setHostContext(
      buildHostContext(panel.current, mode, undefined, toolInfo) as Parameters<AppBridge["setHostContext"]>[0],
    )
  }
  const toggle = () => updateDisplayMode(!expanded)
  const borderlessInline = !expanded && !showBorder

  return <dialog ref={panel} role={nativeDialog ? undefined : "dialog"} aria-modal={expanded || undefined} onKeyDown={(event) => {
    if (!nativeDialog && expanded && event.key === "Escape") {
      event.preventDefault()
      updateDisplayMode(false)
    }
  }} onCancel={() => {
    updateDisplayMode(false)
  }} className="blade-chat-mcp-app blade-mcp-app"
      part="mcp-app" style={expanded ? {
    position: "fixed", top: 0, right: 0, bottom: 0, left: "auto", margin: 0, padding: 0, border: 0,
    width: "min(100vw, 760px)", height: "100%", maxWidth: "none", maxHeight: "none", zIndex: 80,
    background: "var(--blade-surface, var(--background, #ffffff))",
    color: "var(--blade-text, var(--foreground, #27272a))",
    boxShadow: "-4px 0 20px #0002", display: "flex", flexDirection: "column",
  } : {
    position: "relative", margin: 0, padding: 0, width: "100%", maxWidth: "none", maxHeight: "none",
    border: borderlessInline ? 0 : "1px solid var(--blade-border, var(--border, #d4d4d8))",
    borderRadius: borderlessInline ? 0 : 6, overflow: "hidden",
    background: borderlessInline ? "transparent" : "var(--blade-surface, var(--background, #ffffff))",
    color: "var(--blade-text, var(--foreground, #27272a))",
    display: nativeDialog ? undefined : "block",
  }}>
    {borderlessInline ? (
      <button type="button" onClick={toggle} title="展开" aria-label="展开" style={{
        position: "absolute", top: 6, right: 6, zIndex: 2, width: 28, height: 28,
        display: "grid", placeItems: "center", borderRadius: 6, border: "1px solid var(--blade-border, #d4d4d8)",
        background: "var(--blade-surface, #ffffff)", color: "inherit", opacity: 0.85, padding: 0,
      }}>
        <Maximize2 size={14} />
      </button>
    ) : (
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 12px", color: "inherit" }}>
        <span>{title}</span>
        <button type="button" onClick={toggle} title={expanded ? "收起" : "展开"} aria-label={expanded ? "收起" : "展开"} style={{ width: 32, height: 32, display: "grid", placeItems: "center", background: "transparent", border: 0, padding: 0, color: "inherit" }}>
          {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
      </div>
    )}
    {error ? <p role="alert" style={{ padding: 12, color: "#b91c1c" }}>{error}</p> : !ready ? <output style={{ padding: 12 }}>正在加载</output> : null}
    <iframe
      ref={frame}
      title={title}
      srcDoc={html}
      sandbox="allow-scripts allow-forms"
      referrerPolicy="no-referrer"
      style={{ width: "100%", height: expanded ? "100%" : height, flex: expanded ? 1 : undefined, border: 0 }}
    />
  </dialog>
}
