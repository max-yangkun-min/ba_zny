import type * as React from "react"
import { HoverCard as HoverCardPrimitive } from "radix-ui"

import { cn } from "#lib/utils"
import { usePortalContainer } from "#lib/overlay-container"

export { HoverCard, HoverCardTrigger } from "#components/hover-card"

/** 与 CLI 生成的 HoverCardContent 同样式，只多了按弹层挂载约定挂载（见 lib/overlay-container.ts）。 */
export function HoverCardContent({
  className,
  align = "center",
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof HoverCardPrimitive.Content>) {
  const portalContainer = usePortalContainer()
  return (
    <HoverCardPrimitive.Portal data-slot="hover-card-portal" container={portalContainer}>
      <HoverCardPrimitive.Content
        data-slot="hover-card-content"
        align={align}
        sideOffset={sideOffset}
        className={cn(
          "z-50 w-64 origin-(--radix-hover-card-content-transform-origin) rounded-lg bg-popover p-2.5 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-hidden duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className
        )}
        {...props}
      />
    </HoverCardPrimitive.Portal>
  )
}
