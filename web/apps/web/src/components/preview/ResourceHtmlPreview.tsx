import { resourceBridgeDispatch, useSessionStore } from "@agent/core"
import { useEffect, useRef } from "react"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Sandboxed HTML preview for tool-generated resourceHTML.
 * Unlike HtmlPreview, this does NOT offer "open in new window"
 * to prevent untrusted HTML from running in a same-origin context.
 */
export function ResourceHtmlPreview({ content }: { content: string }) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const activeSessionId = useSessionStore((state) => state.activeSessionId)

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow || !isRecord(event.data)) {
        return
      }
      if (event.data.__resourceBridge !== true || typeof event.data.action !== "string") {
        return
      }

      resourceBridgeDispatch(
        activeSessionId ?? "",
        event.data.action,
        isRecord(event.data.payload) ? event.data.payload : {},
      )
    }

    window.addEventListener("message", handleMessage)
    return () => window.removeEventListener("message", handleMessage)
  }, [activeSessionId])

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">
        <iframe
          ref={iframeRef}
          srcDoc={content}
          title="工具结果预览"
          className="h-full w-full border-0"
          sandbox="allow-scripts"
        />
      </div>
    </div>
  )
}
