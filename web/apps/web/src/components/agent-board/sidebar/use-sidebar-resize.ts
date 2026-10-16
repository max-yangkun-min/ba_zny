import { setPanelResizeDragging } from "@/components/layout/ResizeHandle"
import { type PointerEvent, useEffect, useRef, useState } from "react"

const FACTORY_SIDEBAR_WIDTH_KEY = "factory-sidebar-width"
export const FACTORY_SIDEBAR_DEFAULT_WIDTH = 300
export const FACTORY_SIDEBAR_MIN_WIDTH = 240
export const FACTORY_SIDEBAR_MAX_WIDTH = 480
export const FACTORY_SIDEBAR_COLLAPSED_WIDTH = 68
const FACTORY_SIDEBAR_TOGGLE_WIDTH = 160

function clampFactorySidebarWidth(width: number) {
  return Math.min(FACTORY_SIDEBAR_MAX_WIDTH, Math.max(FACTORY_SIDEBAR_MIN_WIDTH, width))
}

function readFactorySidebarWidth() {
  if (typeof window === "undefined") return FACTORY_SIDEBAR_DEFAULT_WIDTH
  const stored = Number(window.localStorage.getItem(FACTORY_SIDEBAR_WIDTH_KEY))
  return Number.isFinite(stored)
    ? clampFactorySidebarWidth(stored)
    : FACTORY_SIDEBAR_DEFAULT_WIDTH
}

function saveFactorySidebarWidth(width: number) {
  window.localStorage.setItem(
    FACTORY_SIDEBAR_WIDTH_KEY,
    String(Math.round(clampFactorySidebarWidth(width))),
  )
}

export function useSidebarResize(collapsed: boolean, onToggle: () => void) {
  const [sidebarWidth, setSidebarWidth] = useState(readFactorySidebarWidth)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  const sidebarResizingRef = useRef(sidebarResizing)
  sidebarResizingRef.current = sidebarResizing
  useEffect(() => {
    return () => {
      if (sidebarResizingRef.current) setPanelResizeDragging(false)
    }
  }, [])
  const resizeStartRef = useRef({
    pointerX: 0,
    width: FACTORY_SIDEBAR_DEFAULT_WIDTH,
    expandedWidth: FACTORY_SIDEBAR_DEFAULT_WIDTH,
  })
  const draggingCollapsedRef = useRef(collapsed)

  function resizeSidebar(width: number, persist = false) {
    const nextWidth = clampFactorySidebarWidth(width)
    setSidebarWidth(nextWidth)
    if (persist) saveFactorySidebarWidth(nextWidth)
  }

  function syncCollapsedWhileResizing(width: number) {
    const nextCollapsed = width < FACTORY_SIDEBAR_TOGGLE_WIDTH
    if (nextCollapsed === draggingCollapsedRef.current) return
    draggingCollapsedRef.current = nextCollapsed
    onToggle()
  }

  function resizePointerWidth(event: PointerEvent<HTMLElement>) {
    return resizeStartRef.current.width + event.clientX - resizeStartRef.current.pointerX
  }

  function handleResizePointerDown(event: PointerEvent<HTMLElement>) {
    event.preventDefault()
    draggingCollapsedRef.current = collapsed
    resizeStartRef.current = {
      pointerX: event.clientX,
      width: collapsed ? FACTORY_SIDEBAR_COLLAPSED_WIDTH : sidebarWidth,
      expandedWidth: sidebarWidth,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    setSidebarResizing(true)
    setPanelResizeDragging(true)
  }

  function handleResizePointerMove(event: PointerEvent<HTMLElement>) {
    if (!sidebarResizing) return
    const width = resizePointerWidth(event)
    syncCollapsedWhileResizing(width)
    if (!draggingCollapsedRef.current) resizeSidebar(width)
  }

  function finishSidebarResize(event: PointerEvent<HTMLElement>) {
    if (!sidebarResizing) return
    const width = resizePointerWidth(event)
    syncCollapsedWhileResizing(width)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    setSidebarResizing(false)
    setPanelResizeDragging(false)
    if (draggingCollapsedRef.current) {
      setSidebarWidth(resizeStartRef.current.expandedWidth)
      return
    }
    const finalWidth = clampFactorySidebarWidth(width)
    setSidebarWidth(finalWidth)
    saveFactorySidebarWidth(finalWidth)
  }

  return {
    sidebarWidth,
    sidebarResizing,
    resizeSidebar,
    handleResizePointerDown,
    handleResizePointerMove,
    finishSidebarResize,
  }
}
