// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createSessionInGroupAndEnter, useCreateSession } from "./use-create-session"

const mock = vi.hoisted(() => ({
  create: vi.fn(),
  project: vi.fn(),
  send: vi.fn(),
  register: vi.fn(),
  invalidate: vi.fn(),
  navigate: vi.fn(),
  upload: vi.fn(),
  mode: vi.fn(),
  auth: { user: { id: "alice" }, token: "token", authEpoch: 1, loggingOut: false },
}))

vi.mock("../../agent/stores/auth-store", () => ({
  useAuthStore: { getState: () => mock.auth },
}))
vi.mock("@/agent/api/public-config", () => ({
  useAgentAppearance: () => ({ softwareFactoryTitle: "智能工厂" }),
}))
vi.mock("@/agent", () => ({
  apiFetch: mock.project,
  buildMessageContent: (text: string) => text,
  invalidateChatGroupQueries: mock.invalidate,
  patchSessionCaches: vi.fn(),
  registerCreatedSession: mock.register,
  sendSessionMessage: mock.send,
  sessionsApi: { createSessionWithRequest: mock.create },
  uploadFiles: mock.upload,
  useSessionStore: (selector: (state: { setMode: typeof mock.mode }) => unknown) => selector({ setMode: mock.mode }),
}))
vi.mock("wouter", () => ({ useLocation: () => ["/chat", mock.navigate] }))

const draft = {
  text: "帮我看看",
  attachments: [],
  isPlanningMode: false,
  isAppDevMode: false,
  model: null,
  thinkingEnabled: undefined,
  reasoningLevel: undefined,
}
let root: Root
let submit: ReturnType<typeof useCreateSession>

function Harness() {
  submit = useCreateSession()
  return null
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  Object.assign(mock.auth, { user: { id: "alice" }, authEpoch: 1, loggingOut: false })
  mock.create.mockResolvedValue({ session_id: "s1" })
  mock.project.mockResolvedValue({ initialization_session_id: "s1" })
  mock.send.mockResolvedValue(true)
  window.history.replaceState({}, "", "/chat")
  root = createRoot(document.createElement("div"))
  act(() => root.render(<Harness />))
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

it("建会话时一次提交插件、电脑和工作空间，再发送首条消息", async () => {
  const refs = [{ provider: "plugin" as const, plugin: "search", server: "main", id: "record", label: "记录" }]
  await expect(submit({
    ...draft, chatGroupId: "g1", enabledPluginIds: ["proof"], disabledPluginIds: ["notes", "search"],
    excludedComputers: ["computer-1"], refs,
  })).resolves.toEqual({ status: "sent", sessionId: "s1" })
  expect(mock.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    chat_group_id: "g1", enabled_plugin_ids: ["proof", "search"], disabled_plugin_ids: ["notes"],
    excluded_computers: ["computer-1"],
  }))
  expect(mock.create.mock.invocationCallOrder[0]).toBeLessThan(mock.send.mock.invocationCallOrder[0])
  expect(mock.send.mock.calls[0]?.[4]).toMatchObject({ refs })
})

it("首条消息发送失败后复用已创建的会话和工作空间引用", async () => {
  const topicAssetRefs = [{ topic_id: "g1", path: "report.md" }]
  const params = { ...draft, chatGroupId: "g1", topicAssetRefs }
  mock.send.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  await expect(submit(params)).rejects.toThrow("消息未发送")
  expect(mock.navigate).not.toHaveBeenCalled()
  await expect(submit(params)).resolves.toMatchObject({ status: "sent" })
  expect(mock.create).toHaveBeenCalledTimes(1)
  expect(mock.send.mock.calls.map((call) => call[4].topicAssetRefs)).toEqual([topicAssetRefs, topicAssetRefs])
})

it("重试改选工作空间时创建对应的新会话", async () => {
  mock.send.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  await expect(submit({ ...draft, chatGroupId: "g1" })).rejects.toThrow("消息未发送")
  await submit({ ...draft, chatGroupId: "g2" })
  expect(mock.create.mock.calls.map(([request]) => request.chat_group_id)).toEqual(["g1", "g2"])
})

it("软件工厂创建项目时带上电脑排除项", async () => {
  await submit({ ...draft, isAppDevMode: true, excludedComputers: ["computer-1"] })
  expect(mock.project.mock.calls[0]?.[1].body.get("excluded_computers")).toBe('["computer-1"]')
  expect(mock.send).not.toHaveBeenCalled()
})

it("登出开始后停止创建或进入会话", async () => {
  mock.auth.loggingOut = true
  const enter = vi.fn()
  await expect(submit(draft)).resolves.toEqual({ status: "discarded" })
  await createSessionInGroupAndEnter("g1", enter)
  expect(mock.create).not.toHaveBeenCalled()
  expect(enter).not.toHaveBeenCalled()
})

it.each([false, true])("换账号后丢弃旧身份的创建结果，软件工厂=%s", async (isAppDevMode) => {
  let finish!: (result: Record<string, string>) => void
  const response = new Promise<Record<string, string>>((resolve) => { finish = resolve })
  ;(isAppDevMode ? mock.project : mock.create).mockReturnValueOnce(response)
  const pending = submit({ ...draft, isAppDevMode })
  mock.auth.user = { id: "bob" }
  mock.auth.authEpoch += 1
  finish({ session_id: "old", initialization_session_id: "old" })
  await expect(pending).resolves.toEqual({ status: "discarded" })
  expect(mock.register).not.toHaveBeenCalled()
  expect(mock.navigate).not.toHaveBeenCalled()
  expect(mock.send).not.toHaveBeenCalled()
})

it.each([false, true])("分组会话登记保留归属，已离开页面=%s", async (left) => {
  const enter = vi.fn()
  const pending = createSessionInGroupAndEnter("g1", enter)
  if (left) window.history.pushState({}, "", "/app-market")
  await pending
  expect(mock.register).toHaveBeenCalledWith(expect.objectContaining({ id: "s1", chat_group_id: "g1" }))
  expect(mock.invalidate).toHaveBeenCalledWith("g1")
  if (left) expect(enter).not.toHaveBeenCalled()
  else expect(enter).toHaveBeenCalledWith("s1")
  expect(mock.send).not.toHaveBeenCalled()
})

it("服务器报告附件过大时提示缩小文件", async () => {
  const file = new File(["content"], "report.txt", { type: "text/plain" })
  mock.upload.mockResolvedValue({
    uploaded: [],
    failed: [file.name],
    results: [{ index: 0, error: "too_large" }],
  })

  await expect(submit({
    ...draft,
    attachments: [{ id: "a1", kind: "file", name: file.name, mimeType: file.type, size: file.size, file }],
  })).rejects.toThrow("有附件超过大小限制，请缩小文件后再上传")
  expect(mock.send).not.toHaveBeenCalled()
})
