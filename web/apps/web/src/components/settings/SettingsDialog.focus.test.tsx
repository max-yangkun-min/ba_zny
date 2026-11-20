// @vitest-environment jsdom

import { seedOriginalProfile } from "@/agent/test/pack-profile-fixture"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// 设置弹窗在桌面端经 desktop-bridge 拉到 bootstrap/ui-store 的系统主题监听，
// jsdom 默认没有 matchMedia；这段要在任何 import 解析之前跑。
vi.hoisted(() => {
  if (typeof window !== "undefined" && !window.matchMedia) {
    // biome-ignore lint/suspicious/noExplicitAny: 测试用的最小 stub，不需要完整类型
    ;(window as any).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })
  }
})

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  configureTaskNotifications: vi.fn(),
  systemSupported: false,
  requestSystemNotifyPermission: vi.fn(() => Promise.resolve(true)),
  saveConfig: vi.fn(),
  setUserPreference: vi.fn(),
  apiFetch: vi.fn(() => new Promise(() => {})),
  getUserPreference: vi.fn((_key: string): Promise<string | null> => new Promise(() => {})),
  getStartupPreferences: vi.fn(async () => {
    const keys = ["ui.hide_todo", "ui.nav_store_group", "ui.notify_task_done", "ui.notify_task_done.system"]
    const values = await Promise.all(keys.map((key) => mocks.getUserPreference(key)))
    return Object.fromEntries(keys.map((key, index) => [key, values[index]]))
  }),
}))

vi.mock("@/agent/api/client", () => ({ getClient: () => ({ profile: { get: async () => (await import("@/agent/test/pack-profile-fixture")).originalProfile() } }) }))

vi.mock("@/stores/config-store", () => ({
  useConfigStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      browserUrl: "",
      saveConfig: mocks.saveConfig,
      loading: false,
    }),
}))
vi.mock("@/stores/render-mode-store", () => ({
  useRenderModeStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      showComposerStats: false,
      setShowComposerStats: vi.fn(),
      showBuiltinSkills: false,
      setShowBuiltinSkills: vi.fn(),
    }),
}))
vi.mock("@/agent/hooks/use-todo-preference", () => ({
  HIDE_TODO_PREFERENCE_KEY: "ui.hide_todo",
}))
vi.mock("@/agent/hooks/use-nav-store-group", () => ({
  NAV_STORE_GROUP_PREFERENCE_KEY: "ui.nav_store_group",
}))
vi.mock("@/agent/sockets/task-notification", () => ({
  TASK_NOTIFY_PREF_KEY: "ui.notify_task_done",
  TASK_NOTIFY_SYSTEM_PREF_KEY: "ui.notify_task_done.system",
  configureTaskNotifications: mocks.configureTaskNotifications,
  isSystemNotifySupported: () => mocks.systemSupported,
  requestSystemNotifyPermission: mocks.requestSystemNotifyPermission,
}))
vi.mock("@/agent", () => {
  const useSessionStore = Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({ patchSession: vi.fn() }) },
  )
  return {
    apiFetch: mocks.apiFetch,
    sessionsApi: { updateSessionMemory: vi.fn() },
    startupPreferencesApi: {
      startupPreferencesQueryKey: ["user-preferences", "startup"],
      startupPreferencesQueryOptions: {
        queryKey: ["user-preferences", "startup"],
        queryFn: () => mocks.getStartupPreferences(),
        staleTime: 60_000,
      },
    },
    userPreferencesApi: {
      getUserPreference: mocks.getUserPreference,
      setUserPreference: mocks.setUserPreference,
      resetComputer: vi.fn(),
      restartSandbox: vi.fn(),
      getComputerUpgradeStatus: vi.fn(() => new Promise(() => {})),
      upgradeComputer: vi.fn(),
    },
    modelConfigApi: {
      getRuntimeModelConfigs: vi.fn(() => new Promise(() => {})),
      createRuntimeProvider: vi.fn(),
      updateRuntimeProvider: vi.fn(),
      deleteRuntimeProvider: vi.fn(),
      createRuntimeModelConfig: vi.fn(),
      updateRuntimeModelConfig: vi.fn(),
      deleteRuntimeModelConfig: vi.fn(),
      listModelCandidates: vi.fn(),
      testRuntimeModelConfig: vi.fn(),
      runModelProbeSuite: vi.fn(),
      applyModelProbeSuite: vi.fn(),
      setDefaultRuntimeModelConfig: vi.fn(),
      clearDefaultRuntimeModelConfig: vi.fn(),
      syncAllRuntimeProviders: vi.fn(),
    },
    userModelConfigApi: {
      get: vi.fn(() => new Promise(() => {})),
      createProvider: vi.fn(),
      updateProvider: vi.fn(),
      deleteProvider: vi.fn(),
      createModel: vi.fn(),
      updateModel: vi.fn(),
      deleteModel: vi.fn(),
      listCandidates: vi.fn(),
      test: vi.fn(),
      runProbeSuite: vi.fn(),
      applyProbeSuite: vi.fn(),
    },
    useAuthStore: Object.assign((selector: (state: Record<string, unknown>) => unknown) =>
      selector({ user: { id: "user-1", is_admin: false } }), { getState: () => ({ user: { id: "user-1" } }) }),
    useSessionStore,
  }
})
vi.mock("wouter", () => ({ useLocation: () => ["/chat", mocks.navigate] }))
vi.mock("./ApiKeysPanel", () => ({ ApiKeysPanel: () => <p>个人 API Keys</p> }))
vi.mock("./EnvBucketsPanel", () => ({ EnvBucketsPanel: () => <p>个人环境变量</p> }))
vi.mock("./RuntimePanel", () => ({
  RuntimePanel: ({ children }: { children?: React.ReactNode }) => (
    <div>
      <p>个人电脑配置</p>
      {children}
    </div>
  ),
}))
vi.mock("./UserProfileSettingsPanel", () => ({
  UserProfileSettingsPanel: () => <p>个人资料</p>,
}))

