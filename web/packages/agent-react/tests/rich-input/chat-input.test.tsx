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

  it("空闲会话有草稿时也不显示排队提示", () => {
    render(<ChatInput onSend={() => true} onStop={() => {}} isStreaming={false}
      queueWhileRunning initialDraft="普通消息" inputLabel="输入消息" />)
    expect(container.textContent).not.toContain("排队消息")
  })

  it("没有队列面板的宿主：运行中不给排队入口，草稿保留", async () => {
    const onSend = vi.fn(() => true)
    renderRunning(onSend, { queueWhileRunning: false })
    expect(container.textContent).not.toContain("排队消息")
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
    expect(container.textContent).not.toContain("排队消息")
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
    clickButton((button) => button.textContent?.includes("模型 A") === true)
    clickButton((button) => button.textContent?.includes("模型 B") === true)
    expect(setPreferredModel).toHaveBeenCalledWith("model-b")

    await pressEnter()
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(onSend.mock.calls[0]?.[1]).toMatchObject({ model: "model-b" })
  })

  it("已选模型不可用时，报错提示条右侧可直接切换模型而无需进加号菜单", () => {
    const setPreferredModel = vi.fn()
    const services: RichInputServices = {
      useConnection: connected,
      useModelCatalog: () => ({
        models: [
          { id: "deepseek-v4", label: "DeepSeek V4" },
          { id: "gpt-5.4", label: "GPT-5.4" },
        ],
        defaultModel: "deepseek-v4",
        thinkingAvailable: false,
        unavailableProviderIds: ["legacy-provider"],
        unavailableModelIds: [],
        isLoading: false,
        isFetching: false,
        refresh: async () => {},
      }),
      useModelPreferences: () => ({
        // 选中的模型属于那个不可用的 provider，与后端 resolve_session_model 的服务故障语义一致。
        preferredModel: "legacy-provider::removed-model",
        setPreferredModel,
        reasoningLevels: {},
        setReasoningLevel: () => {},
      }),
    }
    render(
      <ChatInput onSend={() => true} onStop={() => {}} isStreaming={false} inputLabel="输入消息" />,
      services,
    )

    expect(container.textContent).toContain("模型服务暂时不可用，请稍后重试或重新选择模型")
    const bannerPickerBtn = container.querySelector<HTMLButtonElement>('button[aria-label="选择模型"]')
    expect(bannerPickerBtn).not.toBeNull()
    act(() => {
      bannerPickerBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    const option = [...document.body.querySelectorAll("button")].find((btn) =>
      btn.textContent?.includes("DeepSeek V4"),
    )
    expect(option).toBeDefined()
    act(() => {
      option?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })
    expect(setPreferredModel).toHaveBeenCalledWith("deepseek-v4")
  })

  it("用户偏好指向的管理员禁用模型退出列表后，不报“模型服务暂时不可用”", () => {
    const services: RichInputServices = {
      useConnection: connected,
      useModelCatalog: () => ({
        models: [{ id: "deepseek-v4", label: "DeepSeek V4" }],
        defaultModel: "deepseek-v4",
        thinkingAvailable: false,
        // provider 本身正常，只是有模型被管理员禁用了。
        unavailableProviderIds: [],
        unavailableModelIds: ["blade-pro", "blade-max", "glm-5.3-flash", "rr/gpt-6-luna"],
        isLoading: false,
        isFetching: false,
        refresh: async () => {},
      }),
      useModelPreferences: () => ({
        // 用户之前选过 blade-pro，现在被管理员禁用了。
        preferredModel: "blade-pro",
        setPreferredModel: () => {},
        reasoningLevels: {},
        setReasoningLevel: () => {},
      }),
    }
    render(
      <ChatInput onSend={() => true} onStop={() => {}} isStreaming={false} inputLabel="输入消息" />,
      services,
    )

    expect(container.textContent).not.toContain("模型服务暂时不可用")
    expect(container.textContent).toContain("已选模型当前不可用，请重新选择模型")
  })

  it("无关 provider 不可用不影响选中模型被禁用时的提示", () => {
    const services: RichInputServices = {
      useConnection: connected,
      useModelCatalog: () => ({
        models: [{ id: "deepseek-v4", label: "DeepSeek V4" }],
        defaultModel: "deepseek-v4",
        thinkingAvailable: false,
        // 另一个无关的 provider 挂了，但选中的模型不属于它。
        unavailableProviderIds: ["legacy-provider"],
        unavailableModelIds: ["other-provider::blade-pro"],
        isLoading: false,
        isFetching: false,
        refresh: async () => {},
      }),
      useModelPreferences: () => ({
        preferredModel: "other-provider::blade-pro",
        setPreferredModel: () => {},
        reasoningLevels: {},
        setReasoningLevel: () => {},
      }),
    }
    render(
      <ChatInput onSend={() => true} onStop={() => {}} isStreaming={false} inputLabel="输入消息" />,
      services,
    )

    expect(container.textContent).not.toContain("模型服务暂时不可用")
    expect(container.textContent).toContain("已选模型当前不可用，请重新选择模型")
  })

  it("不带 provider 前缀的模型归 default provider，default 不可用时报服务故障", () => {
    const services: RichInputServices = {
      useConnection: connected,
      useModelCatalog: () => ({
        models: [{ id: "deepseek-v4", label: "DeepSeek V4" }],
        defaultModel: "deepseek-v4",
        thinkingAvailable: false,
        unavailableProviderIds: ["default"],
        unavailableModelIds: [],
        isLoading: false,
        isFetching: false,
        refresh: async () => {},
      }),
      useModelPreferences: () => ({
        // 不带 `::` 前缀，属于 default provider（对齐后端 DEFAULT_PROVIDER_ID）。
        preferredModel: "deepseek-v4-pro",
        setPreferredModel: () => {},
        reasoningLevels: {},
        setReasoningLevel: () => {},
      }),
    }
    render(
      <ChatInput onSend={() => true} onStop={() => {}} isStreaming={false} inputLabel="输入消息" />,
      services,
    )

    expect(container.textContent).toContain("模型服务暂时不可用，请稍后重试或重新选择模型")
  })

  it("目录为空且存在不可用 provider 时报服务故障，而不是没有可用模型", () => {
    const services: RichInputServices = {
      useConnection: connected,
      useModelCatalog: () => ({
        // 唯一配置的 provider 目录请求失败，没有返回任何模型。
        models: [],
        defaultModel: "",
        thinkingAvailable: false,
        unavailableProviderIds: ["only-provider"],
        unavailableModelIds: [],
        isLoading: false,
        isFetching: false,
        refresh: async () => {},
      }),
      useModelPreferences: () => ({
        preferredModel: null,
        setPreferredModel: () => {},
        reasoningLevels: {},
        setReasoningLevel: () => {},
      }),
    }
    render(
      <ChatInput onSend={() => true} onStop={() => {}} isStreaming={false} inputLabel="输入消息" />,
      services,
    )

    expect(container.textContent).toContain("模型服务暂时不可用，请稍后重试或重新选择模型")
    expect(container.textContent).not.toContain("没有可用于文本对话的模型")
  })
})

