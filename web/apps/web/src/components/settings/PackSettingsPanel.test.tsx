// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { PackProfile } from "@blade-hq/agent-client"
import { originalProfile } from "@/agent/test/pack-profile-fixture"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
const mocks = vi.hoisted(() => ({ user: { id: "alice" }, list: vi.fn(), select: vi.fn(), escape: vi.fn(), restore: vi.fn(), apply: vi.fn() }))
vi.mock("@/agent/api/client", () => ({ getClient: () => ({ styles: { list: mocks.list, select: mocks.select, reset: mocks.escape }, packs: { reset: mocks.restore, applyLayout: mocks.apply } }) }))
vi.mock("@/agent/stores/auth-store", () => ({ useAuthStore: Object.assign((selector: (state: { user: { id: string } }) => unknown) => selector({ user: mocks.user }), { getState: () => ({ user: mocks.user }) }) }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
import { PackSettingsPanel } from "./PackSettingsPanel"
let root: Root
let container: HTMLDivElement
let client: QueryClient
let profiles: Record<string, PackProfile>
function style(name: string, visible = true): PackProfile {
  const p = originalProfile(); p.style = { name, title: name === "clean" ? "清爽版" : "完整版" }
  p.adjustments = [{ id: "right.browser", region: "right", title: "浏览器", visible }]
  p.hidden = visible ? [] : ["right.browser"]
  if (!visible) p.regions.right = p.regions.right.filter(c => c.id !== "right.browser")
  return p
}
function button(name: string) { return [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === name || b.getAttribute("aria-label") === name)! }
async function click(name: string) { await act(async () => button(name).click()) }
async function mounted() {
  await act(async () => root.render(<QueryClientProvider client={client}><PackSettingsPanel /></QueryClientProvider>))
  await vi.waitFor(() => expect(button("选择完整版")).toBeTruthy())
}
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks(); profiles = { clean: style("clean"), full: style("full") }
  usePackProfileStore.setState({ profile: profiles.clean, error: null })
  mocks.list.mockResolvedValue({ items: [ { name: "clean", title: "清爽版", summary: "专心对话", preview: "", current: true, default: true }, { name: "full", title: "完整版", summary: "完整界面", preview: "", current: false, source: "style" } ] })
  mocks.select.mockImplementation(async (name: string) => profiles[name])
  mocks.apply.mockImplementation(async (ops: { op: string }[]) => {
    const name = usePackProfileStore.getState().profile!.style.name
    profiles[name] = style(name, ops[0].op === "show"); return profiles[name]
  })
  mocks.restore.mockImplementation(async () => { const name = usePackProfileStore.getState().profile!.style.name; profiles[name] = style(name); return profiles[name] })
  mocks.escape.mockImplementation(async () => { profiles = { clean: style("clean"), full: style("full") }; return profiles.clean })
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div"); document.body.append(container); root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); client.clear() })
it("confirms switching, keeps changes per style and reflects tool-originated profile updates", async () => {
  await mounted()
  expect(container.textContent).toContain("打开皮肤收起的入口")
  expect(container.textContent).toContain("单位默认")
  expect(container.textContent).toContain("单位提供")
  await click("显示浏览器"); expect(mocks.apply).toHaveBeenCalledWith([{ op: "hide", target: "right.browser" }])
  expect(button("显示浏览器").getAttribute("aria-checked")).toBe("false")
  await click("选择完整版"); expect(mocks.select).not.toHaveBeenCalled()
  expect(document.body.textContent).toContain("对话和数据都会保留")
  expect(document.body.textContent).not.toContain("自动处理会暂停")
  await click("取消"); expect(mocks.select).not.toHaveBeenCalled()
  await click("选择完整版"); await click("更换")
  expect(usePackProfileStore.getState().profile!.style.name).toBe("full")
  expect(button("显示浏览器").getAttribute("aria-checked")).toBe("true")
  await click("选择清爽版"); await click("更换")
  expect(button("显示浏览器").getAttribute("aria-checked")).toBe("false")
  await act(async () => usePackProfileStore.setState({ profile: style("clean", true) }))
  expect(button("显示浏览器").getAttribute("aria-checked")).toBe("true")
})
it("skin changes do not pause miniapp automation", async () => {
  mocks.list.mockResolvedValue({ items: [ { name: "clean", title: "清爽版", preview: "", has_triggers: true }, { name: "full", title: "完整版", preview: "" } ] })
  await mounted(); await click("选择完整版")
  expect(document.body.textContent).not.toContain("原皮肤的自动处理会暂停")
})
it("restores current defaults separately from the clean escape action", async () => {
  usePackProfileStore.setState({ profile: style("full", false) })
  await mounted(); await click("恢复默认")
  expect(mocks.restore).toHaveBeenCalledTimes(1); expect(mocks.escape).not.toHaveBeenCalled()
  expect(usePackProfileStore.getState().profile!.style.name).toBe("full")
  await click("回到单位默认皮肤"); expect(mocks.escape).toHaveBeenCalledTimes(1)
  expect(usePackProfileStore.getState().profile!.style.name).toBe("clean")
})
it("keeps the clean escape available if style loading fails", async () => {
  mocks.list.mockRejectedValue(new Error("offline"))
  await act(async () => root.render(<QueryClientProvider client={client}><PackSettingsPanel /></QueryClientProvider>))
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).toBeTruthy())
  expect(button("回到单位默认皮肤").disabled).toBe(false)
  await click("回到单位默认皮肤"); expect(mocks.escape).toHaveBeenCalledTimes(1)
})

