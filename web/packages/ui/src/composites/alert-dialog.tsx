import type * as React from "react"
import { AlertDialog as AlertDialogPrimitive } from "radix-ui"

import { AlertDialogOverlay } from "#components/alert-dialog"
import { cn } from "#lib/utils"
import { useOverlayRoot } from "#lib/overlay-container"
import { loopTabInShadowRoot } from "#lib/shadow-focus"

export {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "#components/alert-dialog"

/**
 * 与 CLI 生成的 AlertDialogContent 同样式，只多了挂到弹层根（见 lib/overlay-container.ts）。
 * `overlayClassName` 给遮罩追加样式：各处原有确认框的遮罩深浅不一，迁移时用它保持原外观。
 */
export function AlertDialogContent({
  className,
  overlayClassName,
  size = "default",
  onKeyDown,
  ...props
}: React.ComponentProps<typeof AlertDialogPrimitive.Content> & {
  overlayClassName?: string
  size?: "default" | "sm"
}) {
  const overlayRoot = useOverlayRoot()
  return (
    <AlertDialogPrimitive.Portal data-slot="alert-dialog-portal" container={overlayRoot}>
      <AlertDialogOverlay className={overlayClassName} />
      <AlertDialogPrimitive.Content
        onKeyDown={(event) => {
          onKeyDown?.(event)
          loopTabInShadowRoot(event)
        }}
        data-slot="alert-dialog-content"
        data-size={size}
        className={cn(
          "group/alert-dialog-content fixed top-1/2 left-1/2 z-50 grid w-full -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none data-[size=default]:max-w-xs data-[size=sm]:max-w-xs data-[size=default]:sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className
        )}
        {...props}
      />
    </AlertDialogPrimitive.Portal>
  )
}
