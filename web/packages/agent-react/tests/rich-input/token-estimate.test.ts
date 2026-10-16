import { describe, expect, it } from "vitest"
import { estimateTokenCount } from "../../src/rich-input/lib/token-estimate"

describe("estimateTokenCount", () => {
  it("中文按字估算，英文按字符数的四分之一", () => {
    expect(estimateTokenCount("你好世界一二三四五六")).toBe(12)
    expect(estimateTokenCount("abcdefgh")).toBe(2)
  })

  it("空白不计入", () => {
    expect(estimateTokenCount("a b c d")).toBe(estimateTokenCount("abcd"))
  })

  it("空串是 0", () => {
    expect(estimateTokenCount("")).toBe(0)
  })
})
