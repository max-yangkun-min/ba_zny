// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      matches: false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
})

// 这些是 useCreateSession 的外部依赖；只有会话创建/上传/发送需要桩，插件准备与
// 激活走真实的 pending-connectors store，被测的正是它们之间的时序。
const apiFetch = vi.hoisted(() => vi.fn())
const socketSend = vi.hoisted(() => vi.fn())
const registerCreatedSession = vi.hoisted(() => vi.fn())
const invalidateChatGroupQueries = vi.hoisted(() => vi.fn())
const uploadFiles = vi.hoisted(() => vi.fn())
const navigate = vi.hoisted(() => vi.fn())
const createSessionWithRequest = vi.hoisted(() => vi.fn())
const prepareSessionPluginConfig = vi.hoisted(() => vi.fn())
const setSessionPluginActivation = vi.hoisted(() => vi.fn())
const setEnabled = vi.hoisted(() => vi.fn())
const sessionStore = vi.hoisted(() => ({
  setMode: vi.fn(),
}))
const authState = vi.hoisted(() => ({
  user: { id: "user-a" },
  token: "user-a-token",
  socketAuthToken: null,
  authEpoch: 1,
  loggingOut: false,
}))

vi.mock("../../agent/stores/auth-store", () => ({
  useAuthStore: { getState: () => authState },
}))

vi.mock("@/agent", () => ({
  apiFetch,
  buildMessageContent: (text: string) => ({ text }),
  invalidateChatGroupQueries,
  patchSessionCaches: vi.fn(),
  registerCreatedSession,
  sendSessionMessage: socketSend,
  sessionsApi: { createSessionWithRequest, writeFile: vi.fn(async () => undefined) },
  uploadFiles,
  useSessionStore: Object.assign(
    <T,>(selector: (state: Record<string, unknown>) => T) => selector(sessionStore),
    { getState: () => sessionStore },
  ),
}))

vi.mock("@/agent/api/client", () => ({
  getClient: () => ({
    sessions: { prepareSessionPluginConfig, setSessionPluginActivation },
    computers: { setEnabled },
  }),
}))

vi.mock("wouter", () => ({ useLocation: () => ["/", navigate] }))

import { createSessionInGroup, createSessionInGroupAndEnter, useCreateSession } from "./use-create-session"
import { usePendingConnectorsStore, finishPluginConfig } from "./pending-connectors"

/** 等弹窗真的摆出来；prepare 链路里有多个 await，固定次数的微任务不够可靠。 */
async function waitForDialog(): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    if (usePendingConnectorsStore.getState().configuring) return
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  throw new Error("配置弹窗没有出现")
}

let container: HTMLDivElement
let root: Root
let createSession: ReturnType<typeof useCreateSession>

function Harness() {
  createSession = useCreateSession()
  return null
}

beforeEach(() => {
  vi.clearAllMocks()
  authState.user = { id: "user-a" }
  authState.token = "user-a-token"
  authState.authEpoch = 1
  authState.loggingOut = false
  // 进入前会比对路径，用例之间必须从同一个位置开始。
  window.history.replaceState({}, "", "/chat")
  usePendingConnectorsStore.setState({
    pendingPlugins: [],
    pendingComputers: [],
    configuring: null,
  })
  socketSend.mockResolvedValue(true)
  apiFetch.mockResolvedValue({ session_id: "s-new" })
  // Keep the request fixture shared with project creation; production uses the Web wrapper.
  createSessionWithRequest.mockImplementation((request) => apiFetch("/api/sessions", {
    method: "POST", body: JSON.stringify(request),
  }))
  prepareSessionPluginConfig.mockResolvedValue({
    plugin: "demo-login",
    config: { state: "not_required", reason: null, schema: null, values: {}, write_only: [], revision: null, errors: [] },
  })
  setSessionPluginActivation.mockResolvedValue({
    plugin: { name: "demo-login", active: true, status: "valid", reason: null },
  })
  setEnabled.mockResolvedValue({})
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(<Harness />)
  })
})

