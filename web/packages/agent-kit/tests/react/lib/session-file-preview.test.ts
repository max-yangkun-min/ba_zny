import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../src/react/lib/../api/client", () => ({
  apiFetchResponse: vi.fn(),
  getAuthedUrl: vi.fn((path: string) => `authed:${path}`),
}))

import { apiFetchResponse } from "../../../src/react/lib/../api/client"
import {
  buildSessionBinaryPreviewTarget,
  resolveSessionFilePreviewTarget,
} from "../../../src/react/lib/./session-file-preview"

/** 构造一个最小 Response 替身，记录 body 是否被 cancel（不读 body 是修复的关键）。 */
function mockResponse(contentType: string, text = "") {
  const cancel = vi.fn()
  const res = {
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? contentType : null) },
    body: { cancel },
    text: vi.fn().mockResolvedValue(text),
  }
  return { res, cancel }
}

describe("session-file-preview", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("builds ppt preview target from the original session file url", () => {
    const target = buildSessionBinaryPreviewTarget("session-1", "reports/slides.pptx", "slides.pptx")

    expect(target).toEqual({
      type: "ppt",
      content: "/api/sessions/session-1/files/reports%2Fslides.pptx",
      sourceUrl: "authed:/api/sessions/session-1/files/reports%2Fslides.pptx",
      title: "slides.pptx",
      key: "reports/slides.pptx",
    })
  })

  it("routes video files to a streaming video target without reading the body", async () => {
    const { res, cancel } = mockResponse("video/mp4")
    vi.mocked(apiFetchResponse).mockResolvedValue(res as unknown as Response)

    const target = await resolveSessionFilePreviewTarget("session-1", "output/解说成片.mp4", "解说成片.mp4")

    expect(target).toEqual({
      type: "video",
      content: "authed:/api/sessions/session-1/files/output%2F%E8%A7%A3%E8%AF%B4%E6%88%90%E7%89%87.mp4",
      title: "解说成片.mp4",
      key: "output/解说成片.mp4",
    })
    // 关键：视频绝不能读 body（会把整个二进制文件读进内存卡死页面）
    expect(res.text).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalled()
  })

  it("routes audio files to an audio target", async () => {
    const { res } = mockResponse("audio/mpeg")
    vi.mocked(apiFetchResponse).mockResolvedValue(res as unknown as Response)

    const target = await resolveSessionFilePreviewTarget("session-1", "voice.mp3", "voice.mp3")

    expect(target.type).toBe("audio")
    expect(target.content).toBe("authed:/api/sessions/session-1/files/voice.mp3")
  })

  it("falls back to download for unrecognized binary files instead of reading them as text", async () => {
    // .mkv / 压缩包等：后端返回 octet-stream，绝不能当文本读进内存
    const { res } = mockResponse("application/octet-stream")
    vi.mocked(apiFetchResponse).mockResolvedValue(res as unknown as Response)

    const target = await resolveSessionFilePreviewTarget("session-1", "clip.mkv", "clip.mkv")

    expect(target.type).toBe("download")
    expect(res.text).not.toHaveBeenCalled()
  })

  it("reads markdown files as text preview targets", async () => {
    const { res } = mockResponse("text/plain; charset=utf-8", "# hello")
    vi.mocked(apiFetchResponse).mockResolvedValue(res as unknown as Response)

    const target = await resolveSessionFilePreviewTarget("session-1", "docs/README.md", "README.md")

    expect(target).toEqual({
      type: "markdown",
      content: "# hello",
      title: "README.md",
      key: "docs/README.md",
    })
    expect(vi.mocked(apiFetchResponse)).toHaveBeenCalledWith(
      "/api/sessions/session-1/files/docs%2FREADME.md",
    )
  })
})
