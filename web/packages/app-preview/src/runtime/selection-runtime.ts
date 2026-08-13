import { getElementAtPoint, getElementContext, isElementGrabbable } from "react-grab/primitives"

import { createBladePreviewEnvelope, isBladeRequestId, parseTrustedBladePreviewMessage } from "./protocol"
import { normalizeSourceLocation } from "./source-path"

export interface PreviewRuntimeOptions {
  viteRoot: string
  workspaceRoot: string
  parentOrigin?: string
}

type RuntimeState = "idle" | "selecting" | "resolving" | "disposed"

const resolveParentOrigin = (configured?: string): string | null => {
  try {
    if (configured) return new URL(configured).origin
    if (document.referrer) return new URL(document.referrer).origin
  } catch {
    return null
  }
  return null
}

export const installPreviewRuntime = (options: PreviewRuntimeOptions): (() => void) => {
  if (window.parent === window) return () => undefined
  const parentOrigin = resolveParentOrigin(options.parentOrigin)
  if (!parentOrigin) return () => undefined

  let state: RuntimeState = "idle"
  let requestId: string | null = null
  let overlay: HTMLDivElement | null = null

  const post = (action: "ready" | "selected" | "error" | "cancel", payload: Record<string, unknown>) => {
    window.parent.postMessage(createBladePreviewEnvelope("preview-to-host", action, payload), parentOrigin)
  }

  const removeOverlay = () => {
    overlay?.remove()
    overlay = null
  }

  const stopSelecting = () => {
    document.removeEventListener("pointermove", onPointerMove, true)
    document.removeEventListener("click", onClick, true)
    document.removeEventListener("keydown", onKeyDown, true)
    removeOverlay()
    requestId = null
    if (state !== "disposed") state = "idle"
  }

  const drawOverlay = (element: Element) => {
    const rect = element.getBoundingClientRect()
    if (!overlay) {
      overlay = document.createElement("div")
      overlay.dataset.bladePreviewOverlay = "true"
      Object.assign(overlay.style, {
        position: "fixed",
        pointerEvents: "none",
        zIndex: "2147483647",
        border: "2px solid #6d5dfc",
        background: "rgba(109, 93, 252, 0.12)",
        boxSizing: "border-box",
      })
      document.documentElement.append(overlay)
    }
    Object.assign(overlay.style, {
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    })
  }

  function onPointerMove(event: PointerEvent) {
    if (state !== "selecting") return
    const element = getElementAtPoint(event.clientX, event.clientY, { filter: isElementGrabbable })
    if (element) drawOverlay(element)
    else removeOverlay()
  }

  async function onClick(event: MouseEvent) {
    if (state !== "selecting" || !requestId) return
    const element = getElementAtPoint(event.clientX, event.clientY, { filter: isElementGrabbable })
    if (!element || element === overlay) return
    event.preventDefault()
    event.stopImmediatePropagation()
    state = "resolving"
    const activeRequestId = requestId
    removeOverlay()
    try {
      let context: Awaited<ReturnType<typeof getElementContext>> | null = null
      try {
        context = await getElementContext(element)
      } catch {
        // Source discovery is best-effort; the element selection remains useful without it.
      }
      const rect = element.getBoundingClientRect()
      const source = context
        ? normalizeSourceLocation(context.filePath, context.lineNumber, context.columnNumber, options)
        : undefined
      if (state !== "resolving" || requestId !== activeRequestId) return
      post("selected", {
        requestId: activeRequestId,
        tag: element.tagName.toLowerCase().slice(0, 64),
        ...(context?.componentName ? { componentName: context.componentName.slice(0, 200) } : {}),
        ...(source ? { source } : {}),
        ...(context?.selector ? { selector: context.selector.slice(0, 2000) } : {}),
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          devicePixelRatio: window.devicePixelRatio,
        },
      })
    } catch {
      post("error", { requestId: activeRequestId, code: "selection_failed" })
    } finally {
      stopSelecting()
    }
  }

  function onKeyDown(event: KeyboardEvent) {
    if (state !== "selecting" || event.key !== "Escape" || !requestId) return
    const activeRequestId = requestId
    stopSelecting()
    post("cancel", { requestId: activeRequestId })
  }

  const startSelecting = (nextRequestId: string) => {
    if (state !== "idle") return
    state = "selecting"
    requestId = nextRequestId
    document.addEventListener("pointermove", onPointerMove, true)
    document.addEventListener("click", onClick, true)
    document.addEventListener("keydown", onKeyDown, true)
  }

  const onMessage = (event: MessageEvent) => {
    const envelope = parseTrustedBladePreviewMessage(event, window.parent, parentOrigin)
    if (!envelope || envelope.direction !== "host-to-preview") return
    if (envelope.action === "start" && isBladeRequestId(envelope.payload.requestId)) {
      startSelecting(envelope.payload.requestId)
    } else if (
      envelope.action === "cancel" &&
      requestId === envelope.payload.requestId &&
      (state === "selecting" || state === "resolving")
    ) {
      stopSelecting()
    }
  }

  const dispose = () => {
    state = "disposed"
    window.removeEventListener("message", onMessage)
    window.removeEventListener("pagehide", dispose)
    window.removeEventListener("load", announceReady)
    stopSelecting()
  }

  const announceReady = () => post("ready", {})
  window.addEventListener("message", onMessage)
  window.addEventListener("pagehide", dispose)
  if (document.readyState !== "complete") window.addEventListener("load", announceReady, { once: true })
  announceReady()
  return dispose
}
