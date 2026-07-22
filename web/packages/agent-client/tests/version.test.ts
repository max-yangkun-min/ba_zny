import { describe, expect, it } from "vitest"
import { SDK_NAME, SDK_VERSION } from "../src/version"

describe("SDK 身份", () => {
  it("本地构建使用当前 SDK 版本", () => {
    expect(SDK_NAME).toBe("agent-client")
    expect(SDK_VERSION).toBe("1.1.1")
  })
})
