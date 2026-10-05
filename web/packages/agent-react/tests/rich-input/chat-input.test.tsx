import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ChatInput } from "../../src/rich-input/ChatInput"
import { MODEL_LOADING_SEND_HINT } from "../../src/rich-input/model/resolve-model"
import { type RichInputServices, RichInputServicesProvider } from "../../src/rich-input/services"
import {
  ChatTestProviders,
  registerFakeSession,
  resetTestEnvironment,
  setTestEnvironment,
} from "../chat/test-harness"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
if (!window.matchMedia) {
  window.matchMedia = (media: string) =>
    ({
      matches: false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  window.sessionStorage.clear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const connected = () => ({ status: "connected" as const, reconnectAttempt: 0, hasEverConnected: true })

function render(ui: React.ReactNode, services: RichInputServices = { useConnection: connected }) {
  act(() => {
    root.render(
      <ChatTestProviders>
        <RichInputServicesProvider value={services}>{ui}</RichInputServicesProvider>
      </ChatTestProviders>,
    )
  })
}

async function pressEnter() {
  const editor = await vi.waitFor(() => {
    const element = container.querySelector('[data-testid="chat-message-input"]')
    if (!element) throw new Error("输入区未就绪")
    return element as HTMLElement
  })
  // Tiptap 的 onCreate 在 DOM 挂载后的下一次任务执行，等待 editorRef 就绪。
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  await act(async () => {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  })
}

function renderRunning(
  onSend: (message: unknown, options?: unknown) => boolean,
  { queueWhileRunning = true, isStopping = false, withAttachment = false } = {},
) {
  const attachments = withAttachment
    ? [
        {
          id: "a1",
          kind: "file" as const,
          name: "报告.pdf",
          size: 12,
          mimeType: "application/pdf",
          status: "uploaded" as const,
          uploadedPath: "报告.pdf",
        },
      ]
    : []
  render(
    <ChatInput
      onSend={onSend}
      onStop={() => {}}
      isStreaming
      isStopping={isStopping}
      queueWhileRunning={queueWhileRunning}
      externalAttachments={{ value: attachments, setValue: () => {} }}
      initialDraft="排队这条"
      inputLabel="输入消息"
    />,
  )
}

describe("富输入运行中提交", () => {
  it("仍走同一条发送路径：是否入队由服务端按会话状态判定", async () => {
    const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
    renderRunning(onSend)
    await pressEnter()

    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(String(onSend.mock.calls[0]?.[0])).toContain("排队这条")
    // 宿主不管模型时不带模型发送（用会话保存的或后端默认）
    expect(onSend.mock.calls[0]?.[1]).toMatchObject({ kbIds: undefined, model: null })
    await vi.waitFor(() =>
      expect(container.querySelector('[data-testid="chat-message-input"]')?.textContent).toBe(""),
    )
  })

  it("没有队列面板的宿主：运行中不给排队入口，草稿保留", async () => {
    const onSend = vi.fn(() => true)
    renderRunning(onSend, { queueWhileRunning: false })
    await pressEnter()

    expect(onSend).not.toHaveBeenCalled()
    expect(container.querySelector('[aria-label="加入排队"]')).toBeNull()
  })

  it("停止请求还在路上时不提交", async () => {
    const onSend = vi.fn(() => true)
    renderRunning(onSend, { isStopping: true })
    await pressEnter()

    expect(onSend).not.toHaveBeenCalled()
  })

  it("运行中带附件不能提交（队列条目只存正文）", async () => {
    const onSend = vi.fn(() => true)
    renderRunning(onSend, { withAttachment: true })
    await pressEnter()

    expect(onSend).not.toHaveBeenCalled()
  })
})

describe("富输入语音入口", () => {
  const micCount = () => container.querySelectorAll("svg.lucide-mic, svg.lucide-mic-off").length
  const renderIdle = (services: RichInputServices) =>
    render(<ChatInput onSend={() => true} onStop={() => {}} isStreaming={false} inputLabel="输入消息" />, services)

  it("宿主没提供语音或部署关掉了语音：完全不渲染麦克风", () => {
    renderIdle({ useConnection: connected })
    expect(micCount()).toBe(0)
    expect(container.querySelector('[aria-label*="语音"]')).toBeNull()

    renderIdle({ useConnection: connected, voiceEnabled: false })
    expect(micCount()).toBe(0)
    expect(container.querySelector('[title*="语音"]')).toBeNull()
  })

  it("语音可用时显示麦克风入口", () => {
    renderIdle({ useConnection: connected, voiceEnabled: true })
    expect(micCount()).toBe(1)
    expect(container.querySelector('[aria-label="开始语音输入"]')).toBeTruthy()
  })
})

describe("富输入模型选择", () => {
  it("选中的模型随消息发出（插件侧栏等没有会话的输入框也一样）", async () => {
    const setPreferredModel = vi.fn()
    const services: RichInputServices = {
      useConnection: connected,
      useModelCatalog: () => ({
        models: [
          { id: "model-a", label: "模型 A" },
          { id: "model-b", label: "模型 B" },
        ],
        defaultModel: "model-a",
        thinkingAvailable: false,
        unavailableProviderIds: [],
        unavailableModelIds: [],
        isLoading: false,
        isFetching: false,
        refresh: async () => {},
      }),
      useModelPreferences: () => ({
        preferredModel: null,
        setPreferredModel,
        reasoningLevels: {},
        setReasoningLevel: () => {},
      }),
    }
    const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
    render(
      <ChatInput onSend={onSend} onStop={() => {}} isStreaming={false} initialDraft="你好" inputLabel="输入消息" />,
      services,
    )
    const clickButton = (predicate: (button: HTMLButtonElement) => boolean) => {
      const button = [...document.body.querySelectorAll("button")].find(predicate)
      if (!button) throw new Error("按钮没找到")
      act(() => button.dispatchEvent(new MouseEvent("click", { bubbles: true })))
    }
    clickButton((button) => button.getAttribute("aria-label") === "添加内容")
    // 模型选择器在「添加内容」菜单里，先显示默认模型
    clickButton((button) => button.textContent?.includes("模型 A") === true)
    clickButton((button) => button.textContent?.includes("模型 B") === true)
    expect(setPreferredModel).toHaveBeenCalledWith("model-b")
    // 菜单开着时回车不发送，先收起
    clickButton((button) => button.getAttribute("aria-label") === "添加内容")

    await pressEnter()
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(onSend.mock.calls[0]?.[1]).toMatchObject({ model: "model-b" })
  })
})

describe("富输入模型配置加载中", () => {
  afterEach(() => resetTestEnvironment())

  // #3103：发送按钮在模型配置加载时是禁用的，但回车不经过按钮；以前直接 return，
  // 用户按了回车什么都没发生。现在不发送，但要告诉用户稍后再发，草稿保留。
  it("按回车不发送，提示稍后再发，草稿保留", async () => {
    const notify = vi.fn()
    setTestEnvironment({ notify })
    const services: RichInputServices = {
      useConnection: connected,
      useModelCatalog: () => ({
        models: [],
        defaultModel: "",
        thinkingAvailable: false,
        unavailableProviderIds: [],
        unavailableModelIds: [],
        isLoading: true,
        isFetching: true,
        refresh: async () => {},
      }),
    }
    const onSend = vi.fn(() => true)
    render(
      <ChatInput onSend={onSend} onStop={() => {}} isStreaming={false} initialDraft="你好" inputLabel="输入消息" />,
      services,
    )

    await pressEnter()

    expect(onSend).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledWith("info", MODEL_LOADING_SEND_HINT, undefined)
    expect(container.querySelector('[data-testid="chat-message-input"]')?.textContent).toBe("你好")
  })
})

describe("富输入接住页面协作", () => {
  it("AgentSession.insertText / attach 放进输入框（跟进建议、MCP 应用消息）", async () => {
    const handlers = new Map<string, (payload: unknown) => void>()
    const fake = registerFakeSession("s-collab", {}, {
      on: (event: string, handler: (payload: unknown) => void) => {
        handlers.set(event, handler)
        return () => handlers.delete(event)
      },
    })
    try {
      render(<ChatInput sessionId="s-collab" onSend={() => true} onStop={() => {}} isStreaming={false} inputLabel="输入消息" />)
      await vi.waitFor(() => expect(handlers.has("insertTextRequested")).toBe(true))
      // 编辑器就绪后再送
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
      act(() => handlers.get("insertTextRequested")?.({ text: "\n\n继续生成演示稿" }))
      act(() => handlers.get("attachRequested")?.({ label: "选中的点位", content: "北京" }))
      await vi.waitFor(() =>
        expect(container.querySelector('[data-testid="chat-message-input"]')?.textContent).toBe("继续生成演示稿"),
      )
      expect(container.textContent).toContain("选中的点位")
    } finally {
      fake.dispose()
    }
  })
})

describe("topic reference lifetime in the shared composer", () => {
  beforeEach(() => {
    // jsdom has no layout APIs for a text Range; ProseMirror scrolls to restored pills.
    Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] })
    Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() })
  })
  it("inserts before navigation, restores a rejected send, and does not inherit on the next send", async () => {
    const { queueTopicAssetReference } = await import("../../src/rich-input/lib/topic-asset-suggestions")
    const { composerChannels } = await import("../../src/chat/runtime/composer-channels")
    composerChannels.reset()
    const refs = [{ topic_id: "g1", path: "outputs/report.md" }]
    queueTopicAssetReference("s-topic", refs[0])
    const fake = registerFakeSession("s-topic")
    const onSend = vi.fn<(...args: unknown[]) => boolean>().mockReturnValueOnce(false).mockReturnValue(true)
    const services: RichInputServices = {
      useConnection: connected,
      useModelCatalog: () => ({ models: [{ id: "m", label: "Model" }], defaultModel: "m", thinkingAvailable: false, unavailableProviderIds: [], unavailableModelIds: [], isLoading: false, isFetching: false, refresh: async () => {} }),
    }
    try {
      render(<ChatInput sessionId="s-topic" onSend={onSend} onStop={() => {}} isStreaming={false} inputLabel="输入消息" />, services)
      await vi.waitFor(() => expect(container.querySelector(".topic-asset-mention-pill")).not.toBeNull())
      await pressEnter()
      expect(onSend.mock.calls[0]?.[1]).toMatchObject({ topicAssetRefs: refs })
      expect(container.querySelector(".topic-asset-mention-pill")).not.toBeNull()
      await pressEnter()
      expect(onSend.mock.calls[1]?.[1]).toMatchObject({ topicAssetRefs: refs })
      await vi.waitFor(() => expect(container.querySelector(".topic-asset-mention-pill")).toBeNull())
      act(() => composerChannels.addDraftAppend("s-topic", "继续"))
      await pressEnter()
      expect(onSend.mock.calls[2]?.[1]).toMatchObject({ topicAssetRefs: undefined })
    } finally {
      fake.dispose()
      composerChannels.reset()
    }
  })
})


