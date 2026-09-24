import { setPanelResizeDragging } from "@/components/layout/ResizeHandle"
import { type PointerEvent, useEffect, useRef, useState } from "react"

const FACTORY_SIDEBAR_WIDTH_KEY = "factory-sidebar-width"
export const FACTORY_SIDEBAR_DEFAULT_WIDTH = 300
export const FACTORY_SIDEBAR_MIN_WIDTH = 240
export const FACTORY_SIDEBAR_MAX_WIDTH = 480
export const FACTORY_SIDEBAR_COLLAPSED_WIDTH = 68
/** 拖动把手跨过这个宽度就切换折叠态：往右拖过它展开，往左拖回它以下折起。 */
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

/**
 * 软件工厂侧栏的宽度与手写拖拽。不用 react-resizable-panels：侧栏有收起 rail、悬浮展开层和
 * 跨阈值折叠，放进面板组会被裁切，三个宿主页面也都得改布局结构。
 */
export function useSidebarResize(collapsed: boolean, onToggle: () => void) {
  const [sidebarWidth, setSidebarWidth] = useState(readFactorySidebarWidth)
  const [sidebarResizing, setSidebarResizing] = useState(false)
  // 拖拽中途被卸载（路由切走）时兜底释放全站遮罩计数，否则整个页面再也点不动
  // （同 ResizeHandle.tsx 的 releaseIfDragging）。用 ref 读最新值、依赖数组留空：
  // 放进依赖的话每次正常松手都会让 cleanup 多减一次。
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
  // 拖动过程中的折叠态。props.collapsed 要等父组件重渲染才更新，
  // 中间到达的 pointermove 读到的还是旧值，会把侧栏来回 toggle。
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
    // 手写把手不经过 ResizeHandle.tsx，要自己成对调用，接入全站拖拽遮罩（app.css）。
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
    // 收回折叠态时把展开宽度还原成拖动前的值：跨过阈值之前的那几帧
    // 已经把它一路钳到了下限 240，不还原的话下次展开就丢了用户调好的宽度。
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
