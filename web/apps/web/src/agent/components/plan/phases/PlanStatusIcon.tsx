import { CheckCircle2, Circle, Loader2, XCircle } from "lucide-react"
import type { PlanNode } from "@blade-hq/agent-react/internal"

export function PlanStatusIcon({
  status,
  size = 16,
}: {
  status: PlanNode["status"]
  size?: number
}) {
  if (status === "pending") {
    return <Circle size={size} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
  }

  if (status === "running") {
    return (
      <Loader2 size={size} className="shrink-0 animate-spin text-[hsl(var(--primary))]" />
    )
  }

  if (status === "done") {
    return (
      <CheckCircle2
        size={size}
        className="motion-confirm-pop shrink-0 text-[hsl(var(--swf-success))]"
      />
    )
  }

  return <XCircle size={size} className="shrink-0 text-destructive" />
}
