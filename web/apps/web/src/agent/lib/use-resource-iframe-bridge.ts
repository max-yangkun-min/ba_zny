import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react"
import { registerBridgeIframe, tapBridgeEvent } from "../devtools/bridge-devtools/tap"
import { resourceBridgeDispatch } from "./resource-bridge"
import type { UiMeta } from "./ui-meta"
import { useChatStore } from "../stores/chat-store"
import { useSessionStore } from "../stores/session-store"
import { resolveEffectiveTheme, useUiStore } from "../stores/ui-store"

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

/** Shared legacy HTML actions, theme messages and iframe registration. */
export function useResourceIframeBridge({ iframeRef, sessionId, ui, resourceUri }: {
  iframeRef: RefObject<HTMLIFrameElement | null>
  sessionId?: string
  ui: UiMeta
  resourceUri?: string
}) {
  const iframeKeyRef = useRef<string>(
    `iframe-${Math.random().toString(36).slice(2, 10)}`,
  )
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const isStreaming = useChatStore((state) => sessionId ? state.isStreaming[sessionId] ?? false : false)
  const theme = useUiStore((state) => state.theme)
  const iframeLabel = ui.title ?? resourceUri ?? "工具界面"
  // 由 iframe 内容自报的高度（resize 消息）。null 表示沿用工具声明的 ui.height。
  const [autoHeight, setAutoHeight] = useState<number | null>(null)

  // 工具更换 / 切换会话时重置自报高度（依赖列举的内容变化即触发重置）
  // biome-ignore lint/correctness/useExhaustiveDependencies: 此处依赖只用于触发重置，body 内无需引用
  useEffect(() => {
    setAutoHeight(null)
  }, [ui.resourceHTML, resourceUri, sessionId])

  const effectiveTheme =
    theme === "system"
      ? document.documentElement.getAttribute("data-theme") === "light" ||
        document.documentElement.getAttribute("data-theme") === "dark"
        ? (document.documentElement.getAttribute("data-theme") as "light" | "dark")
        : resolveEffectiveTheme(theme)
      : theme

  const handleMessage = useEffectEvent((event: MessageEvent) => {
    const iframeWindow = iframeRef.current?.contentWindow
    if (!sessionId || !iframeWindow || event.source !== iframeWindow) {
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
    if (!sessionId || !iframeWindow) {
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: registered callback reads the current iframe lazily
  useEffect(() => {
    if (!sessionId) return
    const key = iframeKeyRef.current
    return registerBridgeIframe({
      key,
      label: iframeLabel,
      getContentWindow: () => iframeRef.current?.contentWindow ?? null,
    })
  }, [iframeLabel, sessionId])

  useEffect(() => {
    postTheme(effectiveTheme)
  }, [effectiveTheme, postTheme])

  return { autoHeight, onLoad: () => postTheme(effectiveTheme) }
}
