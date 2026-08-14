import { describe, expect, it } from "vitest"
import { isEliteDesignPreview, type UiMeta } from "./ui-meta"

function meta(partial: Partial<UiMeta>): UiMeta {
  return { target: "preview", height: 240, ...partial }
}

describe("isEliteDesignPreview", () => {
  it("matches relative /elite-design/ path", () => {
    expect(isEliteDesignPreview(meta({ resourceUri: "/elite-design/sid-123" }))).toBe(true)
  })

  it("matches absolute URL whose pathname is /elite-design/", () => {
    expect(
      isEliteDesignPreview(meta({ resourceUri: "http://host:8020/elite-design/sid-123" })),
    ).toBe(true)
  })

  it("matches solution-routed elite design preview path", () => {
    expect(
      isEliteDesignPreview(meta({ resourceUri: "/sol/elite-design/sess/sid-123" })),
    ).toBe(true)
    expect(
      isEliteDesignPreview(meta({ resourceUri: "http://host:8020/sol/elite-design/sess/sid-123" })),
    ).toBe(true)
  })

  it("accepts resourceURI casing variant", () => {
    expect(isEliteDesignPreview(meta({ resourceURI: "/elite-design/x" }))).toBe(true)
  })

  it("rejects other preview URIs", () => {
    expect(isEliteDesignPreview(meta({ resourceUri: "/preview/app" }))).toBe(false)
    expect(isEliteDesignPreview(meta({ resourceUri: "http://host/some/page" }))).toBe(false)
  })

  it("rejects when there is no uri or wrong target", () => {
    expect(isEliteDesignPreview(meta({ resourceHTML: "<div/>" }))).toBe(false)
    expect(
      isEliteDesignPreview(meta({ target: "inline", resourceUri: "/elite-design/x" })),
    ).toBe(false)
  })
})
