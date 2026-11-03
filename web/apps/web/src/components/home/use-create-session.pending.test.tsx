// @vitest-environment jsdom

import { act } from "react"
import { BladeApiError } from "@blade-hq/agent-client"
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

const apiFetch = vi.hoisted(() => vi.fn())
const socketSend = vi.hoisted(() => vi.fn())
const registerCreatedSession = vi.hoisted(() => vi.fn())
const invalidateChatGroupQueries = vi.hoisted(() => vi.fn())
const uploadFiles = vi.hoisted(() => vi.fn())
const navigate = vi.hoisted(() => vi.fn())
const createSessionWithRequest = vi.hoisted(() => vi.fn())
const prepareSessionPluginConfig = vi.hoisted(() => vi.fn())
const readConnector = vi.hoisted(() => vi.fn())
const setSessionPluginActivation = vi.hoisted(() => vi.fn())
const setEnabled = vi.hoisted(() => vi.fn())
const listComputers = vi.hoisted(() => vi.fn())
const listSessionPlugins = vi.hoisted(() => vi.fn())
const ensureCatalog = vi.hoisted(() => vi.fn())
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
    plugins: { ensureCatalog },
    connectors: { read: readConnector },
    sessions: { prepareSessionPluginConfig, setSessionPluginActivation, listSessionPlugins },
    computers: { setEnabled, list: listComputers },
  }),
}))

vi.mock("wouter", () => ({ useLocation: () => ["/", navigate] }))

import { createSessionInGroup, createSessionInGroupAndEnter, useCreateSession } from "./use-create-session"
import { usePendingConnectorsStore, finishPluginConfig } from "./pending-connectors"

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
  window.history.replaceState({}, "", "/chat")
  usePendingConnectorsStore.setState({
    pendingPlugins: [],
    defaultPlugins: [],
    excludedDefaultPlugins: [],
    knownDefaultPlugins: [],
    excludedComputers: [],
    configuring: null,
  })
  listComputers.mockResolvedValue({ computers: [{ id: "dmi_a", enabled: true }, { id: "dmi_b", enabled: true }] })
  ensureCatalog.mockResolvedValue({ plugins: [] })
  socketSend.mockResolvedValue(true)
  apiFetch.mockResolvedValue({ session_id: "s-new" })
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
  readConnector.mockResolvedValue({ connection: { status: "connected" } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(<Harness />)
  })
})

