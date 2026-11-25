// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { SessionTitleBar } from "./SessionTitleBar"
import { GlobalHeader } from "./GlobalHeader"

const fixture = vi.hoisted(() => {
  return ({
  session: { id: "pa", intent: "personal-agent:private-id 我的助手", solution_id: "personal-assistant", viewer_role: "owner" },
  update: vi.fn(),
  })
})
vi.mock("@/agent/api/public-config", () => ({
  useAgentAppearance: () => ({ skillEditorTitle: "技能工坊" }),
}))
vi.mock("@/agent", () => {
  const connection = { status: "connected", reconnectAttempt: 0, hasEverConnected: true, lastConnectedAt: null, lastDisconnectedAt: null }
  return {
    useSessionStore: (select: (state: unknown) => unknown) => select({ activeSessionId: "pa" }),
    useSessionDetail: () => fixture.session,
    useSessionMode: () => "executing",
    useAuthStore: (select: (state: unknown) => unknown) => select({ user: null, logout: vi.fn() }),
    useRuntimeFeaturesStore: (select: (state: unknown) => unknown) => select({ publicSharingEnabled: false }),
    useConnectionStore: Object.assign((select: (state: unknown) => unknown) => select(connection), { getState: () => connection }),
    sessionsApi: { updateSession: fixture.update }, patchSessionCaches: vi.fn(),
  }
})
vi.mock("./SessionGroupBreadcrumb", () => ({ SessionGroupBreadcrumb: () => null }))
vi.mock("./HeaderActions", () => ({ HeaderActions: () => null }))
vi.mock("./SceneBrand", () => ({ SceneBrand: () => null }))
vi.mock("./SessionActionDialogs", () => ({ SessionActionDialogs: () => null }))
vi.mock("./VersionBadge", () => ({ VersionBadge: () => null }))
vi.mock("./BrandLogos", () => ({ BrandLogos: () => null }))
vi.mock("./AssistantHomeLink", () => ({ AssistantHomeLink: () => null }))
vi.mock("../session/SessionSettingsMenu", () => ({ SessionSettingsMenu: () => null }))

const container = document.createElement("div")
document.body.append(container)
let root = createRoot(container)
const originalSession = { ...fixture.session }
afterEach(() => {
  act(() => root.unmount())
  root = createRoot(container)
  Object.assign(fixture.session, originalSession)
})

it.each([SessionTitleBar, GlobalHeader])("%s 展示/编辑不带内部 ID，保存仍保留身份前缀", async (Header) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  fixture.update.mockClear()
  fixture.update.mockResolvedValue({ ...fixture.session, intent: "personal-agent:private-id 新标题" })
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><Header /></QueryClientProvider>))
  expect(container.textContent).toContain("我的助手")
  expect(container.textContent).not.toContain("private-id")
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="编辑对话标题"]')!.click())
  const input = container.querySelector<HTMLInputElement>('input[aria-label="编辑对话标题"]')!
  expect(input.value).toBe("我的助手")
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "新标题")
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
  expect(fixture.update).toHaveBeenLastCalledWith("pa", { intent: "personal-agent:private-id 新标题" })
})

it.each([SessionTitleBar, GlobalHeader])("%s 对技能开发的默认会话标题应用品牌", async (Header) => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Object.assign(fixture.session, { intent: "技能开发", solution_id: "skill_editor" })
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><Header /></QueryClientProvider>))
  expect(container.textContent).toContain("技能工坊")
})
