// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { QueryClient, QueryClientProvider, focusManager } from "@tanstack/react-query"
import { BladeApiError } from "@blade-hq/agent-client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  listMembers: vi.fn(),
  listTasks: vi.fn(),
  createTask: vi.fn(),
  updateTask: vi.fn(),
  deleteTask: vi.fn(),
  apiFetch: vi.fn(),
  addMembers: vi.fn(),
  updateMember: vi.fn(),
  removeMember: vi.fn(),
  error: vi.fn(),
}))
vi.mock("@/agent", () => ({
  chatGroupsApi: mocks,
  apiFetch: mocks.apiFetch,
  useAuthStore: (selector: (state: { user: { id: string } }) => unknown) => selector({ user: { id: "me" } }),
}))
vi.mock("sonner", () => ({ toast: { error: mocks.error } }))
import { TopicMembersDialog } from "./TopicMembers"
import { TopicTasks, TopicTaskDialog } from "./TopicTasks"

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient
const member = {
  user_id: "me",
  display_name: "Me",
  username: "me",
  role: "owner",
  added_at: "2026-09-30",
  added_by: "me",
}
const task = {
  id: "task-1",
  group_id: "topic",
  number: 1,
  title: "写报告",
  description: "",
  owner_user_id: "me",
  owner_display_name: "Me",
  owner_left: false,
  due_date: null,
  status: "todo" as const,
  session_id: null,
  can_open_session: false,
  agent_started: true,
  created_by: "me",
  created_at: "2026-09-30",
  updated_at: "2026-09-30",
}

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>)
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
function button(text: string) {
  return [...document.body.querySelectorAll("button")].find((node) => node.textContent === text)
}
function setInput(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value)
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
}
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  mocks.listMembers.mockResolvedValue([member])
  mocks.listTasks.mockResolvedValue([task])
  mocks.apiFetch.mockResolvedValue([])
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false } },
  })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  focusManager.setFocused(undefined)
  container.remove()
})

describe("工作空间权限和失败交互", () => {
  it("任务标题只统计未完成项，完成状态仍保留在各任务右侧", async () => {
    mocks.listTasks.mockResolvedValue([
      task,
      { ...task, id: "task-2", number: 2, title: "已完成的报告", status: "done" },
      { ...task, id: "task-3", number: 3, title: "正在检查报告", status: "doing" },
    ])
    await render(<TopicTasks groupId="topic" memberRole="viewer" />)
    expect(container.querySelector("h2")?.textContent).toContain("2 项未完成")
    const rows = [...container.querySelectorAll("li")]
    expect(rows.map((row) => row.lastElementChild?.textContent)).toEqual(["进行中", "待开始", "已完成"])
    expect(rows[2]?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true)
  })

  it("只读成员可以查看任务但不能改动，也看不到他人的会话链接", async () => {
    await render(<TopicTasks groupId="topic" memberRole="viewer" />)
    expect(document.body.textContent).toContain("写报告")
    expect(document.body.textContent).toContain("助手已开始处理")
    expect(button("添加任务")).toBeUndefined()
    expect(document.body.querySelector<HTMLInputElement>('input[type="checkbox"]')?.disabled).toBe(true)
    expect(document.body.querySelector('a[href^="/chat/"]')).toBeNull()
  })

  it("同事接口 503 是可重试错误而非空名单", async () => {
    mocks.apiFetch.mockRejectedValue(new Error("503"))
    await render(<TopicMembersDialog groupId="topic" memberRole="owner" onClose={vi.fn()} />)
    expect(document.body.textContent).toContain("暂时无法加载同事列表，请重试")
    expect(document.body.textContent).not.toContain("没有匹配的同事")
    mocks.apiFetch.mockResolvedValue([{ id: "other", username: "同事" }])
    await act(async () => {
      button("重试")?.click()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(document.body.textContent).toContain("同事")
    expect(button("邀请")).toBeDefined()
  })

  it("非所有者只能查看协作者，不能查询候选或修改角色", async () => {
    await render(<TopicMembersDialog groupId="topic" memberRole="viewer" onClose={vi.fn()} />)
    expect(document.body.textContent).toContain("Me")
    expect(document.body.querySelector("select")).toBeNull()
    expect(button("邀请")).toBeUndefined()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it("任务启动失败刷新列表并关闭创建表单，避免再次提交同一任务", async () => {
    const onClose = vi.fn()
    const error = new BladeApiError(
      Response.json({ detail: { message: "任务已添加", task } }, { status: 502 }),
    )
    mocks.createTask.mockRejectedValue(error)
    await render(<TopicTaskDialog groupId="topic" onClose={onClose} />)
    const title = document.body.querySelector<HTMLInputElement>('input[maxlength="200"]')!
    setInput(title, "写报告")
    act(() => document.body.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click())
    expect(button("添加并让助手开始")).toBeDefined()
    await act(async () => {
      document.body.querySelector("form")?.requestSubmit()
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(mocks.createTask).toHaveBeenCalledOnce()
    expect(mocks.createTask).toHaveBeenCalledWith(
      "topic",
      expect.objectContaining({ owner_user_id: "me", start_agent: true }),
    )
    expect(mocks.error).toHaveBeenCalledWith("任务已添加，但助手没能开始，请稍后在对话里手动处理")
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("工作空间查询在应用默认禁止聚焦刷新时仍能读取协作者更新", async () => {
    await render(<TopicTasks groupId="topic" memberRole="viewer" />)
    expect(document.body.textContent).toContain("写报告")
    mocks.listTasks.mockResolvedValue([{ ...task, title: "协作者更新后的报告" }])
    await act(async () => { focusManager.setFocused(false); focusManager.setFocused(true) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(document.body.textContent).toContain("协作者更新后的报告")
    expect(mocks.listTasks).toHaveBeenCalledTimes(2)
  })

  it("负责人已离开时必须重新选择当前协作者", async () => {
    await render(
      <TopicTaskDialog
        groupId="topic"
        task={{ ...task, owner_user_id: "removed", owner_left: true }}
        onClose={vi.fn()}
      />,
    )
    expect(document.body.textContent).toContain("原负责人已离开")
    expect(button("保存")?.disabled).toBe(true)
    expect([...document.body.querySelectorAll("option")].some((option) => option.value === "removed")).toBe(
      false,
    )
  })
})
