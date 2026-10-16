import { cn } from "@/lib/utils"
import {
  type Layout,
  type LayoutChangedMeta,
  type LayoutStorage,
  type PanelImperativeHandle,
  ResizableSeparator,
} from "@blade-hq/ui/composites/resizable"
import { useCallback, useLayoutEffect, useRef, useState } from "react"
import type { ComponentProps } from "react"

let activeDragCount = 0

/**
 * 拖拽任意把手期间给 <html> 打 data-panel-resize-active，app.css 据此铺一层
 * 铺满视口的透明遮罩吃掉所有指针事件（为什么要遮罩、为什么必须挂在 body 上，
 * 见 app.css 里那条规则的注释）。手写 pointer 事件的把手（resize-line-edge）
 * 也要在自己的 pointerdown/up 里成对调用。
 */
export function setPanelResizeDragging(isDragging: boolean) {
  activeDragCount = Math.max(0, activeDragCount + (isDragging ? 1 : -1))
  document.documentElement.toggleAttribute("data-panel-resize-active", activeDragCount > 0)
}

export function PanelSeparator({
  className,
  disabled,
  onDragging,
  ...rest
}: Omit<ComponentProps<typeof ResizableSeparator>, "onDraggingChange"> & {
  onDragging?: (isDragging: boolean) => void
}) {
  return (
    <ResizableSeparator
      {...rest}
      disabled={disabled}
      onDraggingChange={(isDragging) => {
        setPanelResizeDragging(isDragging)
        onDragging?.(isDragging)
      }}
      className={cn(disabled ? "pointer-events-none w-0" : "resize-line", className)}
    />
  )
}

export const safeLayoutStorage: LayoutStorage = {
  getItem(key) {
    try {
      return window.localStorage.getItem(key)
    } catch {
      return null
    }
  },
  setItem(key, value) {
    try {
      window.localStorage.setItem(key, value)
    } catch {
    }
  },
}

export function useCollapsiblePanel({
  panelId,
  open,
  onOpenChange,
}: {
  panelId: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [panel, setPanel] = useState<PanelImperativeHandle | null>(null)
  const lastOpenRef = useRef<boolean | null>(null)
  const panelRef = useCallback((handle: PanelImperativeHandle | null) => {
    lastOpenRef.current = null
    setPanel(handle)
  }, [])
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange

  useLayoutEffect(() => {
    if (!panel) return
    try {
      if (open) panel.expand()
      else panel.collapse()
    } catch {
    }
  }, [open, panel])

  const onLayoutChanged = useCallback(
    (layout: Layout, _meta?: LayoutChangedMeta) => {
      const size = layout[panelId]
      if (size === undefined) return
      const nextOpen = size > 0
      const previous = lastOpenRef.current
      lastOpenRef.current = nextOpen
      if (previous !== null && previous !== nextOpen) onOpenChangeRef.current(nextOpen)
    },
    [panelId],
  )

  return { panelRef, onLayoutChanged }
}
