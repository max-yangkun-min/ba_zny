// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { UnitAdminPanel } from "./UnitAdminPanel"

const mocks = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), pause: vi.fn(), resume: vi.fn(), previewImport: vi.fn(), import: vi.fn() }))
const caseLibrary = vi.hoisted(() => vi.fn())
vi.mock("@/agent/api/home-cases", () => ({ caseLibraryKey: ["admin", "case-library"], readCaseLibrary: caseLibrary }))
const catalog = vi.hoisted(() => vi.fn())
vi.mock("@/agent/api/skills", () => ({ listStoreSkills: catalog }))
const miniapps = vi.hoisted(() => ({ preview: vi.fn(), upload: vi.fn(), remove: vi.fn(), secrets: vi.fn(), setSecret: vi.fn() }))
const skins = vi.hoisted(() => ({ preview: vi.fn(), upload: vi.fn(), remove: vi.fn() }))
vi.mock("@/agent/api/public-config", () => ({ useAgentAppearance: () => ({ softwareFactoryTitle: "软件工厂" }) }))
vi.mock("@/agent/api/client", () => ({ getClient: () => ({ admin: { unit: mocks, styles: skins, miniapps } }) }))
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
async function selectTab(label: string) {
  const tab = [...container.querySelectorAll('[role="tab"]')].find((item) => item.textContent === label)!
  await act(async () => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })))
}
async function click(button: HTMLElement) {
  await act(async () => button.click())
}

it("keeps edits in the draft until saving and exposes the customization tabs", async () => {
  await mount()
  expect(Array.from(container.querySelectorAll('[role="tab"]'), (item) => item.textContent)).toEqual(["入口", "首页", "文案", "皮肤", "小程序"])
  expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("入口")
  await selectTab("皮肤")
  await click(container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1])
  expect(container.textContent).toContain("1 项未保存修改")
  expect(mocks.patch).not.toHaveBeenCalled()
  expect(container.querySelector('[role="tab"][aria-selected="true"] [aria-label="有未保存修改"]')).not.toBeNull()
  expect(container.querySelector('[role="tab"][aria-selected="false"] [aria-label="有未保存修改"]')).toBeNull()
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
  await selectTab("皮肤")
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
  await selectTab("皮肤")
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
  if (kind === "skin") await selectTab("皮肤")
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!
  Object.defineProperty(input, "files", { value: [{ size: raw.length, text: async () => raw }] })
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })))
  expect(preview).toHaveBeenCalledWith(raw)
})


it("saves the visit badge and skin edits together through the shared save bar", async () => {
  await mount()
  expect(container.textContent).toContain("左侧导航")
  expect(container.textContent).toContain("输入框「更多」")
  expect(container.textContent).toContain("侧栏角标")
  const visits = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="访问统计"]')!
  expect(visits.getAttribute("aria-checked")).toBe("false")
  await click(visits)
  expect(visits.getAttribute("aria-checked")).toBe("true")
  expect(mocks.patch).not.toHaveBeenCalled()
  await selectTab("皮肤")
  await click(container.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1])
  mocks.patch.mockResolvedValue({ ok: true })
  await click(button("保存并生效"))
  expect(mocks.patch).toHaveBeenCalledWith({
    layout: [{ op: "show", target: "sidebar.visits" }],
    locks: { style: true },
  }, "1", expect.any(Object))
})

