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
  saveConfig: vi.fn(),
  setUserPreference: vi.fn(),
  apiFetch: vi.fn(() => new Promise(() => {})),
  getUserPreference: vi.fn((_key: string): Promise<string | null> => new Promise(() => {})),
  getStartupPreferences: vi.fn(async () => {
    const keys = ["ui.hide_todo", "ui.nav_store_group", "ui.notify_task_done", "ui.notify_task_done.system"]
    const values = await Promise.all(keys.map((key) => mocks.getUserPreference(key)))
    return Object.fromEntries(keys.map((key, index) => [key, values[index]]))
  }),
  isAdmin: true,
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
  configureTaskNotifications: vi.fn(),
  isSystemNotifySupported: () => false,
  requestSystemNotifyPermission: vi.fn(() => Promise.resolve(false)),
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
    useAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
      selector({ user: { id: "admin-user", is_admin: mocks.isAdmin } }),
    useSessionStore,
  }
})
vi.mock("wouter", () => ({ useLocation: () => ["/chat", mocks.navigate] }))
vi.mock("./ApiKeysPanel", () => ({ ApiKeysPanel: () => <p>个人 API Keys</p> }))
vi.mock("./EnvBucketsPanel", () => ({
  EnvBucketsPanel: () => (
    <>
      <p>平台默认值（只读）</p>
      <p>个人环境变量</p>
    </>
  ),
}))
vi.mock("./RuntimePanel", () => ({
  RuntimePanel: ({ children }: { children?: React.ReactNode }) => (
    <div><p>个人电脑配置</p>{children}</div>
  ),
}))
vi.mock("./UserProfileSettingsPanel", () => ({
  UserProfileSettingsPanel: () => <p>个人资料</p>,
}))

import { SettingsDialog } from "./SettingsDialog"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient

function findTab(label: string) {
  return Array.from(document.body.querySelectorAll<HTMLElement>('[role="tab"]')).find(
    (item) => item.textContent?.trim() === label,
  )
}

// Radix 页签在 mousedown 时切换（真实点击会先触发它），element.click() 不会。
async function clickTab(label: string) {
  const tab = findTab(label)
  if (!tab) throw new Error(`tab not found: ${label}`)
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }))
  })
  await vi.waitFor(() => expect(findTab(label)?.getAttribute("aria-selected")).toBe("true"))
}


beforeEach(() => {
  seedOriginalProfile()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  mocks.isAdmin = true
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <SettingsDialog open onOpenChange={vi.fn()} />
      </QueryClientProvider>,
    )
  })
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

describe("普通设置的配置归属", () => {
  it("按普通用户能理解的归属展示设置目录", async () => {
    for (const label of ["通知", "我的资料", "设备与连接", "我的模型", "关于", "高级"]) {
      expect(findTab(label)).toBeDefined()
    }
    // Developer settings stay out of the main list, under 高级.
    expect(findTab("环境变量")).toBeUndefined()
    expect(findTab("API 密钥")).toBeUndefined()

    await clickTab("关于")
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("正在加载..."))
    expect(document.body.textContent).toContain("浏览器固定网址")
    expect(document.body.textContent).toContain("在输入框下方显示用量统计")
    expect(document.body.textContent).toContain("显示系统内置技能")
    expect(document.body.textContent).not.toContain("显示模式")
    expect(document.body.textContent).toContain("新会话默认使用记忆")
    expect(document.body.textContent).not.toContain("当前会话使用记忆")
    expect(document.body.textContent).not.toContain("Blade Agent 服务地址")
    expect(document.body.textContent).not.toContain("重置云电脑")
  })

  it("管理员打开普通设置时也只看到个人环境变量和个人电脑配置", async () => {
    // 环境变量 lives under 高级; open it the same way the deep link does.
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SettingsDialog open tab="env-buckets" onOpenChange={vi.fn()} />
        </QueryClientProvider>,
      )
    })
    await vi.waitFor(() => expect(document.body.textContent).toContain("个人环境变量"))
    expect(document.body.textContent).toContain("平台默认值（只读）")
    expect(document.body.textContent).not.toContain("可编辑平台环境变量")

    await clickTab("设备与连接")
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("正在加载..."))
    expect(document.body.textContent).toContain("个人电脑配置")
    expect(document.body.textContent).toContain("请到 Blade OS 的沙盒管理操作")
    expect(document.body.textContent).toContain("会话控制台")
    expect(document.body.textContent).not.toContain("Blade Agent 服务地址")
    expect(document.body.querySelector("#backend-url-input")).toBeNull()
    expect(document.body.textContent).toContain("Blade Browser Agent")
    expect(document.body.textContent).not.toContain("会话并发限制")
  })

  it("关于页只保留个人工具和运行环境信息", async () => {
    await clickTab("关于")
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("正在加载..."))

    expect(document.body.querySelector<HTMLAnchorElement>('a[href="/admin"]')).toBeNull()
    expect(document.body.textContent).toContain("LLM 观测面板")
    expect(document.body.textContent).toContain("系统信息")
    expect(document.body.textContent).not.toContain("Blade Agent 服务地址")
    expect(document.body.textContent).not.toContain("Blade Browser Agent")
    expect(document.body.textContent).not.toContain("模型服务")
    expect(document.body.textContent).not.toContain("联网检索")
    expect(document.body.textContent).not.toContain("语音识别")
    expect(document.body.textContent).not.toContain("Sentry")
  })

  it("不向普通用户展示管理员页面跳转", async () => {
    mocks.isAdmin = false
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SettingsDialog open onOpenChange={vi.fn()} />
        </QueryClientProvider>,
      )
    })
    await clickTab("关于")
    await vi.waitFor(() => expect(document.body.textContent).not.toContain("正在加载..."))

    expect(document.body.querySelector('a[href="/admin"]')).toBeNull()
    expect(document.body.textContent).not.toContain("仅管理员可见")
  })
})
