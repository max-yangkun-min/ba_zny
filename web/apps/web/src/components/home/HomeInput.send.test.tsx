import type { Editor } from "@tiptap/react"
// @vitest-environment jsdom

import { act, type ComponentProps, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MODEL_LOADING_SEND_HINT } from "@blade-hq/agent-react/rich-input"
import { toast } from "sonner"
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

const modelState = vi.hoisted(() => ({
  loading: false,
  available: true,
  availabilityMessage: "",
  preferredModel: null as string | null,
}))

vi.mock("../../agent/hooks/use-model-preferences", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../agent/hooks/use-model-preferences")>(),
  useModelConfig: () => ({
    models: modelState.available ? [{ id: "test-model", name: "测试模型" }] : [],
    defaultModel: "test-model",
    isLoading: modelState.loading,
    unavailableProviderIds: modelState.available ? [] : ["default"],
  }),
  useInputModelPreferences: () => ({
    preferredModel: modelState.preferredModel, setPreferredModel: vi.fn(), reasoningLevels: {}, setReasoningLevel: vi.fn(),
  }),
}))

const route = vi.hoisted(() => ({ search: "", navigate: vi.fn() }))
vi.mock("wouter", () => ({
  useLocation: () => ["/chat", route.navigate],
  useRouter: () => ({ searchHook: () => route.search }),
}))

import { bootstrapBladeClient } from "../../agent/bootstrap"
import { BladeClientProvider } from "../../agent/provider"
import { useAuthStore } from "../../agent/stores/auth-store"
import { HomeInput } from "./HomeInput"

const testClient = bootstrapBladeClient({ baseUrl: "http://localhost" })

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() })
  // jsdom does not implement text range measurements used by Tiptap's focus scroll.
  const createRange = document.createRange.bind(document)
  vi.spyOn(document, "createRange").mockImplementation(() => {
    const range = createRange()
    range.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: () => [][Symbol.iterator]() })
    range.getBoundingClientRect = () => new DOMRect()
    return range
  })
  window.sessionStorage.clear()
  modelState.loading = false
  modelState.preferredModel = null
  route.search = ""
  modelState.available = true
  modelState.availabilityMessage = ""
  vi.spyOn(testClient.chatGroups, "list").mockResolvedValue([{ id: "g1", name: "季度计划", instructions: "", created_at: "", updated_at: "", session_count: 0, member_count: 1, role: "viewer", initiator: "ui", workspace_path: "" }])
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

type OnSend = (text: string, ...rest: unknown[]) => Promise<undefined>

function ControlledInput({ onSend, ...props }: { onSend: OnSend } & Partial<Omit<ComponentProps<typeof HomeInput>, "onSend">>) {
  const [value, setValue] = useState("帮我整理本周的报销单")
  return <HomeInput onSend={onSend} value={value} onValueChange={setValue} {...props} />
}

async function renderInput(
  onSend: OnSend,
  props: Partial<Omit<ComponentProps<typeof HomeInput>, "onSend">> = {},
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  await act(async () => {
    root.render(
      <BladeClientProvider>
        <QueryClientProvider client={queryClient}>
          <ControlledInput onSend={onSend} {...props} />
        </QueryClientProvider>
      </BladeClientProvider>,
    )
  })
  const editor = container.querySelector<HTMLElement>(".ProseMirror")
  if (!editor) throw new Error("编辑器没有挂载")
  return editor
}

async function pressEnter(editor: HTMLElement) {
  await act(async () => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
  })
}

async function selectTopic(label = "选择工作空间") {
  const trigger = () => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)
  await vi.waitFor(() => expect(trigger()?.disabled).toBe(false))
  await act(async () => {
    trigger()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))
  })
  await vi.waitFor(() => expect(document.querySelector('[role="option"][data-state="unchecked"]')).not.toBeNull())
  await act(async () => {
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === "季度计划")!
    option.click()
  })
}

