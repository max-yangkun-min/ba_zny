import { describe, expect, it } from "vitest"
import { getUnsupportedImageFiles, isImageFile } from "../../src/rich-input/lib/image-input-availability"

function file(name: string, type = "") {
  return { name, type }
}

describe("image input availability", () => {
  it("recognizes images even when the browser leaves MIME type empty", () => {
    expect(isImageFile(file("截图.PNG"))).toBe(true)
    expect(isImageFile(file("report.pdf", "application/pdf"))).toBe(false)
  })

  it("only rejects images when the selected model explicitly lacks image support", () => {
    const files = [file("截图.png", "image/png"), file("说明.txt", "text/plain")]

    expect(getUnsupportedImageFiles(files, false)).toEqual([files[0]])
    expect(getUnsupportedImageFiles(files, true)).toEqual([])
    expect(getUnsupportedImageFiles(files, undefined)).toEqual([])
  })
})