it("chat history preserves same-name IDs, repeats and typed @text on resend", async () => {
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [] })
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => new DOMRect() })
  setTestEnvironment({ useSessionDetail: () => ({ chat_group_id: "g1" } as import("@blade-hq/agent-client").SessionInfo) })
  const fake = registerFakeSession("s-history")
  const onSend = vi.fn<(...args: unknown[]) => boolean>(() => true)
  try {
    render(<ChatInput sessionId="s-history" onSend={onSend} onStop={() => {}} isStreaming={false} inputLabel="输入消息" />, { useConnection: connected, useModelCatalog: () => ({ models: [{ id: "m", label: "Model" }], defaultModel: "m", thinkingAvailable: false, unavailableProviderIds: [], unavailableModelIds: [], isLoading: false, isFetching: false, refresh: async () => {} }) })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const element = container.querySelector('[data-testid="chat-message-input"]') as HTMLElement & { editor: import("@tiptap/react").Editor }
    const kb = (kbId: number, name: string) => ({ type: "kbMention", attrs: { kbId, name } })
    act(() => element.editor.commands.setContent({ type: "doc", content: [
      { type: "paragraph", content: [kb(1, "同名"), kb(2, "同名"), kb(3, "同"), kb(1, "同名"), { type: "text", text: " @同名" }] },
      { type: "paragraph", content: [{ type: "topicAssetMention", attrs: { topic_id: "g1", path: "报告.md" } }, { type: "text", text: "第二行" }] },
    ] }))
    await pressEnter()
    await act(async () => { element.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })) })
    expect(element.editor.getJSON().content![0].content!.filter((node) => node.type === "kbMention")).toHaveLength(4)
    await pressEnter()
    expect(onSend.mock.calls[1]).toEqual(onSend.mock.calls[0])
    expect(onSend.mock.calls[1]?.[1]).toMatchObject({ kbIds: [1, 2, 3] })
  } finally { fake.dispose(); resetTestEnvironment() }
})

