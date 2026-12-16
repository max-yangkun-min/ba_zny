// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

// 页面依赖链会读系统主题，jsdom 默认没有 matchMedia。这段要在任何 import 解析之前跑。
vi.hoisted(() => {
  if (typeof window !== "undefined" && !window.matchMedia) {
    window.matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList
  }
})
import type { StoreSkill } from "@/agent/api/resources/skills"
import { SkillsCatalogPage } from "./SkillsCatalogPage"

const mocks = vi.hoisted(() => ({
  restricted: false,
  listStoreSkills: vi.fn(),
  previewStoreSkill: vi.fn(),
  apiFetch: vi.fn(),
  navigate: vi.fn(),
}))

vi.mock("@/agent", () => ({
  skillsApi: { listStoreSkills: mocks.listStoreSkills, previewStoreSkill: mocks.previewStoreSkill },
  useAuthStore: (select: (state: { user: { id: string } }) => unknown) => select({ user: { id: "user" } }),
}))
vi.mock("@/agent/stores/pack-profile-store", () => ({
  usePackProfileStore: (select: (state: { profile: { skills_market_and_mine: boolean } }) => unknown) =>
    select({ profile: { skills_market_and_mine: mocks.restricted } }),
}))
vi.mock("@/agent/api/client", () => ({
  apiFetch: mocks.apiFetch,
  getAuthedUrl: (path: string) => path,
}))
vi.mock("wouter", () => ({ useLocation: () => ["/skills", mocks.navigate] }))

const entries = [
  { id: "org/shared", name: "组织分享", is_installed: true },
  { id: "market/writer", name: "周报助手", is_preset: true, recent_call_count: 5, install_count: 2, category: "办公" },
  { id: "mine/report", name: "我的报表", is_owner: true, is_installed: true },
] satisfies StoreSkill[]

let container: HTMLElement
let root: ReturnType<typeof createRoot>
let queryClient: QueryClient

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  mocks.restricted = false
  mocks.listStoreSkills.mockReset().mockResolvedValue({ ok: true, total: entries.length, skills: entries })
  mocks.previewStoreSkill.mockReset().mockResolvedValue({
    ...entries[1], version: "main", showcase: { tries: ["写一份周报"] },
  })
  mocks.apiFetch.mockReset().mockResolvedValue([])
  mocks.navigate.mockClear()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  queryClient.clear()
  vi.unstubAllGlobals()
})

const button = (label: string, scope: ParentNode = container) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.trim() === label)!

async function renderCatalog() {
  await act(async () => root.render(
    <QueryClientProvider client={queryClient}><SkillsCatalogPage /></QueryClientProvider>,
  ))
  await vi.waitFor(() => expect(button("改一份")).toBeDefined())
}

