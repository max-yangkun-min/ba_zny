import type { Task } from "@agent/core"
import { StatusBadge } from "../common/StatusBadge"

export function TaskItem({ task }: { task: Task }) {
  return (
    <div className="flex items-center gap-2 rounded px-2 py-1 text-xs">
      <StatusBadge status={task.status} />
      <span className="flex-1 truncate">{task.goal}</span>
      {task.skills.length > 0 && (
        <span className="text-[hsl(var(--muted-foreground))]">{task.skills.join(", ")}</span>
      )}
    </div>
  )
}
