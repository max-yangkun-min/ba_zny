import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { MarkdownContent, normalizeAdjacentUrlFormatting } from "../src/components/MarkdownContent"

describe("MarkdownContent", () => {
  it("normalizes formatted URLs without leaking markers into the destination", () => {
    expect(normalizeAdjacentUrlFormatting("**https://example.com/path**。"))
      .toBe("**[https://example.com/path](<https://example.com/path>)**。")
  })
  it("script 注入内容不产生 script 标签", () => {
    const { container } = render(
      <MarkdownContent>{'正文<script>window.pwned = true</script>'}</MarkdownContent>,
    )
    expect(container.querySelector("script")).toBeNull()
    expect((window as unknown as { pwned?: boolean }).pwned).toBeUndefined()
  })

  it("img onerror 等事件属性被消毒", () => {
    const { container } = render(
      <MarkdownContent>{'<img src="x" onerror="window.pwned = true" />'}</MarkdownContent>,
    )
    for (const img of Array.from(container.querySelectorAll("img"))) {
      expect(img.getAttribute("onerror")).toBeNull()
    }
    expect((window as unknown as { pwned?: boolean }).pwned).toBeUndefined()
  })

  it("链接以新窗口打开且断开 opener", () => {
    const { container } = render(
      <MarkdownContent>{"[官网](https://example.com)"}</MarkdownContent>,
    )
    const anchor = container.querySelector("a")
    expect(anchor).not.toBeNull()
    expect(anchor?.getAttribute("target")).toBe("_blank")
    expect(anchor?.getAttribute("rel")).toContain("noopener")
  })

  it("system-reminder 内容不渲染给用户", () => {
    const { container } = render(
      <MarkdownContent>
        {"可见内容<system-reminder>内部提醒</system-reminder>"}
      </MarkdownContent>,
    )
    expect(container.textContent).toContain("可见内容")
    expect(container.textContent).not.toContain("内部提醒")
  })
})
