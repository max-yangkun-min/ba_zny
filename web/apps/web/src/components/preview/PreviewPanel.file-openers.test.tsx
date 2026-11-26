// @vitest-environment jsdom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { PreviewPanel } from "./PreviewPanel"
import { BladeProvider, FileDeliveryCards } from "@blade-hq/agent-react/internal"
import type { BladeClient } from "@blade-hq/agent-client"
import type { PreviewTarget } from "@/agent"
import { builtinHost } from "@/agent/chat-host/host"
import { openSessionFileInPreview } from "@/agent/lib/open-session-file"
import { resolveSessionPreviewFile } from "./file-openers"

vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
})
const state = vi.hoisted(() => ({
  catalog: undefined as unknown[] | undefined,
  partial: false,
  scope: 0,
  listeners: new Set<() => void>(),
  ensureCatalog: vi.fn(),
  pushArtifact: vi.fn(),
  sessions: { listSessionPlugins: vi.fn(), setSessionPluginActivation: vi.fn(), openFileOpener: vi.fn() },
}))
vi.mock("@/agent", () => {
  const client = { sessions: state.sessions, plugins: {
    getCatalogScope: () => state.scope,
    isCatalogPartial: () => state.partial,
    getCatalogSnapshot: () => state.catalog,
    subscribeCatalog: (listener: () => void) => { state.listeners.add(listener); return () => state.listeners.delete(listener) },
    ensureCatalog: state.ensureCatalog,
  } }
  const ui = { setActiveArtifact: vi.fn(), previewUnreadArtifactKeys: [], closeArtifact: vi.fn(), filePreviewMode: "preview" }
  return { useBladeClient: () => client, useSessionStore: { getState: () => ({ activeSessionId: "s1" }) }, useUiStore: (selector: (value: typeof ui) => unknown) => selector(ui) }
})
vi.mock("@/agent/stores/ui-store", () => ({ useUiStore: { getState: () => ({ pushArtifact: state.pushArtifact }) } }))
vi.mock("@/agent/api/client", () => ({ getAuthedUrl: (path: string) => path, apiFetchResponse: vi.fn() }))
vi.mock("./TextArtifactView", () => ({ TextArtifactView: () => <p>原有文本预览</p> }))
vi.mock("./SessionFilePreview", () => ({ SessionFilePreview: () => <p>原有文件预览</p> }))
vi.mock("./preview-loaders", async () => ({
  LazyFileOpenerPreview: (await import("./FileOpenerPreview")).FileOpenerPreview,
  LazyDocxPreview: () => null, LazyPptPreview: () => null, LazyExcelPreview: () => null,
}))
vi.mock("./ManualHtmlPreview", () => ({ isHtmlFilePreview: () => false, ManualHtmlPreview: () => null }))
vi.mock("@blade-hq/agent-react/internal", async (importOriginal) => ({
  ...await importOriginal<typeof import("@blade-hq/agent-react/internal")>(),
  composerChannels: { addPendingContext: vi.fn() },
  McpAppFrame: () => <p>应用内容</p>,
}))
vi.mock("@blade-hq/ui/composites/select", () => ({
  Select: ({ value, disabled, onValueChange, children }: { value: string; disabled: boolean; onValueChange: (value: string) => void; children: ReactNode }) => <select aria-label="打开方式" value={value} disabled={disabled} onChange={(event) => onValueChange(event.target.value)}>{children}</select>,
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => <option value={value}>{children}</option>,
}))
let root: Root
let node: HTMLDivElement
beforeEach(() => {
  state.partial = false
  state.scope = 0
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
  state.sessions.listSessionPlugins.mockResolvedValue({ plugins: [{ name: "demo", active: true, status: "valid" }] })
  state.sessions.openFileOpener.mockResolvedValue({ html: "app", file: { path: "目录/通知.docx", revision: "first" } })
  state.sessions.openFileOpener.mockClear()
  state.catalog = undefined
  state.listeners.clear()
  state.ensureCatalog.mockReset().mockResolvedValue({ plugins: [] })
  node = document.createElement("div")
  document.body.append(node)
  root = createRoot(node)
})
afterEach(() => { act(() => root.unmount()); node.remove() })
async function show(type: "resource-file" | "image" = "resource-file") {
  await act(async () => { root.render(<PreviewPanel activeIndex={0} artifacts={[{ type, bridgeSessionId: "s1", content: "通知.docx" }]} />) })
}
it("fetches a missing directory when opening a file, including without visiting a connector menu", async () => {
  await show()
  expect(state.ensureCatalog).toHaveBeenCalledOnce()
  expect(node.textContent).toContain("原有文件预览")
  await act(async () => {
    state.catalog = [{ installed: true, name: "demo", display_name: "校对", file_openers: [{ id: "edit", label: "校对", extensions: [".docx"] }] }]
    for (const listener of state.listeners) listener()
  })
  expect(node.textContent).toContain("打开方式")
})
it("makes no directory request for a target without a session file path", async () => {
  await show("image")
  expect(state.ensureCatalog).not.toHaveBeenCalled()
})
it("reuses an existing directory and leaves files without matching openers unchanged", async () => {
  state.catalog = []
  await show()
  expect(state.ensureCatalog).not.toHaveBeenCalled()
  expect(node.textContent).toContain("原有文件预览")
  expect(node.textContent).not.toContain("打开方式")
})
it("silently preserves preview when the directory cannot be loaded", async () => {
  state.ensureCatalog.mockRejectedValueOnce(new Error("offline"))
  await show()
  expect(node.textContent).toContain("原有文件预览")
  expect(node.textContent).not.toContain("offline")
  expect(node.textContent).not.toContain("打开方式")
})

