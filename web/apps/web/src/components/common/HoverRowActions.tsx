import { useIsTouchDevice } from "@/hooks/use-is-touch-device"
import { cn } from "@/lib/utils"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { Ellipsis } from "lucide-react"
import type { ReactNode } from "react"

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
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </PopoverContent>
    </Popover>
  )
}
