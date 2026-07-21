import { cn } from "../lib/utils"

interface ShimmerProps {
  children?: string
  className?: string
}

/** 流式等待时的呼吸文字效果（样式见 style.css 的 .blade-shimmer-text）。 */
export function Shimmer({ children = "正在思考...", className }: ShimmerProps) {
  return (
    <span className={cn("blade-shimmer-text text-sm font-medium", className)}>{children}</span>
  )
}
