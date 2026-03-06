import { cn } from "@/lib/utils"
import { useTaskStore } from "@agent/core"
import type { Task } from "@agent/core"
import { ChevronDown, ListTodo } from "lucide-react"
import { useState } from "react"
import { TaskItem } from "./TaskItem"

const EMPTY_TASKS: Task[] = []

export function TaskPanel({ sessionId }: { sessionId: string }) {
  const tasks = useTaskStore((s) => s.tasks[sessionId] ?? EMPTY_TASKS)
  const [collapsed, setCollapsed] = useState(false)

  if (tasks.length === 0) return null

  const doneCount = tasks.filter((t) => t.status === "done").length
  const doneIds = new Set(
    tasks
      .filter((task) => task.status === "done" || task.status === "skipped")
      .map((task) => task.id),
  )
  const depthMap = new Map<string, number>()
  const criticalMap = new Map<string, number>()

  const depthFor = (task: Task): number => {
    const cached = depthMap.get(task.id)
    if (cached != null) return cached
    const depth =
      task.depends_on.length === 0
        ? 0
        : 1 +
          Math.max(
            ...task.depends_on.map((depId) => {
              const parent = tasks.find((item) => item.id === depId)
              return parent ? depthFor(parent) : 0
            }),
          )
    depthMap.set(task.id, depth)
    return depth
  }

  const criticalFor = (task: Task): number => {
    const cached = criticalMap.get(task.id)
    if (cached != null) return cached
    const children = tasks.filter((candidate) => candidate.depends_on.includes(task.id))
    const score =
      children.length === 0 ? 1 : 1 + Math.max(...children.map((child) => criticalFor(child)))
    criticalMap.set(task.id, score)
    return score
  }

  const maxCritical = Math.max(...tasks.map((task) => criticalFor(task)))

  return (
    <div className="border-b bg-[hsl(var(--card))]">
      <button
        type="button"
        onClick={() => setCollapsed(!collapsed)}
        className="flex w-full items-center gap-2 px-4 py-2.5 text-left transition-colors hover:bg-[hsl(var(--accent))]"
      >
        <ListTodo size={13} className="text-[hsl(var(--primary))]" />
        <span className="text-xs font-medium uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
          Tasks
        </span>
        <span className="text-xs text-[hsl(var(--muted-foreground))]">
          {doneCount}/{tasks.length}
        </span>
        <ChevronDown
          size={13}
          className={cn(
            "ml-auto text-[hsl(var(--muted-foreground))] transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {!collapsed && (
        <div className="flex flex-col gap-0.5 px-3 pb-2">
          {tasks.map((task) => (
            <TaskItem
              key={task.id}
              task={task}
              depth={depthFor(task)}
              blockedBy={task.depends_on.filter((depId) => !doneIds.has(depId))}
              critical={criticalFor(task) === maxCritical}
            />
          ))}
        </div>
      )}
    </div>
  )
}
