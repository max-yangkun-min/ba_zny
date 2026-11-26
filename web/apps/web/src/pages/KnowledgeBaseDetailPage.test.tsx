// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { Route } from "wouter"
import { KnowledgeBaseDetailPage } from "./KnowledgeBaseDetailPage"

const { listDocuments, upload } = vi.hoisted(() => ({ listDocuments: vi.fn(), upload: vi.fn() }))
vi.mock("@/agent/api/registry", () => ({
  knowledgeApi: { get: async () => ({ id: 1, name: "资料库" }), listDocuments, upload },
}))

it("上传后同一行随轮询更新页数，全部就绪且保护窗口结束后停止轮询", async () => {
  vi.useFakeTimers()
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  window.history.replaceState(null, "", "/knowledge/1")
  const container = document.createElement("div")
  const root = createRoot(container)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const doc = { id: 2, title: "扫描件.pdf", status: "indexing", index_stage: "ocr", total_pages: 40 }
  const file = new File(["pdf"], doc.title, { type: "application/pdf" })
  listDocuments.mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ ...doc, processed_pages: 12 }])
    .mockResolvedValueOnce([{ ...doc, processed_pages: 13 }])
    .mockResolvedValue([{ ...doc, status: "ready", processed_pages: 40 }])
  upload.mockResolvedValue([doc])

  const advance = async (ms: number) => {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  }
  try {
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <Route path="/knowledge/:id"><KnowledgeBaseDetailPage /></Route>
      </QueryClientProvider>,
    ))
    await advance(1)
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
    Object.defineProperty(input, "files", { value: [file] })
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })) })
    await advance(1)
    expect(upload).toHaveBeenCalledWith(1, [file])
    const row = container.querySelector("tbody tr")
    expect(row?.textContent).toContain("正在识别扫描文字 12/40 页")

    await advance(5_000)
    expect(row?.textContent).toContain("正在识别扫描文字 13/40 页")
    await advance(5_000)
    expect(container.querySelector("tbody tr")).toBe(row)
    expect(row?.textContent).toContain("已索引")
    expect(row?.textContent).not.toContain("正在识别")
    expect(row?.textContent).not.toContain("页")

    for (let poll = 0; poll < 4; poll++) await advance(5_000)
    expect(listDocuments).toHaveBeenCalledTimes(8)
    await advance(10_000)
    expect(listDocuments).toHaveBeenCalledTimes(8)
  } finally {
    act(() => root.unmount())
    client.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