it("adds a navigation shortcut and a composer shortcut in the same draft", async () => {
  await mount()
  await click(button("添加导航快捷按钮"))
  expect((button("保存并生效") as HTMLButtonElement).disabled).toBe(true)
  const writeText = (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!
    act(() => {
      setter.call(input, value)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
  }
  writeText(container.querySelector<HTMLInputElement>('[aria-label="导航快捷按钮名称"]')!, "写日报")
  expect(container.querySelector('textarea[aria-label="快捷按钮内容"]')).toBeNull()
  await click(container.querySelector<HTMLButtonElement>('button[aria-label="编辑「写日报」"]')!)
  writeText(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="快捷按钮内容"]')!, "帮我写日报")
  await click(button("添加更多快捷按钮"))
  writeText(container.querySelector<HTMLInputElement>('[aria-label="更多快捷按钮名称"]')!, "润色")
  expect(container.querySelectorAll('textarea[aria-label="快捷按钮内容"]')).toHaveLength(1)
  await click(container.querySelector<HTMLButtonElement>('button[aria-label="编辑「润色」"]')!)
  const prompts = container.querySelectorAll<HTMLTextAreaElement>('textarea[aria-label="快捷按钮内容"]')
  writeText(prompts[1], "润色报告")
  const send = [...container.querySelectorAll<HTMLLabelElement>("label")].filter((label) => label.textContent?.includes("直接发送"))[1]
  await click(send)
  expect(mocks.patch).not.toHaveBeenCalled()
  mocks.patch.mockResolvedValue({ ok: true })
  await click(button("保存并生效"))
  expect(mocks.patch).toHaveBeenCalledTimes(1)
  const patch = mocks.patch.mock.calls[0][0]
  expect(patch.components).toMatchObject([
    { kind: "action", title: "写日报", regions: ["nav"], action: { type: "new_chat", prompt: "帮我写日报" } },
    { kind: "action", title: "润色", regions: ["composer.more"], action: { type: "new_chat", prompt: "润色报告", send: true } },
  ])
  expect(patch.layout).toEqual(expect.arrayContaining([
    expect.objectContaining({ op: "add", component: patch.components[0].id, region: "nav" }),
    expect.objectContaining({ op: "add", component: patch.components[1].id, region: "composer.more" }),
  ]))
})

it("shows business trigger labels and saves miniapp availability through a switch", async () => {
  mocks.get.mockResolvedValue({
    ...overview,
    miniapps: [{
      name: "case-desk", title: "案件台", builtin: true, nav: "case-desk.board", right: "case-desk.progress",
      persona: "assistant.md", collections: ["案件"], triggers: ["event:mail", "event:discussion", "event:custom"],
      has_commands: false, warnings: ["已忽略字段：布局"],
    }],
  })
  mocks.patch.mockResolvedValue({ ok: true })
  await mount()
  await selectTab("小程序")

  const details = [...container.querySelectorAll("h4")].find((heading) => heading.textContent === "案件台")?.closest("li")
  expect(details?.textContent).toContain("助手身份")
  expect(details?.textContent).toContain("保存的数据案件")
  expect(details?.querySelector(".text-swf-warning")?.textContent).toBe("已忽略字段：布局")
  expect(details?.textContent).toContain("收到邮件时、有新讨论时、收到业务事件时")
  expect(details?.textContent).not.toContain("event:")

  const toggle = container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="开放案件台"]')!
  expect(toggle.getAttribute("aria-checked")).toBe("false")
  await click(toggle)
  expect(toggle.getAttribute("aria-checked")).toBe("true")
  expect(mocks.patch).not.toHaveBeenCalled()
  await click(button("保存并生效"))
  expect(mocks.patch).toHaveBeenCalledWith({ miniapps: [{ name: "case-desk", open: true }] }, "1", expect.any(Object))
})

it("shows the full default copy on hover and saves an explicitly hidden line", async () => {
  mocks.patch.mockResolvedValue({ ok: true })
  await mount()
  await selectTab("文案")

  const field = container.querySelector<HTMLInputElement>('input[id="factory.hero.badge"]')!
  const hide = container.querySelector<HTMLButtonElement>('[role="checkbox"][aria-label="隐藏软件工厂页头标语"]')!
  expect(field.getAttribute("title")).toBe(field.placeholder)
  expect(field.disabled).toBe(false)
  await click(hide)
  expect(field.disabled).toBe(true)
  expect(hide.getAttribute("aria-checked")).toBe("true")
  await click(button("保存并生效"))
  expect(mocks.patch).toHaveBeenCalledWith({ strings: { "factory.hero.badge": "" } }, "1", expect.any(Object))
})

it("uploads a ZIP without text conversion and previews external addresses and secret names", async () => {
  miniapps.preview.mockResolvedValue({ name: "search", title: "搜索", builtin: false, collections: [], triggers: [], warnings: [], http: [{ url: "https://search.intra/api/*", methods: ["GET"] }], secrets: ["search_token"], secret_origins: { search_token: ["https://search.intra:443"] } })
  miniapps.upload.mockResolvedValue({ ok: true })
  await mount()
  await selectTab("小程序")
  const input = container.querySelector<HTMLInputElement>('input[aria-label="小程序文件"]')!
  expect(input.accept).toBe(".zip,application/zip")
  const file = new File(["zip-bytes"], "search.zip", { type: "application/zip" })
  Object.defineProperty(input, "files", { value: [file] })
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })))
  expect(miniapps.preview).toHaveBeenCalledWith(file)
  expect(document.body.textContent).toContain("https://search.intra/api/*")
  expect(document.body.textContent).toContain("需要填写 search_token")
  expect(miniapps.upload).not.toHaveBeenCalled()
  await click(button("确认安装"))
  expect(miniapps.upload).toHaveBeenCalledWith(file, expect.any(Object))
})

