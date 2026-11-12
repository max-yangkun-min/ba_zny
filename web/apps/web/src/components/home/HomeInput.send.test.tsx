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
}))

vi.mock("@/agent", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@/agent")
  return {
    ...actual,
    useRuntimeFeaturesStore: <T,>(selector: (state: { asrEnabled: boolean }) => T) =>
      selector({ asrEnabled: false }),
    useGlobalSkillStats: () => ({
      data: { installed_skill_count: 0, remote_configured: false, remote_connected: false },
      loading: false,
      error: null,
    }),
    useKnowledgeBases: () => ({ data: [], loading: false, error: null }),
    fetchKnowledgeBases: vi.fn(async () => []),
    getUserHomeSuggestionItems: vi.fn(async () => []),
    getSlashSuggestions: vi.fn(async () => []),
    useModelConfig: () => ({ isLoading: modelState.loading }),
    usePreferredModel: () => ({ preferredModel: null, setPreferredModel: vi.fn() }),
    useReasoningLevelPreference: () => ({
      reasoningLevelPreference: null,
      setReasoningLevelPreference: vi.fn(),
    }),
    useResolvedModel: () => ({
      resolvedModel: "test-model",
      isLoading: modelState.loading,
      hasAvailableModel: modelState.available,
      thinkingAvailable: false,
      reasoningLevels: [],
      defaultReasoningLevel: "",
      modelAvailabilityMessage: modelState.availabilityMessage,
    }),
  }
})

vi.mock("wouter", () => ({
  useLocation: () => ["/", vi.fn()],
  useSearch: () => "",
}))

import { bootstrapBladeClient } from "../../agent/bootstrap"
import { BladeClientProvider } from "../../agent/provider"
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

async function renderInput(onSend: OnSend, props: Partial<Omit<ComponentProps<typeof HomeInput>, "onSend">> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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

async function selectTopic() {
  await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>('[aria-label="选择工作空间"]')?.disabled).toBe(false))
  await act(async () => {
    container.querySelector('[aria-label="选择工作空间"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))
  })
  await vi.waitFor(() => expect(document.querySelector('[role="option"][data-state="unchecked"]')).not.toBeNull())
  await act(async () => {
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === "季度计划")!
    option.click()
  })
}

describe("HomeInput 回车发送", () => {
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
  vi.spyOn(testClient, "json").mockResolvedValue({ items: [], errors: [] })
  const { getUserHomeSuggestionItems } = await import("@/agent")
  vi.mocked(getUserHomeSuggestionItems).mockResolvedValueOnce([{ name: "同名", path: "/root/report.md", is_dir: false, created_at: 0 }])
  vi.spyOn(testClient.chatGroups, "listAssets").mockResolvedValue({ items: [{ path: "report.md", is_dir: false }] } as Awaited<ReturnType<typeof testClient.chatGroups.listAssets>>)
  const element = await renderInput(vi.fn<OnSend>(async () => undefined))
  await selectTopic()
  const editor = (element as HTMLElement & { editor: Editor }).editor
  const suggestion = editor.extensionManager.extensions.find((extension) => extension.name === "fileMention")!.options.suggestion
  const items = await suggestion.items({ query: "report" })
  expect(items).toEqual([
    { kind: "topicAsset", topic_id: "g1", path: "report.md", name: "report.md" },
    { name: "同名", path: "/root/report.md", is_dir: false, created_at: 0 },
  ])
  expect(getUserHomeSuggestionItems).toHaveBeenLastCalledWith(testClient, "report")
})

it("模型不可用提示条右侧直接提供「选择模型」按钮", async () => {
  modelState.available = false
  modelState.availabilityMessage = "模型服务暂时不可用，请稍后重试或重新选择模型"
  await renderInput(vi.fn<OnSend>(async () => undefined))
  expect(container.textContent).toContain("模型服务暂时不可用，请稍后重试或重新选择模型")
  const pickerButton = container.querySelector<HTMLButtonElement>('button[aria-label="选择模型"]')
  expect(pickerButton).not.toBeNull()
  expect(pickerButton?.textContent).toContain("选择模型")
})
