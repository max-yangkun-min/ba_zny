// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { UnitAdminPanel } from "./UnitAdminPanel"

const mocks = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), pause: vi.fn(), resume: vi.fn(), previewImport: vi.fn(), import: vi.fn() }))
const skins = vi.hoisted(() => ({ preview: vi.fn(), upload: vi.fn(), remove: vi.fn() }))
vi.mock("@/agent/api/client", () => ({ getClient: () => ({ admin: { unit: mocks, styles: skins } }) }))
vi.mock("@/agent/stores/auth-store", () => ({ useAuthStore: () => "alice" }))

const unit = { name: "unit", kind: "unit", title: "单位设置", version: "", default_style: "clean" }
const overview = {
  settings: unit, version: "1", paused: false, warnings: [],
  styles: [
    { name: "clean", title: "清爽版", version: "1", hidden_groups: [{ region: "nav", entries: [{ id: "nav.apps", title: "应用市场" }] }], in_use: 2, source: "builtin" },
    { name: "desk", title: "办公", version: "1", hidden_groups: [], in_use: 1, source: "style" },
  ],
}
let root: Root
let container: HTMLDivElement
let queryClient: QueryClient

beforeEach(() => {
  vi.resetAllMocks()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  mocks.get.mockResolvedValue(overview)
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  queryClient = new QueryClient()
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  queryClient.clear()
})

async function mount() {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><UnitAdminPanel /></QueryClientProvider>))
  await vi.waitFor(() => expect(container.textContent).toContain("交付工具"))
}
function button(label: string) {
  return Array.from(document.body.querySelectorAll("button")).find((item) => item.textContent === label)!
}
async function click(button: HTMLElement) {
  await act(async () => button.click())
}

it("keeps edits in the draft until saving and only exposes implemented tabs", async () => {
  await mount()
  expect(Array.from(container.querySelectorAll('[role="tab"]'), (item) => item.textContent)).toEqual(["皮肤"])
  await click(container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1])
  expect(container.textContent).toContain("1 项未保存修改")
  expect(mocks.patch).not.toHaveBeenCalled()
  expect(container.querySelector('[role="tab"] [aria-label="有未保存修改"]')).not.toBeNull()
  await click(button("放弃"))
  expect(button("保存并生效")).toBeUndefined()
  await click(container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1])
  mocks.patch.mockResolvedValue({ ok: true })
  await click(button("保存并生效"))
  expect(mocks.patch).toHaveBeenCalledWith({ locks: { style: true } }, "1", {
    headers: { "X-Blade-Unit-Change-Origin": expect.stringMatching(/^[0-9a-f]{32}$/) },
  })
  await vi.waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2))
})

it("groups member entry names once and changes skin availability in the draft", async () => {
  mocks.get.mockResolvedValue({ ...overview, styles: [overview.styles[0], { ...overview.styles[1], hidden_groups: [
    { region: "nav", entries: [{ id: "nav.factory", title: "智能工厂" }] },
    { region: "right", entries: [
      { id: "right.phone", title: "手机" }, { id: "right.preview", title: "预览" },
      { id: "right.vibe-preview", title: "预览" }, { id: "right.members", title: "成员" },
      { id: "right.git", title: "版本" },
    ] },
    { region: "sidebar", entries: [{ id: "sidebar.version", title: "版本号" }] },
  ] }] })
  await mount()
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("皮肤")
  expect(container.textContent).toContain("左侧导航：智能工厂；右侧页签：手机、预览、版本记录；侧栏角标：版本号")
  expect(container.textContent).not.toContain("预览、预览")
  expect(container.textContent).not.toContain("、成员")
  const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="办公可选"]')!
  expect(toggle.getAttribute("aria-checked")).toBe("true")
  await click(toggle)
  expect(toggle.getAttribute("aria-checked")).toBe("false")
  expect(mocks.patch).not.toHaveBeenCalled()
  expect(button("保存并生效")).toBeDefined()
})

it.each([true, false])("refreshes after pause even when the response succeeds=%s", async (success) => {
  mocks.get.mockResolvedValueOnce(overview).mockResolvedValue({ ...overview, paused: true })
  if (success) mocks.pause.mockResolvedValue({ ok: true })
  else mocks.pause.mockRejectedValue(new Error("connection lost"))
  await mount()
  await click(container.querySelector<HTMLElement>('[role="switch"]#unit-pause')!)
  expect(mocks.pause).not.toHaveBeenCalled()
  await click(button("暂停"))
  await vi.waitFor(() => expect(container.textContent).toContain("已暂停"))
  expect(mocks.get).toHaveBeenCalledTimes(2)
  expect(container.textContent).toContain("全单位成员当前使用产品默认界面")
})

it("shows import changes before writing", async () => {
  const empty = { added: [], removed: [], changed: [] }
  mocks.previewImport.mockResolvedValue({ entries: { ...empty, added: ["办公入口"] }, copy: empty, styles: empty, miniapps: empty, warnings: [] })
  mocks.import.mockResolvedValue({ ok: true })
  await mount()
  await act(async () => button("交付工具").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
  expect(document.querySelector('[role="menuitem"]')?.textContent).toBe("导出单位设置文件")
  expect(document.querySelector('[role="menu"]')?.textContent).toContain("产品名称、Logo、色系不在其中。")
  await act(async () => document.querySelector('[role="menu"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
  const payload = { format: "blade-unit/1", unit, styles: [], miniapps: [] }
  Object.defineProperty(input, "files", { value: [{ size: 100, text: async () => JSON.stringify(payload) }] })
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })))
  expect(document.body.textContent).toContain("入口新增：办公入口")
  expect(mocks.import).not.toHaveBeenCalled()
  await click(button("确认导入"))
  expect(mocks.import).toHaveBeenCalledWith(JSON.stringify(payload), expect.any(Object))
})

it("previews a skin and installs only after confirmation", async () => {
  skins.preview.mockResolvedValue({ title: "夜读", appearance: { theme: "win98", detail: "lite" }, hidden_groups: [{ region: "nav", entries: [{ id: "nav.apps", title: "应用市场" }] }], ignored: ["landing"] })
  skins.upload.mockResolvedValue({ ok: true })
  await mount()
  expect(container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="清爽版可选"]')?.disabled).toBe(true)
  expect(container.textContent).toContain("2 人在用")
  const input = container.querySelector<HTMLInputElement>('input[aria-label="皮肤包文件"]')!
  const payload = { manifest: { kind: "style", name: "night", title: "夜读", version: "1" } }
  Object.defineProperty(input, "files", { value: [{ size: 100, text: async () => JSON.stringify(payload) }] })
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })))
  expect(document.body.textContent).toContain("Windows 98 风")
  expect(document.body.textContent).toContain("忽略项：landing")
  expect(skins.upload).not.toHaveBeenCalled()
  await click(button("安装"))
  expect(skins.upload).toHaveBeenCalledWith(JSON.stringify(payload), expect.any(Object))
})


it.each([
  { label: "单位设置文件", kind: "unit", raw: '{"format":"blade-unit/1","unit":{"default_style":"clean","default_style":"full"}}' },
  { label: "皮肤包文件", kind: "skin", raw: '{"manifest":{"name":"office","name":"night"}}' },
])("forwards original file text from $label", async ({ label, kind, raw }) => {
  const preview = kind === "unit" ? mocks.previewImport : skins.preview
  preview.mockRejectedValueOnce(new Error("百变包清单包含重复字段"))
  await mount()
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
  Object.defineProperty(input, "files", { value: [{ size: raw.length, text: async () => raw }] })
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })))
  expect(preview).toHaveBeenCalledWith(raw)
})