describe("建会话时的身份变化", () => {
  it("登出已开始时不发送建会话请求", async () => {
    authState.loggingOut = true
    const enter = vi.fn()
    await act(async () => {
      expect(await createSession(baseParams())).toEqual({ status: "discarded" })
      await createSessionInGroupAndEnter("g1", enter)
    })
    expect(apiFetch).not.toHaveBeenCalled()
    expect(enter).not.toHaveBeenCalled()
  })

  it.each(["send", "group"])("%s 请求挂起后登出时丢弃旧身份会话", async (route) => {
    let resolveCreate: ((value: { session_id: string }) => void) | undefined
    apiFetch.mockImplementation(
      () => new Promise<{ session_id: string }>((resolve) => { resolveCreate = resolve }),
    )
    const enter = vi.fn()
    let pending: Promise<unknown> | undefined
    await act(async () => {
      pending = route === "send"
        ? createSession(baseParams())
        : createSessionInGroupAndEnter("g1", enter)
      await Promise.resolve()
    })

    authState.loggingOut = true
    authState.authEpoch += 1
    await act(async () => {
      resolveCreate?.({ session_id: "old-user-session" })
      expect(await pending).toEqual(route === "send" ? { status: "discarded" } : undefined)
    })

    expect(registerCreatedSession).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
    expect(enter).not.toHaveBeenCalled()
    expect(socketSend).not.toHaveBeenCalled()
  })

  it("请求期间账号切换时丢弃旧会话", async () => {
    let resolveCreate: ((value: { session_id: string }) => void) | undefined
    apiFetch.mockImplementation(
      () => new Promise<{ session_id: string }>((resolve) => { resolveCreate = resolve }),
    )
    let pending: Promise<unknown> | undefined
    await act(async () => {
      pending = createSession(baseParams())
      await Promise.resolve()
    })
    authState.user = { id: "user-b" }
    authState.authEpoch += 1
    await act(async () => {
      resolveCreate?.({ session_id: "old-user-session" })
      expect(await pending).toEqual({ status: "discarded" })
    })
    expect(registerCreatedSession).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
    expect(socketSend).not.toHaveBeenCalled()
  })

  it("软件工厂建项目返回前换账号时不登记初始化会话", async () => {
    let resolveCreate: ((value: { initialization_session_id: string }) => void) | undefined
    apiFetch.mockImplementation(
      () => new Promise<{ initialization_session_id: string }>((resolve) => { resolveCreate = resolve }),
    )
    let pending: Promise<unknown> | undefined
    await act(async () => {
      pending = createSession({ ...baseParams(), isAppDevMode: true })
      await Promise.resolve()
    })
    authState.user = { id: "user-b" }
    authState.authEpoch += 1
    await act(async () => {
      resolveCreate?.({ initialization_session_id: "old-user-session" })
      expect(await pending).toEqual({ status: "discarded" })
    })
    expect(registerCreatedSession).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function baseParams() {
  return {
    text: "帮我看看",
    attachments: [],
    isPlanningMode: false,
    isAppDevMode: false,
    model: null,
    thinkingEnabled: undefined,
    reasoningLevel: undefined,
  }
}

describe("首页待选插件在首条消息前落地", () => {
  it("选中的待选插件先准备配置、再提交激活，然后才发出首条消息", async () => {
    // 关键路径：用户在首页选了插件，没有触发任何重渲染，直接发送。
    usePendingConnectorsStore.setState({
      pendingPlugins: [{ name: "demo-login", displayName: "示例登录", icon: null, iconSource: "account" }],
    })

    let outcome: unknown
    await act(async () => {
      outcome = await createSession(baseParams())
    })

    expect(outcome).toEqual({ status: "sent", sessionId: "s-new" })
    expect(apiFetch).toHaveBeenCalledWith(
      "/api/sessions",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"runtime_type":"sandbox"'),
      }),
    )
    expect(prepareSessionPluginConfig).toHaveBeenCalledWith("s-new", "demo-login")
    expect(setSessionPluginActivation).toHaveBeenCalledWith("s-new", "demo-login", true)
    expect(prepareSessionPluginConfig.mock.invocationCallOrder[0]).toBeLessThan(
      setSessionPluginActivation.mock.invocationCallOrder[0],
    )
    expect(socketSend).toHaveBeenCalledTimes(1)
    // 发完之后待选清空：它属于这次输入，不是长期偏好。
    expect(usePendingConnectorsStore.getState().pendingPlugins).toEqual([])
  })

  it("缺必填配置时暂停首条消息（用户取消后按取消收尾），不提交激活、不发送", async () => {
    usePendingConnectorsStore.setState({
      pendingPlugins: [{ name: "demo-login", displayName: "示例登录", icon: null, iconSource: "account" }],
    })
    prepareSessionPluginConfig.mockResolvedValue({
      plugin: "demo-login",
      config: { state: "required", reason: null, schema: { type: "object" }, values: {}, write_only: [], revision: null, errors: [] },
    })

    let outcome: unknown
    await act(async () => {
      const pending = createSession(baseParams())
      await waitForDialog()
      finishPluginConfig(false)
      outcome = await pending
    })

    expect(outcome).toEqual({ status: "deferred", sessionId: "s-new" })
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(socketSend).not.toHaveBeenCalled()
    // 待选还在：用户移除它之后可以直接再发一次。
    expect(usePendingConnectorsStore.getState().pendingPlugins).toHaveLength(1)
  })

  it("用户取消配置后保持关闭：不提交激活、不发送，但复用同一个会话", async () => {
    usePendingConnectorsStore.setState({
      pendingPlugins: [{ name: "demo-login", displayName: "示例登录", icon: null, iconSource: "account" }],
    })
    prepareSessionPluginConfig.mockResolvedValue({
      plugin: "demo-login",
      config: { state: "required", reason: null, schema: { type: "object" }, values: {}, write_only: [], revision: null, errors: [] },
    })

    let first: unknown
    await act(async () => {
      const pending = createSession(baseParams())
      await waitForDialog()
      finishPluginConfig(false)
      first = await pending
    })

    expect(first).toEqual({ status: "deferred", sessionId: "s-new" })
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(socketSend).not.toHaveBeenCalled()
    expect(apiFetch).toHaveBeenCalledTimes(1)

    // 用户移除待选项后再发一次：会话已经建好了，不能再建第二个。
    usePendingConnectorsStore.setState({ pendingPlugins: [] })
    await act(async () => {
      await createSession(baseParams())
    })
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(socketSend).toHaveBeenCalledTimes(1)
  })

  it("配置准备好之后仍不发送的情况：保存成功才继续，插件保持开启", async () => {
    usePendingConnectorsStore.setState({
      pendingPlugins: [{ name: "demo-login", displayName: "示例登录", icon: null, iconSource: "account" }],
    })
    prepareSessionPluginConfig.mockResolvedValue({
      plugin: "demo-login",
      config: { state: "required", reason: null, schema: { type: "object" }, values: {}, write_only: [], revision: null, errors: [] },
    })

    await act(async () => {
      const pending = createSession(baseParams())
      await waitForDialog()
      // 服务端确认配置完整后才算通过。
      finishPluginConfig(true)
      await pending
    })

    expect(setSessionPluginActivation).toHaveBeenCalledWith("s-new", "demo-login", true)
    expect(socketSend).toHaveBeenCalledTimes(1)
  })

  it("准备失败时不启用也不发送，把会话与草稿留给用户", async () => {
    usePendingConnectorsStore.setState({
      pendingPlugins: [{ name: "demo-login", displayName: "示例登录", icon: null, iconSource: "account" }],
    })
    prepareSessionPluginConfig.mockRejectedValue(new Error("hub down"))

    let outcome: unknown
    await act(async () => {
      outcome = await createSession(baseParams())
    })

    expect(outcome).toEqual({ status: "deferred", sessionId: "s-new" })
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(socketSend).not.toHaveBeenCalled()
  })

  it("首页待选电脑在首条消息前按现有接口登记", async () => {
    usePendingConnectorsStore.setState({ pendingComputers: ["dmi_a", "dmi_b"] })
    expect(usePendingConnectorsStore.getState().pendingComputers).toEqual(["dmi_a", "dmi_b"])

    let outcome: unknown
    let failure: unknown
    await act(async () => {
      try {
        outcome = await createSession(baseParams())
      } catch (error) {
        failure = error
      }
    })
    expect(outcome).toEqual({ status: "sent", sessionId: "s-new" })
    expect(failure).toBeUndefined()
    expect(setEnabled).toHaveBeenCalledWith("s-new", "dmi_a", true)

    expect(setEnabled).toHaveBeenCalledWith("s-new", "dmi_a", true)
    expect(setEnabled).toHaveBeenCalledWith("s-new", "dmi_b", true)
    expect(socketSend).toHaveBeenCalledTimes(1)
  })

  it("没有待选时不碰任何插件接口", async () => {
    await act(async () => {
      await createSession(baseParams())
    })

    expect(prepareSessionPluginConfig).not.toHaveBeenCalled()
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(socketSend).toHaveBeenCalledTimes(1)
  })
})

/**
 * 侧栏分组行的「新建会话」：这条路没有首条消息，但会话必须先落在正确的分组里。
 * 请求里漏掉 chat_group_id 不会报错，只会安静地建出一个不属于任何分组的会话。
 */
describe("分组下开新会话", () => {
  it("建会话时带上分组归属，并登记进本地会话列表、刷新分组缓存", async () => {
    let sessionId: string | null | undefined
    await act(async () => {
      sessionId = await createSessionInGroup("g1")
    })

    expect(sessionId).toBe("s-new")
    expect(apiFetch).toHaveBeenCalledWith(
      "/api/sessions",
      expect.objectContaining({
        method: "POST",
        body: expect.stringContaining('"chat_group_id":"g1"'),
      }),
    )
    expect(registerCreatedSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: "s-new", chat_group_id: "g1" }),
    )
    // 侧栏那个分组下面的会话列表要能看到它
    expect(invalidateChatGroupQueries).toHaveBeenCalledWith("g1")
    // 这条路只建会话，不发首条消息
    expect(socketSend).not.toHaveBeenCalled()
  })



})