describe("首页待选沙盒连接器", () => {
  it("连接验证有效时先启用再发送首条消息，不访问商店配置", async () => {
    const name = "connector.personal.crm"
    usePendingConnectorsStore.setState({ pendingPlugins: [{ name, displayName: "我的客户系统", icon: null, iconSource: "account" }] })
    await act(async () => { expect(await createSession(baseParams())).toEqual({ status: "sent", sessionId: "s-new" }) })
    expect(readConnector).toHaveBeenCalledWith(name)
    expect(prepareSessionPluginConfig).not.toHaveBeenCalled()
    expect(setSessionPluginActivation).toHaveBeenCalledWith("s-new", name, true)
    expect(setSessionPluginActivation.mock.invocationCallOrder[0]).toBeLessThan(socketSend.mock.invocationCallOrder[0])
  })

  it("连接失效时保留草稿与会话，阻止首条消息", async () => {
    const name = "connector.builtin.erpnext"
    readConnector.mockResolvedValue({ connection: { status: "auth_required" } })
    usePendingConnectorsStore.setState({ pendingPlugins: [{ name, displayName: "ERPNext", icon: null, iconSource: "account" }] })
    await act(async () => { expect(await createSession(baseParams())).toEqual({ status: "deferred", sessionId: "s-new" }) })
    expect(prepareSessionPluginConfig).not.toHaveBeenCalled()
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(socketSend).not.toHaveBeenCalled()
    expect(usePendingConnectorsStore.getState().pendingPlugins).toHaveLength(1)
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
        body: expect.not.stringContaining('"runtime_type"'),
      }),
    )
    expect(prepareSessionPluginConfig).toHaveBeenCalledWith("s-new", "demo-login")
    expect(setSessionPluginActivation).toHaveBeenCalledWith("s-new", "demo-login", true)
    expect(prepareSessionPluginConfig.mock.invocationCallOrder[0]).toBeLessThan(
      setSessionPluginActivation.mock.invocationCallOrder[0],
    )
    expect(socketSend).toHaveBeenCalledTimes(1)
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

  it("首页取消勾选的电脑在首条消息前停用", async () => {
    usePendingConnectorsStore.setState({ excludedComputers: ["dmi_a", "dmi_b"] })
    expect(usePendingConnectorsStore.getState().excludedComputers).toEqual(["dmi_a", "dmi_b"])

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
    expect(setEnabled).toHaveBeenCalledWith("s-new", "dmi_a", false)
    expect(setEnabled).toHaveBeenCalledWith("s-new", "dmi_b", false)
    expect(socketSend).toHaveBeenCalledTimes(1)
  })

  it("电脑停用失败时不发送，重试会再次应用排除项", async () => {
    usePendingConnectorsStore.setState({ excludedComputers: ["dmi_a"] })
    setEnabled.mockRejectedValueOnce(new Error("offline"))
    await act(async () => {
      await expect(createSession(baseParams())).rejects.toThrow("未生效")
    })
    expect(socketSend).not.toHaveBeenCalled()
    await act(async () => { await createSession(baseParams()) })
    expect(setEnabled).toHaveBeenCalledTimes(2)
    expect(socketSend).toHaveBeenCalledTimes(1)
  })

  it("部分停用失败后重新勾选的电脑在重试时恢复可用", async () => {
    usePendingConnectorsStore.setState({ excludedComputers: ["dmi_a", "dmi_b"] })
    setEnabled.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("offline"))
    await act(async () => {
      await expect(createSession(baseParams())).rejects.toThrow("未生效")
    })
    usePendingConnectorsStore.setState({ excludedComputers: ["dmi_b"] })
    listComputers.mockResolvedValue({ computers: [{ id: "dmi_a", enabled: false }, { id: "dmi_b", enabled: true }] })
    await act(async () => { await createSession(baseParams()) })
    expect(setEnabled).toHaveBeenCalledWith("s-new", "dmi_a", true)
    expect(setEnabled).toHaveBeenLastCalledWith("s-new", "dmi_b", false)
    expect(socketSend).toHaveBeenCalledTimes(1)
  })

  it("已删除的电脑不阻止首条消息发送", async () => {
    usePendingConnectorsStore.setState({ excludedComputers: ["deleted"] })
    listComputers.mockResolvedValueOnce({ computers: [{ id: "deleted", enabled: true }] })
    setEnabled.mockRejectedValueOnce(new BladeApiError(new Response(null, { status: 404 }), "找不到电脑"))
    await act(async () => { await createSession(baseParams()) })
    expect(socketSend).toHaveBeenCalledTimes(1)
  })

  it("软件工厂创建时提交电脑排除项，交由后端在自动首条消息前停用", async () => {
    usePendingConnectorsStore.setState({ excludedComputers: ["dmi_a"] })
    apiFetch.mockResolvedValue({ initialization_session_id: "bootstrap" })
    await act(async () => { await createSession({ ...baseParams(), isAppDevMode: true }) })
    const form = apiFetch.mock.calls[0][1].body as FormData
    expect(form.get("excluded_computers")).toBe('["dmi_a"]')
    expect(setEnabled).not.toHaveBeenCalled()
    expect(socketSend).not.toHaveBeenCalled()
  })

  it("没有待选时不碰任何插件接口", async () => {
    await act(async () => {
      await createSession(baseParams())
    })

    expect(prepareSessionPluginConfig).not.toHaveBeenCalled()
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
    expect(setEnabled).not.toHaveBeenCalled()
    expect(socketSend).toHaveBeenCalledTimes(1)
  })
})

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
    expect(invalidateChatGroupQueries).toHaveBeenCalledWith("g1")
    expect(socketSend).not.toHaveBeenCalled()
  })



})

