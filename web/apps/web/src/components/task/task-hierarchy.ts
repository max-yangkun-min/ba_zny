import type { Task } from "@blade-hq/agent-kit/react"

export type TaskGroupStatus = "done" | "in_progress" | "pending" | "failed"

export interface TaskGroup {
  root: Task
  children: Task[]
  groupStatus: TaskGroupStatus
}

const COMPLETED_STATUSES = new Set<Task["status"]>(["done", "skipped"])

function getGroupStatus(tasks: Task[]): TaskGroupStatus {
  if (tasks.some((t) => t.status === "failed")) return "failed"
  if (tasks.some((t) => t.status === "in_progress")) return "in_progress"
  if (tasks.every((t) => COMPLETED_STATUSES.has(t.status))) return "done"
  return "pending"
}

/**
 * Group tasks by their top-level number prefix (e.g. "1", "2").
 * Uses the `number` field from backend directly — no DAG inference.
 */
export function computeGroups(tasks: Task[]): TaskGroup[] {
  const groupMap = new Map<string, { root: Task | null; children: Task[] }>()
  const groupOrder: string[] = []

  for (const task of tasks) {
    const topLevel = task.number.split(".")[0] || task.id
    const isRoot = !task.number.includes(".")

    let group = groupMap.get(topLevel)
    if (!group) {
      group = { root: null, children: [] }
      groupMap.set(topLevel, group)
      groupOrder.push(topLevel)
    }

    if (isRoot) {
      group.root = task
    } else {
      group.children.push(task)
    }
  }

  return groupOrder
    .map((key) => {
      const group = groupMap.get(key)!
      const root = group.root ?? group.children[0]
      const children = group.root ? group.children : group.children.slice(1)
      return {
        root,
        children,
        groupStatus: getGroupStatus([root, ...children]),
      }
    })
    .filter((g) => g.root != null)
}

export function findCurrentTask(tasks: Task[]) {
  return tasks.find((task) => task.status === "in_progress")
}

export function findNextReadyTask(tasks: Task[], currentTaskId?: string) {
  const completedIds = new Set(
    tasks.filter((task) => COMPLETED_STATUSES.has(task.status)).map((task) => task.id),
  )

  for (const task of tasks) {
    if (task.id === currentTaskId || task.status !== "pending") {
      continue
    }

    if (task.depends_on.every((depId) => completedIds.has(depId))) {
      return task
    }
  }

  return undefined
}