it("shows only the secret filled state and permits clearing it", async () => {
  mocks.get.mockResolvedValue({ ...overview, miniapps: [{ name: "search", title: "搜索", builtin: false, collections: [], triggers: [], warnings: [], secrets: ["search_token"], secret_origins: { search_token: ["https://search.intra:443"] } }] })
  miniapps.secrets.mockResolvedValue({ search_token: "filled" })
  miniapps.setSecret.mockResolvedValue({ search_token: "unfilled" })
  await mount()
  await selectTab("小程序")
  await vi.waitFor(() => expect(container.textContent).toContain("search_token（已填写）"))
  expect(container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("")
  await click(button("清除密钥"))
  expect(miniapps.setSecret).toHaveBeenCalledWith("search", "search_token", "", ["https://search.intra:443"])
  expect(container.textContent).toContain("search_token（未填写）")
})

it("shows changed destination approval as needing a new secret", async () => {
  mocks.get.mockResolvedValue({ ...overview, miniapps: [{ name: "search", title: "搜索", builtin: false, collections: [], triggers: [], warnings: [], secrets: ["search_token"], secret_origins: { search_token: ["https://search.intra:443"] } }] })
  miniapps.secrets.mockResolvedValue({ search_token: "changed" })
  await mount()
  await selectTab("小程序")
  await vi.waitFor(() => expect(container.textContent).toContain("search_token（需重新填写）"))
})

it("refreshes the secret approval state when only the destination changes", async () => {
  const app = { name: "search", title: "搜索", builtin: false, collections: [], triggers: [], warnings: [], secrets: ["search_token"], secret_origins: { search_token: ["https://search.intra:443"] }, http: [{ url: "https://old.intra/*", methods: ["GET"] }] }
  mocks.get.mockResolvedValue({ ...overview, miniapps: [app] })
  miniapps.secrets.mockResolvedValueOnce({ search_token: "filled" }).mockResolvedValue({ search_token: "changed" })
  await mount()
  await selectTab("小程序")
  await vi.waitFor(() => expect(container.textContent).toContain("search_token（已填写）"))
  mocks.get.mockResolvedValue({ ...overview, miniapps: [{ ...app, http: [{ url: "https://new.intra/*", methods: ["GET"] }] }] })
  await act(async () => { await queryClient.invalidateQueries() })
  await vi.waitFor(() => expect(container.textContent).toContain("search_token（需重新填写）"))
  expect(miniapps.secrets).toHaveBeenCalledTimes(2)
})


it("saves a home mode and curated shortcuts through the unit draft", async () => {
  catalog.mockResolvedValue({ ok: true, skills: [
    { id: "org/featured", name: "报销助手", is_preset: true },
    { id: "org/other", name: "其他技能", is_preset: false },
  ] })
  mocks.patch.mockResolvedValue({ ok: true })
  await mount()
  await selectTab("首页")
  const radios = container.querySelectorAll<HTMLInputElement>('input[type="radio"]')
  expect(radios[0].checked).toBe(true)
  expect(radios[2].disabled).toBe(false)
  await click(radios[1])
  await vi.waitFor(() => expect(container.textContent).toContain("报销助手"))
  expect(container.textContent).not.toContain("其他技能")
  await click(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!)
  await click(button("保存并生效"))
  expect(mocks.patch).toHaveBeenCalledWith(
    { home: { content: "skills", featured_skills: ["org/featured"] } }, "1", expect.any(Object),
  )
})


it("saves home case order while retaining the curated skill selection", async () => {
  mocks.get.mockResolvedValue({
    ...overview,
    settings: { ...unit, home: { content: "cases", cases: ["first", "second"], featured_skills: ["org/skill"] } },
  })
  caseLibrary.mockResolvedValue({ cases: [{ id: "first", name: "第一个案例" }, { id: "second", name: "第二个案例" }] })
  mocks.patch.mockResolvedValue({ ok: true })
  await mount()
  await selectTab("首页")
  await vi.waitFor(() => expect(container.textContent).toContain("第二个案例"))
  await click(container.querySelector<HTMLButtonElement>('[aria-label="上移 第二个案例"]')!)
  await click(button("保存并生效"))
  expect(mocks.patch).toHaveBeenCalledWith(
    { home: { content: "cases", cases: ["second", "first"], featured_skills: ["org/skill"] } }, "1", expect.any(Object),
  )
})