describe("富输入模型配置加载中", () => {
  afterEach(() => resetTestEnvironment())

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
      useModelCatalog: () => ({ models: [], defaultModel: "", thinkingAvailable: false, unavailableProviderIds: [], unavailableModelIds: [], isLoading: false, isFetching: false, refresh: async () => {} }),
    })
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const element = container.querySelector('[data-testid="chat-message-input"]') as HTMLElement & { editor: import("@tiptap/react").Editor }
    const suggestion = element.editor.extensionManager.extensions.find((extension) => extension.name === "fileMention")!.options.suggestion
    expect(await suggestion.items({ query: "report" })).toEqual([
      { kind: "plugin", provider: "plugin", plugin: "library", server: "main", id: "policy", label: "差旅制度", name: "差旅制度" },
      { kind: "topicAsset", topic_id: "g1", path: "report.md", name: "report.md" },
      { name: "同名", path: "report.md", is_dir: false, created_at: 0 },
    ])
    expect(listDir).toHaveBeenCalledWith("s-candidates", ".")
    expect(client.json).toHaveBeenCalledWith("POST", "/api/sessions/s-candidates/plugin-tools/mentions", { arguments: { query: "report", cursor: "" } })
  } finally { fake.dispose() }
})

describe("外部预填", () => {
  it("框里还是上一次预填时，新的预填替换它", async () => {
    const draft = (text: string, key: string) => (
      <ChatInput
        onSend={() => true}
        onStop={() => {}}
        isStreaming={false}
        initialDraft={text}
        initialDraftKey={key}
        inputLabel="输入消息"
      />
    )
    render(draft("改第一步：", "1"))
    const editor = () => container.querySelector('[data-testid="chat-message-input"]')?.textContent
    await vi.waitFor(() => expect(editor()).toBe("改第一步："))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    render(draft("改第二步：", "2"))
    await vi.waitFor(() => expect(editor()).toBe("改第二步："))
  })
})

