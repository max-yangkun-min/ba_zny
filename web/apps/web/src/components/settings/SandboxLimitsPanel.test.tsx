// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const api = vi.hoisted(() => vi.fn())
const users = vi.hoisted(() => vi.fn())
vi.mock("@/agent", () => ({ apiFetch: api }))
// The picker reads the console directory; mocking it keeps the panel test from
// pulling the whole chat SDK into a jsdom environment.
vi.mock("@/agent/api/sessions", () => ({ listConsoleUsers: users }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { SandboxLimitsPanel } from "./SandboxLimitsPanel"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  users.mockResolvedValue({ items: [] })
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

it("只展示和保存会话并发数，容器资源入口归沙盒管理", async () => {
  // A stale response must never leak retired container settings into the PUT.
  api.mockImplementation((path: string) =>
    Promise.resolve(path.endsWith("/users") ? { items: [] } : { max_active_sessions_per_user: 3, cpu_limit_max_cores: 8, persistent_mem_limit: "6g" }))
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}><SandboxLimitsPanel /></QueryClientProvider>)
  })
  await settle()
  await settle()
  expect(container.textContent).toContain("会话并发限制")
  expect(container.textContent).toContain("云电脑资源由沙盒管理统一设置")
  // The global limit plus the per-user limit field.
  const inputs = Array.from(container.querySelectorAll("input"))
  expect(inputs).toHaveLength(2)
  expect(inputs[0]?.value).toBe("3")
  expect(container.textContent).not.toContain("常驻沙盒内存上限")
  expect(container.textContent).not.toContain("进程数上限")
  const save = Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === "保存")
  expect(save).toBeDefined()
  await act(async () => { save!.click() })
  await settle()
  const writes = api.mock.calls.filter(([, options]) => options?.method === "PUT")
  expect(writes).toHaveLength(1)
  expect(writes[0][0]).toBe("/api/admin/sandbox-limits")
  expect(JSON.parse(writes[0][1].body)).toEqual({ max_active_sessions_per_user: 3 })
})
