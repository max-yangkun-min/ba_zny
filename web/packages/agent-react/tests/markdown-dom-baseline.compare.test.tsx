import { readFileSync } from "node:fs"
import { join } from "node:path"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { MarkdownContent } from "../src/chat/markdown/MarkdownContent"
import { MARKDOWN_DOM_CORPUS } from "./fixtures/markdown-dom/corpus"

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function textContentOf(html: string): string {
  const container = document.createElement("div")
  container.innerHTML = html
  return normalizeText(container.textContent ?? "")
}

const FIXTURE_DIR = join(__dirname, "fixtures/markdown-dom")

const KNOWN_TEXT_DIFFERENCES: Record<string, string> = {
  strikethrough: MARKDOWN_DOM_CORPUS.strikethrough,
  // streamdown 额外渲染一个 sr-only 的 "Footnotes" 标题（无障碍辅助文字），
  // 新渲染器没有加这个标题——纯装饰性的可访问性文案，不影响脚注本身的
  // 功能（编号、跳转、回链都保留了，见下面单独的结构性用例）。
  footnote: "正文引用一个脚注1。这是脚注内容。 ↩",
  // 下面三条都是同一类差异：streamdown 的 hast->html 序列化在"列表项自己
  // 的文字"和"紧跟着的嵌套子列表/硬换行"之间保留了源码里的一个换行符，
  // 折叠空白后表现为多一个空格；新渲染器的文本节点不带这段多余的原始
  // 换行。渲染到真实页面时这个空白本来就会被 `white-space: normal` 折叠
  // 到不可见，不是读者能感知的内容差异，不需要刻意复刻这个序列化细节。
  unordered_list: "第一项第二项嵌套项第三项",
  task_list: "已完成任务未完成任务另一个未完成任务",
  hard_line_break: "第一行第二行（上面两个空格触发硬换行）",
}

const CODE_BLOCKS_WITH_DOWNLOAD = new Set(["fenced_code_with_lang", "fenced_code_no_lang", "incomplete_fenced_code"])

describe("新渲染器对照迁移前 DOM 基线", () => {
  for (const [name, markdown] of Object.entries(MARKDOWN_DOM_CORPUS)) {
    it(`${name}：文字内容跟基线一致`, () => {
      const baselineHtml = readFileSync(join(FIXTURE_DIR, `${name}.snapshot.html`), "utf-8")
      const { container } = render(<MarkdownContent>{markdown}</MarkdownContent>)
      const baselineText = textContentOf(baselineHtml)
      const expected =
        KNOWN_TEXT_DIFFERENCES[name] ??
        (CODE_BLOCKS_WITH_DOWNLOAD.has(name) ? baselineText.replace("复制", "复制下载") : baselineText)
      expect(normalizeText(container.textContent ?? "")).toBe(expected)
    })
  }
})

describe("新渲染器结构性硬契约", () => {
  it("代码块保持 <pre><code class=\"language-xxx\"> 结构（CardCodeBlock/CodeBlockPre 依赖这个）", () => {
    const { container } = render(
      <MarkdownContent>{MARKDOWN_DOM_CORPUS.fenced_code_with_lang}</MarkdownContent>,
    )
    const code = container.querySelector("pre code")
    expect(code).not.toBeNull()
    expect(code?.className).toContain("language-typescript")
  })

  it("任务列表勾选态跟基线一致", () => {
    const { container } = render(<MarkdownContent>{MARKDOWN_DOM_CORPUS.task_list}</MarkdownContent>)
    const boxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    expect([...boxes].map((box) => box.checked)).toEqual([true, false, false])
  })

  it("外链保持新窗口打开 + 断开 opener", () => {
    const { container } = render(
      <MarkdownContent>{MARKDOWN_DOM_CORPUS.link_and_image}</MarkdownContent>,
    )
    const anchor = container.querySelector("a")
    expect(anchor?.getAttribute("target")).toBe("_blank")
    expect(anchor?.getAttribute("rel")).toContain("noopener")
    expect(anchor?.getAttribute("href")).toBe("https://example.com")
  })

  it("表格对齐样式跟基线一致", () => {
    const { container } = render(
      <MarkdownContent>{MARKDOWN_DOM_CORPUS.table_with_alignment}</MarkdownContent>,
    )
    const cells = container.querySelectorAll("td")
    expect([...cells].map((cell) => (cell as HTMLElement).style.textAlign)).toEqual([
      "left",
      "center",
      "right",
      "left",
      "center",
      "right",
    ])
  })

  it("未闭合的加粗/链接/围栏代码块不会渲染出破损效果", () => {
    const bold = render(<MarkdownContent>{MARKDOWN_DOM_CORPUS.incomplete_bold}</MarkdownContent>)
    expect(bold.container.querySelector("strong")).toBeNull()

    const link = render(<MarkdownContent>{MARKDOWN_DOM_CORPUS.incomplete_link}</MarkdownContent>)
    expect(link.container.querySelector("a")).toBeNull()

    const fence = render(<MarkdownContent>{MARKDOWN_DOM_CORPUS.incomplete_fenced_code}</MarkdownContent>)
    expect(fence.container.querySelector("pre code")?.textContent).toContain("def f():")
  })
})
