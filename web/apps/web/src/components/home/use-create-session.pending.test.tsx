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

// 这些是 useCreateSession 的外部依赖；只有会话创建/上传/socket 需要桩，插件准备与
// 激活走真实的 pending-connectors store，被测的正是它们之间的时序。
const apiFetch = vi.hoisted(() => vi.fn())
const socketSend = vi.hoisted(() => vi.fn())
const uploadFiles = vi.hoisted(() => vi.fn())
const navigate = vi.hoisted(() => vi.fn())
const createSessionWithRequest = vi.hoisted(() => vi.fn())
const prepareSessionPluginConfig = vi.hoisted(() => vi.fn())
const setSessionPluginActivation = vi.hoisted(() => vi.fn())
const setEnabled = vi.hoisted(() => vi.fn())

vi.mock("@/agent", () => ({
  apiFetch,
  buildMessageContent: (text: string) => ({ text }),
  getSocket: () => ({ send: socketSend }),
  sessionsApi: { createSessionWithRequest, writeFile: vi.fn(async () => undefined) },
  uploadFiles,
  useSessionStore: <T,>(selector: (state: Record<string, unknown>) => T) =>
    selector({
      registerCreatedSession: vi.fn(),
      updateSessionIntent: vi.fn(),
      setMode: vi.fn(),
    }),
}))

vi.mock("@/agent/api/client", () => ({
  getClient: () => ({
    sessions: { prepareSessionPluginConfig, setSessionPluginActivation },
    computers: { setEnabled },
  }),
}))

vi.mock("../../agent/stores/session-store", () => ({ invalidateChatProjectQueries: vi.fn() }))
vi.mock("wouter", () => ({ useLocation: () => ["/", navigate] }))

import { useCreateSession } from "./use-create-session"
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
  usePendingConnectorsStore.setState({
    pendingPlugins: [],
    pendingComputers: [],
    configuring: null,
  })
  apiFetch.mockResolvedValue({ session_id: "s-new" })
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
    selectedScenario: null,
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
