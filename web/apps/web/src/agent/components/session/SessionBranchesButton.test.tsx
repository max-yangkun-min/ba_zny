// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
import type { SessionInfo } from "../../schemas/session"
import { SessionBranchesButton } from "./SessionBranchesButton"
const state = vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  return {
    streaming: false,
    checkpoints: vi.fn(),
    checkout: vi.fn(),
    reload: vi.fn(),
    draft: vi.fn(),
    warning: vi.fn(),
  }
})
vi.mock("sonner", () => ({ toast: { warning: state.warning } }))
vi.mock("../../api/sessions", () => ({
  getSessionCheckpoints: state.checkpoints,
  checkoutSession: state.checkout,
}))
vi.mock("../../runtime/use-agent-session", () => ({
  useSessionState: (sessionId: string, select: (s: unknown) => unknown) =>
    select({ isStreaming: sessionId === "other-session" ? state.streaming : false }),
}))
vi.mock("../../runtime/session-actions", () => ({
  reloadSessionHistory: state.reload,
}))
vi.mock("../../stores/session-store", () => ({
  useSessionStore: (select: (s: unknown) => unknown) => select({ setRewindDraft: state.draft }),
}))
let container: HTMLDivElement
let root: Root
let client: QueryClient
const navigate = vi.fn()
const outerClick = vi.fn()
const tree = {
  leaf_id: "node-b",
  nodes: [
    { id: "node-a", parent_id: null, content_preview: "第一条消息", content: "第一条消息" },
    { id: "node-b", parent_id: "node-a", content_preview: "第二条消息", content: "第二条消息" },
  ],
}
beforeAll(async () => {
  await import("./SessionBranchesDialog")
}, 30000)
beforeEach(() => {
  vi.clearAllMocks()
  state.streaming = false
  state.checkpoints.mockResolvedValue(tree)
  state.checkout.mockResolvedValue({ position: "before", content: "第一条消息" })
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  render()
})
function render() {
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <div onClick={outerClick} onKeyDown={outerClick} role="presentation">
          <SessionBranchesButton
            session={{}}
            sessionId="other-session"
            onCheckout={navigate}
          />
        </div>
      </QueryClientProvider>,
    ),
  )
}
afterEach(() => {
  act(() => root.unmount())
  client.clear()
  container.remove()
})
async function open() {
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[aria-label="对话分支"]')?.click()
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}
function node() {
  const button = document.querySelector<HTMLButtonElement>('[aria-label="第一条消息"]')
  if (!button) throw new Error("Missing checkpoint button")
  return button
}
it("点击才查询目标会话，说明文件不变，操作不冒泡到导航", async () => {
  expect(state.checkpoints).not.toHaveBeenCalled()
  await open()
  expect(outerClick).not.toHaveBeenCalled()
  expect(navigate).not.toHaveBeenCalled()
  expect(state.checkpoints.mock.calls[0][0]).toBe("other-session")
  expect(document.body.textContent).toContain("不会修改、删除或恢复工作目录中的文件")
  await act(async () => node().click())
  expect(state.checkout).toHaveBeenCalledWith("other-session", "node-a", "before", "conversation")
  expect(state.reload).toHaveBeenCalledWith("other-session")
  expect(state.draft).toHaveBeenCalledWith("other-session", "第一条消息")
  expect(navigate).toHaveBeenCalledOnce()
  expect(state.warning).not.toHaveBeenCalled()
  expect(outerClick).not.toHaveBeenCalled()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})
it("历史已提交但快照整理失败，刷新后提示警告并正常关闭，不重试 checkout", async () => {
  const warning = "历史已回溯，文件快照整理未完成，请刷新后检查当前文件。"
  state.checkout.mockResolvedValue({
    position: "before",
    content: "第一条消息",
    history_committed: true,
    file_checkpoint_cleanup_failed: true,
    warning,
  })
  let finishReload!: () => void
  state.reload.mockImplementationOnce(() => new Promise<void>((resolve) => { finishReload = resolve }))
  const invalidate = vi.spyOn(client, "invalidateQueries")
  await open()
  await act(async () => node().click())
  expect(state.warning).not.toHaveBeenCalled()
  expect(navigate).not.toHaveBeenCalled()
  await act(async () => finishReload())
  expect(state.checkout).toHaveBeenCalledOnce()
  expect(state.draft).toHaveBeenCalledWith("other-session", "第一条消息")
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["checkpoints", "other-session"] })
  expect(state.warning).toHaveBeenCalledExactlyOnceWith(warning)
  expect(navigate).toHaveBeenCalledOnce()
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})
it("运行中禁止切换", async () => {
  state.streaming = true
  await open()
  expect(node().disabled).toBe(true)
  await act(async () => node().click())
  expect(state.checkout).not.toHaveBeenCalled()
})
it("checkout 失败留在弹窗提示", async () => {
  state.checkout.mockRejectedValue(new Error("会话正在执行，请稍后重试"))
  await open()
  await act(async () => node().click())
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("会话正在执行")
  expect(navigate).not.toHaveBeenCalled()
  expect(node().disabled).toBe(false)
})
it("空历史有说明", async () => {
  state.checkpoints.mockResolvedValue({ leaf_id: null, nodes: [] })
  await open()
  expect(document.body.textContent).toContain("还没有对话记录")
})
it("读取失败可重试", async () => {
  state.checkpoints.mockRejectedValueOnce(new Error("network"))
  await open()
  expect(document.body.textContent).toContain("读取对话分支失败")
  const retry = Array.from(document.querySelectorAll("button")).find(
    (b) => b.textContent === "重试",
  )
  if (!retry) throw new Error("Missing retry button")
  await act(async () => retry.click())
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  expect(node()).not.toBeNull()
})

it("持久化 running 但无实时任务的会话仍可切换", async () => {
  // 是否禁用只看会话实时的流式状态，不看持久化的 status
  const session: SessionInfo = { id: "other-session", intent: "中断的会话", status: "running", created_at: "2026-09-18", updated_at: "2026-09-18" }
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <SessionBranchesButton session={session} sessionId={session.id} onCheckout={navigate} />
      </QueryClientProvider>,
    ),
  )
  await open()
  expect(node().disabled).toBe(false)
  await act(async () => node().click())
  expect(state.checkout).toHaveBeenCalledWith("other-session", "node-a", "before", "conversation")
  expect(navigate).toHaveBeenCalledOnce()
})

it("空树在首轮流式结束后刷新出节点", async () => {
  state.streaming = true
  state.checkpoints.mockResolvedValue({ leaf_id: null, nodes: [] })
  await open()
  expect(document.body.textContent).toContain("还没有对话记录")
  state.checkpoints.mockResolvedValue(tree)
  state.streaming = false
  render()
  await vi.waitFor(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(node().disabled).toBe(false)
  })
  expect(document.body.textContent).not.toContain("还没有对话记录")
})

it.each([
  { solution_id: "skill_editor" },
  { template_id: "skill_editor" as const },
])("技能编辑器不暴露通用对话分支：%s", (kind) => {
  const session: SessionInfo = { id: "other-session", intent: "技能编辑", status: "completed", created_at: "2026-09-18", updated_at: "2026-09-18", ...kind }
  act(() => root.render(
    <QueryClientProvider client={client}>
      <SessionBranchesButton session={session} sessionId={session.id} onCheckout={navigate} />
    </QueryClientProvider>,
  ))
  expect(document.querySelector('[aria-label="对话分支"]')).toBeNull()
  expect(state.checkpoints).not.toHaveBeenCalled()
})