it("默认列出全部技能，只显示市场和我的技能页签", async () => {
  await renderCatalog()
  expect(container.textContent).toContain("组织分享")
  expect(container.textContent).toContain("我的报表")
  expect(container.textContent).toContain("周报助手")
  expect(container.textContent).not.toContain("全部来源")
  expect(container.textContent).not.toContain("全部分类")
  expect(container.querySelector('[aria-label="技能来源"]')).not.toBeNull()
  expect(button("市场").getAttribute("aria-pressed")).toBe("false")
  expect(button("我的技能").getAttribute("aria-pressed")).toBe("false")
  for (const card of container.querySelectorAll("article")) {
    expect(card.textContent).not.toContain("已安装")
    expect(card.textContent).toContain("改一份")
    expect(card.textContent).toContain("置顶")
  }
  expect(button("去使用")).toBeDefined()
  const skillNav = container.querySelector("nav[aria-label='技能分类']")?.textContent ?? ""
  expect(skillNav).toContain("公文办理")
  expect(skillNav).toContain("内部管理")
  expect(skillNav).toContain("公文办理")
  expect(skillNav).not.toContain("其他")
  expect(skillNav).not.toContain("业务领域")
  const documents = [...container.querySelectorAll<HTMLButtonElement>("nav[aria-label='技能分类'] button")].find((element) =>
    [...element.querySelectorAll("span")].some((span) => span.textContent === "公文办理"),
  )
  expect(engineering?.getAttribute("aria-expanded")).toBe("false")
  expect(button("新建技能")).toBeDefined()
  expect(container.querySelector('[aria-label="搜索技能"]')).not.toBeNull()
  expect(container.querySelector('[aria-label="安装状态"]')).not.toBeNull()
  const sort = container.querySelector<HTMLSelectElement>('[aria-label="技能排序"]')!
  expect(sort.value).toBe("mix")
  await act(async () => {
    sort.value = "newest"
    sort.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(mocks.listStoreSkills).toHaveBeenLastCalledWith(expect.anything(), "newest")
  await act(async () => button("市场").click())
  expect(container.textContent).toContain("周报助手")
  expect(container.textContent).not.toContain("组织分享")
  expect(container.textContent).not.toContain("我的报表")
  await act(async () => button("我的技能").click())
  expect(container.textContent).toContain("组织分享")
  expect(container.textContent).toContain("我的报表")
  expect(container.textContent).not.toContain("周报助手")
  await act(async () => button("我的技能").click())
  expect(container.textContent).toContain("周报助手")
  expect(container.textContent).toContain("组织分享")
  expect(container.textContent).not.toContain("全部来源")
})

it("单位限制时仍按全部来源列出技能，并隐藏安装状态；旧版 Hub 详情使用列表摘要", async () => {
  mocks.restricted = true
  mocks.listStoreSkills.mockResolvedValue({
    ok: true, total: entries.length, skills: entries.map(({ ...skill }) => ({ ...skill, recent_call_count: undefined })),
  })
  await renderCatalog()
  expect(container.textContent).toContain("组织分享")
  expect(container.textContent).toContain("我的报表")
  expect(container.textContent).toContain("周报助手")
  expect(container.querySelector('[aria-label="安装状态"]')).toBeNull()
  expect(container.textContent).not.toContain("全部来源")
  expect(button("市场")).toBeDefined()
  expect(button("我的技能")).toBeDefined()
  expect(container.textContent).not.toContain("我创建的")
  const mine = [...container.querySelectorAll("article")].find((card) => card.textContent?.includes("我的报表"))!
  await act(async () => mine.querySelector("button")!.click())
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("我的报表")
  expect(mocks.previewStoreSkill).not.toHaveBeenCalled()
})

it("新版详情加载展示资料并从卡片与详情生成相同草稿", async () => {
  await renderCatalog()
  const market = [...container.querySelectorAll("article")].find((card) => card.textContent?.includes("周报助手"))!
  await act(async () => button("改一份", market).click())
  const draftUrl = mocks.navigate.mock.lastCall?.[0]
  const params = new URL(draftUrl, "http://localhost").searchParams
  expect(params.get("draft")).toContain("我想改成＿＿＿")
  expect(params.get("select_blank")).toBe("1")
  await act(async () => market.querySelector("button")!.click())
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain("写一份周报"))
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).not.toContain("main")
  expect(mocks.previewStoreSkill).toHaveBeenCalledWith("market/writer", expect.anything())
  await act(async () => button("改一份", dialog).click())
  expect(mocks.navigate).toHaveBeenLastCalledWith(draftUrl)
})

function catalogSkill(index: number, installed: boolean): StoreSkill {
  const name = `pageritem${String(index).padStart(2, "0")}`
  // 未安装的这批带上公文办理标签，分类筛选才点得动；名称仍含 pageritem，搜索断言不变。
  const labeled = index >= 10 ? `${name} 公文起草` : name
  return { id: `org/${name}`, name: labeled, is_installed: installed }
}

