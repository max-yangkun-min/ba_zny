import { useIsTouchDevice } from "@/hooks/use-is-touch-device"
import { cn } from "@/lib/utils"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { Ellipsis } from "lucide-react"
import type { ReactNode } from "react"

/**
 * 行内「悬停才出现」的操作条（样式与用法见 hover-row.css：行容器加 `hover-row`）。
 *
 * 触屏设备没有悬停，操作条永远出不来。所以在触屏上：
 * - 默认只露一个始终可见的「更多」按钮，浮在行尾、不占名字宽度，点开后在弹层里给出同样的操作；
 * - `inlineOnTouch` 的操作条直接常显——只有一个按钮时，再套一层「更多」只是多点一下。
 *
 * `visible` 对应原来的 `data-visible`：需要常显（如正在执行）时传 true。
 */
export function HoverRowActions({
  className,
  visible = false,
  inlineOnTouch = false,
  children,
}: {
  className?: string
  visible?: boolean
  inlineOnTouch?: boolean
  children: ReactNode
}) {
  const isTouch = useIsTouchDevice()

  if (!isTouch || inlineOnTouch) {
    return (
      <div
        className={cn("hover-row-actions", className)}
        data-visible={visible || isTouch ? "true" : undefined}
      >
        {children}
      </div>
    )
  }

  return (
    <div className="hover-row-actions pr-1" data-visible="true">
      <TouchMoreActions className={className}>{children}</TouchMoreActions>
    </div>
  )
}

/**
 * 触屏设备上「悬停才出现」的一组操作的替身：一个始终可见的「更多」按钮，点开在弹层里给出同样的操作。
 * HoverRowActions 在触屏上用它；不走 hover-row、操作条本来就排在行内的地方（如文件树）也直接用它。
 *
 * `className` 给弹层里的操作条（排布、间距），`triggerClassName` 给「更多」按钮本身（在行里的位置）。
 */
export function TouchMoreActions({
  className,
  triggerClassName,
  children,
}: {
  className?: string
  triggerClassName?: string
  children: ReactNode
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          // 行本身多半可点（打开会话、打开文件），点「更多」不能顺带触发它
          onClick={(event) => event.stopPropagation()}
          className={cn("grid h-6 w-6 place-items-center rounded-md text-muted-foreground", triggerClassName)}
          aria-label="更多操作"
        >
          <Ellipsis size={14} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={4}
        className={cn("flex w-auto flex-row items-center gap-1 p-1", className)}
        // 弹层在 portal 里，但 React 事件仍沿组件树冒泡到行上：挡住，别让点操作顺带打开这一行
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </PopoverContent>
    </Popover>
  )
}