describe("极简胶囊输入栏与加号菜单瘦身", () => {
  it("外层保留加号、模型、语音和发送，子菜单提供上传与引用", () => {
    render(
      <ChatInput
        onSend={() => true}
        onStop={() => {}}
        onCommand={() => {}}
        isStreaming={false}
        inputLabel="输入消息"
      />,
      { useConnection: connected, voiceEnabled: true },
    )

    expect(container.textContent).toContain("消息")
    expect(container.querySelector('[aria-label="连接器"]')).toBeNull()
    const sendButton = container.querySelector<HTMLButtonElement>('[aria-label="发送引导消息"]')
    expect(sendButton).not.toBeNull()
    expect(sendButton?.disabled).toBe(true)

    const plusBtn = container.querySelector<HTMLButtonElement>('[aria-label="添加内容"]')
    expect(plusBtn).not.toBeNull()
    act(() => {
      plusBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })

    const bodyText = document.body.textContent ?? ""
    expect(bodyText).toContain("添加文件")
    const files = [...document.body.querySelectorAll("button")].find((button) => button.textContent === "添加文件")
    act(() => files?.click())
    expect(document.body.textContent).toContain("上传文件")
    expect(document.body.textContent).toContain("上传文件夹")
    expect(document.body.textContent).toContain("引用工作区文件")
    expect(bodyText).toContain("连接器")
    expect(bodyText).not.toContain("导出会话")
    expect(bodyText).not.toContain("消息脉络")
    expect(bodyText).not.toContain("回放这个对话")
  })

  it("上一轮回复中断且草稿为空时，主按钮槽位切换为继续生成并经过 onBeforeSend 管线", async () => {
    const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
    const onBeforeSend = vi.fn(async (content: unknown) => `[经过钩子] ${String(content)}`)
    const fake = registerFakeSession("s-interrupted", {
      messages: [
        {
          entry_id: "entry-a1",
          role: "assistant",
          content: "写到一半",
          status: "interrupted",
          timestamp: new Date().toISOString(),
        },
      ],
    })
    try {
      render(
        <ChatInput
          sessionId="s-interrupted"
          onSend={onSend}
          onBeforeSend={onBeforeSend}
          onStop={() => {}}
          isStreaming={false}
          inputLabel="输入消息"
        />,
        {
          useConnection: connected,
          useModelCatalog: () => ({
            models: [{ id: "m1", label: "Model 1" }],
            defaultModel: "m1",
            thinkingAvailable: false,
            unavailableProviderIds: [],
            unavailableModelIds: [],
            isLoading: false,
            isFetching: false,
            refresh: async () => {},
          }),
        },
      )

      const continueBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-continue-button"]',
      )
      expect(continueBtn).not.toBeNull()
      await act(async () => {
        continueBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      })
      expect(onBeforeSend).toHaveBeenCalledWith("请继续完成刚才未完成的回复")
      expect(onSend).toHaveBeenCalledTimes(1)
      expect(onSend.mock.calls[0]?.[0]).toBe("[经过钩子] 请继续完成刚才未完成的回复")
    } finally {
      fake.dispose()
    }
  })

  it("点击继续生成但 onBeforeSend 校验拒绝时，提示错误且不调用 onSend", async () => {
    const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
    const notify = vi.fn()
    setTestEnvironment({ notify })
    const onBeforeSend = vi.fn(async () => {
      throw new Error("当前标签已离开此任务，请在所属任务组内继续")
    })
    const fake = registerFakeSession("s-interrupted-reject", {
      messages: [
        {
          entry_id: "entry-a2",
          role: "assistant",
          content: "写到一半",
          status: "failed",
          timestamp: new Date().toISOString(),
        },
      ],
    })
    try {
      render(
        <ChatInput
          sessionId="s-interrupted-reject"
          onSend={onSend}
          onBeforeSend={onBeforeSend}
          onStop={() => {}}
          isStreaming={false}
          inputLabel="输入消息"
        />,
        {
          useConnection: connected,
          useModelCatalog: () => ({
            models: [{ id: "m1", label: "Model 1" }],
            defaultModel: "m1",
            thinkingAvailable: false,
            unavailableProviderIds: [],
            unavailableModelIds: [],
            isLoading: false,
            isFetching: false,
            refresh: async () => {},
          }),
        },
      )

      const continueBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="composer-continue-button"]',
      )
      expect(continueBtn).not.toBeNull()
      await act(async () => {
        continueBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
      })
      expect(onBeforeSend).toHaveBeenCalledTimes(1)
      expect(onSend).not.toHaveBeenCalled()
      expect(notify).toHaveBeenCalledWith("error", "当前标签已离开此任务，请在所属任务组内继续", undefined)
      expect(
        container.querySelector('[data-testid="composer-continue-button"]'),
      ).not.toBeNull()
    } finally {
      fake.dispose()
      resetTestEnvironment()
    }
  })
})

