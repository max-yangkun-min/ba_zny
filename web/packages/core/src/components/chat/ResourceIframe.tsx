import { useEffect, useEffectEvent, useRef } from "react"
import { registerBridgeIframe, tapBridgeEvent } from "../../devtools/bridge-devtools/tap"
import { resourceBridgeDispatch } from "../../lib/resource-bridge"
import type { UiMeta } from "../../lib/ui-meta"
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

export function ResourceIframe({ ui, sessionId }: { ui: UiMeta; sessionId: string }) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const iframeKeyRef = useRef<string>(
    `iframe-${Math.random().toString(36).slice(2, 10)}`,
  )
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const theme = useUiStore((state) => state.theme)
  const iframeLabel = ui.title ?? ui.resourceUri ?? "工具界面"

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

  if (!ui.resourceHTML && !ui.resourceUri) {
    return null
  }

  return (
    <iframe
      ref={iframeRef}
      title={ui.title ?? "工具界面"}
      src={ui.resourceUri}
      srcDoc={ui.resourceHTML}
      sandbox="allow-scripts"
      loading="lazy"
      className="w-full rounded-xl border border-[hsl(var(--border))] bg-white"
      style={{ height: ui.target === "preview" ? "100%" : ui.height }}
      onLoad={() => {
        postTheme(effectiveTheme)
      }}
    />
  )
}
