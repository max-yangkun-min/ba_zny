import { cn } from "../../lib/utils"

interface ShimmerProps {
  children?: string
  className?: string
}

export function Shimmer({ children = "Thinking...", className }: ShimmerProps) {
  return <span className={cn("shimmer-text text-sm font-medium", className)}>{children}</span>
}
