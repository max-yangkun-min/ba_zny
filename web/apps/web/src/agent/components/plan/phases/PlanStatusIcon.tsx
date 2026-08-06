import { CheckCircle2, Circle, Loader2, XCircle } from "lucide-react"
import type { PlanNode } from "../types"

export function PlanStatusIcon({
  status,
  size = 16,
}: {
  status: PlanNode["status"]
  size?: number
}) {
  if (status === "pending") {
    return (
      <Circle
        size={size}
        className="shrink-0 text-[hsl(var(--muted-foreground))] transition-transform duration-300"
      />
    )
  }

  if (status === "running") {
    return (
      <Loader2
        size={size}
        className="shrink-0 animate-spin text-[hsl(var(--primary))] transition-transform duration-300"
      />
    )
  }

  if (status === "done") {
    return (
      <CheckCircle2
        size={size}
        className="shrink-0 scale-105 text-[hsl(var(--swf-success))] transition-transform duration-300"
      />
    )
  }

  return (
    <XCircle
      size={size}
      className="shrink-0 text-destructive transition-transform duration-300"
    />
  )
}
