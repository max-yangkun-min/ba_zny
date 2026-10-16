import { describe, expect, it } from "vitest"
import { REGISTRY_PREFIX } from "./registry"

describe("REGISTRY_PREFIX", () => {
  it("落在 nginx 会转发给后端的 /api/ 之下", () => {
    expect(REGISTRY_PREFIX.startsWith("/api/")).toBe(true)
  })
})
