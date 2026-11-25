// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { StorageGovernancePanel } from "./StorageGovernancePanel"

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock("@/agent/api/client", () => ({ apiFetch }))

const idle = {
  session_id: "idle", title: "年度汇总", user_id: "user", user_name: "运营员",
  last_active_at: "2026-10-01T08:00:00Z", total_bytes: 12582912, jsonl_bytes: 12582912,
  media_bytes: 0, tool_results_bytes: 0, run_spec_fields_bytes: 0,
  running: false, is_legacy_candidate: true,
}
let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  container.remove()
  vi.useRealTimers()
})

const findButton = (label: string) => [...document.querySelectorAll("button")].find((button) => button.textContent === label)!
const flush = async (ms = 20) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const click = async (element: HTMLElement) => act(async () => element.click())

it.each(["compact", "delete"] as const)("submits %s, polls progress, and refreshes the scan", async (action) => {
  let polls = 0
  let scans = 0
  apiFetch.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/admin/storage/sessions?")) {
      scans++
      return {
        users: [{ id: "user", name: "运营员" }],
        summary: { scanned_sessions: 2, matched_sessions: 2, total_bytes: idle.total_bytes * 2 },
        items: [idle, { ...idle, session_id: "live", title: "进行中的汇总", running: true }],
      }
    }
    if (path === `/api/admin/storage/${action}`) return { job_id: "job", total: 1 }
    if (path === "/api/admin/storage/jobs/job") {
      const finished = ++polls > 1
      return {
        job_id: "job", action, status: finished ? "completed" : "running",
        total: 1, done: Number(finished), succeeded: Number(finished), skipped: 0, failed: 0,
        freed_bytes: finished ? 1048576 : 0,
        results: finished ? [{ session_id: "idle", status: "succeeded", freed_bytes: 1048576 }] : [],
      }
    }
    throw new Error(`Unexpected request ${path}`)
  })

  await act(async () => root.render(<QueryClientProvider client={client}><StorageGovernancePanel /></QueryClientProvider>))
  await flush()
  expect(container.textContent).toContain("年度汇总")
  expect(container.querySelector<HTMLInputElement>('[aria-label="选择 进行中的汇总"]')?.disabled).toBe(true)
  await click(container.querySelector<HTMLInputElement>('[aria-label="选择 年度汇总"]')!)
  expect(container.textContent).toContain("已选 1 个会话")

  if (action === "delete") {
    await click(findButton("清理删除选中"))
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("1 个会话（列表合计 12 MB）")
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain("删除后无法恢复")
    expect(apiFetch.mock.calls.some(([path]) => path === "/api/admin/storage/delete")).toBe(false)
    await click(findButton("取消"))
    await click(findButton("清理删除选中"))
    await click(findButton("永久删除"))
  } else {
    await click(findButton("一键整理瘦身（无损）"))
  }

  expect(apiFetch).toHaveBeenCalledWith(`/api/admin/storage/${action}`, expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ session_ids: ["idle"], ...(action === "delete" ? { confirm: true } : {}) }),
  }))
  await flush()
  expect(container.textContent).toContain("进行中")
  await flush(1100)
  await flush()
  expect(container.textContent).toContain("净释放 1 MB")
  expect(polls).toBeGreaterThanOrEqual(2)
  expect(scans).toBe(2)
})
