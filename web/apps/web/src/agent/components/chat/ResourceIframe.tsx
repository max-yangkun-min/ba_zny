import { useEffect, useEffectEvent, useRef, useState } from "react"
import { McpAppCard } from "@blade-hq/agent-react"
import { getBootstrappedClient } from "../../bootstrap"
import { useUiBridgeStore } from "../../stores/ui-bridge-store"
import { registerBridgeIframe, tapBridgeEvent } from "../../devtools/bridge-devtools/tap"
import { resourceBridgeDispatch } from "../../lib/resource-bridge"
import { resolveBrowserResourceUri, type UiMeta } from "../../lib/ui-meta"
import { useChatStore } from "../../stores/chat-store"
import { useSessionStore } from "../../stores/session-store"
import { resolveEffectiveTheme, useUiStore } from "../../stores/ui-store"

function isResourceBridgeMessage(
  value: unknown,
): value is { __resourceBridge: true; action: string; payload?: unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __resourceBridge?: unknown }).__resourceBridge === true &&
    typeof (value as { action?: unknown }).action === "string"
  )
}

// inline target 的 height 上下限，避免恶意/失误内容把 iframe 撑爆或缩没
const INLINE_HEIGHT_MIN = 80
const INLINE_HEIGHT_MAX = 6000
const INLINE_HEIGHT_PADDING = 8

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
  const iframeKeyRef = useRef<string>(
    `iframe-${Math.random().toString(36).slice(2, 10)}`,
  )
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const theme = useUiStore((state) => state.theme)
  const rawResourceUri = ui.archived ? undefined : ui.resourceUri ?? ui.resourceURI
  const resourceUri = rawResourceUri ? resolveBrowserResourceUri(rawResourceUri) : undefined
  const iframeLabel = ui.title ?? resourceUri ?? "工具界面"
  // 由 iframe 内容自报的高度（resize 消息）。null 表示沿用工具声明的 ui.height。
  const [autoHeight, setAutoHeight] = useState<number | null>(null)

  // 工具更换 / 切换会话时重置自报高度（依赖列举的内容变化即触发重置）
  // biome-ignore lint/correctness/useExhaustiveDependencies: 此处依赖只用于触发重置，body 内无需引用
  useEffect(() => {
    setAutoHeight(null)
  }, [ui.resourceHTML, resourceUri])

  const effectiveTheme =
    theme === "system"
      ? document.documentElement.getAttribute("data-theme") === "light" ||
        document.documentElement.getAttribute("data-theme") === "dark"
        ? (document.documentElement.getAttribute("data-theme") as "light" | "dark")
        : resolveEffectiveTheme(theme)
      : theme

  const handleMessage = useEffectEvent((event: MessageEvent) => {
    const iframeWindow = iframeRef.current?.contentWindow
    if (!iframeWindow || event.source !== iframeWindow) {
      return
    }

    if (!isResourceBridgeMessage(event.data)) {
      return
    }

    tapBridgeEvent({
      side: "host",
      direction: "iframe-to-host",
      action: event.data.action,
      payload: event.data.payload,
      iframeKey: iframeKeyRef.current,
      iframeLabel,
    })

    // inline target 下，iframe 内容可通过 resize 消息上报真实高度，由 host 实时贴合
    if (event.data.action === "resize" && ui.target !== "preview") {
      const payload = event.data.payload
      const rawHeight =
        payload && typeof payload === "object"
          ? (payload as { height?: unknown }).height
          : undefined
      if (typeof rawHeight === "number" && Number.isFinite(rawHeight) && rawHeight > 0) {
        const clamped = Math.min(
          Math.max(Math.ceil(rawHeight) + INLINE_HEIGHT_PADDING, INLINE_HEIGHT_MIN),
          INLINE_HEIGHT_MAX,
        )
        setAutoHeight((prev) => (prev === clamped ? prev : clamped))
      }
      return
    }

    resourceBridgeDispatch({
      sessionId,
      activeSessionId,
      isStreaming,
      action: event.data.action,
      payload: event.data.payload,
    })
  })

  useEffect(() => {
    const listener = (event: MessageEvent) => {
      handleMessage(event)
    }
    window.addEventListener("message", listener)
    return () => {
      window.removeEventListener("message", listener)
    }
  }, [handleMessage])

  const postTheme = useEffectEvent((themeValue: "light" | "dark") => {
    const iframeWindow = iframeRef.current?.contentWindow
    if (!iframeWindow) {
      return
    }
    iframeWindow.postMessage(
      {
        __resourceBridge: true,
        direction: "host-to-iframe",
        event: "theme",
        payload: { theme: themeValue },
      },
      "*",
    )
    tapBridgeEvent({
      side: "host",
      direction: "host-to-iframe",
      action: "theme",
      payload: { theme: themeValue },
      iframeKey: iframeKeyRef.current,
      iframeLabel,
    })
  })

  useEffect(() => {
    const key = iframeKeyRef.current
    return registerBridgeIframe({
      key,
      label: iframeLabel,
      getContentWindow: () => iframeRef.current?.contentWindow ?? null,
    })
  }, [iframeLabel])

  useEffect(() => {
    postTheme(effectiveTheme)
  }, [effectiveTheme, postTheme])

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
      loading="lazy"
      scrolling={ui.target === "preview" ? undefined : "no"}
      className="w-full rounded-xl border border-[hsl(var(--border))] bg-white"
      referrerPolicy="no-referrer"
      style={{ height: ui.target === "preview" ? "100%" : inlineHeight }}
      onLoad={() => {
        postTheme(effectiveTheme)
      }}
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
