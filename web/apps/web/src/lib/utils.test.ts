import { afterEach, describe, expect, it, vi } from "vitest"
import { copyToClipboard } from "./utils"

describe("copyToClipboard", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("falls back to execCommand when Clipboard API is unavailable", async () => {
    const execCommand = vi.fn(() => true)
    const body = { appendChild: vi.fn(), removeChild: vi.fn() }
    const fakeDocument = {
      body,
      createElement: vi.fn(() => ({
        style: {},
        select: vi.fn(),
        value: "",
      })),
      execCommand,
    }
    vi.stubGlobal("navigator", {})
    vi.stubGlobal("document", fakeDocument)

    expect(await copyToClipboard("text")).toBe(true)
    expect(execCommand).toHaveBeenCalledWith("copy")
    expect(body.appendChild).toHaveBeenCalled()
    expect(body.removeChild).toHaveBeenCalled()
  })

  it("reports failure when neither clipboard path exists", async () => {
    vi.stubGlobal("navigator", {})
    vi.stubGlobal("document", undefined)
    expect(await copyToClipboard("text")).toBe(false)
  })
})
