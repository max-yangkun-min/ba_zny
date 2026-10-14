// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  resolveTarget: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  getUserPreference: vi.fn((_key: string) => Promise.resolve(null as string | null)),
  setUserPreference: vi.fn((_key: string, _value: string) => Promise.resolve()),
}))

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), {
    success: mocks.toastSuccess,
    error: mocks.toastError,
    info: mocks.toastInfo,
  }),
}))

// 启动期偏好走同一份批量缓存；这里按 key 直接给值，断言仍按 key 计数。
vi.mock("../api/startup-preferences", () => ({
  readStartupPreference: mocks.getUserPreference,
}))

vi.mock("../stores/session-store", () => ({
  useSessionStore: {
    getState: () => ({ activeSessionId: null }),
  },
}))

vi.mock("./task-notification-target", () => ({
  resolveTaskNotificationTarget: mocks.resolveTarget,
}))

// 投递在偏好加载 settle 后异步发生；macrotask 冲刷所有微任务。
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { value: hidden, configurable: true })
}

async function loadModule() {
  const mod = await import("./task-notification")
  mod.setTaskNotificationIdentity("user-1")
  return mod
}

beforeEach(() => {
  vi.resetModules()
  vi.clearAllMocks()
  mocks.resolveTarget.mockImplementation(async (id: string) => ({ title: "月度报表", path: `/chat/${id}` }))
  mocks.getUserPreference.mockResolvedValue(null)
  setHidden(false)
  window.history.replaceState(null, "", "/")
})

afterEach(() => {
  setHidden(false)
})

describe("notifyTaskEvent", () => {
  it("fires an in-app toast with the session intent and a jump action", async () => {
    const mod = await loadModule()
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
    await flush()
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1)
    const [title, options] = mocks.toastSuccess.mock.calls[0]
    expect(title).toBe("月度报表")
    expect(options.description).toContain("任务已完成")
    expect(options.action.label).toBe("查看")
    expect(options.id).toBe("task-status:s1")
  })

  it.each(["/chat/s1?right_panel=files", "/p/200/chat/s1", "/sol/general/sess/s1"])(
    "skips completion for the foreground session at %s and consumes duplicates", async (path) => {
      window.history.replaceState(null, "", path)
      const mod = await loadModule()
      mod.notifyTaskEvent({ sessionId: "s1", kind: "completed", dedupeKey: "seen" })
      await flush()
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
      window.history.replaceState(null, "", "/chat/s2")
      mod.notifyTaskEvent({ sessionId: "s1", kind: "completed", dedupeKey: "seen" })
      await flush()
      expect(mocks.toastSuccess).not.toHaveBeenCalled()
      mod.notifyTaskEvent({ sessionId: "s1", kind: "completed", dedupeKey: "new-run" })
      await flush()
      expect(mocks.toastSuccess).toHaveBeenCalledOnce()
    },
  )

  it("still notifies when the same session is in a background tab", async () => {
    window.history.replaceState(null, "", "/chat/s1")
    setHidden(true)
    const mod = await loadModule()
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
    await flush()
    expect(mocks.toastSuccess).toHaveBeenCalledOnce()
    mod.setTaskNotificationIdentity(null) // Stop the background title timer.
  })

  it("keeps waiting-for-reply reminders on the current session", async () => {
    window.history.replaceState(null, "", "/chat/s1")
    const mod = await loadModule()
    mod.notifyTaskEvent({ sessionId: "s1", kind: "waiting_input" })
    await flush()
    expect(mocks.toastInfo).toHaveBeenCalledOnce()
  })

  it("suppresses everything when disabled", async () => {
    const mod = await loadModule()
    mod.configureTaskNotifications({ enabled: false })
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
    await flush()
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
    expect(mocks.toastInfo).not.toHaveBeenCalled()
  })

  it("uses success/info variants for the two main task outcomes", async () => {
    const mod = await loadModule()
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
    mod.notifyTaskEvent({ sessionId: "s1", kind: "waiting_input" })
    await flush()
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1)
    expect(mocks.toastInfo).toHaveBeenCalledTimes(1)
  })

  it("dedupes by dedupeKey only", async () => {
    const mod = await loadModule()
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed", dedupeKey: "k1" })
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed", dedupeKey: "k1" })
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed", dedupeKey: "k2" })
    await flush()
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(2)
  })

  it("does not flash the title while the page is visible", async () => {
    const mod = await loadModule()
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
    await flush()
    expect(document.title).not.toContain("【")
  })

  it("applies a saved disabled pref even when the early load failed", async () => {
    // P1 回归：bootstrap 期 getClient 未就绪导致首次加载抛错时，
    // 下次触发必须重试并应用已保存偏好，而不是永远按默认值提醒。
    mocks.getUserPreference
      .mockRejectedValueOnce(new Error("client not initialized"))
      .mockRejectedValueOnce(new Error("client not initialized"))
      .mockImplementation((key: string) =>
        Promise.resolve(key === "ui.notify_task_done" ? "false" : null),
      )
    const mod = await loadModule()
    await mod.loadTaskNotificationPrefs() // 模拟 bootstrap 期失败的一次加载
    expect(mocks.getUserPreference).toHaveBeenCalledTimes(2)

    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
    await flush()
    expect(mocks.getUserPreference).toHaveBeenCalledTimes(4)
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })
})