it.each([["docx", ".docx"], ["file", ".txt"], ["image", ".png"]] as const)("offers openers for a file-tree %s target and opens its relative path", async (type, extension) => {
  const path = `目录/通知${extension}`
  state.catalog = [{ installed: true, name: "demo", display_name: "校对", file_openers: [{ id: "edit", label: "校对", extensions: [extension] }] }]
  await act(async () => {
    root.render(<PreviewPanel sessionId="s1" activeIndex={0} artifacts={[{
      type, content: type === "file" ? "正文" : "/api/sessions/s1/files/download?token=secret", key: path, title: `通知${extension}`,
    }]} />)
  })
  const select = node.querySelector("select")!
  expect(select).not.toBeNull()
  await act(async () => {
    select.value = JSON.stringify(["demo", "edit"])
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
  expect(state.sessions.openFileOpener).toHaveBeenCalledWith("s1", {
    plugin: "demo", opener: "edit", path,
  }, expect.anything())
})
it("loads the directory for file-tree targets without visiting another menu", async () => {
  await act(async () => {
    root.render(<PreviewPanel sessionId="s1" activeIndex={0} artifacts={[{ type: "docx", content: "/download", key: "通知.docx" }]} />)
  })
  expect(state.ensureCatalog).toHaveBeenCalledOnce()
})

it.each(["/root/通知.docx", "https://example.test/通知.docx", "../通知.docx"])("does not offer session openers for an outside path: %s", (path) => {
  expect(resolveSessionPreviewFile({ type: "docx", key: path, content: "/download" }, "s1")).toBeUndefined()
})
it("keeps a resource file's owning session instead of the surrounding session", () => {
  expect(resolveSessionPreviewFile({ type: "resource-file", content: "通知.docx", bridgeSessionId: "owner" }, "other"))
    .toEqual({ sessionId: "owner", path: "通知.docx" })
})
it("does not treat an application URL as a session file", () => {
  expect(resolveSessionPreviewFile({ type: "url", key: "app.html", content: "http://localhost:3000" }, "s1")).toBeUndefined()
})

it.each(["card", "tree"])("opens the package default from the %s entry without selecting an opener", async (entry) => {
  state.catalog = [{ installed: true, name: "demo", display_name: "校对", file_openers: [{
    id: "edit", label: "校对", extensions: [".docx"], default: true, server: "proof", resource: "ui://proof/editor",
  }] }]
  let target: PreviewTarget | undefined
  state.pushArtifact.mockImplementation((value: PreviewTarget) => { target = value })
  if (entry === "card") {
    await act(async () => { root.render(<BladeProvider client={{} as BladeClient} host={builtinHost}>
      <FileDeliveryCards sessionId="s1" toolCalls={[{ id: "write", name: "Write", status: "done", arguments: JSON.stringify({ file_path: "目录/通知.docx" }) }]} />
    </BladeProvider>) })
    await act(async () => { node.querySelector<HTMLButtonElement>('[aria-label="打开文件：通知.docx"]')!.click() })
  } else {
    await openSessionFileInPreview("s1", "目录/通知.docx", "通知.docx", state.pushArtifact)
  }
  expect(target).toMatchObject({ key: "目录/通知.docx", type: "docx" })
  await act(async () => { root.render(<PreviewPanel sessionId="s1" activeIndex={0} artifacts={[target!]} />) })
  expect(node.textContent).toContain("应用内容")
  expect(state.sessions.openFileOpener).toHaveBeenCalledWith("s1", { plugin: "demo", opener: "edit", path: "目录/通知.docx" }, expect.anything())
})

it("retains an open store editor and its draft only while the directory is incomplete", async () => {
  state.catalog = [{ installed: true, name: "demo", file_openers: [{ id: "edit", label: "编辑", extensions: [".docx"] }] }]
  await show()
  const select = node.querySelector("select")!
  await act(async () => {
    select.value = JSON.stringify(["demo", "edit"])
    select.dispatchEvent(new Event("change", { bubbles: true }))
  })
  const app = Array.from(node.querySelectorAll("p")).find(p => p.textContent === "应用内容")!
  expect(app).toBeTruthy()
  app.dataset.draft = "未保存"
  const refresh = async (partial: boolean) => act(async () => {
    state.partial = partial
    state.catalog = []
    for (const listener of state.listeners) listener()
  })
  await refresh(true)
  expect(app.isConnected).toBe(true)
  expect(app.dataset.draft).toBe("未保存")
  await act(async () => {
    state.partial = false
    state.catalog = [{ installed: true, name: "demo", file_openers: [], file_openers_known: false }]
    for (const listener of state.listeners) listener()
  })
  expect(app.isConnected).toBe(true)
  expect(app.dataset.draft).toBe("未保存")
  await refresh(false)
  expect(app.isConnected).toBe(false)
  expect(state.sessions.openFileOpener).toHaveBeenCalledOnce()
})

it("requests the new service directory when the old service was still loading", async () => {
  await show()
  expect(state.ensureCatalog).toHaveBeenCalledOnce()
  await act(async () => {
    state.scope++
    for (const listener of state.listeners) listener()
  })
  expect(state.ensureCatalog).toHaveBeenCalledTimes(2)
})
