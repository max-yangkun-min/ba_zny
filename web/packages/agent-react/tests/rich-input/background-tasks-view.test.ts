import { describe, expect, it } from "vitest"
import type { BackgroundTask } from "@blade-hq/agent-client/internal"
import {
  STATUS_LABELS,
  entryLabel,
  formatStartedAt,
  splitTasks,
  statusLabel,
} from "../../src/rich-input/lib/background-tasks-view"

function task(id: string, status: BackgroundTask["status"], startedAt = 1_000): BackgroundTask {
  return { id, command: `run ${id}`, status, elapsed_seconds: 1, started_at: startedAt }
}

describe("后台任务分组", () => {
  it("主区留下还在跑的和出了问题的，其余进历史", () => {
    const { activeTasks, historyTasks } = splitTasks(
      [
        task("bg-run", "running"),
        task("bg-start", "starting"),
        task("bg-stopping", "cancelling"),
        task("bg-fail", "failed"),
        task("bg-lost", "lost"),
        task("bg-ok", "succeeded"),
        task("bg-stopped", "cancelled"),
      ],
      [],
    )

    expect(activeTasks.map((t) => t.id)).toEqual([
      "bg-run",
      "bg-start",
      "bg-stopping",
      "bg-fail",
      "bg-lost",
    ])
    expect(historyTasks.map((t) => t.id)).toEqual(["bg-ok", "bg-stopped"])
  })

  it("「隐藏」把异常挪进历史，而不是让它消失", () => {
    const tasks = [task("bg-lost", "lost"), task("bg-ok", "succeeded")]

    const { activeTasks, historyTasks } = splitTasks(tasks, ["bg-lost"])

    expect(activeTasks).toEqual([])
    expect(historyTasks.map((t) => t.id)).toContain("bg-lost")
  })

  it("「隐藏」不能藏起还在运行的任务", () => {
    const { activeTasks } = splitTasks([task("bg-run", "running")], ["bg-run"])

    expect(activeTasks.map((t) => t.id)).toEqual(["bg-run"])
  })

  it("运行中和需要关注分开计数，异常不算进运行中", () => {
    const { runningCount, attentionCount } = splitTasks(
      [
        task("bg-run", "running"),
        task("bg-start", "starting"),
        task("bg-fail", "failed"),
        task("bg-gone", "lost"),
        task("bg-ok", "succeeded"),
      ],
      [],
    )

    expect(runningCount).toBe(2)
    expect(attentionCount).toBe(2)
  })

  it("历史按启动时间倒序，最近的在最前", () => {
    const { historyTasks } = splitTasks(
      [
        task("bg-old", "succeeded", 1_000),
        task("bg-new", "succeeded", 3_000),
        task("bg-mid", "cancelled", 2_000),
      ],
      [],
    )

    expect(historyTasks.map((t) => t.id)).toEqual(["bg-new", "bg-mid", "bg-old"])
  })
})

describe("状态文案", () => {
  it("后端每个状态都有中文，不会漏出英文", () => {
    const backendStatuses: BackgroundTask["status"][] = [
      "starting",
      "running",
      "cancelling",
      "succeeded",
      "failed",
      "cancelled",
      "lost",
    ]

    for (const status of backendStatuses) {
      expect(STATUS_LABELS[status]).toBeTruthy()
      expect(statusLabel(status)).not.toBe(status)
    }
  })

  it("lost 说的是状态未知，不是失败", () => {
    expect(statusLabel("lost")).toBe("状态未知")
    expect(statusLabel("failed")).toBe("失败")
  })
})

describe("入口文案", () => {
  it("有运行中就只说运行中", () => {
    expect(entryLabel(2, 3, 10)).toBe("后台任务，2 个运行中")
  })

  it("没有运行中才轮到需要关注的", () => {
    expect(entryLabel(0, 3, 10)).toBe("后台任务，3 个需要关注")
  })

  it("全是历史时说清楚这里只剩历史", () => {
    expect(entryLabel(0, 0, 10)).toBe("后台任务，10 条历史")
  })
})

describe("启动时间", () => {
  const now = new Date(2026, 7, 5, 10, 0)

  it("当天只给时间", () => {
    const started = new Date(2026, 7, 5, 17, 30).getTime() / 1000

    expect(formatStartedAt(started, now)).toBe("17:30")
  })

  it("跨天补上日期，昨天的 17:30 不会被当成今天", () => {
    const started = new Date(2026, 7, 4, 17, 30).getTime() / 1000

    expect(formatStartedAt(started, now)).toBe("8月4日 17:30")
  })

  it("时间缺失时说清楚，而不是显示 1970", () => {
    expect(formatStartedAt(null, now)).toBe("启动时间未知")
    expect(formatStartedAt(0, now)).toBe("启动时间未知")
  })
})