describe("HomeInput 回车发送", () => {
  it("旧偏好不可用时使用平台默认模型发送", async () => {
    modelState.preferredModel = "removed-model"
    const onSend = vi.fn<OnSend>(async () => undefined)
    await pressEnter(await renderInput(onSend))
    expect(onSend.mock.calls[0]?.[4]).toBe("test-model")
  })

  it("从链接预填知识库和技能引用并移除已消费参数", async () => {
    route.search = "library=42&library_name=参考资料&skill=demo&skill_name=示例技能&installed=0&keep=1"
    const editor = await renderInput(vi.fn<OnSend>(async () => undefined))
    expect(editor.textContent).toContain("参考资料")
    expect(editor.textContent).toContain("示例技能")
    expect(route.navigate).toHaveBeenCalledWith("/chat?keep=1", { replace: true })
  })

  it("改一份链接保留原文并选中占位，等待手动发送", async () => {
    const draft = "基于 100%25 完成的技能改一份\n我想改成＿＿＿。"
    route.search = new URLSearchParams({ draft, select_blank: "1", keep: "1" }).toString()
    const onSend = vi.fn<OnSend>(async () => undefined)
    const editor = await renderInput(onSend) as HTMLElement & { editor: Editor }
    const { from, to } = editor.editor.state.selection
    expect(editor.editor.getText({ blockSeparator: "\n" })).toBe(draft)
    expect(editor.editor.state.doc.textBetween(from, to)).toBe("＿＿＿")
    expect(onSend).not.toHaveBeenCalled()
    expect(route.navigate).toHaveBeenCalledWith("/chat?keep=1", { replace: true })
  })

  it("模型配置加载中按回车：不发送、提示稍后再发，草稿保留", async () => {
    modelState.loading = true
    const info = vi.spyOn(toast, "info").mockImplementation(() => "")
    const onSend = vi.fn<OnSend>(async () => undefined)
    const editor = await renderInput(onSend)

    await pressEnter(editor)

    expect(onSend).not.toHaveBeenCalled()
    expect(info).toHaveBeenCalledWith(MODEL_LOADING_SEND_HINT)
    expect(editor.textContent).toBe("帮我整理本周的报销单")
  })

  it("模型配置就绪后按回车照常发送", async () => {
    const info = vi.spyOn(toast, "info").mockImplementation(() => "")
    const onSend = vi.fn<OnSend>(async () => undefined)
    const editor = await renderInput(onSend)

    await pressEnter(editor)

    expect(info).not.toHaveBeenCalled()
    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend.mock.calls[0]?.[0]).toBe("帮我整理本周的报销单")
  })
})


it("the home composer sends selected topic pills once and allows removing them", async () => {
  const onSend = vi.fn<OnSend>(async () => undefined)
  const element = await renderInput(onSend)
  await selectTopic()
  const editor = (element as HTMLElement & { editor: Editor }).editor
  const ref = { topic_id: "g1", path: "报告.md" }
  act(() => editor.commands.setContent({ type: "doc", content: [{ type: "paragraph", content: [{ type: "topicAssetMention", attrs: ref }, { type: "text", text: " 总结" }] }] }))
  expect(element.querySelector(".topic-asset-mention-pill")).not.toBeNull()
  await pressEnter(element)
  expect(onSend.mock.calls[0]?.[8]).toMatchObject({ chatGroupId: "g1", topicAssetRefs: [ref] })
  expect(element.querySelector(".topic-asset-mention-pill")).toBeNull()
  act(() => editor.commands.setContent("继续"))
  await pressEnter(element)
  expect(onSend.mock.calls[1]?.[8]).toMatchObject({ chatGroupId: "g1", topicAssetRefs: undefined })
  act(() => editor.commands.setContent({ type: "doc", content: [{ type: "paragraph", content: [{ type: "topicAssetMention", attrs: ref }] }] }))
  act(() => editor.commands.deleteRange({ from: 1, to: 2 }))
  expect(element.querySelector(".topic-asset-mention-pill")).toBeNull()
})

