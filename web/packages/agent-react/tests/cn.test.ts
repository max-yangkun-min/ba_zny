import { describe, expect, it } from "vitest"
import { cn } from "../src/lib/utils"

// 契约：接入方的类放在最后一个参数时，稳定覆盖 SDK 自己的同类 Tailwind 类，
// 不依赖 CSS 输出顺序。SDK 内所有 className 拼接都靠这条保证。
describe("cn", () => {
  it("后传的同类工具类覆盖先传的", () => {
    expect(cn("p-4", "p-0")).toBe("p-0")
  })

  it("不同属性的类都保留", () => {
    expect(cn("px-4 py-3", "mt-2")).toBe("px-4 py-3 mt-2")
  })

  it("认得 Tailwind 4 的类名（v4 改过语义的也要能合并）", () => {
    // 组件用 outline-none 做默认，接入方想要 Tailwind 4 的 outline-hidden；
    // tailwind-merge 2.x 不认识后者，两条都会留下，CSS 输出顺序说了算。
    expect(cn("outline-none", "outline-hidden")).toBe("outline-hidden")
  })

  it("非 Tailwind 的类按原样拼下去", () => {
    expect(cn("blade-chat-input border-t", "my-own-class")).toBe(
      "blade-chat-input border-t my-own-class",
    )
  })
})
