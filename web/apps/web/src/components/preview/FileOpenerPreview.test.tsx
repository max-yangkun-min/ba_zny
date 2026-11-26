// @vitest-environment jsdom
import { act, useEffect, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { BladeApiError } from "@blade-hq/agent-client"
import type { McpAppFrameProps } from "@blade-hq/agent-react/internal"
import { FileOpenerSurface as FileOpenerPreview } from "./FileOpenerSurface"

vi.mock("./preview-loaders", async () => ({
  LazyFileOpenerPreview: (await import("./FileOpenerPreview")).FileOpenerPreview,
}))
import { matchingFileOpeners, preferredFileOpener } from "./file-openers"

const state = vi.hoisted(() => ({
  sessions: { listSessionPlugins: vi.fn(), setSessionPluginActivation: vi.fn(), openFileOpener: vi.fn(), callFileOpener: vi.fn() },
  frame: {} as McpAppFrameProps,
  mountFrame: vi.fn(),
  unmountFrame: vi.fn(),
  deferHandshake: false,
  addContext: vi.fn(),
  notifyChanged: vi.fn(),
  sessionId: "s1",
}))
vi.mock("@/agent", () => {
  const client = { sessions: state.sessions }
  return { useBladeClient: () => client, useSessionStore: { getState: () => ({ activeSessionId: state.sessionId }) } }
})
vi.mock("@/agent/runtime/session-effects", () => ({ notifyWorkspaceFilesChanged: state.notifyChanged }))
vi.mock("@blade-hq/agent-react/internal", () => ({
  composerChannels: { addPendingContext: state.addContext },
  McpAppFrame: (props: McpAppFrameProps) => {
    state.frame = props
    useEffect(() => {
      state.mountFrame()
      if (!state.deferHandshake) state.frame.onReady?.({} as never)
      return state.unmountFrame
    }, [])
    return <p>应用内容</p>
  },
}))
vi.mock("@blade-hq/ui/composites/select", () => ({
  Select: ({ value, disabled, onValueChange, children }: { value: string; disabled: boolean; onValueChange: (value: string) => void; children: ReactNode }) => <select aria-label="打开方式" value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>{children}</select>,
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => <option value={value}>{children}</option>,
}))
const catalog = [{ name: "demo", display_name: "校对助手", installed: true, icon: null, file_openers: [{ id: "edit", label: "公文校对", extensions: [".docx"], server: "proof", resource: "ui://proof/editor" }] }]
const options = matchingFileOpeners(catalog, "目录/通知.DOCX")
const target = { type: "resource-file" as const, bridgeSessionId: "s1", content: "目录/通知.DOCX" }
const opened = { token: "token", html: "<p>app</p>", resourceMeta: {}, appToolNames: ["read", "save"], title: "公文校对", file: { path: target.content, name: "通知.DOCX", revision: "first" } }
let root: Root
let node: HTMLDivElement
beforeEach(() => {
  state.deferHandshake = false
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.resetAllMocks()
  localStorage.clear()
  state.sessionId = "s1"
  state.sessions.listSessionPlugins.mockResolvedValue({ plugins: [] })
  state.sessions.setSessionPluginActivation.mockResolvedValue({ plugin: { active: true, status: "valid" } })
  state.sessions.openFileOpener.mockResolvedValue(opened)
  state.sessions.callFileOpener.mockImplementation(async (_session, body) => ({ response: { content: [] }, ...(body.file === "save" || body.file === "read" ? { file: { revision: body.file === "save" ? "saved" : "first" } } : {}) }))
  node = document.createElement("div")
  document.body.append(node)
  root = createRoot(node)
})
afterEach(() => { act(() => root.unmount()); node.remove() })
async function mount(openingOptions = options) {
  await act(async () => { root.render(<FileOpenerPreview file={{ sessionId: target.bridgeSessionId, path: target.content }} options={openingOptions}><p>原有预览</p></FileOpenerPreview>) })
}
async function choose(value = options[0]!.key) {
  await act(async () => {
    const select = node.querySelector("select")!
    select.value = value
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
}
function call(mode: "read" | "save", id: number) {
  return state.frame.callTool!({ name: mode, arguments: {}, _meta: { "cn.com.bladeai.agent/file": mode } }, { mcpReq: { id, signal: new AbortController().signal } } as never)
}

it("matches only installed plugins and uses case-insensitive file extensions", () => {
  expect(options).toHaveLength(1)
  expect(matchingFileOpeners(catalog, "file.pdf")).toEqual([])
  expect(matchingFileOpeners([{ ...catalog[0]!, installed: false }], "file.docx")).toEqual([])
  expect(matchingFileOpeners(undefined, "file.docx")).toEqual([])
})

it("keeps the existing preview until selected, activates before opening, and remembers the extension", async () => {
  await mount()
  expect(node.textContent).toContain("原有预览")
  expect(state.sessions.openFileOpener).not.toHaveBeenCalled()
  await choose()
  expect(state.sessions.setSessionPluginActivation).toHaveBeenCalledWith("s1", "demo", true, expect.anything())
  expect(state.sessions.setSessionPluginActivation.mock.invocationCallOrder[0]).toBeLessThan(state.sessions.openFileOpener.mock.invocationCallOrder[0]!)
  expect(state.sessions.openFileOpener).toHaveBeenCalledWith("s1", { plugin: "demo", opener: "edit", path: target.content }, expect.anything())
  expect(state.frame.toolInput).toEqual({ arguments: { file: opened.file } })
  expect(localStorage.getItem("blade:file-opener:.docx")).toBe(options[0]!.key)
})

it("activation failures stay in preview and do not open the application", async () => {
  state.sessions.setSessionPluginActivation.mockRejectedValueOnce(new Error("Network failure /private/internal"))
  await mount()
  await choose()
  expect(node.textContent).toContain("打开失败，请稍后重试")
  expect(node.textContent).not.toContain("Network failure")
  expect(node.textContent).toContain("原有预览")
  expect(state.sessions.openFileOpener).not.toHaveBeenCalled()
})

it("opens an active store plugin when its installation catalog is unavailable", async () => {
  state.sessions.listSessionPlugins.mockResolvedValue({ plugins: [{ name: "demo", active: true, installed: null, status: "error" }] })
  await mount()
  await choose()
  expect(state.sessions.setSessionPluginActivation).not.toHaveBeenCalled()
  expect(state.sessions.openFileOpener).toHaveBeenCalledOnce()
})

it("uses current revisions for saves, updates tool input, and reports conflicts", async () => {
  state.sessions.listSessionPlugins.mockResolvedValue({ plugins: [{ name: "demo", active: true, status: "valid" }] })
  await mount()
  await choose()
  expect(state.sessions.setSessionPluginActivation).not.toHaveBeenCalled()
  await act(async () => { await call("read", 1) })
  expect(state.sessions.callFileOpener).toHaveBeenLastCalledWith("s1", expect.objectContaining({ token: "token", file: "read" }), expect.anything())
  await act(async () => { await call("save", 2) })
  expect(state.sessions.callFileOpener).toHaveBeenLastCalledWith("s1", expect.objectContaining({ file: "save", base_revision: "first" }), expect.anything())
  expect(state.frame.toolInput?.arguments).toMatchObject({ file: { revision: "saved" } })
  state.sessions.callFileOpener.mockRejectedValueOnce(new BladeApiError(new Response(JSON.stringify({ error: "文件在打开后被修改，请重新加载", output_path: "plugin-output/call/通知.DOCX" }), { status: 409 })))
  await act(async () => { await expect(call("save", 3)).rejects.toThrow() })
  expect(state.sessions.callFileOpener).toHaveBeenLastCalledWith("s1", expect.objectContaining({ base_revision: "saved" }), expect.anything())
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("这份文件已被其他人或智能体修改")
  const notice = node.querySelector('[role="alert"]')!.textContent
  expect(notice).toContain("已另存为一份副本")
  expect(notice).toContain("文件列表的 plugin-output 文件夹中")
  expect(notice).toContain("重新加载")
  expect(notice).not.toContain("plugin-output/call/")
  expect(notice).not.toContain("409")
})

it("refreshes the revision on workspace changes and hands messages to the existing composer attachment channel", async () => {
  await mount()
  await choose()
  state.sessions.openFileOpener.mockResolvedValue({ ...opened, file: { ...opened.file, revision: "external" } })
  await act(async () => { window.dispatchEvent(new CustomEvent("blade:workspace-files-changed", { detail: { sessionId: "other" } })) })
  expect(state.sessions.openFileOpener).toHaveBeenCalledTimes(1)
  await act(async () => { window.dispatchEvent(new CustomEvent("blade:workspace-files-changed", { detail: { sessionId: "s1" } })) })
  expect(state.frame.toolInput?.arguments).toMatchObject({ file: { revision: "external" } })
  const message = { role: "user" as const, content: [{ type: "text" as const, text: "请校对此文件" }] }
  const extra = { mcpReq: { id: 9 } } as never
  await act(async () => { await state.frame.sendMessage!(message, extra); await state.frame.sendMessage!(message, extra) })
  expect(state.addContext).toHaveBeenCalledExactlyOnceWith("s1", { label: "校对助手", content: "请校对此文件" })
  expect(state.frame.updateModelContext).toBeUndefined()
})

it("restores the preference and ignores a delayed open result after returning to preview", async () => {
  localStorage.setItem("blade:file-opener:.docx", options[0]!.key)
  let finish!: (value: typeof opened) => void
  state.sessions.openFileOpener.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
  await mount()
  // Unmounting a file preview must not publish a delayed result to the next file.
  await act(async () => { root.render(<p>另一份文件</p>); finish(opened) })
  expect(node.textContent).toBe("另一份文件")
})

it("requires a successful read before saving", async () => {
  await mount()
  await choose()
  await act(async () => { await expect(call("save", 1)).rejects.toThrow("请先加载") })
  expect(state.sessions.callFileOpener).not.toHaveBeenCalled()
  state.sessions.callFileOpener.mockResolvedValueOnce({ response: { isError: true }, file: { revision: "failed" } })
  await act(async () => { await call("read", 2) })
  expect(node.textContent).toContain("原有预览")
  expect(state.sessions.callFileOpener).toHaveBeenCalledOnce()
})

it("keeps the draft baseline through external notifications until a successful read", async () => {
  await mount()
  await choose()
  await act(async () => { await call("read", 1) })
  state.sessions.openFileOpener.mockResolvedValue({ ...opened, file: { ...opened.file, revision: "external" } })
  await act(async () => { window.dispatchEvent(new CustomEvent("blade:workspace-files-changed", { detail: { sessionId: "s1" } })) })
  expect(state.frame.toolInput?.arguments).toMatchObject({ file: { revision: "external" } })
  state.sessions.callFileOpener.mockRejectedValueOnce(new BladeApiError(new Response(JSON.stringify({ error: "文件在打开后被修改，请重新加载" }), { status: 409 })))
  await act(async () => { await expect(call("save", 2)).rejects.toThrow() })
  expect(state.sessions.callFileOpener).toHaveBeenLastCalledWith("s1", expect.objectContaining({ base_revision: "first" }), expect.anything())
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("这份文件已被其他人或智能体修改")
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("请保留当前修改")
  expect(node.querySelector('[role="alert"]')?.textContent).not.toContain("已另存")
  state.sessions.callFileOpener.mockResolvedValueOnce({ response: { content: [] }, file: { revision: "external" } })
  await act(async () => { await call("read", 3) })
  await act(async () => { await call("save", 4) })
  expect(state.sessions.callFileOpener).toHaveBeenLastCalledWith("s1", expect.objectContaining({ base_revision: "external" }), expect.anything())
})

it("notifies workspace consumers after saving without repeating unchanged tool input", async () => {
  await mount()
  await choose()
  await act(async () => { await call("read", 1); await call("save", 2) })
  expect(state.notifyChanged).toHaveBeenCalledExactlyOnceWith("s1", { filePath: target.content })
  const input = state.frame.toolInput
  state.sessions.openFileOpener.mockResolvedValue({ ...opened, file: { ...opened.file, revision: "saved" } })
  await act(async () => { window.dispatchEvent(new CustomEvent("blade:workspace-files-changed", { detail: { sessionId: "s1" } })) })
  expect(state.frame.toolInput).toBe(input)
})


it.each([
  [401, "登录已过期"],
  [403, "请确认你有访问权限"],
  [404, "文件或打开工具已不可用"],
  [500, "打开失败，请稍后重试"],
])("explains opening failures without exposing server details (%s)", async (status, message) => {
  state.sessions.openFileOpener.mockRejectedValueOnce(new BladeApiError(new Response(JSON.stringify({ error: "Internal error /private/secret" }), { status })))
  await mount()
  await choose()
  const notice = node.querySelector('[role="alert"]')!.textContent
  expect(notice).toContain(message)
  expect(notice).not.toContain(String(status))
  expect(notice).not.toContain("/private/")
  expect(notice).not.toContain("Internal error")
})

it("explains failed saves to both the host and the application", async () => {
  await mount()
  await choose()
  await act(async () => { await call("read", 1) })
  state.sessions.callFileOpener.mockRejectedValueOnce(new Error("Failed to fetch /internal"))
  await act(async () => { await expect(call("save", 2)).rejects.toThrow("保存没有成功，请稍后重试") })
  expect(node.querySelector('[role="alert"]')?.textContent).toBe("保存没有成功，请稍后重试")
})


it("keeps the editor and draft baseline when an unchanged catalog is refreshed", async () => {
  await mount()
  await choose()
  await act(async () => { await call("read", 1) })
  const input = state.frame.toolInput
  await act(async () => {
    root.render(<FileOpenerPreview file={{ sessionId: "s1", path: target.content }} options={matchingFileOpeners(structuredClone(catalog), target.content)}><p>原有预览</p></FileOpenerPreview>)
  })
  expect(state.sessions.openFileOpener).toHaveBeenCalledTimes(1)
  expect(state.mountFrame).toHaveBeenCalledTimes(1)
  expect(state.unmountFrame).not.toHaveBeenCalled()
  expect(state.frame.toolInput).toBe(input)
  await act(async () => { await call("save", 2) })
  expect(state.sessions.callFileOpener).toHaveBeenLastCalledWith("s1", expect.objectContaining({ base_revision: "first" }), expect.anything())
})

it("returns to preview with a notice when the selected opener is removed", async () => {
  await mount()
  await choose()
  await act(async () => {
    root.render(<FileOpenerPreview file={{ sessionId: "s1", path: target.content }} options={[{ ...options[0]!, key: "other" }]}><p>原有预览</p></FileOpenerPreview>)
  })
  expect(state.unmountFrame).toHaveBeenCalledTimes(1)
  expect(node.textContent).toContain("原有预览")
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("文件或打开工具已不可用")
})


const expiredToken = () => new BladeApiError(new Response(JSON.stringify({ code: "file_opener_token_expired" }), { status: 403 }))
it("renews expired authorization once without remounting or advancing revisions", async () => {
  await mount()
  await choose()
  await act(async () => { await call("read", 1) })
  const input = state.frame.toolInput
  state.sessions.openFileOpener.mockResolvedValue({ ...opened, token: "renewed", html: "different", file: { ...opened.file, revision: "external" } })
  state.sessions.callFileOpener.mockRejectedValueOnce(expiredToken())
  state.sessions.callFileOpener.mockRejectedValueOnce(new BladeApiError(new Response("{}", { status: 409 })))
  await act(async () => { await expect(call("save", 2)).rejects.toThrow("这份文件已被其他人或智能体修改") })
  const requests = state.sessions.callFileOpener.mock.calls.slice(-2).map((args) => args[1])
  expect(requests[1]).toEqual({ ...requests[0], token: "renewed" })
  expect(requests[1]).toMatchObject({ request_id: "2", base_revision: "first" })
  expect(state.frame.html).toBe(opened.html)
  expect(state.frame.toolInput).toBe(input)
  expect(state.mountFrame).toHaveBeenCalledTimes(1)
  expect(state.unmountFrame).not.toHaveBeenCalled()
  await act(async () => { await call("save", 3) })
  expect(state.sessions.callFileOpener).toHaveBeenLastCalledWith("s1", expect.objectContaining({ token: "renewed", base_revision: "first" }), expect.anything())
})

it("retries an expired read successfully", async () => {
  await mount()
  await choose()
  state.sessions.openFileOpener.mockResolvedValue({ ...opened, token: "renewed" })
  state.sessions.callFileOpener.mockRejectedValueOnce(expiredToken())
  await act(async () => { await call("read", 1); await call("save", 2) })
  expect(state.sessions.openFileOpener).toHaveBeenCalledTimes(2)
  expect(state.sessions.callFileOpener).toHaveBeenLastCalledWith("s1", expect.objectContaining({ token: "renewed", base_revision: "first" }), expect.anything())
})

it.each(["permission", "expired-again", "renewal-fails"])("does not loop or renew other permission errors: %s", async (failure) => {
  await mount()
  await choose()
  state.sessions.callFileOpener.mockRejectedValueOnce(failure === "permission" ? new BladeApiError(new Response("{}", { status: 403 })) : expiredToken())
  if (failure === "expired-again") state.sessions.callFileOpener.mockRejectedValueOnce(expiredToken())
  if (failure === "renewal-fails") state.sessions.openFileOpener.mockRejectedValueOnce(new BladeApiError(new Response("{}", { status: 403 })))
  await act(async () => { await expect(call("read", 1)).rejects.toThrow("请确认你有访问权限") })
  expect(state.sessions.openFileOpener).toHaveBeenCalledTimes(failure === "permission" ? 1 : 2)
  expect(state.sessions.callFileOpener).toHaveBeenCalledTimes(failure === "expired-again" ? 2 : 1)
  expect(state.unmountFrame).not.toHaveBeenCalled()
})

const defaultOptions = options.map((item) => ({ ...item, opener: { ...item.opener, default: true } }))
it("opens the unique package default after enabling it in this conversation", async () => {
  await mount(defaultOptions)
  expect(node.textContent).toContain("应用内容")
  expect(state.sessions.setSessionPluginActivation.mock.invocationCallOrder[0]).toBeLessThan(state.sessions.openFileOpener.mock.invocationCallOrder[0]!)
})
it("falls back to preview for conflicting defaults and honors valid browser choices", () => {
  const other = { ...defaultOptions[0]!, key: "other", plugin: "other" }
  expect(preferredFileOpener(target.content, [...defaultOptions, other])).toBe("preview")
  localStorage.setItem("blade:file-opener:.docx", other.key)
  expect(preferredFileOpener(target.content, [...defaultOptions, other])).toBe(other.key)
  localStorage.setItem("blade:file-opener:.docx", "removed")
  expect(preferredFileOpener(target.content, defaultOptions)).toBe(defaultOptions[0]!.key)
})
it("remembers switching to preview across reopening even with a package default", async () => {
  await mount(defaultOptions)
  await choose("preview")
  expect(localStorage.getItem("blade:file-opener:.docx")).toBe("preview")
  await act(async () => { root.render(<p>关闭</p>) })
  await mount(defaultOptions)
  expect(node.textContent).toContain("原有预览")
  expect(state.sessions.openFileOpener).toHaveBeenCalledTimes(1)
  await choose()
  expect(localStorage.getItem("blade:file-opener:.docx")).toBe(options[0]!.key)
})
it.each(["activation", "open"])("returns to preview with a notice when default %s fails", async (stage) => {
  if (stage === "activation") state.sessions.setSessionPluginActivation.mockRejectedValueOnce(new Error("failed"))
  else state.sessions.openFileOpener.mockRejectedValueOnce(new Error("failed"))
  await mount(defaultOptions)
  expect(node.textContent).toContain("原有预览")
  expect(node.querySelector('[role="alert"]')?.textContent).toBe("打开失败，请稍后重试")
  if (stage === "activation") expect(state.sessions.openFileOpener).not.toHaveBeenCalled()
})

it("acknowledges the saved revision to the editor", async () => {
  await mount()
  await choose()
  await act(async () => { await call("read", 1) })
  let result: unknown
  await act(async () => { result = await call("save", 2) })
  expect(result).toMatchObject({ _meta: { "cn.com.bladeai.agent/saved-file": { revision: "saved" } } })
})
it("renews and saves when AbortSignal has no throwIfAborted method", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "throwIfAborted")
  Object.defineProperty(AbortSignal.prototype, "throwIfAborted", { configurable: true, value: undefined })
  try {
    await mount()
    await choose()
    await act(async () => { await call("read", 1) })
    state.sessions.openFileOpener.mockResolvedValue({ ...opened, token: "renewed" })
    state.sessions.callFileOpener.mockRejectedValueOnce(expiredToken())
    await act(async () => { await call("save", 2) })
    expect(state.sessions.callFileOpener).toHaveBeenLastCalledWith("s1", expect.objectContaining({ token: "renewed", base_revision: "first" }), expect.anything())
    expect(state.mountFrame).toHaveBeenCalledTimes(1)
  } finally {
    if (descriptor) Object.defineProperty(AbortSignal.prototype, "throwIfAborted", descriptor)
    else Reflect.deleteProperty(AbortSignal.prototype, "throwIfAborted")
  }
})

it("keeps the same document while the directory, instance and first tool calls arrive", async () => {
  vi.useFakeTimers()
  try {
    const render = async (available: typeof options) => {
      await act(async () => { root.render(<FileOpenerPreview file={{ sessionId: "s1", path: target.content }} options={available}><p id="doc">正文</p></FileOpenerPreview>) })
    }
    await render([])
    const documentNode = node.querySelector("#doc")
    await render(options)
    let finishOpen!: (value: typeof opened) => void
    state.sessions.openFileOpener.mockImplementationOnce(() => new Promise(resolve => { finishOpen = resolve }))
    await choose()
    expect(node.querySelector("#doc")).toBe(documentNode)
    await act(async () => { finishOpen(opened) })
    let finishRead!: (value: object) => void
    state.sessions.callFileOpener.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
    let read: ReturnType<typeof call>
    await act(async () => { read = call("read", 1) })
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(node.querySelector("#doc")).toBe(documentNode)
    await act(async () => { finishRead({ response: {}, file: { revision: "one" } }); await read })
    await act(async () => { vi.advanceTimersByTime(150) })
    expect(node.querySelector("#doc")).toBeNull()
    expect(state.mountFrame).toHaveBeenCalledOnce()
    expect(state.sessions.openFileOpener).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})

it("shows an initialized app that needs no tool call", async () => {
  vi.useFakeTimers()
  try {
    await mount()
    await choose()
    await act(async () => { vi.advanceTimersByTime(1499) })
    expect(node.textContent).toContain("原有预览")
    await act(async () => { vi.advanceTimersByTime(1) })
    expect(node.textContent).not.toContain("原有预览")
    expect(state.mountFrame).toHaveBeenCalledOnce()
  } finally { vi.useRealTimers() }
})

it("keeps the document and lets the user retry a failed app handshake", async () => {
  await mount()
  const doc = node.querySelector("p")
  await choose()
  await act(async () => { state.frame.onLoadError?.() })
  expect(node.querySelector('[role="alert"]')?.textContent).toContain("打开失败")
  expect(doc?.isConnected).toBe(true)
  await choose()
  expect(state.mountFrame).toHaveBeenCalledTimes(2)
})

it("retains the document when a successful read precedes the handshake", async () => {
  vi.useFakeTimers()
  try {
    state.deferHandshake = true
    await mount()
    await choose()
    await act(async () => { await call("read", 1) })
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(node.textContent).toContain("原有预览")
    await act(async () => { state.frame.onReady?.({} as never) })
    await act(async () => { vi.advanceTimersByTime(150) })
    expect(node.textContent).not.toContain("原有预览")
  } finally { vi.useRealTimers() }
})

it("keeps ordinary Word content after a subsequent preview chunk fails", async () => {
  vi.useFakeTimers()
  try {
    state.sessions.openFileOpener.mockResolvedValue({ ...opened, resourceMeta: { ui: { waitForInitialSize: true } } })
    await mount()
    await choose()
    await act(async () => { await call("read", 1) })
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(node.textContent).toContain("原有预览")
    state.sessions.callFileOpener.mockResolvedValueOnce({ response: { isError: true } })
    await act(async () => {
      await state.frame.callTool!({ name: "preview_document", arguments: { offset: 262144 } }, { mcpReq: { id: 2, signal: new AbortController().signal } } as never)
    })
    await act(async () => { vi.advanceTimersByTime(2000) })
    expect(node.textContent).toContain("原有预览")
    expect(node.textContent).toContain("读取失败")
  } finally { vi.useRealTimers() }
})
