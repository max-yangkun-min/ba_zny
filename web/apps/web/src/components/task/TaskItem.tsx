import type { Task } from "@agent/core"
import { StatusBadge } from "../common/StatusBadge"

export function TaskItem({ task }: { task: Task }) {
  return (
    <div className="flex items-center gap-2 rounded px-2 py-1.5">
      <StatusBadge status={task.status} />
      <span className="flex-1 truncate text-xs text-[hsl(var(--foreground))]">{task.goal}</span>
      {task.skills.length > 0 && (
        <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">
          {task.skills.join(", ")}
        </span>
      )}
    </div>
  )
}
