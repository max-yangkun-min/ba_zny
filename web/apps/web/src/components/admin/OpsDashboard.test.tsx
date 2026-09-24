// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock("@/agent/api/client", () => ({ apiFetch }))
import { queryKeys } from "@/lib/query-keys"
import { OpsDashboard } from "./OpsDashboard"
let root: Root
let container: HTMLDivElement
let client: QueryClient
async function flush() {
  await act(async () => { await vi.advanceTimersByTimeAsync(10) })
}
async function click(label: string) {
  const button = Array.from(container.querySelectorAll("button")).find((node) => node.textContent === label)
  if (!button) throw new Error(`Missing button: ${label}`)
  await act(async () => {
    button.click()
  })
  await flush()
}
beforeEach(() => {
  vi.useFakeTimers()
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  apiFetch.mockReset()
  apiFetch.mockImplementation(async (path: string) => {
    if (path.includes("overview")) return { analyzed: true, latest_run: { status: "completed" } }
    if (path.includes("/sessions")) return { items: [{ id: path, title: path }] }
    return { items: Array.from({ length: 25 }, (_, index) => ({ name: `分类${index}`, session_count: 1 })) }
  })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  client.clear()
  container.remove()
  vi.useRealTimers()
})
it("只请求可见分类，进入已完成的概况不会重复刷新或后台轮询", async () => {
  await act(async () => root.render(<QueryClientProvider client={client}><OpsDashboard /></QueryClientProvider>))
  await flush()
  expect(apiFetch.mock.calls.map(([path]) => path)).toEqual(["/api/admin/ops/overview", "/api/admin/ops/tasks"])
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(apiFetch).toHaveBeenCalledTimes(2)
  expect(container.querySelectorAll("tbody > tr")).toHaveLength(20)
  await click("下一页")
  expect(container.querySelectorAll("tbody > tr")).toHaveLength(5)
  await click("能力使用")
  expect(apiFetch).toHaveBeenCalledWith("/api/admin/ops/capabilities")
  await click("任务类型")
  expect(apiFetch.mock.calls.filter(([path]) => path === "/api/admin/ops/tasks")).toHaveLength(2)
})
it("分析从运行中结束时刷新已展示的分类", async () => {
  let status = "running"
  apiFetch.mockImplementation(async (path: string) => path.includes("overview") ? { analyzed: true, latest_run: { status } } : { items: [] })
  await act(async () => root.render(<QueryClientProvider client={client}><OpsDashboard /></QueryClientProvider>))
  await flush()
  status = "completed"
  await act(async () => { await vi.advanceTimersByTimeAsync(2_100) })
  await flush()
  expect(apiFetch.mock.calls.filter(([path]) => path === "/api/admin/ops/tasks")).toHaveLength(2)
})
it("分类排序变化后按分类地址读取详情，不沿用同一行的旧会话", async () => {
  await act(async () => root.render(<QueryClientProvider client={client}><OpsDashboard /></QueryClientProvider>))
  await flush()
  await click("查看会话")
  expect(apiFetch).toHaveBeenCalledWith(`/api/admin/ops/tasks/${encodeURIComponent("分类0")}/sessions`)
  await act(async () => { client.setQueryData(queryKeys.admin.ops.list("tasks", ""), { items: [{ name: "新分类" }] }) })
  await flush()
  await click("查看会话")
  expect(apiFetch).toHaveBeenCalledWith(`/api/admin/ops/tasks/${encodeURIComponent("新分类")}/sessions`)
  expect(container.querySelector('a[href^="/history/"]')?.textContent).toContain(encodeURIComponent("新分类"))
})

it("离开页面期间分析完成，返回时重新读取分类结果", async () => {
  let status = "running"
  apiFetch.mockImplementation(async (path: string) => path.includes("overview") ? { analyzed: true, latest_run: { status } } : { items: [{ name: `结果-${status}` }] })
  await act(async () => root.render(<QueryClientProvider client={client}><OpsDashboard /></QueryClientProvider>))
  await flush()
  await act(async () => root.render(null))
  status = "completed"
  await act(async () => root.render(<QueryClientProvider client={client}><OpsDashboard /></QueryClientProvider>))
  await flush()
  expect(apiFetch.mock.calls.filter(([path]) => path === "/api/admin/ops/tasks").length).toBeGreaterThanOrEqual(2)
  expect(container.textContent).toContain("结果-completed")
})
