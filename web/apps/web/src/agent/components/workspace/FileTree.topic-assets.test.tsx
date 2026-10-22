// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { expect, it, vi } from "vitest"
import { topicAssetsKey } from "@/components/chat-groups/topic-utils"

const mocks = vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  })
  return { listAssets: vi.fn() }
})
vi.mock("@/agent", () => ({ chatGroupsApi: { listAssets: mocks.listAssets } }))
vi.mock("../../runtime/use-agent-session", () => ({ useSessionState: () => false }))
vi.mock("@blade-hq/agent-react", () => ({
  useTopicAssetSubmissionAccess: () => ({ data: { id: "topic" } }),
  TopicAssetSubmitDialog: ({ onSubmitted, onClose }: { onSubmitted: () => void; onClose: () => void }) => (
    <button type="button" onClick={() => { onSubmitted(); onClose() }}>完成提交</button>
  ),
  MarkdownContent: () => null,
}))
vi.mock("./file-tree/FileNode", () => ({
  FileNode: ({ onSubmitTopicAsset }: { onSubmitTopicAsset: (path: string) => void }) => (
    <button type="button" onClick={() => onSubmitTopicAsset("report.md")}>提交到资产</button>
  ),
}))
import { FileTree } from "./FileTree"
import { TopicAssets } from "@/components/chat-groups/TopicAssets"

it("文件树提交成功后使真实工作空间资产缓存失效，30 秒内返回工作空间会重新读取", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000, refetchOnWindowFocus: false } } })
  client.setQueryData(topicAssetsKey("other-topic"), { group_id: "other-topic", items: [] })
  mocks.listAssets.mockResolvedValue({ group_id: "topic", items: [] })
  const container = document.createElement("div")
  document.body.appendChild(container)
  const root = createRoot(container)
  const render = async (page: React.ReactNode) => {
    await act(async () => { root.render(<QueryClientProvider client={client}>{page}</QueryClientProvider>) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  }
  const click = async (label: string) => {
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === label)!.click() })
  }
  const topic = <TopicAssets groupId="topic" memberRole="owner" selectedPath={null} onOpen={vi.fn()} />
  try {
    await render(topic)
    expect(mocks.listAssets).toHaveBeenCalledOnce()
    expect(client.getQueryState(topicAssetsKey("topic"))?.isInvalidated).toBe(false)
    await render(<FileTree sessionId="own-session" listDir={async () => [{ name: "report.md", path: "report.md", is_dir: false, created_at: 0 }]} />)
    await click("提交到资产")
    mocks.listAssets.mockResolvedValue({ group_id: "topic", items: [{ path: "report.md", is_dir: false, size: 5 }] })
    await click("完成提交")
    expect(client.getQueryState(topicAssetsKey("topic"))?.isInvalidated).toBe(true)
    expect(client.getQueryState(topicAssetsKey("other-topic"))?.isInvalidated).toBe(false)
    await render(topic)
    expect(mocks.listAssets).toHaveBeenCalledTimes(2)
    expect(container.textContent).toContain("report.md")
  } finally {
    act(() => root.unmount())
    client.clear()
    container.remove()
  }
})
