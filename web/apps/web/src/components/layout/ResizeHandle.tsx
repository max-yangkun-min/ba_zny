import { cn } from "@/lib/utils"
import { PanelResizeHandle } from "react-resizable-panels"
import { useEffect, useRef } from "react"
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
