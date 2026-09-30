// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ readAsset: vi.fn(), readAssetPreview: vi.fn(), createObjectURL: vi.fn(), revokeObjectURL: vi.fn() }))
vi.mock("@/agent", () => ({ chatGroupsApi: { readAsset: mocks.readAsset, readAssetPreview: mocks.readAssetPreview } }))
vi.mock("@blade-hq/agent-react", () => ({ MarkdownContent: ({ children }: { children: string }) => <div>{children}</div> }))
import { TopicAssetPreview } from "./TopicAssets"

let root: Root
let container: HTMLDivElement
const asset = { path: "report.md", is_dir: false, size: 50, sha256: "hash", submitted_by: "me", submitted_by_name: "本人", session_id: null, message: "草稿", updated_at: "2026-09-30T09:00:00Z" }
const blob = (text: string) => ({ size: text.length, text: async () => text })
const preview = (text: string, truncated = false) => ({ blob: blob(text), truncated })
async function render(value = asset) { await act(async () => { root.render(<TopicAssetPreview groupId="topic" asset={value} onClose={vi.fn()} onReference={vi.fn()} referencing={false} />) }) }

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.clearAllMocks()
  mocks.createObjectURL.mockReturnValue("blob:authenticated-asset")
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: mocks.createObjectURL, revokeObjectURL: mocks.revokeObjectURL }))
  mocks.readAssetPreview.mockResolvedValue(preview("首次提交"))
  mocks.readAsset.mockResolvedValue(blob("完整下载内容"))
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe("资产预览的刷新和清理", () => {
  it("文本仅调用有预算的鉴权预览 API，同名覆盖更新正文", async () => {
    await render()
    expect(mocks.readAssetPreview).toHaveBeenCalledWith("topic", "report.md", expect.any(AbortSignal))
    expect(container.textContent).toContain("首次提交")
    expect(mocks.readAsset).not.toHaveBeenCalled()
    expect(mocks.createObjectURL).not.toHaveBeenCalled()
    mocks.readAssetPreview.mockResolvedValue(preview("更新后的内容"))
    await render({ ...asset, updated_at: "2026-09-30T09:01:00Z" })
    expect(container.textContent).toContain("更新后的内容")
    expect(container.textContent).not.toContain("首次提交")
  })
  it("快速切换资产后忽略旧请求，防止旧正文覆盖新文件", async () => {
    let resolveOld!: (value: unknown) => void
    mocks.readAssetPreview.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve }))
    await render()
    const signal = mocks.readAssetPreview.mock.calls[0][2] as AbortSignal
    mocks.readAssetPreview.mockResolvedValue(preview("新文件内容"))
    await render({ ...asset, path: "new.md" })
    expect(signal.aborted).toBe(true)
    await act(async () => { resolveOld(preview("过时正文")) })
    expect(container.textContent).toContain("新文件内容")
    expect(container.textContent).not.toContain("过时正文")
  })
  it("读取失败提供重试且不保留失效下载链接", async () => {
    mocks.readAssetPreview.mockRejectedValueOnce(new Error("该资产已不可访问"))
    await render()
    expect(container.textContent).toContain("该资产已不可访问")
    expect(container.querySelector("a")).toBeNull()
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "重试")?.click() })
    expect(container.textContent).toContain("首次提交")
    expect(mocks.readAssetPreview).toHaveBeenCalledTimes(2)
  })
  it("截断文本的下载由点击单独请求完整文件，不能下载预览片段", async () => {
    const full = blob("x".repeat(2 * 1024 * 1024))
    mocks.readAssetPreview.mockResolvedValue(preview("预算内正文", true))
    mocks.readAsset.mockResolvedValue(full)
    let filename = ""
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { filename = this.download })
    await render({ ...asset, size: 100 * 1024 * 1024 })
    expect(container.textContent).toContain("仅预览前 1MB")
    expect(mocks.readAsset).not.toHaveBeenCalled()
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "下载")?.click() })
    expect(mocks.readAsset).toHaveBeenCalledWith("topic", "report.md", expect.any(AbortSignal))
    expect(mocks.createObjectURL).toHaveBeenCalledWith(full)
    expect(click).toHaveBeenCalledOnce()
    expect(filename).toBe("report.md")
    await render({ ...asset, path: "other.md" })
    expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:authenticated-asset")
  })
  it("完整下载途中切换资产时取消请求，不触发旧文件下载", async () => {
    let finish!: (value: unknown) => void
    mocks.readAsset.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined)
    await render()
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "下载")?.click() })
    const signal = mocks.readAsset.mock.calls[0][2] as AbortSignal
    expect(container.textContent).toContain("下载中…")
    await render({ ...asset, path: "other.md" })
    expect(signal.aborted).toBe(true)
    await act(async () => { finish(blob("旧文件")) })
    expect(click).not.toHaveBeenCalled()
    expect(mocks.createObjectURL).not.toHaveBeenCalled()
  })
  it.each(["archive.zip", "report.docx", "data.bin"])("%s 打开详情不读取正文，只有点击下载才取完整文件", async (path) => {
    const full = blob("完整文件")
    mocks.readAsset.mockResolvedValue(full)
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined)
    await render({ ...asset, path, size: 100 * 1024 * 1024 })
    expect(container.textContent).toContain("暂不支持预览")
    expect(container.textContent).toContain("本人")
    expect(container.textContent).toContain("草稿")
    expect(mocks.readAsset).not.toHaveBeenCalled()
    expect(mocks.readAssetPreview).not.toHaveBeenCalled()
    expect(mocks.createObjectURL).not.toHaveBeenCalled()
    await act(async () => { [...container.querySelectorAll("button")].find((button) => button.textContent === "下载")?.click() })
    expect(mocks.readAsset).toHaveBeenCalledOnce()
    expect(mocks.readAsset).toHaveBeenCalledWith("topic", path, expect.any(AbortSignal))
    expect(mocks.createObjectURL).toHaveBeenCalledWith(full)
    expect(click).toHaveBeenCalledOnce()
  })
  it.each(["picture.png", "paper.pdf"])("%s 保留完整文件预览及下载，覆盖后释放旧地址", async (path) => {
    const full = blob("完整文件")
    mocks.readAsset.mockResolvedValue(full)
    await render({ ...asset, path })
    expect(mocks.readAsset).toHaveBeenCalledWith("topic", path, expect.any(AbortSignal))
    expect(mocks.readAssetPreview).not.toHaveBeenCalled()
    expect(container.querySelector("a")?.getAttribute("href")).toBe("blob:authenticated-asset")
    if (path.endsWith("png")) expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:authenticated-asset")
    if (path.endsWith("pdf")) expect(container.querySelector("iframe")?.getAttribute("src")).toBe("blob:authenticated-asset")
    await render({ ...asset, path, updated_at: "2026-09-30T09:01:00Z" })
    expect(mocks.revokeObjectURL).toHaveBeenCalledWith("blob:authenticated-asset")
  })
})
