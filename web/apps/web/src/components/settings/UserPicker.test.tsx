// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/agent", () => ({ apiFetch: api }))

import { UserPicker } from "./UserPicker"

/** Popover content renders in a portal, so search the document rather than `container`. */
function searchInput() {
  const input = document.querySelector<HTMLInputElement>('[cmdk-input]')
  if (!input) throw new Error("search input not mounted")
  return input
}

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}

async function render(onChange = vi.fn()) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <UserPicker value={null} onChange={onChange} />
      </QueryClientProvider>,
    )
  })
  await settle()
  return onChange
}

function type(input: HTMLInputElement, value: string) {
  return act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
    setter.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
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
  api.mockResolvedValue({ items: [] })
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

it("一个字以内不发起目录查询", async () => {
  await render()
  await act(async () => {
    container.querySelector<HTMLButtonElement>("button")!.click()
  })
  await settle()
  // The popover renders in a portal, so assertions read the document.
  expect(document.body.textContent).toContain("输入至少 2 个字开始搜索")

  await type(searchInput(), "张")
  expect(document.body.textContent).toContain("输入至少 2 个字开始搜索")
  // One character is too broad to be worth querying.
  expect(api).not.toHaveBeenCalled()
})

it("输入两个字后按关键字查询目录", async () => {
  await render()
  await act(async () => {
    container.querySelector<HTMLButtonElement>("button")!.click()
  })
  await settle()
  await type(searchInput(), "张三")
  const calls = api.mock.calls.map(([path]) => path as string)
  expect(calls.some((path) => path.includes("/users/directory?q=") && path.includes(encodeURIComponent("张三")))).toBe(true)
})

it("选中后清空搜索仍显示所选姓名", async () => {
  api.mockResolvedValue({ items: [{ user_id: "u1", username: "zhangsan", display_name: "张三" }] })
  const onChange = await render()
  await act(async () => {
    container.querySelector<HTMLButtonElement>("button")!.click()
  })
  await settle()
  await type(searchInput(), "张三")
  await settle()

  const option = Array.from(document.querySelectorAll("[cmdk-item]")).find((node) =>
    node.textContent?.includes("张三"),
  )
  expect(option).toBeDefined()
  await act(async () => {
    option!.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  })
  await settle()

  expect(onChange).toHaveBeenCalledWith("u1")
  // Closing the popover must not fall back to the raw id.
  expect(container.querySelector("button")!.textContent).toContain("张三")
})
