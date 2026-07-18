import { describe, expect, it } from "vitest"
import { resolveBrowserResourceUri } from "../../../src/react/lib/ui-meta"

describe("resolveBrowserResourceUri", () => {
  it("rewrites sandbox loopback URLs to the browser-visible host", () => {
    expect(resolveBrowserResourceUri("http://localhost:21000/app?q=1#result", "box")).toBe(
      "http://box:21000/app?q=1#result",
    )
    expect(resolveBrowserResourceUri("http://127.0.0.1:21002/", "192.168.120.248")).toBe(
      "http://192.168.120.248:21002/",
    )
  })

  it("keeps non-loopback and non-URL resource identifiers unchanged", () => {
    expect(resolveBrowserResourceUri("https://preview.example.com/app", "box")).toBe(
      "https://preview.example.com/app",
    )
    expect(resolveBrowserResourceUri("ui://local-resource", "box")).toBe("ui://local-resource")
  })
})
