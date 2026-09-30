import type * as React from "react"
import { forwardRef } from "react"
import { Dialog as DialogPrimitive } from "radix-ui"
import { X } from "lucide-react"

import { cn } from "#lib/utils"
import { useOverlayRoot } from "#lib/overlay-container"
import { loopTabInShadowRoot } from "#lib/shadow-focus"

export { Dialog, DialogClose, DialogPortal, DialogTrigger } from "#components/dialog"

// 产品弹窗外观：卡片底 + 细边框 + 浮层阴影 + 12px 圆角，遮罩压暗并模糊背景，开合时长跟随
// 产品动效 token。模态只挂弹层根（见 lib/overlay-container.ts）。

// Radix Portal attaches a ref to its child. React 18 needs explicit forwarding;
// passing ref through a plain function only works in React 19.
export const DialogOverlay = forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(function DialogOverlay({ className, ...props }, ref) {
  return (
    <DialogPrimitive.Overlay
      ref={ref}
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 z-50 bg-black/45 backdrop-blur-sm duration-(--motion-duration-fast) data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0",
        className
      )}
      {...props}
    />
  )
})

export function DialogContent({
  className,
  children,
  onKeyDown,
  showCloseButton = true,
  overlayClassName,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
  /** 遮罩的外观覆盖，例如内容自己铺满视口、不需要再压暗一层时传 `bg-transparent backdrop-blur-none`。 */
  overlayClassName?: string
}) {
  const overlayRoot = useOverlayRoot()
  return (
    <DialogPrimitive.Portal data-slot="dialog-portal" container={overlayRoot}>
      <DialogOverlay className={overlayClassName} />
      <DialogPrimitive.Content
        onKeyDown={(event) => {
          onKeyDown?.(event)
          loopTabInShadowRoot(event)
        }}
        data-slot="dialog-content"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-[12px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-6 shadow-[var(--swf-shadow-overlay)] duration-(--motion-duration-fast) data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95",
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            className="absolute top-4 right-4 rounded-[8px] p-2 text-[hsl(var(--muted-foreground))] opacity-90 transition-colors hover:bg-[hsl(var(--accent))] hover:opacity-100 focus:outline-none disabled:pointer-events-none"
          >
            <X size={16} />
            <span className="sr-only">关闭</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
}

export function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="dialog-header" className={cn("flex flex-col gap-1.5", className)} {...props} />
}

export function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", className)}
      {...props}
    />
  )
}

export function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg font-semibold text-[hsl(var(--foreground))]", className)}
      {...props}
    />
  )
}

export function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-sm text-[hsl(var(--muted-foreground))]", className)}
      {...props}
    />
  )
}
