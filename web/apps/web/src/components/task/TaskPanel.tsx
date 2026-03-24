import { cn } from "@/lib/utils"
import { useTaskStore } from "@agent/core"
import type { Task } from "@agent/core"
import { ChevronDown, ListTodo } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { TaskItem } from "./TaskItem"
import { type TaskGroup, computeGroups, findCurrentTask, findNextReadyTask } from "./task-hierarchy"

const EMPTY_TASKS: Task[] = []
const COMPLETED_STATUSES = new Set(["done", "skipped"])

export function TaskPanel({ sessionId }: { sessionId: string }) {
  const tasks = useTaskStore((s) => s.tasks[sessionId] ?? EMPTY_TASKS)
  const [collapsed, setCollapsed] = useState(true)
  const [manualOverrides, setManualOverrides] = useState<Record<string, boolean>>({})
  const prevGroupStatusRef = useRef<Record<string, string>>({})

  const groups = useMemo(() => computeGroups(tasks), [tasks])

  // 当 groupStatus 变化时，清除对应组的手动覆盖
  useEffect(() => {
    const prev = prevGroupStatusRef.current
    const next: Record<string, string> = {}
    const toClear: string[] = []

    for (const group of groups) {
      const id = group.root.id
      next[id] = group.groupStatus
      if (prev[id] != null && prev[id] !== group.groupStatus) {
        toClear.push(id)
      }
    }

    prevGroupStatusRef.current = next

    if (toClear.length > 0) {
      setManualOverrides((cur) => {
        const updated = { ...cur }
        for (const id of toClear) {
          delete updated[id]
        }
        return updated
      })
    }
  }, [groups])

  if (tasks.length === 0) {
    return (
      <div className="border-b bg-[hsl(var(--card))] px-4 py-3">
        <div className="flex items-center gap-2 text-[hsl(var(--muted-foreground))]">
          <div
            className="flex h-7 w-7 items-center justify-center rounded-xl bg-[hsl(var(--accent))]"
          >
            <ListTodo size={14} />
          </div>
          <div className="min-w-0">
            <p className="text-xs font-medium uppercase tracking-wide">任务</p>
            <p className="mt-1 text-xs">
              当前会话尚未生成任务拆解，开始规划或执行后会显示进度。
            </p>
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
        <span
          className="text-xs font-medium uppercase tracking-wide text-[hsl(var(--muted-foreground))]"
        >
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
              manualOverride={manualOverrides[group.root.id]}
              onToggle={() => {
                const autoExpanded =
                  group.groupStatus === "in_progress" || group.groupStatus === "failed"
                setManualOverrides((cur) => ({
                  ...cur,
                  [group.root.id]: !(cur[group.root.id] ?? autoExpanded),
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
