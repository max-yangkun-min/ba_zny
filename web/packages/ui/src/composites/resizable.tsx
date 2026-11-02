import * as React from "react"
import { Separator, type SeparatorProps } from "react-resizable-panels"

export { ResizablePanel, ResizablePanelGroup } from "#components/resizable"
export {
  type GroupImperativeHandle,
  type Layout,
  type LayoutChangedMeta,
  type LayoutStorage,
  type PanelImperativeHandle,
  type PanelSize,
  useDefaultLayout,
  usePanelRef,
} from "react-resizable-panels"

/**
 * 不带 CLI 版外观的分栏把手：外观交给调用方的 class（CLI 版自带的细线与伪元素会跟产品把手样式打架）。
 *
 * v4 没有拖拽回调，`onDraggingChange` 通过观察库写在元素上的 `data-separator`（拖动中为 `active`）得到，
 * 卸载时若仍在拖动会补一次 `false`，调用方据此维护全局拖拽遮罩之类的成对状态。
 */
export function ResizableSeparator({
  onDraggingChange,
  ...props
}: Omit<SeparatorProps, "elementRef"> & {
  onDraggingChange?: (dragging: boolean) => void
}) {
  const elementRef = React.useRef<HTMLDivElement | null>(null)
  const onDraggingChangeRef = React.useRef(onDraggingChange)
  onDraggingChangeRef.current = onDraggingChange

  React.useEffect(() => {
    const element = elementRef.current
    if (!element) return
    let dragging = false
    const sync = () => {
      const next = element.getAttribute("data-separator") === "active"
      if (next === dragging) return
      dragging = next
      onDraggingChangeRef.current?.(next)
    }
    const observer = new MutationObserver(sync)
    observer.observe(element, { attributes: true, attributeFilter: ["data-separator"] })
    sync()
    return () => {
      observer.disconnect()
      if (dragging) onDraggingChangeRef.current?.(false)
    }
  }, [])

  return <Separator elementRef={elementRef} {...props} />
}
