import { cn } from "@/lib/utils"
import { PanelResizeHandle } from "react-resizable-panels"
import type { ComponentProps } from "react"

type ResizeHandleProps = ComponentProps<typeof PanelResizeHandle>

/**
 * 面板之间的宽度/高度把手，统一的视觉见 app.css 里的 `resize-line`：
 * 静止 1px 细线，鼠标靠近变成 3px 深色粗线，拖动时更深。
 *
 * 竖线还是横线由 `react-resizable-panels` 按所在面板组的方向自己标注，不用传参。
 * 禁用时收成 0 宽并让开鼠标，这样折叠的面板旁边不会留一条拖不动的线。
 */
export function ResizeHandle({ className, disabled, ...rest }: ResizeHandleProps) {
  return (
    <PanelResizeHandle
      {...rest}
      disabled={disabled}
      className={cn(disabled ? "pointer-events-none w-0" : "resize-line", className)}
    />
  )
}