it("工作空间页插入资产时保留草稿和原药丸，固定工作空间发送且不重复插入", async () => {
  const onSend = vi.fn<OnSend>(async () => undefined)
  const ref = { topic_id: "g1", path: "报告.md" }
  const consume = vi.fn()
  const element = await renderInput(onSend, { fixedTopicId: "g1", insertion: { asset: ref }, onInsertionConsumed: consume })
  expect(container.querySelector('[aria-label="选择工作空间"]')).toBeNull()
  expect(element.textContent).toContain("帮我整理本周的报销单")
  expect(element.querySelectorAll(".topic-asset-mention-pill")).toHaveLength(1)
  expect(consume).toHaveBeenCalledTimes(1)
  await renderInput(onSend, { fixedTopicId: "g1", insertion: { asset: ref }, onInsertionConsumed: consume })
  expect(element.querySelectorAll(".topic-asset-mention-pill")).toHaveLength(1)
  await renderInput(onSend, { fixedTopicId: "g1", insertion: { text: "请检查这段内容" }, onInsertionConsumed: consume })
  expect(element.textContent).toContain("帮我整理本周的报销单")
  expect(element.textContent).toContain("请检查这段内容")
  expect(element.querySelectorAll(".topic-asset-mention-pill")).toHaveLength(1)
  await pressEnter(element)
  expect(onSend.mock.calls[0]?.[8]).toMatchObject({ chatGroupId: "g1", topicAssetRefs: [ref] })
})

it("home @ queries the shared fixed sources and retains mixed candidate identities", async () => {
  vi.spyOn(testClient.plugins, "catalog").mockResolvedValue({ plugins: [] })
  const request = vi.spyOn(testClient, "json").mockImplementation(async (_method, path) =>
    path.startsWith("/api/agent-board/ls/")
      ? [{ name: "report.md", path: "/root/report.md", is_dir: false }]
      : { items: [], errors: [] },
  )
  vi.spyOn(testClient.chatGroups, "listAssets").mockResolvedValue({ items: [{ path: "report.md", is_dir: false }] } as Awaited<ReturnType<typeof testClient.chatGroups.listAssets>>)
  const element = await renderInput(vi.fn<OnSend>(async () => undefined))
  await selectTopic()
  const editor = (element as HTMLElement & { editor: Editor }).editor
  const suggestion = editor.extensionManager.extensions.find((extension) => extension.name === "fileMention")!.options.suggestion
  const items = await suggestion.items({ query: "report" })
  expect(items).toEqual([
    { kind: "topicAsset", topic_id: "g1", path: "report.md", name: "report.md" },
    { name: "report.md", path: "/root/report.md", is_dir: false, created_at: 0 },
  ])
  expect(request).toHaveBeenCalledWith("GET", expect.stringContaining("/api/agent-board/ls/"))
})

it("模型不可用提示条右侧直接提供「选择模型」按钮", async () => {
  modelState.available = false
  modelState.availabilityMessage = "模型服务暂时不可用，请稍后重试或重新选择模型"
  const onSend = vi.fn<OnSend>(async () => undefined)
  const editor = await renderInput(onSend)
  expect(container.querySelector<HTMLButtonElement>('[aria-label="发送"]')?.disabled).toBe(true)
  expect(container.textContent).toContain("模型服务暂时不可用，请稍后重试或重新选择模型")
  const pickerButton = container.querySelector<HTMLButtonElement>('button[aria-label="选择模型"]')
  expect(pickerButton).not.toBeNull()
  expect(pickerButton?.textContent).toContain("选择模型")
  await pressEnter(editor)
  expect(onSend).not.toHaveBeenCalled()
})

it("默认启用的插件需要配置时打开弹窗并保留首条消息", async () => {
  const catalog = {
    plugins: [{ name: "remote-demo", display_name: "示例插件", icon: null, installed: true, default_enabled: true }],
  }
  const queryClient = new QueryClient()
  queryClient.setQueryData(["home-plugin-catalog", useAuthStore.getState().authEpoch], catalog)
  vi.spyOn(testClient.plugins, "ensureCatalog").mockResolvedValue(catalog)
  const config = {
    state: "required" as const, reason: null, schema: null, values: {}, write_only: [], revision: null, errors: [],
  }
  const prepare = vi.spyOn(testClient.sessions, "prepareSessionPluginConfig").mockResolvedValue({ plugin: "remote-demo", config })
  vi.spyOn(testClient.sessions, "getSessionPluginConfig").mockResolvedValue({ plugin: "remote-demo", config })
  const onSend = vi.fn<OnSend>(async () => undefined)
  const editor = await renderInput(onSend, {}, queryClient)

  await pressEnter(editor)

  expect(prepare).toHaveBeenCalledWith("_account", "remote-demo")
  expect(container.querySelector('dialog[open][aria-label="示例插件 配置"]')).not.toBeNull()
  expect(onSend).not.toHaveBeenCalled()
  expect(editor.textContent).toBe("帮我整理本周的报销单")
})

