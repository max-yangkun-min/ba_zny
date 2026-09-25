import { describe, expect, it } from "vitest"
import { uploadedPathsById } from "../../src/rich-input/lib/upload-results"

describe("uploadedPathsById", () => {
  it("maps the successful second duplicate to its own attachment", () => {
    const attachments = [
      { id: "first", name: "report.txt" },
      { id: "second", name: "report.txt" },
    ]

    const paths = uploadedPathsById(attachments, [
      { index: 0, error: "too_large" },
      { index: 1, path: "report_1.txt" },
    ])

    expect([...paths]).toEqual([["second", "report_1.txt"]])
  })
})
