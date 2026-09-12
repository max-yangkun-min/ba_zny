// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  saveConfig: vi.fn(),
  setUserPreference: vi.fn(),
  apiFetch: vi.fn(() => new Promise(() => {})),
  getUserPreference: vi.fn(() => new Promise(() => {})),
}))

vi.mock("@/stores/config-store", () => ({
  useConfigStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      backendUrl: "http://localhost:8020",
      browserUrl: "",
      saveConfig: mocks.saveConfig,
      loading: false,
    }),
}))
vi.mock("@/stores/render-mode-store", () => ({
  useRenderModeStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ renderMode: "normal", setRenderMode: vi.fn() }),
}))
vi.mock("@/agent/hooks/use-todo-preference", () => ({
  HIDE_TODO_PREFERENCE_KEY: "ui.hide_todo",
  HIDE_TODO_QUERY_KEY: ["user-preference", "ui.hide_todo"],
}))
vi.mock("@/agent", () => {
  const useSessionStore = Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) => selector({}),
    { getState: () => ({ patchSession: vi.fn() }) },
  )
  return {
    apiFetch: mocks.apiFetch,
    sessionsApi: { updateSessionMemory: vi.fn() },
    userPreferencesApi: {
      getUserPreference: mocks.getUserPreference,
      setUserPreference: mocks.setUserPreference,
      resetComputer: vi.fn(),
      restartSandbox: vi.fn(),
      getComputerUpgradeStatus: vi.fn(() => new Promise(() => {})),
      upgradeComputer: vi.fn(),
    },
    useAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
      selector({ user: { id: "user-1", is_admin: false } }),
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

// 等一帧：SettingsDialog 用 requestAnimationFrame 抢回被 Popover 自动焦点恢复拿走的焦点。
async function nextFrame() {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
}

function findButton(label: string): HTMLButtonElement {
  const button = Array.from(document.body.querySelectorAll("button")).find(
    (item) => item.textContent?.trim() === label,
  )
  if (!button) throw new Error(`button not found: ${label}`)
  return button
}

// 宿主（SettingsDialogHost）的等价接线：直接消费 store 的 open/tab/nonce。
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

    expect(document.body.textContent).toContain("个人电脑配置")
    expect(document.activeElement).toBe(findButton("设备与连接"))
  })

  it("弹窗已开着停在别的 tab 时，openSettings('runtime') 仍然切过去并聚焦", async () => {
    act(() => {
      useSettingsDialogStore.getState().openSettings()
    })
    await act(async () => {
      await nextFrame()
    })
    expect(document.body.textContent).toContain("浏览器固定网址")

    act(() => findButton("我的资料").click())
    expect(document.body.textContent).toContain("个人资料")

    act(() => {
      useSettingsDialogStore.getState().openSettings("runtime")
    })
    await act(async () => {
      await nextFrame()
    })

    expect(document.body.textContent).toContain("个人电脑配置")
    expect(document.activeElement).toBe(findButton("设备与连接"))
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