it("groups composer adjustments from menu, toolbar and home together", async () => {
  profiles.clean.adjustments.push(
    { id: "nav.skills", region: "nav", title: "技能", visible: true },
    { id: "composer.mode", region: "composer", title: "模式", visible: false },
    { id: "composer.devices", region: "composer", title: "设备", visible: false },
    { id: "composer.voice", region: "composer.toolbar", title: "语音", visible: true },
    { id: "composer.workspace", region: "home", title: "工作空间", visible: true },
  )
  useRuntimeFeaturesStore.setState({ asrEnabled: true })
  await mounted()
  expect([...container.querySelectorAll("h4")].map((node) => node.textContent)).toEqual(["导航", "右侧栏", "输入框"])
  expect(button("显示模式").getAttribute("aria-checked")).toBe("false")
  expect(button("显示设备").getAttribute("aria-checked")).toBe("false")
  expect(button("显示语音").getAttribute("aria-checked")).toBe("true")
  expect(button("显示工作空间").getAttribute("aria-checked")).toBe("true")
  await click("显示设备")
  expect(mocks.apply).toHaveBeenCalledWith([{ op: "show", target: "composer.devices" }])
})

it("disables the voice switch with a reason when speech recognition is not configured", async () => {
  profiles.clean.adjustments.push({ id: "composer.voice", region: "composer.toolbar", title: "语音", visible: true })
  useRuntimeFeaturesStore.setState({ asrEnabled: false })
  await mounted()
  expect(button("显示语音").getAttribute("aria-checked")).toBe("false")
  expect(button("显示语音").hasAttribute("disabled")).toBe(true)
  expect(container.textContent).toContain("管理员尚未配置语音识别")
})

it("shows only the enforced skin and hides the default action", async () => {
  const locked = { ...profiles.full, style_locked: true }
  usePackProfileStore.setState({ profile: locked })
  mocks.list.mockResolvedValue({ locked: true, items: [
    { name: "full", title: "完整版", summary: "完整界面", preview: "", current: true },
  ] })
  mocks.escape.mockResolvedValue(locked)
  await mounted()
  expect(container.textContent).toContain("由单位统一设置")
  expect(button("选择完整版").disabled).toBe(true)
  expect(button("选择清爽版")).toBeUndefined()
  expect(button("回到单位默认皮肤")).toBeUndefined()
  expect(mocks.escape).not.toHaveBeenCalled()
})

it("renders the miniapp switch with the same track and thumb styles as personal changes", async () => {
  profiles.clean.miniapps = [{ name: "case-desk", title: "案件台", hidden_by_me: false }]
  await mounted()

  const miniapp = button("显示案件台")
  const adjustment = button("显示浏览器")
  const thumb = '[data-slot="switch-thumb"]'
  expect(miniapp.getAttribute("role")).toBe("switch")
  expect(miniapp.className).toBe(adjustment.className)
  expect(miniapp.querySelector(thumb)?.className).toBe(adjustment.querySelector(thumb)?.className)
  expect(miniapp.getAttribute("data-size")).toBe("default")
  expect(miniapp.classList.contains("data-[state=checked]:bg-primary")).toBe(true)
  expect(miniapp.querySelector(thumb)?.classList.contains("group-data-[size=default]/switch:size-4")).toBe(true)
})
