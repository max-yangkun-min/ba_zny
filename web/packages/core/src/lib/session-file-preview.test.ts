import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../api/client", () => ({
  apiFetchText: vi.fn(),
  getAuthedUrl: vi.fn((path: string) => `authed:${path}`),
}))

import { apiFetchText, getAuthedUrl } from "../api/client"
import {
  buildSessionBinaryPreviewTarget,
  resolveSessionFilePreviewTarget,
} from "./session-file-preview"

describe("session-file-preview", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("builds ppt preview target from the original session file url", () => {
    const target = buildSessionBinaryPreviewTarget(
      "session-1",
      "reports/slides.pptx",
      "slides.pptx",
    )

    expect(target).toEqual({
      type: "ppt",
      content: "/api/sessions/session-1/files/reports%2Fslides.pptx",
      sourceUrl: "authed:/api/sessions/session-1/files/reports%2Fslides.pptx",
      title: "slides.pptx",
      key: "reports/slides.pptx",
    })
    expect(vi.mocked(getAuthedUrl)).toHaveBeenCalledTimes(1)
  })

  it("fetches markdown files as text preview targets", async () => {
    vi.mocked(apiFetchText).mockResolvedValue("# hello")

    const target = await resolveSessionFilePreviewTarget(
      "session-1",
      "docs/README.md",
      "README.md",
    )

    expect(target).toEqual({
      type: "markdown",
      content: "# hello",
      title: "README.md",
      key: "docs/README.md",
    })
    expect(vi.mocked(apiFetchText)).toHaveBeenCalledWith(
      "/api/sessions/session-1/files/docs%2FREADME.md",
    )
  })
})
