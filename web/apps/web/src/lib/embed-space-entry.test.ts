import { describe, expect, it } from "vitest"
import { embedSpaceItems, parseEmbedSpaceMessage, usableSpaceUrl } from "./embed-space-entry"

describe("parseEmbedSpaceMessage", () => {
  it("收下模式和两个地址", () => {
    expect(parseEmbedSpaceMessage({
      type: "blade-embed-space",
      mode: "admin",
      dev: "https://dev.example/space",
      admin: "https://admin.example/space",
    })).toEqual({
      mode: "admin",
      dev: "https://dev.example/space",
      admin: "https://admin.example/space",
    })
  })

  it("不认识的类型或模式丢掉", () => {
    expect(parseEmbedSpaceMessage({ type: "blade-embed-space-tabs", mode: "chat" })).toBeNull()
    expect(parseEmbedSpaceMessage({ type: "blade-embed-space", mode: "ops" })).toBeNull()
    expect(parseEmbedSpaceMessage(null)).toBeNull()
  })

  it("空地址保留，非法地址变成不跳转", () => {
    expect(usableSpaceUrl("javascript:alert(1)")).toBe("")
    expect(parseEmbedSpaceMessage({
      type: "blade-embed-space",
      mode: "workspace",
      dev: "javascript:alert(1)",
      admin: "",
    })).toEqual({ mode: "workspace", dev: "", admin: "" })
  })
})

describe("embedSpaceItems", () => {
  const urls = { dev: "https://dev.example/space", admin: "https://admin.example/space" }

  it("没有消息时不画", () => {
    expect(embedSpaceItems(null)).toEqual([])
  })

  it("四种模式各显示对应入口，AI对话不带地址", () => {
    expect(embedSpaceItems({ mode: "chat", ...urls }).map((item) => item.label)).toEqual(["AI对话"])
    expect(embedSpaceItems({ mode: "workspace", ...urls }).map((item) => item.label)).toEqual(["AI对话", "开发空间"])
    expect(embedSpaceItems({ mode: "admin", ...urls }).map((item) => item.label)).toEqual(["AI对话", "开发空间", "管理空间"])
    expect(embedSpaceItems({ mode: "general-admin", ...urls }).map((item) => item.label)).toEqual(["AI对话", "管理空间"])
    expect(embedSpaceItems({ mode: "chat", ...urls })[0]?.href).toBe("")
    expect(embedSpaceItems({ mode: "workspace", ...urls })[1]?.href).toBe(urls.dev)
    expect(embedSpaceItems({ mode: "general-admin", dev: "", admin: "" })[1]?.href).toBe("")
  })
})
