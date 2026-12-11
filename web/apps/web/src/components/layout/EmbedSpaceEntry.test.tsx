import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { EmbedSpaceEntry } from "./EmbedSpaceEntry"

function html(entry: { mode: "chat" | "workspace" | "admin" | "general-admin"; dev: string; admin: string } | null, variant: "expanded" | "rail" = "expanded") {
  return renderToStaticMarkup(
    <EmbedSpaceEntry entry={entry} variant={variant} />,
  )
}

describe("EmbedSpaceEntry", () => {
  it("没有消息时不输出节点", () => {
    expect(html(null)).toBe("")
  })

  it("对话模式只留不跳转的 AI对话", () => {
    const markup = html({ mode: "chat", dev: "https://dev.example/space", admin: "https://admin.example/space" })
    expect(markup).toContain("AI对话")
    expect(markup).not.toContain("开发空间")
    expect(markup).not.toContain("<a ")
    expect(markup).toContain('aria-current="page"')
    expect(markup).toContain('aria-selected="true"')
    expect(markup).toContain('data-embed-space-tabs="expanded"')
    expect(markup).toContain('data-cols="1"')
    expect(markup).not.toContain("<svg")
  })

  it("开发空间用顶层链接，空地址仍是按钮", () => {
    const linked = html({ mode: "workspace", dev: "https://dev.example/space", admin: "" })
    expect(linked).toContain('href="https://dev.example/space"')
    expect(linked).toContain('target="_top"')
    expect(linked).toContain('data-cols="2"')
    const plain = html({ mode: "admin", dev: "", admin: "" })
    expect(plain).toContain("开发空间")
    expect(plain).toContain("管理空间")
    expect(plain).toContain('data-cols="3"')
    expect(plain).not.toContain("<a ")
  })

  it("收起后仍是文字胶囊，保留名字和链接", () => {
    const markup = html({ mode: "general-admin", dev: "", admin: "https://admin.example/space" }, "rail")
    expect(markup).toContain('data-embed-space-tabs="rail"')
    expect(markup).toContain('aria-label="AI对话"')
    expect(markup).toContain('aria-label="管理空间"')
    expect(markup).not.toContain("开发空间")
    expect(markup).toContain('href="https://admin.example/space"')
    expect(markup).not.toContain("<svg")
    expect(markup).not.toContain("data-cols")
  })
})
