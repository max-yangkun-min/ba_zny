import type { Task } from "@agent/core"
import { StatusBadge } from "../common/StatusBadge"

export function TaskItem({
  task,
  depth,
  blockedBy,
  critical,
}: {
  task: Task
  depth: number
  blockedBy: string[]
  critical: boolean
}) {
  return (
    <div
      className="rounded-lg border border-transparent px-2 py-1.5"
      style={{ marginLeft: `${depth * 14}px` }}
    >
      <div className="flex items-center gap-2">
        <StatusBadge status={task.status} />
        <span className="flex-1 truncate text-xs text-[hsl(var(--foreground))]">{task.goal}</span>
        {critical && (
          <span className="shrink-0 rounded-full bg-[hsl(var(--accent))] px-2 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
            critical
          </span>
        )}
        {task.skills.length > 0 && (
          <span className="shrink-0 text-[10px] text-[hsl(var(--muted-foreground))]">
            {task.skills.join(", ")}
          </span>
        )}
      </div>
      {blockedBy.length > 0 && (
        <div className="mt-1 pl-6 text-[10px] text-amber-300">
          blocked by: {blockedBy.join(", ")}
        </div>
      )}
    </div>
  )
}
