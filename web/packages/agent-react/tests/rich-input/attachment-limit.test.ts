import { describe, expect, it } from "vitest"
import {
  ATTACHMENT_SIZE_LIMIT_BYTES,
  formatFileSize,
  splitFilesBySize,
} from "../../src/rich-input/lib/attachment-upload"

describe("ATTACHMENT_SIZE_LIMIT_BYTES", () => {
  // The client rejects oversized files before any request is made, so this has
  // to track the server's maxUploadPerFile or a file the server would accept
  // never leaves the browser.
  it("matches the 1 GiB per-file upload limit", () => {
    expect(ATTACHMENT_SIZE_LIMIT_BYTES).toBe(1024 * 1024 * 1024)
  })

  it("accepts a file at the limit and rejects one byte more", () => {
    const atLimit = new File([new Uint8Array(0)], "at-limit.zip")
    Object.defineProperty(atLimit, "size", { value: ATTACHMENT_SIZE_LIMIT_BYTES })

    const overLimit = new File([new Uint8Array(0)], "over-limit.zip")
    Object.defineProperty(overLimit, "size", { value: ATTACHMENT_SIZE_LIMIT_BYTES + 1 })

    const { accepted, rejected } = splitFilesBySize([atLimit, overLimit], ATTACHMENT_SIZE_LIMIT_BYTES)

    expect(accepted.map((file) => file.name)).toEqual(["at-limit.zip"])
    expect(rejected.map((file) => file.name)).toEqual(["over-limit.zip"])
  })
})

describe("formatFileSize", () => {
  it("renders the limit in the same unit the server error uses", () => {
    expect(formatFileSize(ATTACHMENT_SIZE_LIMIT_BYTES)).toBe("1.0 GB")
    expect(formatFileSize(600 * 1024 * 1024)).toBe("600 MB")
    expect(formatFileSize(2048)).toBe("2.0 KB")
  })
})