it("places workspace, model and mode in the shared more menu", async () => {
 const { originalProfile } = await import("@/agent/test/pack-profile-fixture")
 const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
 const profile = originalProfile()
 const controls = profile.regions.composer
 profile.regions.composer = controls.filter((c) => ["composer.upload","composer.reference","composer.voice","composer.send"].includes(c.id))
 profile.regions["composer.more"] = controls.filter((c) => ["composer.model","composer.mode","composer.workspace"].includes(c.id))
 usePackProfileStore.setState({ profile })
 await renderInput(vi.fn())
 expect(container.querySelector('[aria-label="选择工作空间"]')).toBeNull()
 await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多"]')!.click())
 expect(document.body.querySelector('[aria-label="选择工作空间"]')).not.toBeNull()
 expect(document.body.querySelector('[data-composer-control="model"]')).not.toBeNull()
})

it("renders the profile's label and icon on the native upload control", async () => {
  const { originalProfile } = await import("@/agent/test/pack-profile-fixture")
  const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
  const profile = originalProfile()
  profile.regions.composer = profile.regions.composer.map((component) => component.id === "composer.upload"
    ? { ...component, title: "添加材料", title_override: true, icon: "folder" } : component)
  usePackProfileStore.setState({ profile })
  try {
    await renderInput(vi.fn())
    const upload = container.querySelector('[aria-label="添加材料"]')
    expect(upload?.querySelector("svg.lucide-folder-kanban")).not.toBeNull()
  } finally {
    await act(async () => usePackProfileStore.setState({ profile: null }))
  }
})

it("replaces the folder icon inside the workspace selector", async () => {
  const { originalProfile } = await import("@/agent/test/pack-profile-fixture")
  const { usePackProfileStore } = await import("@/agent/stores/pack-profile-store")
  const profile = originalProfile()
  profile.regions.composer = profile.regions.composer.map((component) => component.id === "composer.workspace"
    ? { ...component, title: "业务空间", title_override: true, icon: "rocket" } : component)
  usePackProfileStore.setState({ profile })
  try {
    await renderInput(vi.fn())
    const selector = container.querySelector('[aria-label="业务空间"]')
    expect(selector?.querySelector("svg.lucide-rocket")).not.toBeNull()
    expect(selector?.querySelector("svg.lucide-folder")).toBeNull()
    expect(selector?.textContent).toContain("工作空间")
    await selectTopic("业务空间")
    expect(container.querySelector('[aria-label="业务空间"]')?.textContent).toContain("季度计划")
  } finally {
    await act(async () => usePackProfileStore.setState({ profile: null }))
  }
})

it("inserts the selected home skill as a label and preserves the draft", async () => {
  const send = vi.fn(async () => undefined)
  const editor = await renderInput(send, { suggestionDraft: { skill: { id: "org/reimburse", name: "报销助手" } } })
  expect(editor.querySelector(".skill-mention-pill")?.textContent).toContain("报销助手")
  expect(editor.textContent).toContain("帮我整理本周的报销单")
  expect(send).not.toHaveBeenCalled()
})

it("prefills a case prompt and its first skill without sending", async () => {
  const send = vi.fn(async () => undefined)
  const editor = await renderInput(send, { suggestionDraft: {
    prompt: "写报告\n整理成表格",
    skill: { id: "org/report", name: "报告助手" },
  } })
  expect(editor.querySelector(".skill-mention-pill")?.textContent).toContain("报告助手")
  expect(editor.textContent).toContain("写报告")
  expect(editor.textContent).toContain("整理成表格")
  expect(editor.textContent).not.toContain("帮我整理本周的报销单")
  expect(send).not.toHaveBeenCalled()
})

it("previews a case in an empty editor without modifying the draft", async () => {
  const send = vi.fn(async () => undefined)
  const editor = await renderInput(send, { value: "", suggestionPreview: "案例提示词\n第二行\n第三行" })
  const preview = container.querySelector('[data-slot="case-prompt-preview"]')
  expect(preview?.textContent).toContain("案例提示词")
  expect(preview?.classList.contains("line-clamp-2")).toBe(true)
  expect(editor.textContent).toBe("")
  expect(send).not.toHaveBeenCalled()
})
