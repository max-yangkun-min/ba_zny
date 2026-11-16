// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/agent", () => ({ apiFetch: api }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { UserSessionLimits } from "./UserSessionLimits"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function render(platformLimit = 16) {
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}><UserSessionLimits platformLimit={platformLimit} /></QueryClientProvider>)
  })
  await settle()
  await settle()
}

function buttonByText(text: string) {
  return Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text)
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  // cmdk observes its list container; jsdom has no ResizeObserver.
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver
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

function mockApi({ rules = [], directory = [] }: { rules?: unknown[]; directory?: unknown[] } = {}) {
  api.mockImplementation((path: string) =>
    Promise.resolve(path.includes("/users/directory") ? { items: directory } : { items: rules }))
}

it("没有单人上限时说明所有人都按全局设置执行", async () => {
  mockApi()
  await render(16)
  expect(container.textContent).toContain("单人上限")
  expect(container.textContent).toContain("优先级高于全局")
  expect(container.textContent).toContain("还没有单人上限")
  expect(container.textContent).toContain("16")
})

it("列出已有的单人上限并显示人数", async () => {
  // The rule carries its own resolved name, so the list does not depend on any
  // directory page containing that user.
  mockApi({ rules: [{ user_id: "alice", max_active_sessions_per_user: 3, display_name: "张三" }] })
  await render()
  expect(container.textContent).toContain("张三")
  expect(container.textContent).toContain("3 个会话")
})

it("规则没有名字时回退显示账号标识", async () => {
  mockApi({ rules: [{ user_id: "alice", max_active_sessions_per_user: 3 }] })
  await render()
  expect(container.textContent).toContain("alice")
})

it("清除单人上限时提交 null，让该用户跟随全局", async () => {
  mockApi({ rules: [{ user_id: "alice", max_active_sessions_per_user: 3 }] })
  await render()
  const remove = container.querySelector<HTMLButtonElement>('button[title="清除单人上限，改为跟随全局"]')
  expect(remove).not.toBeNull()
  await act(async () => { remove!.click() })
  await settle()
  const writes = api.mock.calls.filter(([, options]) => options?.method === "PUT")
  expect(writes).toHaveLength(1)
  expect(writes[0][0]).toBe("/api/admin/sandbox-limits/users/alice")
  expect(JSON.parse(writes[0][1].body)).toEqual({ max_active_sessions_per_user: null })
})

it("未选人或数值非法时不提交", async () => {
  mockApi()
  await render()
  const add = buttonByText("添加")
  expect(add).toBeDefined()
  expect(add!.hasAttribute("disabled")).toBe(true)

  const input = container.querySelector<HTMLInputElement>('input[type="number"]')
  expect(input).not.toBeNull()
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    setter.call(input!, "0")
    input!.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await settle()
  // A zero limit is rejected by the server, so the panel must not send it.
  expect(buttonByText("添加")!.hasAttribute("disabled")).toBe(true)
})

it("规则读取失败时不显示空态，并禁止写入", async () => {
  // Showing "no rules yet" here would let an administrator add a rule for a user
  // who already has one, silently overwriting it.
  api.mockImplementation((path: string) =>
    path.includes("/users/directory")
      ? Promise.resolve({ items: [] })
      : Promise.reject(new Error("boom")))
  await render()
  await settle()
  await settle()
  expect(container.textContent).not.toContain("还没有单人上限")
  expect(container.textContent).toContain("单人上限读取失败")
  expect(buttonByText("添加")!.hasAttribute("disabled")).toBe(true)
})

