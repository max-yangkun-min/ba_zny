// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ listChatGroups: vi.fn(), listSessionsPaginated: vi.fn(), listAssets: vi.fn(), queue: vi.fn(), create: vi.fn(), navigate: vi.fn(), identity: { user: { id: "me" }, authEpoch: 1, loggingOut: false }, activeId: "own-two" }))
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
vi.mock("../components/home/use-create-session", () => ({ createSessionInGroup: mocks.create, createSessionInGroupAndEnter: vi.fn() }))
vi.mock("../components/home/HomeSessionItem", () => ({ HomeSessionItem: ({ session }: { session: { id: string } }) => <p>{session.id}</p> }))
vi.mock("../components/chat-groups/TopicTasks", () => ({ TopicTasks: () => <p>共享任务</p> }))
vi.mock("../components/chat-groups/TopicMembers", () => ({ TopicMembers: () => <p>协作者</p> }))
vi.mock("../components/chat-groups/TopicAssets", () => ({ TopicAssets: ({ onOpen }: { onOpen: (asset: unknown) => void }) => <button type="button" onClick={() => onOpen({ path: "report.md" })}>打开资产</button>, TopicAssetPreview: ({ onReference }: { onReference: () => void }) => <button type="button" onClick={onReference}>在对话中引用</button> }))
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
  mocks.listChatGroups.mockResolvedValue([{ id: "topic", name: "测试主题", instructions: "", role: "owner", member_count: 3 }])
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

describe("主题资产预览引用目标", () => {
  it("介绍正文后同排放展开、上下文说明和编辑，私人对话列表后放新建入口", async () => {
    mocks.listChatGroups.mockResolvedValue([{ id: "topic", name: "测试主题", instructions: "共同完成这个主题", role: "owner", member_count: 3 }])
    await render()
    const intro = container.querySelector('section[aria-label="主题介绍"]')!
    const expand = [...intro.querySelectorAll("button")].find((button) => button.textContent === "展开全文")!
    const body = [...intro.querySelectorAll("p")].find((node) => node.textContent === "共同完成这个主题")!
    expect(body.compareDocumentPosition(expand) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    expect(expand.parentElement?.textContent).toContain("会提供给助手作为上下文")
    expect(expand.parentElement?.textContent).toContain("编辑")
    expect(expand.getAttribute("aria-expanded")).toBe("false")
    await click("展开全文")
    expect(expand.getAttribute("aria-expanded")).toBe("true")
    const conversations = container.querySelector('section[aria-label="我的对话"]')!
    const lastSession = [...conversations.querySelectorAll("p")].find((node) => node.textContent === "own-two")!
    const create = [...conversations.querySelectorAll("button")].find((button) => button.textContent === "在本主题下新建对话")!
    expect(lastSession.compareDocumentPosition(create) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
  })

  it("从自己的主题会话列表选择当前会话并在导航前排入药丸", async () => {
    await render()
    await click("打开资产")
    await click("在对话中引用")
    expect(mocks.listSessionsPaginated).toHaveBeenLastCalledWith({ limit: 50, offset: 0, chat_group_id: "topic" })
    expect(mocks.queue).toHaveBeenCalledWith("own-two", { topic_id: "topic", path: "report.md" })
    expect(mocks.navigate).toHaveBeenCalledWith("/chat/own-two")
    expect(mocks.create).not.toHaveBeenCalled()
  })
  it("没有自己的会话时新建自己的主题会话，不使用协作者的任务会话", async () => {
    mocks.listSessionsPaginated.mockResolvedValue({ items: [], total: 0 })
    await render()
    await click("打开资产")
    await click("在对话中引用")
    expect(mocks.create).toHaveBeenCalledWith("topic")
    expect(mocks.queue).toHaveBeenCalledWith("new-own-session", { topic_id: "topic", path: "report.md" })
    expect(mocks.navigate).toHaveBeenCalledWith("/chat/new-own-session")
  })
  it("请求途中账号变化时不把旧账号的会话和引用带到新账号", async () => {
    await render()
    await click("打开资产")
    let resolve!: (value: unknown) => void
    mocks.listSessionsPaginated.mockReturnValueOnce(new Promise((done) => { resolve = done }))
    await click("在对话中引用")
    mocks.identity = { user: { id: "other" }, authEpoch: 2, loggingOut: false }
    await act(async () => { resolve({ items: sessions, total: 2 }) })
    expect(mocks.queue).not.toHaveBeenCalled()
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(mocks.create).not.toHaveBeenCalled()
  })
})
