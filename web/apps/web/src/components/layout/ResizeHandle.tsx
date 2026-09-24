import { cn } from "@/lib/utils"
import {
  type Layout,
  type LayoutChangedMeta,
  type LayoutStorage,
  type PanelImperativeHandle,
  ResizableSeparator,
} from "@blade-hq/ui/composites/resizable"
import { PanelResizeHandle } from "react-resizable-panels"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { ComponentProps, RefObject } from "react"

type ResizeHandleProps = ComponentProps<typeof PanelResizeHandle>

// 计数而不是布尔：两个 PanelGroup 可能同时在拖，一个松开不能摘掉另一个的保护。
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

/**
 * react-resizable-panels 在把手 disabled 变化或卸载时只反注册，不补发
 * onDragging(false)（库源码 PanelResizeHandle 的 effect cleanup）。面板拖到
 * collapsedSize 时调用方常常立刻把 disabled 切成 true，这就漏掉配对的 false：
 * 计数只增不减，遮罩永远不摘，整个页面再也点不动。这里兜底释放，并同步通知
 * 调用方自己的 onDragging(false)——调用方常把它接在自己的 resizing 状态上
 * （如 AppShell 的 isRightPanelResizing），不通知的话那边也会卡在拖拽态。
 */
function releaseIfDragging(
  isDraggingRef: RefObject<boolean>,
  onDraggingRef: RefObject<((isDragging: boolean) => void) | undefined>,
) {
  if (isDraggingRef.current) {
    isDraggingRef.current = false
    setPanelResizeDragging(false)
    onDraggingRef.current?.(false)
  }
}

/**
 * 面板之间的宽度/高度把手，统一的视觉见 app.css 里的 `resize-line`：
 * 静止 1px 细线，鼠标靠近变成 3px 深色粗线，拖动时更深。
 *
 * 竖线还是横线由 `react-resizable-panels` 按所在面板组的方向自己标注，不用传参。
 * 禁用时收成 0 宽并让开鼠标，这样折叠的面板旁边不会留一条拖不动的线。
 */
export function ResizeHandle({ className, disabled, onDragging, ...rest }: ResizeHandleProps) {
  const isDraggingRef = useRef(false)
  // 用 ref 拿最新回调，避免把内联箭头函数放进 effect 依赖导致每次渲染都重跑。
  const onDraggingRef = useRef(onDragging)
  onDraggingRef.current = onDragging

  useEffect(() => {
    if (disabled) releaseIfDragging(isDraggingRef, onDraggingRef)
  }, [disabled])

  useEffect(() => {
    return () => releaseIfDragging(isDraggingRef, onDraggingRef)
  }, [])

  return (
    <PanelResizeHandle
      {...rest}
      disabled={disabled}
      onDragging={(isDragging) => {
        // 幂等：库正常送达的 false 和上面的兜底释放只会有一个真正改动计数。
        if (isDragging === isDraggingRef.current) return
        isDraggingRef.current = isDragging
        setPanelResizeDragging(isDragging)
        onDragging?.(isDragging)
      }}
      className={cn(disabled ? "pointer-events-none w-0" : "resize-line", className)}
    />
  )
}

/**
 * `@blade-hq/ui` Resizable（react-resizable-panels v4）的把手，外观与拖拽遮罩同 `ResizeHandle`。
 * 各页面从 v2 迁到 v4 期间两者并存；v2 依赖移除时（#3065）`ResizeHandle` 一并删除。
 *
 * v4 把手的横竖由库写在元素上的 `aria-orientation` 标出，`resize-line` 的 v4 选择器见 app.css。
 */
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

/**
 * 记住分栏比例用的存储：localStorage 在隐私模式、受限 iframe 里读写会抛错，
 * 这只是布局偏好，失败时当作没存过，不能连累整页渲染。
 */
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
      // 忽略
    }
  },
}

/**
 * v4 可折叠面板跟一个「是否展开」的布尔状态双向同步（v2 的 collapse/expand + onCollapse/onExpand）：
 *
 * - `open` 变化时命令式展开或收起。面板常驻挂载、用折叠代替条件卸载，宽度变化才有过渡可言；
 *   面板重新挂载（例如从项目首页回到对话）时也按当前 `open` 对齐一次，所以 ref 用 state 接；
 * - 用户把面板拖到折叠（或从折叠拖开）时，经 Group 的 `onLayoutChanged` 回写 `onOpenChange`。
 *   挂载时的第一次布局只记下来、不回写，避免初始默认布局把外部状态改掉。
 */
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
  // 面板（连同分栏）重新挂载时，下一次布局回调又是「初始布局」，不能拿上一轮记下的状态跟它比
  const panelRef = useCallback((handle: PanelImperativeHandle | null) => {
    lastOpenRef.current = null
    setPanel(handle)
  }, [])
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange

  useLayoutEffect(() => {
    if (!panel) return
    // 分栏容器还没量到尺寸时库会抛「Layout not found」；那次的状态会在布局就绪后
    // 由默认布局与下一次 open 变化收敛，这里不让它把整页打挂
    try {
      if (open) panel.expand()
      else panel.collapse()
    } catch {
      // 忽略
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