import { SettingsDialog } from "./SettingsDialog"
import { useSettingsDialogStore } from "./settings-dialog-store"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

async function nextFrame() {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
}

function findTab(label: string): HTMLElement {
  const tab = Array.from(document.body.querySelectorAll<HTMLElement>('[role="tab"]')).find(
    (item) => item.textContent?.trim() === label,
  )
  if (!tab) throw new Error(`tab not found: ${label}`)
  return tab
}

// Radix 页签在 mousedown 时切换（真实点击会先触发它），element.click() 不会。
function selectTab(label: string) {
  findTab(label).dispatchEvent(
    new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }),
  )
}

function findButton(label: string): HTMLButtonElement {
  const button = Array.from(document.body.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === label,
  )
  if (!button) throw new Error(`button not found: ${label}`)
  return button
}

function Harness() {
  const { open, tab, nonce, setOpen } = useSettingsDialogStore()
  return (
    <SettingsDialog
      open={open}
      tab={tab}
      focusNonce={nonce}
      onOpenChange={setOpen}
    />
  )
}

beforeEach(() => {
  seedOriginalProfile()
  // React 19 的 act 需要这个全局标记；单独取名，避免对 globalThis 做内联断言式访问。
  const reactTestEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  useSettingsDialogStore.setState({ open: false, tab: "general", nonce: 0 })
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Harness />
      </QueryClientProvider>,
    )
  })
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

