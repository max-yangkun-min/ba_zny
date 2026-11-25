// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/chat/session-1?file=output%2Freport.md&name=report.md" }

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  activeSessionId: "session-1" as string | null,
  pushArtifact: vi.fn(),
  openSessionFileInPreview: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock("@/agent", () => ({
  useSessionStore: (selector: (state: { activeSessionId: string | null }) => unknown) =>
    selector({ activeSessionId: mocks.activeSessionId }),
  useUiStore: (selector: (state: { pushArtifact: typeof mocks.pushArtifact }) => unknown) =>
    selector({ pushArtifact: mocks.pushArtifact }),
}))

vi.mock("@/agent/lib/open-session-file", () => ({
  openSessionFileInPreview: mocks.openSessionFileInPreview,
}))

vi.mock("sonner", () => ({
  toast: { error: mocks.toastError },
}))

import { useOpenSessionFileQuery } from "../src/components/session/use-open-session-file-query"

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean
}
reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true

function Harness() {
  useOpenSessionFileQuery("session-1")
  return null
}

describe("global search file route", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    mocks.activeSessionId = "session-1"
    mocks.pushArtifact.mockReset()
    mocks.openSessionFileInPreview.mockReset()
    mocks.toastError.mockReset()
    window.history.replaceState(
      null,
      "",
      "/chat/session-1?file=output%2Freport.md&name=report.md",
    )
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it("opens the file only after the target session is active and consumes the URL hand-off", async () => {
    mocks.activeSessionId = "other-session"
    mocks.openSessionFileInPreview.mockResolvedValue(true)

    await act(async () => root.render(<Harness />))
    expect(mocks.openSessionFileInPreview).not.toHaveBeenCalled()

    mocks.activeSessionId = "session-1"
    await act(async () => root.render(<Harness />))

    expect(mocks.openSessionFileInPreview).toHaveBeenCalledWith(
      "session-1",
      "output/report.md",
      "report.md",
      mocks.pushArtifact,
    )
    expect(window.location.search).toBe("")
  })

  it("opens a result when only the active session's query changes", async () => {
    mocks.openSessionFileInPreview.mockResolvedValue(true)
    window.history.replaceState(null, "", "/chat/session-1?view=files#work")
    await act(async () => root.render(<Harness />))
    expect(mocks.openSessionFileInPreview).not.toHaveBeenCalled()

    for (const expectedCalls of [1, 2]) {
      await act(async () => {
        window.history.pushState(null, "", "/chat/session-1?view=files&file=output%2F%E9%BB%84%E6%B2%B3.txt#work")
      })
      expect(mocks.openSessionFileInPreview).toHaveBeenCalledTimes(expectedCalls)
      expect(mocks.openSessionFileInPreview).toHaveBeenLastCalledWith(
        "session-1", "output/黄河.txt", "黄河.txt", mocks.pushArtifact,
      )
      expect(window.location.search + window.location.hash).toBe("?view=files#work")
    }
  })

  it("shows an explicit toast when the existing preview loader cannot open the file", async () => {
    mocks.openSessionFileInPreview.mockResolvedValue(false)

    await act(async () => root.render(<Harness />))

    expect(mocks.toastError).toHaveBeenCalledWith("文件已移动或暂时无法打开")
  })
})
