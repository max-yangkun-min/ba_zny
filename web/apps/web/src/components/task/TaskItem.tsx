import type { Task } from "@blade-hq/agent-kit/react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { StatusBadge } from "../common/StatusBadge"
import type { TaskGroupStatus } from "./task-hierarchy"

export function TaskItem({
  task,
  number,
  groupStatus,
  expandable = false,
  expanded = false,
  onToggle,
}: {
  task: Task
  number: string
  /** When set, the badge shows group status instead of individual task status. */
  groupStatus?: TaskGroupStatus
  expandable?: boolean
  expanded?: boolean
  onToggle?: () => void
}) {
  const displayStatus = groupStatus ?? task.status

  const content = (
    <div className="flex min-w-0 items-center gap-2">
      {expandable &&
        (expanded ? (
          <ChevronDown size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronRight size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        ))}
      <span className="shrink-0 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
        {number}
      </span>
      <StatusBadge status={displayStatus} />
      <span className="min-w-0 flex-1 truncate text-xs text-[hsl(var(--foreground))]">
        {task.goal}
      </span>
      {task.skills.length > 0 && (
        <span className="shrink-0 truncate text-[10px] text-[hsl(var(--muted-foreground))]">
          {task.skills.join(", ")}
        </span>
      )}
    </div>
  )

  if (onToggle) {
    return (
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="w-full rounded-lg border border-transparent px-2 py-1.5 text-left transition-colors hover:bg-[hsl(var(--accent))]"
      >
        {content}
      </button>
    )
  }

  return <div className="rounded-lg border border-transparent px-2 py-1.5 pl-8">{content}</div>
}
