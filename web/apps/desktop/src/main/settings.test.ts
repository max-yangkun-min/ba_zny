import { beforeEach, describe, expect, it, vi } from "vitest"

const open = vi.hoisted(() => vi.fn().mockResolvedValue(undefined))
vi.mock("electron", () => ({ app: {}, shell: { openExternal: open } }))
import { openExternal } from "./settings"

describe("external navigation", () => {
  beforeEach(() => open.mockClear())

  it.each(["https://example.com/link", "http://example.com/link"])("opens a web link: %s", (url) => {
    openExternal(url)
    expect(open).toHaveBeenCalledWith(url)
  })

  it.each(["file:///C:/private.html", "file://server/share/file", "\\\\server\\share", "custom:command", "javascript:alert(1)", "invalid"])(
    "rejects a local or protocol-handler link: %s", (url) => {
      openExternal(url)
      expect(open).not.toHaveBeenCalled()
    },
  )
})