it("hiding the model selector keeps the default model on send", async () => {
  const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
  render(<ChatInput onSend={onSend} onStop={() => {}} isStreaming={false} initialDraft="你好"
    controlPlacement={{ items: [], toolbar: { model: false, voice: false } }} />, {
    useConnection: connected,
    useModelCatalog: () => ({
      models: [{ id: "model-a", label: "模型 A" }], defaultModel: "model-a",
      thinkingAvailable: false, unavailableProviderIds: [], unavailableModelIds: [],
      isLoading: false, isFetching: false, refresh: async () => {},
    }),
  })
  expect(container.textContent).not.toContain("模型 A")
  expect(container.querySelector('[aria-label="添加内容"]')).toBeNull()
  await pressEnter()
  await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
  expect(onSend.mock.calls[0]?.[1]).toMatchObject({ model: "model-a" })
})

it("recovers an existing conversation with a retired model while the toolbar model is hidden", async () => {
  const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
  const selectModel = vi.fn(async () => true)
  const fake = registerFakeSession("retired-model-session", {}, { selectModel })
  setTestEnvironment({
    useSessionDetail: () => ({
      id: "retired-model-session", model: "model-a", intent: "", status: "completed",
      created_at: "", updated_at: "",
    }),
    notify: vi.fn(),
  })
  try {
    render(<ChatInput sessionId="retired-model-session" onSend={onSend} onStop={() => {}} isStreaming={false}
      initialDraft="继续对话" controlPlacement={{ toolbar: { model: false, voice: true } }} />, {
      useConnection: connected,
      useModelCatalog: () => ({
        models: [{ id: "model-b", label: "默认模型 B" }], defaultModel: "model-b",
        thinkingAvailable: false, unavailableProviderIds: [], unavailableModelIds: ["model-a"],
        isLoading: false, isFetching: false, refresh: async () => {},
      }),
      useModelPreferences: () => ({
        preferredModel: null, setPreferredModel: vi.fn(), reasoningLevels: {}, setReasoningLevel: vi.fn(),
      }),
    })
    await pressEnter()
    expect(onSend).not.toHaveBeenCalled()
    const chooser = container.querySelector<HTMLButtonElement>('button[aria-label="选择模型"]')
    expect(chooser?.disabled).toBe(false)
    await act(async () => chooser?.click())
    const defaultOption = [...document.body.querySelectorAll("button")].find((button) => button.textContent?.includes("默认模型 B"))
    expect(defaultOption).toBeDefined()
    await act(async () => defaultOption?.click())
    expect(selectModel).toHaveBeenCalledExactlyOnceWith("model-b")
    await pressEnter()
    expect(onSend).toHaveBeenCalledExactlyOnceWith("继续对话", expect.objectContaining({ model: "model-b" }))
    expect(container.querySelector('button[aria-label="选择模型"]')).toBeNull()
    expect(container.textContent).not.toContain("默认模型 B")
  } finally {
    fake.dispose()
    resetTestEnvironment()
  }
})

it("preserves background tasks and session status in the shared menu", async () => {
  const onCommand = vi.fn()
  const fake = registerFakeSession("s-composer-extras")
  try {
    render(
      <ChatInput
        sessionId="s-composer-extras"
        onSend={() => true}
        onStop={() => {}}
        isStreaming={false}
        canCreateBoardTask
        onCommand={onCommand}
        controlPlacement={{ items: ["files"] }}
        SkillStatusBarComponent={() => <button type="button">会话技能与状态</button>}
        composerHint="当前会话提示"
      />,
    )
    expect(document.body.textContent).not.toContain("会话技能与状态")
    const moreButton = container.querySelector<HTMLButtonElement>('[aria-label="添加内容"]')
    expect(moreButton).not.toBeNull()
    await act(async () => moreButton?.click())
    const status = Array.from(document.body.querySelectorAll("button")).find(
      (button) => button.textContent === "本对话的技能与状态",
    )
    await act(async () => status?.click())
    expect(document.body.textContent).toContain("会话技能与状态")
    expect(document.body.textContent).toContain("当前会话提示")
    const createTask = Array.from(document.body.querySelectorAll("button")).find(
      (button) => button.textContent === "创建后台任务",
    )
    expect(createTask).toBeDefined()
    await act(async () => createTask?.click())
    expect(onCommand).toHaveBeenCalledExactlyOnceWith("create_board_task")
    expect(moreButton?.getAttribute("aria-expanded")).toBe("false")
    expect(document.body.textContent).not.toContain("会话技能与状态")
  } finally {
    fake.dispose()
  }
})

it("accepts a planning placeholder while preserving the SDK default", () => {
  const props = { mode: "planning" as const, isStreaming: false, onSend: vi.fn(), onStop: vi.fn() }
  render(<ChatInput {...props} />)
  expect(container.textContent).toContain("规划进行中… 可输入补充需求或等待完成")
  render(<ChatInput {...props} planningPlaceholderText="已定制的规划提示" />)
  expect(container.textContent).toContain("已定制的规划提示")
  expect(container.textContent).not.toContain("规划进行中… 可输入补充需求或等待完成")
})