describe("设置弹窗定位", () => {
  it("openSettings('runtime') 打开弹窗、切到「设备与连接」并聚焦该 tab", async () => {
    act(() => {
      useSettingsDialogStore.getState().openSettings("runtime")
    })
    await act(async () => {
      await nextFrame()
    })

    await vi.waitFor(() => expect(document.body.textContent).toContain("个人电脑配置"))
    expect(document.activeElement).toBe(findTab("设备与连接"))
  })

  it("弹窗已开着停在别的 tab 时，openSettings('runtime') 仍然切过去并聚焦", async () => {
    act(() => {
      useSettingsDialogStore.getState().openSettings()
    })
    await act(async () => {
      await nextFrame()
    })
    await vi.waitFor(() => expect(document.body.textContent).toContain("任务完成时提醒我"))

    act(() => selectTab("我的资料"))
    await vi.waitFor(() => expect(document.body.textContent).toContain("个人资料"))

    act(() => {
      useSettingsDialogStore.getState().openSettings("runtime")
    })
    await act(async () => {
      await nextFrame()
    })

    await vi.waitFor(() => expect(document.body.textContent).toContain("个人电脑配置"))
    expect(document.activeElement).toBe(findTab("设备与连接"))
  })

  function preferenceCheckboxes(): HTMLInputElement[] {
    return Array.from(document.body.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
  }

  async function openSettingsAndSave() {
    act(() => {
      useSettingsDialogStore.getState().openSettings()
    })
    await act(async () => {
      await nextFrame()
    })
    act(() => findButton("保存").click())
    await act(async () => {
      await nextFrame()
    })
  }

  it("偏好读不到时，保存不把它们按界面上的默认值写回去", async () => {
    mocks.getUserPreference.mockImplementation(() => new Promise(() => {}))

    await openSettingsAndSave()

    expect(mocks.setUserPreference).not.toHaveBeenCalled()
  })

  it("偏好读到过才写回它的当前值", async () => {
    mocks.getUserPreference.mockImplementation(() => Promise.resolve("true"))

    await openSettingsAndSave()

    const written = mocks.setUserPreference.mock.calls.map((call) => call[0])
    expect(written).toEqual([
      "memory.enabled",
      "ui.hide_todo",
      "ui.notify_task_done",
      "ui.notify_task_done.system",
    ])
  })

  it("用户动过的项即使读不到也照样保存", async () => {
    mocks.getUserPreference.mockImplementation(() => Promise.reject(new Error("读不到")))
    act(() => {
      useSettingsDialogStore.getState().openSettings()
    })
    await act(async () => {
      await nextFrame()
    })

    await act(async () => selectTab("高级"))
    await vi.waitFor(() => expect(document.body.textContent).toContain("不让助手使用待办工具"))
    const store = [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].at(-1)!
    act(() => store.click())
    act(() => findButton("保存").click())
    await act(async () => {
      await nextFrame()
    })

    expect(mocks.setUserPreference).toHaveBeenCalledWith("ui.hide_todo", "true")
    expect(mocks.setUserPreference).toHaveBeenCalledTimes(1)
  })

  it("改了偏好又取消，再打开时回到服务端的值（上次放弃的改动不跨次留存）", async () => {
    mocks.getUserPreference.mockImplementation(() => Promise.resolve("false"))
    act(() => {
      useSettingsDialogStore.getState().openSettings()
    })
    await act(async () => {
      await nextFrame()
    })

    await act(async () => selectTab("高级"))
    await vi.waitFor(() => expect(document.body.textContent).toContain("不让助手使用待办工具"))
    const store = [...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].at(-1)!
    act(() => store.click())
    expect(store.checked).toBe(true)

    act(() => useSettingsDialogStore.getState().setOpen(false))
    await act(async () => {
      await nextFrame()
    })

    act(() => {
      useSettingsDialogStore.getState().openSettings()
    })
    await act(async () => {
      await nextFrame()
    })

    await act(async () => selectTab("高级"))
    await vi.waitFor(() => expect(document.body.textContent).toContain("不让助手使用待办工具"))
    expect([...document.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].at(-1)!.checked).toBe(false)
  })

  it("启动偏好缓存还新鲜时，再次打开设置不重复请求", async () => {
    mocks.getUserPreference.mockImplementation(() => Promise.resolve("true"))
    for (let round = 0; round < 2; round += 1) {
      act(() => useSettingsDialogStore.getState().openSettings())
      await act(async () => {
        await nextFrame()
      })
      act(() => useSettingsDialogStore.getState().setOpen(false))
      await act(async () => {
        await nextFrame()
      })
    }

    expect(mocks.getStartupPreferences).toHaveBeenCalledTimes(1)
  })

  it("每次 openSettings 都递增 nonce：即使在同一个 tab 上也能重新聚焦", () => {
    act(() => {
      useSettingsDialogStore.getState().openSettings("runtime")
    })
    const first = useSettingsDialogStore.getState().nonce

    act(() => {
      useSettingsDialogStore.getState().openSettings("runtime")
    })
    const second = useSettingsDialogStore.getState().nonce

    expect(second).toBe(first + 1)
    expect(useSettingsDialogStore.getState().tab).toBe("runtime")
  })
})

it("一项偏好读取失败不阻止另一项保存后立即生效", async () => {
  mocks.getUserPreference.mockImplementation((...args: unknown[]) => args[0] === "ui.notify_task_done"
    ? Promise.resolve("true") : Promise.reject(new Error("unavailable")))
  act(() => useSettingsDialogStore.getState().openSettings())
  await act(async () => { await nextFrame() })
  const label = Array.from(document.body.querySelectorAll("label")).find((node) => node.textContent?.includes("任务完成时提醒我"))!
  act(() => label.querySelector("input")!.click())
  act(() => findButton("保存").click())
  await act(async () => { await nextFrame() })
  expect(mocks.configureTaskNotifications).toHaveBeenCalledWith({ enabled: false })
})

it("其他浏览器保存的系统通知开关需先取得本地授权", async () => {
  mocks.systemSupported = true
  vi.stubGlobal("Notification", { permission: "default" })
  mocks.getUserPreference.mockImplementation(() => Promise.resolve("true"))
  try {
    act(() => useSettingsDialogStore.getState().openSettings())
    await act(async () => { await nextFrame() })
    const label = Array.from(document.body.querySelectorAll("label")).find((node) => node.textContent?.includes("使用系统级通知"))!
    const input = label.querySelector("input")!
    expect(input.checked).toBe(false)
    await act(async () => { input.click(); await nextFrame() })
    expect(mocks.requestSystemNotifyPermission).toHaveBeenCalled()
  } finally {
    mocks.systemSupported = false
    vi.unstubAllGlobals()
  }
})


it.each(["granted", "denied", "default"])("系统通知授权等待期间显示引导并禁用重复操作，结束后恢复（%s）", async (permission) => {
  const granted = permission === "granted"
  mocks.systemSupported = true
  vi.stubGlobal("Notification", { permission: "default" })
  let resolvePermission!: (allowed: boolean) => void
  mocks.requestSystemNotifyPermission.mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolvePermission = resolve }))
  try {
    act(() => useSettingsDialogStore.getState().openSettings())
    await act(async () => { await nextFrame() })
    const label = Array.from(document.body.querySelectorAll("label")).find((node) => node.textContent?.includes("使用系统级通知"))!
    const input = label.querySelector("input")!
    act(() => input.click())
    expect(input.disabled).toBe(true)
    expect(input.getAttribute("aria-busy")).toBe("true")
    expect(label.textContent).toContain("正在等待通知授权")
    expect(label.textContent).toContain("点击“允许”")
    expect(findButton("保存").disabled).toBe(true)
    await act(async () => {
      vi.stubGlobal("Notification", { permission })
      resolvePermission(granted)
      await nextFrame()
    })
    expect(input.disabled).toBe(permission === "denied")
    expect(input.checked).toBe(granted)
    expect(label.textContent).not.toContain("正在等待通知授权")
    expect(findButton("保存").disabled).toBe(false)
  } finally {
    mocks.systemSupported = false
    vi.unstubAllGlobals()
  }
})