/** 「进入」这一步的决定只在共享 helper 里做一次，桌面侧栏和移动端抽屉都走它。 */
describe("建完分组会话之后要不要进去", () => {
  it("用户还停在原地：进入新会话", async () => {
    const enter = vi.fn()
    await act(async () => {
      await createSessionInGroupAndEnter("g1", enter)
    })

    expect(enter).toHaveBeenCalledWith("s-new")
  })

  it("请求还没回来时用户已经走开：不进入，但会话已经建在该分组下", async () => {
    // tsconfig 的 lib 还没到 es2024，拿不到 Promise.withResolvers。
    let resolveCreate: ((value: { session_id: string }) => void) | undefined
    apiFetch.mockImplementation(
      () =>
        new Promise<{ session_id: string }>((resolve) => {
          resolveCreate = resolve
        }),
    )
    const enter = vi.fn()

    let pending: Promise<void> | undefined
    await act(async () => {
      pending = createSessionInGroupAndEnter("g1", enter)
      await Promise.resolve()
    })
    // 等待期间用户从别的入口走了：换路由会把发起它的那份侧栏/抽屉换掉
    window.history.pushState({}, "", "/app-market")

    await act(async () => {
      resolveCreate?.({ session_id: "s-new" })
      await pending
    })

    expect(enter).not.toHaveBeenCalled()
    // 会话本身留着：它已经建在这个分组下，用户回头能看见
    expect(registerCreatedSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: "s-new", chat_group_id: "g1" }),
    )
  })
})

