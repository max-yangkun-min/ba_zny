import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { MarkdownContent, normalizeAdjacentUrlFormatting } from "../src/chat/markdown/MarkdownContent"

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

  it("页内锚点（脚注跳转）保持同页跳转，不套新窗口——回归用例：ExternalAnchor 原来对所有 <a> 一律新窗口打开，脚注引用/回链这类 #fragment 链接被新窗口打开会把整篇文档重新打开一次，而不是滚动到页内位置", () => {
    const { container } = render(
      <MarkdownContent>
        {"正文引用一个脚注[^note]。\n\n[^note]: 说明内容"}
      </MarkdownContent>,
    )
    for (const anchor of Array.from(container.querySelectorAll("a"))) {
      expect(anchor.getAttribute("href")).toMatch(/^#/)
      expect(anchor.getAttribute("target")).toBeNull()
    }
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

  it("流式过程中开始标记到达、结束标记还没写完时，system-reminder 内容也不能泄露——回归用例：原来这条正则要求结束标记也在才匹配，不完整的一段会原样穿透给渲染层，渲染层找不到配对的自定义标签，转义成字面量文字暴露给用户", () => {
    const { container } = render(
      <MarkdownContent mode="streaming">
        {"可见内容<system-reminder>这是内部提醒的一部分内容，还没写完"}
      </MarkdownContent>,
    )
    expect(container.textContent).toBe("可见内容")
  })

  it("代码块语言标签跟着围栏增长实时更新——回归用例：CodeBlockPre 原来只在挂载时用 useEffect 读一次 DOM，围栏从 ```p 长成 ```python 时 React 复用同一个 <pre> 组件实例，语言标签永久停在最早读到的 'p'", () => {
    const { container, rerender } = render(
      <MarkdownContent mode="streaming">{"```p\ncode"}</MarkdownContent>,
    )
    expect(container.textContent).toContain("p")

    rerender(<MarkdownContent mode="streaming">{"```python\nprint(1)"}</MarkdownContent>)
    const header = container.querySelector(".blade-chat-codeblock-header span")
    expect(header?.textContent).toBe("python")

    // 切到 static（消息说完）之后同样要反映最终的语言，不能停留在流式
    // 过程中读到的旧值。
    rerender(<MarkdownContent mode="static">{"```python\nprint(1)\n```"}</MarkdownContent>)
    const headerAfterStatic = container.querySelector(".blade-chat-codeblock-header span")
    expect(headerAfterStatic?.textContent).toBe("python")
  })
})
