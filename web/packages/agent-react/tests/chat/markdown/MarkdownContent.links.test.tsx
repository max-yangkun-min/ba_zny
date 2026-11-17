// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MarkdownContent } from "../../../src/chat/markdown/MarkdownContent"

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }))
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(markdown: string, mode?: "streaming" | "static") {
  act(() => root.render(<MarkdownContent mode={mode}>{markdown}</MarkdownContent>))
}

describe("MarkdownContent links", () => {
  it.each(["streaming", "static"] as const)("downloads a relative Word file from the current session in %s mode", (mode) => {
    act(() => root.render(
      <MarkdownContent sessionId="replay-session" mode={mode}>
        {"[下载公文](回放测试公文.docx)"}
      </MarkdownContent>,
    ))

    const link = container.querySelector("a")
    expect(link?.getAttribute("href")).toBe(
      `/api/sessions/replay-session/files/${encodeURIComponent("回放测试公文.docx")}`,
    )
    expect(link?.hasAttribute("download")).toBe(true)
  })

  it("renders safe links for direct opening in a new tab without a dialog", () => {
    render("[查看网站](https://example.com/path)")

    const link = container.querySelector("a")
    expect(link?.href).toBe("https://example.com/path")
    expect(link?.target).toBe("_blank")
    expect(link?.rel).toContain("noreferrer")
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
  })

  it("keeps unsafe protocols from becoming clickable links", () => {
    render("[危险链接](javascript:alert(1))")

    expect(container.querySelector("a")).toBeNull()
    expect(container.textContent).toContain("危险链接")
  })

  it("页内锚点（脚注跳转）保持同页跳转，不套新窗口——回归用例：所有 <a> 原来一律新窗口打开，脚注这类 #fragment 链接被新窗口打开只会把整篇文档重新打开一次，不是滚动到页内位置", () => {
    render("正文引用一个脚注[^note]。\n\n[^note]: 说明内容")

    for (const anchor of Array.from(container.querySelectorAll("a"))) {
      expect(anchor.getAttribute("href")).toMatch(/^#/)
      expect(anchor.getAttribute("target")).toBeNull()
    }
  })

  it("流式过程中未写完的 system-reminder 不能泄露内部内容——回归用例：原来的正则要求结束标记也到达才生效，不完整的一段会穿透给渲染层转义成字面量暴露给用户", () => {
    render("可见内容<system-reminder>这是内部提醒的一部分内容，还没写完", "streaming")

    expect(container.textContent).toBe("可见内容")
  })

  it("写在反引号里当字面例子讨论的 system-reminder 标记不会被误删——回归用例：stripSystemReminders 在 markdown 解析之前对原始文本操作，不感知代码区间，用户提问 `<system-reminder>` 是什么意思这种场景原来会被当成真的内部提醒整段删掉", () => {
    render("`<system-reminder>` 是什么意思？")

    expect(container.textContent).toContain("<system-reminder>")
    expect(container.textContent).toContain("是什么意思")
  })

  it("围栏代码块里恰好出现完整的 system-reminder 标记形状时同样保留——不当成真的内部提醒删掉", () => {
    render("示例：\n\n```html\n<system-reminder>示例内容</system-reminder>\n```")

    expect(container.querySelector("code")?.textContent).toContain("<system-reminder>示例内容</system-reminder>")
  })

  it("代码块语言标签跟着围栏增长实时更新——回归用例：CodeBlockPre 原来只在挂载时用 useEffect 读一次 DOM，围栏从 ```p 长成 ```python 时 React 复用同一个 <pre> 组件实例，语言标签永久停在最早读到的 'p'", () => {
    render("```p\ncode", "streaming")
    render("```python\nprint(1)", "streaming")

    const header = container.querySelector(".not-prose span")
    expect(header?.textContent).toBe("python")
  })

  it("props 不变时冻结块的 DOM 节点跨重渲染保持同一个引用——验证给引擎新加的'渲染配置换了就清缓存'这条修复，没有连带把 apps/web 这条完整链路（citations/components 的 useMemo）下正常应该稳定的场景也变成每帧清缓存", () => {
    const text = "第一段\n\n第二段\n\n第三段\n\n第四段"
    render(text, "streaming")
    const firstP = container.querySelector("p")
    render(text, "streaming")
    const secondP = container.querySelector("p")
    expect(secondP).toBe(firstP)
  })
})

it.each(["streaming", "static"] as const)("opens a saved citation as plain text in %s mode", (mode) => {
  const text = '<script>window.evidenceAttack = true</script><img src=x onerror=alert(1)>'
  act(() => root.render(<MarkdownContent mode={mode} citations={{ 1: { n: 1, title: "差旅制度", text,
    previewUrl: null, snapshot: true } }}>住宿上限600元[1]</MarkdownContent>))
  const button = container.querySelector('button[aria-label="引用来源：差旅制度"]')
  expect(button).not.toBeNull()
  act(() => (button as HTMLButtonElement).click())
  const dialog = document.body.querySelector('[role="dialog"]')
  expect(dialog?.textContent).toContain(text)
  expect(dialog?.querySelector("script, img")).toBeNull()
  expect(dialog?.textContent).toContain("回答时保存的原文")
})
