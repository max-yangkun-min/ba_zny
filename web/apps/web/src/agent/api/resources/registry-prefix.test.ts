import { describe, expect, it } from "vitest"
import { REGISTRY_PREFIX } from "./registry"

/**
 * 生产形态的 nginx（runtime 模板、集群、app-localhost）只把 `/api/` 转给后端。
 * 前缀一旦离开 `/api/`，请求会落进 SPA 兜底拿到 200 + index.html，前端静默失败（#2823）。
 */
describe("REGISTRY_PREFIX", () => {
  it("落在 nginx 会转发给后端的 /api/ 之下", () => {
    expect(REGISTRY_PREFIX.startsWith("/api/")).toBe(true)
  })
})