describe("isSystemNotifySupported", () => {
  it("is false in jsdom's non-secure context", async () => {
    const { isSystemNotifySupported } = await loadModule()
    expect(isSystemNotifySupported()).toBe(false)
  })
})

describe("notification identity", () => {
  it("does not load or notify before identity confirmation", async () => {
    const mod = await import("./task-notification")
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
    await flush()
    expect(mocks.getUserPreference).not.toHaveBeenCalled()
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it("reloads preferences after switching accounts", async () => {
    const mod = await loadModule()
    await mod.loadTaskNotificationPrefs()
    mod.setTaskNotificationIdentity(null)
    mod.setTaskNotificationIdentity("user-2")
    mocks.getUserPreference.mockResolvedValue("false")
    await mod.loadTaskNotificationPrefs()
    expect(mocks.getUserPreference).toHaveBeenCalledTimes(4)
    expect(mod.isTaskNotifyEnabled()).toBe(false)
  })

  it("drops stale preferences and queued notifications after logout", async () => {
    let resolve!: (value: string) => void
    mocks.getUserPreference.mockImplementation((key) => key === "ui.notify_task_done"
      ? new Promise<string>((done) => { resolve = done }) : Promise.resolve("false"))
    const mod = await loadModule()
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
    await Promise.resolve()
    mod.setTaskNotificationIdentity(null)
    mod.setTaskNotificationIdentity("user-2")
    mocks.getUserPreference.mockResolvedValue("false")
    await mod.loadTaskNotificationPrefs()
    resolve("true")
    await flush()
    expect(mod.isTaskNotifyEnabled()).toBe(false)
    expect(mocks.toastSuccess).not.toHaveBeenCalled()
  })

  it("keeps an explicitly saved field when an older load finishes", async () => {
    let resolve!: (value: string) => void
    mocks.getUserPreference.mockImplementation((key) => key === "ui.notify_task_done"
      ? new Promise<string>((done) => { resolve = done }) : Promise.resolve("false"))
    const mod = await loadModule()
    const pending = mod.loadTaskNotificationPrefs()
    await Promise.resolve()
    mod.configureTaskNotifications({ enabled: false })
    resolve("true")
    await pending
    expect(mod.isTaskNotifyEnabled()).toBe(false)
  })
})

it.each(["reject", "pending"])("系统偏好 %s 不阻塞站内提醒", async (failure) => {
  mocks.getUserPreference.mockImplementation((key) => key === "ui.notify_task_done"
    ? Promise.resolve("true") : failure === "reject" ? Promise.reject(new Error("unavailable")) : new Promise(() => {}))
  const mod = await loadModule()
  mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
  await flush()
  expect(mocks.toastSuccess).toHaveBeenCalledOnce()
  expect(mod.isSystemNotifyEnabled()).toBe(false)
})

it("SDK 应用归属不投递任何提醒", async () => {
  mocks.resolveTarget.mockResolvedValue(null)
  setHidden(true)
  const mod = await loadModule()
  mod.notifyTaskEvent({ sessionId: "pa-main", kind: "completed" })
  await flush()
  expect(mocks.toastSuccess).not.toHaveBeenCalled()
  expect(document.title).not.toContain("任务已完成")
})

it("归属查询期间换身份不投递，已展示的旧提醒也不能再跳转", async () => {
  const mod = await loadModule()
  mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
  await flush()
  const open = mocks.toastSuccess.mock.calls[0][1].action.onClick
  let resolve!: (value: { title: string; path: string }) => void
  mocks.resolveTarget.mockImplementation(() => new Promise(done => { resolve = done }))
  mod.notifyTaskEvent({ sessionId: "s2", kind: "completed" })
  await flush()
  mod.setTaskNotificationIdentity("user-2")
  resolve({ title: "上一个用户的消息", path: "/chat/s2" })
  await flush()
  expect(mocks.toastSuccess).toHaveBeenCalledOnce()
  open()
  expect(window.location.pathname).toBe("/")
})

it("toast 与系统通知使用同一业务入口", async () => {
  mocks.resolveTarget.mockResolvedValue({ title: "项目任务", path: "/p/42/chat/s1" })
  const notices: Array<{ onclick?: () => void; close: () => void }> = []
  class FakeNotification {
    static permission = "granted"
    onclick?: () => void
    close = vi.fn()
    constructor() { notices.push(this) }
  }
  vi.spyOn(window, "focus").mockImplementation(() => undefined)
  vi.stubGlobal("Notification", FakeNotification)
  vi.stubGlobal("isSecureContext", true)
  try {
    setHidden(true)
    const mod = await loadModule()
    mod.configureTaskNotifications({ system: true })
    mod.notifyTaskEvent({ sessionId: "s1", kind: "completed" })
    await flush()
    mocks.toastSuccess.mock.calls[0][1].action.onClick()
    expect(window.location.pathname).toBe("/p/42/chat/s1")
    window.history.replaceState(null, "", "/")
    notices[0].onclick?.()
    expect(window.location.pathname).toBe("/p/42/chat/s1")
    mod.setTaskNotificationIdentity(null)
  } finally {
    vi.unstubAllGlobals()
  }
})