async function setSearch(value: string) {
  const search = container.querySelector<HTMLInputElement>('[aria-label="搜索技能"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, value)
    search.dispatchEvent(new Event("input", { bubbles: true }))
  })
}

it("不足两页不出现技能分页，筛选变化回到第 1 页", async () => {
  mocks.listStoreSkills.mockResolvedValue({
    ok: true,
    total: 9,
    skills: Array.from({ length: 9 }, (_, index) => catalogSkill(index, true)),
  })
  await renderCatalog()
  expect(container.querySelector('[aria-label="技能分页"]')).toBeNull()
  expect(container.textContent).toContain("pageritem00")
  expect(container.textContent).toContain("pageritem08")

  act(() => root.unmount())
  queryClient.clear()
  root = createRoot(container)
  const many = [
    ...Array.from({ length: 10 }, (_, index) => catalogSkill(index, true)),
    ...Array.from({ length: 10 }, (_, index) => catalogSkill(index + 10, false)),
  ]
  mocks.listStoreSkills.mockResolvedValue({ ok: true, total: many.length, skills: many })
  await renderCatalog()

  const pager = () => container.querySelector('[aria-label="技能分页"]')
  expect(pager()?.querySelector('[aria-current="page"]')?.textContent).toBe("1")
  expect(container.textContent).toContain("pageritem00")
  expect(container.textContent).not.toContain("pageritem09")
  await act(async () => button("2", pager()!).click())
  expect(pager()?.querySelector('[aria-current="page"]')?.textContent).toBe("2")
  expect(container.textContent).toContain("pageritem09")
  expect(container.textContent).not.toContain("pageritem00")

  await setSearch("pageritem")
  expect(pager()?.querySelector('[aria-current="page"]')?.textContent).toBe("1")
  expect(container.textContent).toContain("pageritem00")
  expect(container.textContent).not.toContain("pageritem09")

  await act(async () => button("2", pager()!).click())
  const install = container.querySelector<HTMLSelectElement>('[aria-label="安装状态"]')!
  await act(async () => {
    install.value = "uninstalled"
    install.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(pager()?.querySelector('[aria-current="page"]')?.textContent).toBe("1")
  expect(container.textContent).toContain("pageritem10")
  expect(container.textContent).not.toContain("pageritem19")
  expect(container.textContent).not.toContain("pageritem00")

  await act(async () => button("2", pager()!).click())
  const documents = [...container.querySelectorAll<HTMLButtonElement>("nav[aria-label='技能分类'] button")].find((element) =>
    [...element.querySelectorAll("span")].some((span) => span.textContent === "公文办理"),
  )!
  await act(async () => documents.click())
  expect(pager()?.querySelector('[aria-current="page"]')?.textContent).toBe("1")
  expect(container.textContent).toContain("pageritem10")
  expect(container.textContent).not.toContain("pageritem19")

  await setSearch("pageritem10")
  expect(container.querySelector('[aria-label="技能分页"]')).toBeNull()
  expect(container.textContent).toContain("pageritem10")
})

it("打开详情后用完整技能 ID 加载使用案例", async () => {
  mocks.apiFetch.mockResolvedValue([{
    id: "case-report", name: "项目周报案例", description: "", prompt: "写周报",
    skills: ["market/writer"], cover_url: null, file_count: 0, files: [], has_process: false,
  }])
  await renderCatalog()
  expect(mocks.apiFetch).not.toHaveBeenCalled()
  const market = [...container.querySelectorAll("article")].find((card) => card.textContent?.includes("周报助手"))!
  await act(async () => market.querySelector("button")!.click())
  await vi.waitFor(() => {
    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog?.querySelector('[aria-label="使用案例"]')?.textContent).toContain("项目周报案例")
  })
  expect(mocks.apiFetch).toHaveBeenCalledWith("/api/skill-cases?skill=market%2Fwriter", { signal: expect.any(AbortSignal) })
})