it("moved settings retain their deep-link identity and focus inside advanced", async () => {
 const { originalProfile } = await import("@/agent/test/pack-profile-fixture")
 const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
 const profile = originalProfile()
 const runtime = profile.regions.settings.find((c) => c.id === "settings.runtime")!
 profile.regions.settings = profile.regions.settings.filter((c) => c.id !== runtime.id)
 profile.regions["settings.advanced"] = [runtime]
 act(() => { usePackProfileStore.setState({ profile }); useSettingsDialogStore.getState().openSettings("runtime") })
 await act(async () => { await nextFrame() })
 await vi.waitFor(() => expect(document.body.textContent).toContain("个人电脑配置"))
 expect(findTab("高级").getAttribute("aria-selected")).toBe("true")
 expect(Array.from(document.body.querySelectorAll('[role="tab"]')).some((node) => node.textContent === "设备与连接")).toBe(false)
 const trigger = document.body.querySelector<HTMLButtonElement>('[data-slot="accordion-trigger"]')!
 expect(trigger.getAttribute("aria-expanded")).toBe("true")
 await vi.waitFor(() => expect(document.activeElement).toBe(trigger))
})

it("an open settings panel follows a profile move without closing the dialog", async () => {
 const { originalProfile } = await import("@/agent/test/pack-profile-fixture")
 const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
 act(() => useSettingsDialogStore.getState().openSettings("runtime"))
 await act(async () => { await nextFrame() })
 const profile = originalProfile()
 profile.regions["settings.advanced"] = profile.regions.settings.filter((c) => c.id === "settings.runtime")
 profile.regions.settings = profile.regions.settings.filter((c) => c.id !== "settings.runtime")
 await act(async () => { usePackProfileStore.setState({ profile }) })
 expect(useSettingsDialogStore.getState().open).toBe(true)
 expect(findTab("高级").getAttribute("aria-selected")).toBe("true")
 expect(document.body.textContent).toContain("个人电脑配置")
})