describe("first-message topic references", () => {
  it("keeps references and the same private session when the first send is rejected", async () => {
    const topicAssetRefs = [{ topic_id: "g1", path: "report.md" }]
    const params = { ...baseParams(), chatGroupId: "g1", topicAssetRefs }
    socketSend.mockResolvedValueOnce(false).mockResolvedValue(true)
    await act(async () => {
      await expect(createSession(params)).rejects.toThrow("消息未发送")
    })
    expect(navigate).not.toHaveBeenCalled()
    let result: unknown
    await act(async () => { result = await createSession(params) })
    expect(result).toEqual({ status: "sent", sessionId: "s-new" })
    expect(apiFetch).toHaveBeenCalledTimes(1)
    expect(socketSend.mock.calls[0]?.[4]).toMatchObject({ topicAssetRefs })
    expect(socketSend.mock.calls[1]?.[4]).toMatchObject({ topicAssetRefs })
  })

  it("does not reuse a deferred session when the selected topic changes", async () => {
    socketSend.mockResolvedValue(false)
    await act(async () => { await expect(createSession({ ...baseParams(), chatGroupId: "g1" })).rejects.toThrow("消息未发送") })
    socketSend.mockResolvedValue(true)
    await act(async () => { await createSession({ ...baseParams(), chatGroupId: "g2" }) })
    expect(apiFetch).toHaveBeenCalledTimes(2)
    expect(socketSend.mock.calls[1]?.[4]).toMatchObject({ topicAssetRefs: undefined })
  })
})
