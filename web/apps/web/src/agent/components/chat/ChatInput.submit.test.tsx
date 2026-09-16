// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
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

vi.mock("../../stores/runtime-features-store", () => ({
  useRuntimeFeaturesStore: <T,>(selector: (state: { asrEnabled: boolean; supportsVision: boolean }) => T) =>
    selector({ asrEnabled: false, supportsVision: true }),
}))

vi.mock("../../api/sessions", () => ({
  getSessionTurns: vi.fn(async () => ({ turns: [] })),
  listSessions: vi.fn(async () => ({ items: [] })),
  uploadFiles: vi.fn(async () => ({ uploaded: [], failed: [] })),
  writeFile: vi.fn(async () => undefined),
}))

vi.mock("../../api/client", () => ({
  getAuthedUrl: (path: string) => path,
  getClient: () => ({ options: { baseUrl: "" }, buildAuthedUrl: (path: string) => path }),
}))

vi.mock("../../hooks/use-registry", () => ({ fetchKnowledgeBases: vi.fn(async () => []) }))
vi.mock("../../hooks/use-context-stats", () => ({
  useContextStats: () => ({ data: null, loading: false, error: true }),
}))
vi.mock("../../hooks/use-skill-stats", () => ({
  useSkillStats: () => ({
    data: { installed_skill_count: 1, loaded_skill_count: 0, remote_configured: false, remote_connected: false },
    loading: false,
    error: null,
  }),
}))
vi.mock("../../hooks/use-token-pressure", () => ({ useTokenPressure: () => ({ ratio: 0, level: "normal" }) }))
vi.mock("../../api/skills", () => ({ listSessionSkills: async () => [] }))

import { ChatInput } from "./ChatInput"
import { useConnectionStore } from "../../stores/connection-store"

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  useConnectionStore.setState({ status: "connected" })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function renderInput(
  onSend: (message: unknown, options?: unknown) => boolean | Promise<boolean>,
  queueWhileRunning = true,
  extras: {
    isStopping?: boolean
    attachments?: Array<{ id: string; name: string; mimeType: string }>
  } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const attachments = (extras.attachments ?? []).map((item) => ({
    id: item.id,
    kind: "file" as const,
    name: item.name,
    size: 12,
    mimeType: item.mimeType,
    status: "uploaded" as const,
    uploadedPath: item.name,
  }))
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <ChatInput
          onSend={onSend}
          onStop={() => {}}
          isStreaming
          isStopping={extras.isStopping}
          queueWhileRunning={queueWhileRunning}
          externalAttachments={{ value: attachments, setValue: () => {} }}
          initialDraft="排队这条"
          inputLabel="输入消息"
        />
      </QueryClientProvider>,
    )
  })
}

describe("ChatInput 运行中提交", () => {
  it("仍走同一条发送路径：是否入队由服务端按会话状态判定", async () => {
    const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
    renderInput(onSend)

    const editor = await vi.waitFor(() => {
      const element = container.querySelector('[data-testid="chat-message-input"]')
      if (!element) throw new Error("输入区未就绪")
      return element as HTMLElement
    })
    // Tiptap 的 onCreate 在 DOM 挂载后的下一次任务执行，等待 editorRef 就绪。
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })

    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1))
    expect(String(onSend.mock.calls[0]?.[0])).toContain("排队这条")
    expect(onSend.mock.calls[0]?.[1]).toMatchObject({ kbIds: undefined })
    await vi.waitFor(() => expect(container.querySelector('[data-testid="chat-message-input"]')?.textContent).toBe(""))
  })

  it("没有队列面板的宿主：运行中不给排队入口，草稿保留", async () => {
    const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
    renderInput(onSend, false)

    const editor = await vi.waitFor(() => {
      const element = container.querySelector('[data-testid="chat-message-input"]')
      if (!element) throw new Error("输入区未就绪")
      return element as HTMLElement
    })
    act(() => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })

    expect(onSend).not.toHaveBeenCalled()
    expect(container.querySelector('[aria-label="加入排队"]')).toBeNull()
  })

  it("停止请求还在路上时不提交", async () => {
    const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
    renderInput(onSend, true, { isStopping: true })

    const editor = await vi.waitFor(() => {
      const element = container.querySelector('[data-testid="chat-message-input"]')
      if (!element) throw new Error("输入区未就绪")
      return element as HTMLElement
    })
    act(() => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })

    expect(onSend).not.toHaveBeenCalled()
  })

  it("运行中带附件不能提交（队列条目只存正文）", async () => {
    const onSend = vi.fn((_message: unknown, _options?: unknown) => true)
    renderInput(onSend, true, {
      attachments: [{ id: "a1", name: "报告.pdf", mimeType: "application/pdf" }],
    })

    const editor = await vi.waitFor(() => {
      const element = container.querySelector('[data-testid="chat-message-input"]')
      if (!element) throw new Error("输入区未就绪")
      return element as HTMLElement
    })
    act(() => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    })

    expect(onSend).not.toHaveBeenCalled()
  })
})
