import { describe, expect, it } from "vitest"
import { dispatchPreview, isImageFilename, isTextFilename } from "../../../src/react/lib/./preview-dispatch"

describe("dispatchPreview", () => {
  it("routes static image extensions to 'image'", () => {
    for (const name of ["a.png", "a.jpg", "A.JPEG", "x.bmp", "y.svg", "z.heic"]) {
      expect(dispatchPreview(name, "u").kind).toBe("image")
    }
  })

  it("routes animated image extensions to 'image' (lightbox plays them via <img>)", () => {
    for (const name of ["loop.gif", "anim.webp", "stop.APNG", "frame.avif"]) {
      expect(dispatchPreview(name, "u").kind).toBe("image")
    }
  })

  it("routes text-like extensions to 'text'", () => {
    for (const name of ["README.md", "data.JSON", "notes.txt", "config.yaml", "env.yml"]) {
      expect(dispatchPreview(name, "u").kind).toBe("text")
    }
  })

  it("falls back to 'default' for unknown extensions and video", () => {
    // 注意：视频扩展名不在本期范围，走 default（由 FilePreviewDialog 兜底）
    for (const name of ["script.py", "movie.mp4", "clip.webm", "archive.zip", "file"]) {
      expect(dispatchPreview(name, "u").kind).toBe("default")
    }
  })

  it("preserves filename and url in descriptor", () => {
    const d = dispatchPreview("photo.png", "/api/files/abc")
    expect(d).toEqual({ kind: "image", filename: "photo.png", url: "/api/files/abc" })
  })
})

describe("isImageFilename / isTextFilename", () => {
  it("image helper matches same set as dispatchPreview", () => {
    expect(isImageFilename("a.gif")).toBe(true)
    expect(isImageFilename("a.md")).toBe(false)
  })
  it("text helper excludes images", () => {
    expect(isTextFilename("a.md")).toBe(true)
    expect(isTextFilename("a.png")).toBe(false)
  })
})