describe("建完分组会话之后要不要进去", () => {
  it("用户还停在原地：进入新会话", async () => {
    const enter = vi.fn()
    await act(async () => {
      await createSessionInGroupAndEnter("g1", enter)
    })

    expect(enter).toHaveBeenCalledWith("s-new")
  })

  it("请求还没回来时用户已经走开：不进入，但会话已经建在该分组下", async () => {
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
    window.history.pushState({}, "", "/app-market")

    await act(async () => {
      resolveCreate?.({ session_id: "s-new" })
      await pending
    })

    expect(enter).not.toHaveBeenCalled()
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

describe("default plugin selection", () => {
  const catalog = [{ name: "proof", display_name: "公文校对", icon: null, installed: true, default_enabled: true }]

  it("preselects defaults and preserves a user cancellation across catalog refreshes", () => {
    const store = usePendingConnectorsStore.getState()
    store.syncDefaultPlugins(catalog)
    expect(usePendingConnectorsStore.getState().pendingPlugins.map((plugin) => plugin.name)).toEqual(["proof"])
    store.setPendingPlugins([])
    store.syncDefaultPlugins(catalog)
    expect(usePendingConnectorsStore.getState().pendingPlugins).toEqual([])
  })

  it("does not re-activate a default that the server already prepared", async () => {
    listSessionPlugins.mockResolvedValue({ plugins: [{ name: "proof", active: true, status: "valid" }] })
    const store = usePendingConnectorsStore.getState()
    store.syncDefaultPlugins(catalog)
    const selected = usePendingConnectorsStore.getState().pendingPlugins
    expect(await store.prepareForFirstMessage("new", selected)).toBe(true)
    expect(await store.activateForFirstMessage("new", ["proof"])).toEqual(["proof"])
    // Configuration is still checked; only the Hub-refreshing re-activation is skipped.
    expect(prepareSessionPluginConfig).toHaveBeenCalledWith("new", "proof")
    expect(setSessionPluginActivation).not.toHaveBeenCalled()
  })

  it("disables a cancelled default before allowing the first message", async () => {
    listSessionPlugins.mockResolvedValue({ plugins: [{ name: "proof", active: true, status: "valid" }] })
    setSessionPluginActivation.mockResolvedValue({ plugin: { active: false } })
    const store = usePendingConnectorsStore.getState()
    store.syncDefaultPlugins(catalog)
    store.setPendingPlugins([])
    expect(await store.prepareForFirstMessage("new", [])).toBe(true)
    expect(setSessionPluginActivation).toHaveBeenCalledWith("new", "proof", false)
  })

  it("does not send when cancelling a server default fails", async () => {
    listSessionPlugins.mockResolvedValue({ plugins: [{ name: "proof", active: true, status: "valid" }] })
    setSessionPluginActivation.mockRejectedValue(new Error("offline"))
    const store = usePendingConnectorsStore.getState()
    store.syncDefaultPlugins(catalog)
    store.setPendingPlugins([])
    expect(await store.prepareForFirstMessage("new", [])).toBe(false)
    expect(socketSend).not.toHaveBeenCalled()
  })
})


it("sends after disabling a default deselected on the home page", async () => {
  ensureCatalog.mockResolvedValue({ plugins: [{ name: "proof", display_name: "公文校对", icon: null, installed: true, default_enabled: true }] })
  usePendingConnectorsStore.setState({ excludedDefaultPlugins: ["proof"] })
  listSessionPlugins.mockResolvedValue({ plugins: [{ name: "proof", active: true, status: "valid" }] })
  setSessionPluginActivation.mockResolvedValue({ plugin: { active: false } })
  await act(async () => {
    await createSession({ text: "校对", attachments: [], isPlanningMode: false, isAppDevMode: false, model: null, thinkingEnabled: undefined, reasoningLevel: undefined })
  })
  expect(setSessionPluginActivation).toHaveBeenCalledWith("s-new", "proof", false)
  expect(socketSend).toHaveBeenCalledOnce()
  expect(setSessionPluginActivation.mock.invocationCallOrder[0]).toBeLessThan(socketSend.mock.invocationCallOrder[0])
})

it("catalog outages do not block a conversation without explicit plugin choices", async () => {
  ensureCatalog.mockRejectedValue(new Error("catalog unavailable"))
  await act(async () => {
    await createSession({ text: "你好", attachments: [], isPlanningMode: false, isAppDevMode: false, model: null, thinkingEnabled: undefined, reasoningLevel: undefined })
  })
  expect(socketSend).toHaveBeenCalledOnce()
})


it("honors a persisted default cancellation after reload during a catalog outage", async () => {
  ensureCatalog.mockRejectedValue(new Error("catalog unavailable"))
  usePendingConnectorsStore.setState({ excludedDefaultPlugins: ["proof"], defaultPlugins: [] })
  // Editing another choice must not erase the saved cancellation.
  usePendingConnectorsStore.getState().setPendingPlugins([])
  expect(usePendingConnectorsStore.getState().excludedDefaultPlugins).toEqual(["proof"])
  listSessionPlugins.mockResolvedValue({ plugins: [{ name: "proof", active: true, status: "valid" }] })
  setSessionPluginActivation.mockResolvedValue({ plugin: { active: false } })
  await act(async () => { await createSession(baseParams()) })
  expect(setSessionPluginActivation).toHaveBeenCalledWith("s-new", "proof", false)
  expect(setSessionPluginActivation.mock.invocationCallOrder[0]).toBeLessThan(socketSend.mock.invocationCallOrder[0])
})

it("removes an uninstalled preselected default when the catalog refreshes", () => {
  const store = usePendingConnectorsStore.getState()
  store.syncDefaultPlugins([{ name: "proof", display_name: "校对", icon: null, installed: true, default_enabled: true }])
  store.syncDefaultPlugins([])
  expect(usePendingConnectorsStore.getState().pendingPlugins).toEqual([])
})

it("does not let a hanging catalog block the first message", async () => {
  vi.useFakeTimers()
  try {
    ensureCatalog.mockReturnValue(new Promise(() => {}))
    let outcome: unknown
    const run = act(async () => {
      outcome = await createSession({ text: "你好", attachments: [], isPlanningMode: false, isAppDevMode: false, model: null, thinkingEnabled: undefined, reasoningLevel: undefined })
    })
    await vi.advanceTimersByTimeAsync(3000)
    await run
    expect(outcome).toEqual({ status: "sent", sessionId: "s-new" })
    expect(socketSend).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})

it("still asks for required configuration of a kept default, then activates it", async () => {
  usePendingConnectorsStore.setState({ knownDefaultPlugins: ["proof"] })
  prepareSessionPluginConfig.mockResolvedValueOnce({ config: { state: "required" } })
  setSessionPluginActivation.mockResolvedValue({ plugin: { active: true } })
  const kept = [{ name: "proof", displayName: "校对", icon: null, iconSource: "account" as const }]
  const store = usePendingConnectorsStore.getState()
  const ready = store.prepareForFirstMessage("s-new", kept)
  await vi.waitFor(() => expect(usePendingConnectorsStore.getState().configuring?.name).toBe("proof"))
  finishPluginConfig(true)
  expect(await ready).toBe(true)
  expect(await store.activateForFirstMessage("s-new", ["proof"])).toEqual(["proof"])
  expect(setSessionPluginActivation).toHaveBeenCalledWith("s-new", "proof", true)
})

it("does not block the first message when checking a kept default fails", async () => {
  usePendingConnectorsStore.setState({ knownDefaultPlugins: ["proof"] })
  prepareSessionPluginConfig.mockRejectedValueOnce(new Error("hub offline"))
  const kept = [{ name: "proof", displayName: "校对", icon: null, iconSource: "account" as const }]
  expect(await usePendingConnectorsStore.getState().prepareForFirstMessage("s-new", kept)).toBe(true)
  expect(setSessionPluginActivation).not.toHaveBeenCalled()
})

it("drops a restored automatic selection whose plugin was uninstalled before reload", () => {
  usePendingConnectorsStore.setState({
    defaultPlugins: [],
    knownDefaultPlugins: ["proof"],
    pendingPlugins: [
      { name: "proof", displayName: "校对", icon: null, iconSource: "account" },
      { name: "manual", displayName: "手动选择", icon: null, iconSource: "account" },
    ],
  })
  usePendingConnectorsStore.getState().syncDefaultPlugins([])
  expect(usePendingConnectorsStore.getState().pendingPlugins.map((plugin) => plugin.name)).toEqual(["manual"])
})

it("applies persisted exclusions locally without listing session plugins from Hub", async () => {
  usePendingConnectorsStore.setState({ excludedDefaultPlugins: ["proof"], knownDefaultPlugins: ["proof", "kept"] })
  setSessionPluginActivation.mockResolvedValue({ plugin: { active: false } })
  const kept = [{ name: "kept", displayName: null, icon: null, iconSource: "account" as const }]
  expect(await usePendingConnectorsStore.getState().prepareForFirstMessage("s-new", kept)).toBe(true)
  expect(listSessionPlugins).not.toHaveBeenCalled()
  expect(setSessionPluginActivation).toHaveBeenCalledTimes(1)
  expect(setSessionPluginActivation).toHaveBeenCalledWith("s-new", "proof", false)
  expect(await usePendingConnectorsStore.getState().activateForFirstMessage("s-new", ["kept"])).toEqual(["kept"])
  expect(setSessionPluginActivation).toHaveBeenCalledTimes(1)
})
