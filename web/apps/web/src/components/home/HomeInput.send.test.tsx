import type { Editor } from "@tiptap/react"
// @vitest-environment jsdom

import { act, useState } from "react"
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

const modelState = vi.hoisted(() => ({ loading: false }))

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
      hasAvailableModel: true,
      thinkingAvailable: false,
      reasoningLevels: [],
      defaultReasoningLevel: "",
      modelAvailabilityMessage: "",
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
  window.sessionStorage.clear()
  modelState.loading = false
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

function ControlledInput({ onSend }: { onSend: OnSend }) {
  const [value, setValue] = useState("帮我整理本周的报销单")
  return <HomeInput onSend={onSend} value={value} onValueChange={setValue} />
}

async function renderInput(onSend: OnSend) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await act(async () => {
    root.render(
      <BladeClientProvider>
        <QueryClientProvider client={queryClient}>
          <ControlledInput onSend={onSend} />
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

describe("HomeInput 回车发送", () => {
  // #3103：冷启动时模型配置还在加载，发送按钮是禁用的，但回车不经过按钮，
  // 以前直接 return——用户按了回车什么都没发生，也不知道为什么。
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
  await vi.waitFor(() => expect(container.querySelector('option[value="g1"]')).not.toBeNull())
  const select = container.querySelector<HTMLSelectElement>('[aria-label="选择主题"]')!
  act(() => { select.value = "g1"; select.dispatchEvent(new Event("change", { bubbles: true })) })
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


it("home history preserves same-name IDs, repeated mentions, typed @text and topic references on resend", async () => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] })
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() })
  const onSend = vi.fn<OnSend>(async () => undefined)
  const element = await renderInput(onSend)
  await vi.waitFor(() => expect(container.querySelector('option[value="g1"]')).not.toBeNull())
  const select = container.querySelector<HTMLSelectElement>('[aria-label="选择主题"]')!
  act(() => { select.value = "g1"; select.dispatchEvent(new Event("change", { bubbles: true })) })
  const editor = (element as HTMLElement & { editor: Editor }).editor
  const kb = (kbId: number, name: string) => ({ type: "kbMention", attrs: { kbId, name } })
  act(() => editor.commands.setContent({ type: "doc", content: [
    { type: "paragraph", content: [kb(1, "同名"), kb(2, "同名"), kb(3, "同"), kb(1, "同名"), { type: "text", text: " @同名" }] },
    { type: "paragraph", content: [{ type: "topicAssetMention", attrs: { topic_id: "g1", path: "报告.md" } }, { type: "text", text: " 总结" }] },
  ] }))
  await pressEnter(element)
  await act(async () => { element.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })) })
  expect(editor.getJSON().content![0].content!.filter((node) => node.type === "kbMention")).toHaveLength(4)
  await pressEnter(element)
  expect(onSend.mock.calls[1]?.[0]).toEqual(onSend.mock.calls[0]?.[0])
  expect(onSend.mock.calls[1]?.[8]).toEqual(onSend.mock.calls[0]?.[8])
  expect(onSend.mock.calls[1]?.[8]).toMatchObject({ kbIds: [1, 2, 3], topicAssetRefs: [{ topic_id: "g1", path: "报告.md" }] })
  act(() => { select.value = ""; select.dispatchEvent(new Event("change", { bubbles: true })) })
  await act(async () => { element.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })) })
  expect(element.querySelector(".topic-asset-mention-pill")).toBeNull()
})

it("home @ queries the shared fixed sources and retains mixed candidate identities", async () => {
  vi.spyOn(testClient.plugins, "catalog").mockResolvedValue({ plugins: [] })
  vi.spyOn(testClient, "json").mockResolvedValue({ items: [], errors: [] })
  const { fetchKnowledgeBases, getUserHomeSuggestionItems } = await import("@/agent")
  vi.mocked(fetchKnowledgeBases).mockResolvedValueOnce([{ id: 7, name: "同名" }])
  vi.mocked(getUserHomeSuggestionItems).mockResolvedValueOnce([{ name: "同名", path: "/root/report.md", is_dir: false, created_at: 0 }])
  vi.spyOn(testClient.chatGroups, "listAssets").mockResolvedValue({ items: [{ path: "report.md", is_dir: false }] } as Awaited<ReturnType<typeof testClient.chatGroups.listAssets>>)
  const element = await renderInput(vi.fn<OnSend>(async () => undefined))
  await vi.waitFor(() => expect(container.querySelector('option[value="g1"]')).not.toBeNull())
  const select = container.querySelector<HTMLSelectElement>('[aria-label="选择主题"]')!
  act(() => { select.value = "g1"; select.dispatchEvent(new Event("change", { bubbles: true })) })
  const editor = (element as HTMLElement & { editor: Editor }).editor
  const suggestion = editor.extensionManager.extensions.find((extension) => extension.name === "fileMention")!.options.suggestion
  const items = await suggestion.items({ query: "report" })
  expect(items).toEqual([
    { kind: "kb", kbId: 7, name: "同名", description: "" },
    { kind: "topicAsset", topic_id: "g1", path: "report.md", name: "report.md" },
    { name: "同名", path: "/root/report.md", is_dir: false, created_at: 0 },
  ])
  expect(getUserHomeSuggestionItems).toHaveBeenLastCalledWith(testClient, "report")
})
