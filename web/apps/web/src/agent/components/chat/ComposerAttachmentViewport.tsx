import type { ComponentProps } from "react"
import { cn } from "../../lib/utils"

/** Keep large attachment sets scrollable without pushing the editor off screen. */
export function ComposerAttachmentViewport({
  className,
  ...props
}: ComponentProps<"div">) {
  return (
    <div
      className={cn("min-h-0 max-h-40 overflow-y-auto overscroll-contain", className)}
      {...props}
    />
  )
}
