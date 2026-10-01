// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { SkillRewindPicker } from "./SkillRewindPicker"

const state = vi.hoisted(() => ({
  checkout: vi.fn(),
  checkpoints: vi.fn(),
  reload: vi.fn(),
  draft: vi.fn(),
  warning: vi.fn(),
}))
vi.mock("@/agent", () => ({
  sessionsApi: { checkoutSession: state.checkout, getSessionCheckpoints: state.checkpoints },
  reloadSessionHistory: state.reload,
  useSessionState: (_id: string, select: (s: unknown) => unknown) => select({ isStreaming: false }),
  useSessionStore: (select: (s: unknown) => unknown) => select({ setRewindDraft: state.draft }),
}))
vi.mock("sonner", () => ({ toast: { warning: state.warning } }))

it("历史已提交但快照整理失败，刷新历史和恢复的文件后提示警告并关闭", async () => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  const originalScroll = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = vi.fn()
  const tree = { leaf_id: "checkpoint-1", nodes: [{ id: "checkpoint-1", content: "恢复这条消息" }] }
  const warning = "历史已回溯，文件快照整理未完成，请刷新后检查当前文件。"
  state.checkpoints.mockResolvedValue(tree)
  state.checkout.mockResolvedValue({
    id: "session-1",
    content: "恢复这条消息",
    position: "before",
    files_restored: true,
    history_committed: true,
    file_checkpoint_cleanup_failed: true,
    warning,
  })
  let finishReload!: () => void
  state.reload.mockImplementation(() => new Promise<void>((resolve) => { finishReload = resolve }))
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  client.setQueryData(["checkpoints", "session-1"], tree)
  const invalidate = vi.spyOn(client, "invalidateQueries")
  const onClose = vi.fn()
  const filesChanged = vi.fn()
  window.addEventListener("blade:workspace-files-changed", filesChanged)
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <SkillRewindPicker sessionId="session-1" anchorRect={null} onClose={onClose} />
      </QueryClientProvider>,
    ))
    const choose = async (value: string) => {
      const option = document.querySelector<HTMLElement>(`[role="option"][data-value="${value}"]`)
      if (!option) throw new Error(`Missing option: ${value}`)
      await act(async () => option.click())
    }
    await choose("checkpoint-1")
    await choose("both")
    expect(state.checkout).toHaveBeenCalledExactlyOnceWith("session-1", "checkpoint-1", "before", "both", true)
    expect(state.warning).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => finishReload())
    expect(state.draft).toHaveBeenCalledWith("session-1", "恢复这条消息")
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["checkpoints", "session-1"] })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["file-tree", "session-1"] })
    expect(filesChanged).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ detail: { sessionId: "session-1" } }))
    expect(state.warning).toHaveBeenCalledExactlyOnceWith(warning)
    expect(onClose).toHaveBeenCalledOnce()
    expect(state.checkout).toHaveBeenCalledOnce()
  } finally {
    await act(async () => root.unmount())
    window.removeEventListener("blade:workspace-files-changed", filesChanged)
    container.remove()
    client.clear()
    HTMLElement.prototype.scrollIntoView = originalScroll
    vi.unstubAllGlobals()
  }
})