it("chat @ queries the shared fixed sources with its own session services", async () => {
  const { BladeProvider } = await import("../../src/context")
  const listDir = vi.fn(async () => [{ name: "同名", path: "report.md", is_dir: false, created_at: 0 }])
  const client = {
    token: "identity",
    json: vi.fn(async () => ({ items: [{ provider: "plugin", plugin: "library", server: "main", id: "policy", label: "差旅制度" }], errors: [] })),
    sessions: { listDir, getSession: vi.fn(async () => ({ runtime_type: "sandbox", chat_group_id: "g1" })) },
    chatGroups: { listAssets: vi.fn(async () => ({ items: [{ path: "report.md", is_dir: false }] })) },
  } as unknown as import("@blade-hq/agent-client").BladeClient
  const fake = registerFakeSession("s-candidates")
  try {
    render(<BladeProvider client={client}><ChatInput sessionId="s-candidates" onSend={() => true} onStop={() => {}} isStreaming={false} inputLabel="输入消息" /></BladeProvider>, {
      useConnection: connected,
      useKnowledgeBaseLoader: () => async () => [{ id: 7, name: "同名" }],
      useModelCatalog: () => ({ models: [], defaultModel: "", thinkingAvailable: false, unavailableProviderIds: [], unavailableModelIds: [], isLoading: false, isFetching: false, refresh: async () => {} }),
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const element = container.querySelector('[data-testid="chat-message-input"]') as HTMLElement & { editor: import("@tiptap/react").Editor }
    const suggestion = element.editor.extensionManager.extensions.find((extension) => extension.name === "fileMention")!.options.suggestion
    expect(await suggestion.items({ query: "report" })).toEqual([
      { kind: "plugin", provider: "plugin", plugin: "library", server: "main", id: "policy", label: "差旅制度", name: "差旅制度" },
      { kind: "kb", kbId: 7, name: "同名", description: "" },
      { kind: "topicAsset", topic_id: "g1", path: "report.md", name: "report.md" },
      { name: "同名", path: "report.md", is_dir: false, created_at: 0 },
    ])
    expect(listDir).toHaveBeenCalledWith("s-candidates", ".")
    expect(client.json).toHaveBeenCalledWith("POST", "/api/sessions/s-candidates/plugin-tools/mentions", { arguments: { query: "report", cursor: "" } })
  } finally { fake.dispose() }
})
