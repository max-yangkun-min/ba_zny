// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ScheduledTaskRunData } from "@/agent"
import { TaskRuns } from "./TaskRuns"

const { listScheduledTaskRuns } = vi.hoisted(() => ({ listScheduledTaskRuns: vi.fn() }))
vi.mock("@/agent", () => ({ scheduledTasksApi: { listScheduledTaskRuns } }))
vi.mock("@/agent/chat-host/ChatView", () => ({ ChatView: () => null }))

const completedRun: ScheduledTaskRunData = {
  id: "completed",
  task_id: "task",
  session_id: null,
  status: "completed",
  error: null,
  triggered_at: "2026-11-20T00:00:00Z",
  finished_at: "2026-11-20T00:01:00Z",
  script_output: null,
  exit_code: null,
  script_error: null,
  awakened: false,
}

let container: HTMLDivElement
let root: Root
let client: QueryClient

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  listScheduledTaskRuns.mockReset()
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  client.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

async function render(initialRunId?: string) {
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <TaskRuns taskId="task" timezone="UTC" initialRunId={initialRunId} />
    </QueryClientProvider>,
  ))
  await advance(1)
}

it.each([false, true])("首页每 10 秒发现新执行（已有终态记录：%s）", async (hasCompletedRun) => {
  listScheduledTaskRuns.mockResolvedValue(hasCompletedRun ? [completedRun] : [])
  await render()
  expect(listScheduledTaskRuns.mock.calls).toEqual([["task", 0]])

  listScheduledTaskRuns.mockResolvedValue([{ ...completedRun, id: "new", status: "failed" }])
  await advance(9_998)
  expect(listScheduledTaskRuns).toHaveBeenCalledTimes(1)
  await advance(2)
  expect(listScheduledTaskRuns).toHaveBeenNthCalledWith(2, "task", 0)
  expect(container.textContent).toContain("处理失败")
  await advance(10_000)
  expect(listScheduledTaskRuns).toHaveBeenNthCalledWith(3, "task", 0)
})

it.each([false, true])("已终态的展开记录不会重复轮询（直接链接：%s）", async (linked) => {
  listScheduledTaskRuns.mockResolvedValue([completedRun])
  await render(linked ? completedRun.id : undefined)
  if (!linked) {
    await act(async () => container.querySelector<HTMLButtonElement>("article button")!.click())
  }
  expect(container.querySelector('button[aria-expanded="true"]')).not.toBeNull()
  await advance(20_000)
  expect(listScheduledTaskRuns.mock.calls.filter((args) => args.length === 3))
    .toEqual([["task", 0, completedRun.id]])
})
