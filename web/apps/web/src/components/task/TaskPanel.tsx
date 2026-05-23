import { cn } from "@/lib/utils"
import { useTaskStore } from "@blade-hq/agent-kit/react"
import type { Task } from "@blade-hq/agent-kit/react"
import { ChevronDown, ListTodo } from "lucide-react"
import { useMemo, useRef, useState } from "react"
import { TaskItem } from "./TaskItem"
import { type TaskGroup, computeGroups, findCurrentTask, findNextReadyTask } from "./task-hierarchy"

const EMPTY_TASKS: Task[] = []
const COMPLETED_STATUSES = new Set(["done", "skipped"])

export function TaskPanel({ sessionId }: { sessionId: string }) {
  const tasks = useTaskStore((s) => s.tasks[sessionId] ?? EMPTY_TASKS)
  const [collapsed, setCollapsed] = useState(true)
  const [manualOverrides, setManualOverrides] = useState<
    Record<string, { expanded: boolean; groupStatus: string }>
  >({})

  const groups = useMemo(() => computeGroups(tasks), [tasks])

  // Prune stale overrides when group statuses change (no useEffect — render-time ref check)
  const prevGroupStatusRef = useRef<Record<string, string>>({})
  const currentGroupStatus = useMemo(
    () => Object.fromEntries(groups.map((g) => [g.root.id, g.groupStatus])),
    [groups],
  )
  if (prevGroupStatusRef.current !== currentGroupStatus) {
    const prev = prevGroupStatusRef.current
    prevGroupStatusRef.current = currentGroupStatus
    // If any group's status changed, clear its manual override
    const changed = Object.keys(currentGroupStatus).some(
      (id) => prev[id] !== undefined && prev[id] !== currentGroupStatus[id],
    )
    if (changed && Object.keys(manualOverrides).length > 0) {
      setManualOverrides((cur) => {
        const next: typeof cur = {}
        for (const [id, override] of Object.entries(cur)) {
          if (currentGroupStatus[id] === override.groupStatus) {
            next[id] = override
          }
        }
        return Object.keys(next).length === Object.keys(cur).length ? cur : next
      })
    }
  }

  const visibleOverrides = useMemo(() => {
    return Object.fromEntries(
      Object.entries(manualOverrides)
        .filter(([id, override]) =>
          groups.some(
            (group) => group.root.id === id && group.groupStatus === override.groupStatus,
          ),
        )
        .map(([id, override]) => [id, override.expanded]),
    )
  }, [groups, manualOverrides])

  if (tasks.length === 0) {
    return (
      <div className="border-b bg-[hsl(var(--card))] px-4 py-3">
        <div className="flex items-center gap-2 text-[hsl(var(--muted-foreground))]">
          <div className="flex h-7 w-7 items-center justify-center rounded-xl bg-[hsl(var(--accent))]">
            <ListTodo size={14} />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide">任务</p>
            <p className="mt-1 text-xs">当前会话尚未生成任务拆解，开始规划或执行后会显示进度。</p>
          </div>
        </div>
      </div>
    )
  }

  const completedCount = tasks.filter((t) => COMPLETED_STATUSES.has(t.status)).length
  const progress = Math.round((completedCount / tasks.length) * 100)
  const currentTask = findCurrentTask(tasks)
  const nextTask = findNextReadyTask(tasks, currentTask?.id)
  const currentTaskLabel = currentTask?.goal ?? "暂无进行中任务"
  const nextTaskLabel =
    nextTask?.goal ?? (completedCount === tasks.length ? "全部完成" : "暂无后续任务")

  return (
    <div className="border-b bg-[hsl(var(--card))]">
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        className={
          "flex w-full min-w-0 items-center gap-2 px-4 py-2.5 text-left " +
          "transition-colors hover:bg-[hsl(var(--accent))]"
        }
      >
        <ListTodo size={13} className="text-[hsl(var(--primary))]" />
        <span className="text-xs font-medium uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
          任务
        </span>
        <span className="text-xs tabular-nums text-[hsl(var(--muted-foreground))]">
          {completedCount}/{tasks.length}
        </span>
        <div className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-[hsl(var(--muted))]">
          <div
            className="h-full rounded-full bg-emerald-500 transition-[width]"
            style={{ width: `${progress}%` }}
          />
        </div>
        <span className="min-w-0 flex-1 truncate text-xs text-[hsl(var(--foreground))]">
          {currentTaskLabel}
        </span>
        <span className="shrink-0 text-xs text-[hsl(var(--muted-foreground))]">&rarr;</span>
        <span className="min-w-0 flex-1 truncate text-xs text-[hsl(var(--muted-foreground))]">
          {nextTaskLabel}
        </span>
        <ChevronDown
          size={13}
          className={cn(
            "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {!collapsed && (
        <div className="max-h-48 overflow-y-auto px-3 pb-2">
          {groups.map((group) => (
            <TaskGroupView
              key={group.root.id}
              group={group}
              manualOverride={visibleOverrides[group.root.id]}
              onToggle={() => {
                const autoExpanded =
                  group.groupStatus === "in_progress" || group.groupStatus === "failed"
                setManualOverrides((cur) => ({
                  ...cur,
                  [group.root.id]: {
                    expanded: !(visibleOverrides[group.root.id] ?? autoExpanded),
                    groupStatus: group.groupStatus,
                  },
                }))
              }}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function TaskGroupView({
  group,
  manualOverride,
  onToggle,
}: {
  group: TaskGroup
  manualOverride?: boolean
  onToggle: () => void
}) {
  const autoExpanded = group.groupStatus === "in_progress" || group.groupStatus === "failed"
  const expanded = manualOverride ?? autoExpanded

  return (
    <div className="flex flex-col gap-0.5">
      <TaskItem
        task={group.root}
        number={group.root.number}
        groupStatus={group.children.length > 0 ? group.groupStatus : undefined}
        expandable={group.children.length > 0}
        expanded={expanded}
        onToggle={group.children.length > 0 ? onToggle : undefined}
      />
      {expanded &&
        group.children.map((task) => <TaskItem key={task.id} task={task} number={task.number} />)}
    </div>
  )
}