it("保存后清空所选用户，选择器不再显示上一个人", async () => {
  // The parent resets the selection after a successful save; a copied label that
  // survived would claim a selection the form no longer has.
  api.mockImplementation((path: string, options?: { method?: string }) => {
    if (options?.method === "PUT") {
      return Promise.resolve({
        user_id: "u1",
        max_active_sessions_per_user: 2,
        effective_max_active_sessions_per_user: 2,
        display_name: "张三",
      })
    }
    return Promise.resolve(
      path.includes("/users/directory")
        ? { items: [{ user_id: "u1", username: "zhangsan", display_name: "张三" }] }
        : { items: [] },
    )
  })
  await render()
  await act(async () => {
    container.querySelector<HTMLButtonElement>("button")!.click()
  })
  await settle()
  const search = document.querySelector<HTMLInputElement>("[cmdk-input]")!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    setter.call(search, "张三")
    search.dispatchEvent(new Event("input", { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  const option = await vi.waitFor(async () => {
    await settle()
    const item = Array.from(document.querySelectorAll("[cmdk-item]")).find((node) =>
      node.textContent?.includes("张三"),
    )
    expect(item).toBeDefined()
    return item!
  })
  await act(async () => {
    option.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  await settle()

  const limitInput = container.querySelector<HTMLInputElement>('input[type="number"]')!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    setter.call(limitInput, "2")
    limitInput.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await settle()
  await act(async () => { buttonByText("添加")!.click() })
  await settle()
  await settle()

  const trigger = Array.from(container.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("按姓名检索用户"),
  )
  expect(trigger).toBeDefined()
  expect(container.textContent).not.toContain("张三")
})

it("改完规则后让目录缓存失效，避免重复选中同一个人", async () => {
  // The directory excludes users that already have a rule, so a stale page would
  // still offer the account that was just configured.
  mockApi({ rules: [{ user_id: "alice", max_active_sessions_per_user: 3 }] })
  const invalidate = vi.spyOn(queryClient, "invalidateQueries")
  await render()
  const remove = container.querySelector<HTMLButtonElement>('button[title="清除单人上限，改为跟随全局"]')
  await act(async () => { remove!.click() })
  await settle()

  const keys = invalidate.mock.calls.map(([arg]) => JSON.stringify((arg as { queryKey?: unknown })?.queryKey))
  expect(keys).toContain(JSON.stringify(["sandbox-limit-directory"]))
})

it("超过 runner 整数范围的值不能提交", async () => {
  // The runner parses the stored value as a 32-bit integer, so a larger number
  // would appear saved while admission ignored it.
  mockApi({
    rules: [],
    directory: [{ user_id: "u1", username: "zhangsan", display_name: "张三" }],
  })
  await render()
  await act(async () => {
    container.querySelector<HTMLButtonElement>("button")!.click()
  })
  await settle()
  const search = document.querySelector<HTMLInputElement>("[cmdk-input]")!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    setter.call(search, "张三")
    search.dispatchEvent(new Event("input", { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  const option = Array.from(document.querySelectorAll("[cmdk-item]")).find((node) =>
    node.textContent?.includes("张三"),
  )
  await act(async () => { option!.dispatchEvent(new MouseEvent("click", { bubbles: true })) })
  await settle()

  const limitInput = container.querySelector<HTMLInputElement>('input[type="number"]')!
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    setter.call(limitInput, String(2 ** 31))
    limitInput.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await settle()
  expect(buttonByText("添加")!.hasAttribute("disabled")).toBe(true)
})

it("配置无效的行标明当前跟随全局，而不是显示空的数量", async () => {
  // The API returns null for a row that no longer parses; rendering it as
  // "个会话" would hide that the global limit is what applies.
  mockApi({ rules: [{ user_id: "broken", max_active_sessions_per_user: null, display_name: "李四" }] })
  await render()
  expect(container.textContent).toContain("李四")
  expect(container.textContent).toContain("配置无效，当前跟随全局")
  // The row must not render a bare count next to the name.
  const row = Array.from(container.querySelectorAll("li")).find((node) =>
    node.textContent?.includes("李四"),
  )
  expect(row?.textContent).not.toMatch(/\d+ 个会话/)
})

it("重名时用账号名区分规则行", async () => {
  // Two people can share a display name; the clear button acts on one specific
  // account, so the row has to say which.
  mockApi({
    rules: [
      { user_id: "u1", max_active_sessions_per_user: 3, display_name: "张三", username: "zhangsan01" },
      { user_id: "u2", max_active_sessions_per_user: 3, display_name: "张三", username: "zhangsan02" },
    ],
  })
  await render()
  expect(container.textContent).toContain("zhangsan01")
  expect(container.textContent).toContain("zhangsan02")
})
