import { useCallback, useEffect, useRef, useState } from "react"
import { resourceBridgeDispatch } from "../../lib/resource-bridge"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Inline iframe that auto-expands to fit its HTML content height,
 * so the user doesn't need to scroll inside the iframe.
 */
export function ResourceHtmlIframe({ html, sessionId }: { html: string; sessionId: string }) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const [height, setHeight] = useState(150)

  // Inject a resize-reporting script into the HTML
  const srcDoc = `${html}
<script>
(function() {
  function report() {
    var h = document.documentElement.scrollHeight;
    window.parent.postMessage({ __resourceIframeResize: true, height: h }, '*');
  }
  new ResizeObserver(report).observe(document.documentElement);
  window.addEventListener('load', report);
  report();
})();
</script>`

  const handleMessage = useCallback((e: MessageEvent) => {
    if (e.source !== iframeRef.current?.contentWindow || !isRecord(e.data)) {
      return
    }

    if (e.data.__resourceIframeResize) {
      const h = e.data.height
      if (typeof h === "number" && Number.isFinite(h)) {
        setHeight(Math.max(32, Math.min(h, 2000)))
      }
      return
    }

    if (e.data.__resourceBridge !== true || typeof e.data.action !== "string") {
      return
    }

    resourceBridgeDispatch(
      sessionId,
      e.data.action,
      isRecord(e.data.payload) ? e.data.payload : {},
    )
  }, [sessionId])

  useEffect(() => {
    window.addEventListener("message", handleMessage)
    return () => window.removeEventListener("message", handleMessage)
  }, [handleMessage])

  return (
    <iframe
      ref={iframeRef}
      srcDoc={srcDoc}
      title="工具结果"
      className="w-full border-0 rounded-md"
      style={{ height: `${height}px` }}
      sandbox="allow-scripts"
    />
  )
}
