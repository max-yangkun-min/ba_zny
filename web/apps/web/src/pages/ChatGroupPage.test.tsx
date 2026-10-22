// @vitest-environment jsdom
import { act, useEffect } from "react"
import { createRoot, type Root } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ listChatGroups: vi.fn(), listSessionsPaginated: vi.fn(), listAssets: vi.fn(), queue: vi.fn(), create: vi.fn(), navigate: vi.fn(), insert: vi.fn(), identity: { user: { id: "me" }, authEpoch: 1, loggingOut: false }, activeId: "own-two" }))
vi.mock("@/agent", () => ({
  chatGroupsApi: { listChatGroups: mocks.listChatGroups, listAssets: mocks.listAssets },
  sessionsApi: { listSessionsPaginated: mocks.listSessionsPaginated },
  reconcileSidebarSessionPage: (promise: Promise<unknown>) => promise,
  useAuthStore: Object.assign((selector: (state: unknown) => unknown) => selector(mocks.identity), { getState: () => ({ ...mocks.identity }) }),
  useSessionStore: { getState: () => ({ activeSessionId: mocks.activeId }) },
  deleteSessionEverywhere: vi.fn(), patchSessionCaches: vi.fn(), pinSessionEverywhere: vi.fn(),
}))
vi.mock("wouter", () => ({ useLocation: () => ["/chat/groups/topic", mocks.navigate], useParams: () => ({ groupId: "topic" }) }))
vi.mock("@blade-hq/agent-react", () => ({ MarkdownContent: ({ children }: { children: string }) => <p>{children}</p> }))
vi.mock("@blade-hq/agent-react/rich-input", () => ({ queueTopicAssetReference: mocks.queue }))
vi.mock("../components/home/use-create-session", () => ({ useCreateSession: () => mocks.create, createSessionInGroupAndEnter: vi.fn() }))
vi.mock("../components/home/HomeSessionItem", () => ({ HomeSessionItem: ({ session }: { session: { id: string } }) => <p>{session.id}</p> }))
vi.mock("../components/chat-groups/TopicTasks", () => ({ TopicTasks: () => <p>共享任务</p> }))
vi.mock("../components/chat-groups/TopicMembers", () => ({ TopicMembers: () => <p>协作者</p> }))
vi.mock("../components/chat-groups/TopicAssets", () => ({ TopicAssets: ({ onOpen }: { onOpen: (asset: unknown) => void }) => <button type="button" onClick={() => onOpen({ path: "report.md" })}>打开资产</button>, TopicAssetPreview: ({ onReference }: { onReference: () => void }) => <button type="button" onClick={onReference}>在对话中引用</button> }))
vi.mock("../components/home/HomeInput", () => ({ HomeInput: ({ insertion, onInsertionConsumed }: { insertion: unknown; onInsertionConsumed: () => void }) => {
  useEffect(() => { if (insertion) { mocks.insert(insertion); onInsertionConsumed() } }, [insertion, onInsertionConsumed])
  return <div>工作空间输入框</div>
} }))
vi.mock("../components/chat-groups/TopicAddToChat", () => ({ TopicAddToChat: ({ onAdd }: { onAdd: () => void }) => <button type="button" onClick={onAdd}>添加到对话</button> }))
import { ChatGroupPage } from "./ChatGroupPage"

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient
const sessions = [{ id: "own-one" }, { id: "own-two" }]
async function flush() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
async function click(label: string) { await act(async () => { [...document.querySelectorAll("button")].find((button) => button.textContent === label)?.click() }); await flush() }
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  mocks.identity = { user: { id: "me" }, authEpoch: 1, loggingOut: false }
  mocks.activeId = "own-two"
  mocks.listChatGroups.mockResolvedValue([{ id: "topic", name: "测试工作空间", instructions: "", role: "owner", member_count: 3 }])
  mocks.listAssets.mockResolvedValue({ group_id: "topic", items: [{ path: "report.md", is_dir: false }] })
  mocks.listSessionsPaginated.mockResolvedValue({ items: sessions, total: 2 })
  mocks.create.mockResolvedValue("new-own-session")
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); queryClient.clear(); container.remove() })
async function render() { await act(async () => { root.render(<QueryClientProvider client={queryClient}><ChatGroupPage /></QueryClientProvider>) }); await flush(); await flush() }

describe("工作空间资产预览引用目标", () => {
  it("介绍正文后同排放展开、上下文说明和编辑，私人对话列表后放新建入口", async () => {
    mocks.listChatGroups.mockResolvedValue([{ id: "topic", name: "测试工作空间", instructions: "共同完成这个工作空间", role: "owner", member_count: 3 }])
    await render()
    const intro = container.querySelector('section[aria-label="工作空间介绍"]')!
    const expand = [...intro.querySelectorAll("button")].find((button) => button.textContent === "展开全文")!
    const body = [...intro.querySelectorAll("p")].find((node) => node.textContent === "共同完成这个工作空间")!
    expect(body.compareDocumentPosition(expand) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(expand.parentElement?.textContent).toContain("会提供给助手作为上下文")
    expect(expand.parentElement?.textContent).toContain("编辑")
    expect(expand.getAttribute("aria-expanded")).toBe("false")
    await click("展开全文")
    expect(expand.getAttribute("aria-expanded")).toBe("true")
    const conversations = container.querySelector('section[aria-label="我的对话"]')!
    const lastSession = [...conversations.querySelectorAll("p")].find((node) => node.textContent === "own-two")!
    const create = [...conversations.querySelectorAll("button")].find((button) => button.textContent === "在本工作空间下新建对话")!
    expect(lastSession.compareDocumentPosition(create) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
  })

  it("资产添加到当前工作空间输入框，不打开旧会话或新建会话", async () => {
    await render()
    await click("打开资产")
    await click("在对话中引用")
    expect(mocks.insert).toHaveBeenCalledWith({ asset: { topic_id: "topic", path: "report.md" } })
    expect(mocks.listSessionsPaginated).toHaveBeenCalledTimes(1)
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()
  })
  it("没有自己的会话时仍先插入引用，不使用协作者或提前创建会话", async () => {
    mocks.listSessionsPaginated.mockResolvedValue({ items: [], total: 0 })
    await render()
    await click("打开资产")
    await click("在对话中引用")
    expect(mocks.insert).toHaveBeenCalledWith({ asset: { topic_id: "topic", path: "report.md" } })
    expect(mocks.create).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
  })
  it("介绍可直接加入输入草稿", async () => {
    mocks.listChatGroups.mockResolvedValue([{ id: "topic", name: "测试工作空间", instructions: "共同完成这个工作空间", role: "owner", member_count: 3 }])
    await render()
    await click("添加到对话")
    expect(mocks.insert).toHaveBeenCalledWith({ text: "共同完成这个工作空间" })
    const mainColumn = container.querySelector('section[aria-label="我的对话"]')!.parentElement!
    expect(mainColumn.textContent).toContain("工作空间输入框")
    expect(mainColumn.textContent).not.toContain("共享任务")
    expect(container.querySelector("aside")?.textContent).toContain("共享任务")
  })
})
