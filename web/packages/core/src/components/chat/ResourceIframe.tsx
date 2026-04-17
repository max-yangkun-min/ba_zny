import { useEffect, useEffectEvent, useRef } from "react"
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
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const theme = useUiStore((state) => state.theme)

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
  })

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
