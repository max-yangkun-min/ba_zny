import { readFileSync } from "node:fs"
import { join } from "node:path"
import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { MarkdownContent } from "../src/chat/markdown/MarkdownContent"
import { MARKDOWN_DOM_CORPUS } from "./fixtures/markdown-dom/corpus"

/**
 * 新渲染器接入后，对照阶段一录制的迁移前基线（`*.snapshot.html`，用还是
 * `<Streamdown>` 实现的旧版 `MarkdownContent` 录制）——对齐需求 6.1。
 *
 * 只比较"文字内容一致"，不逐字节比较 HTML：录制发现 streamdown 给表格/
 * 图片包了一层带复制/下载按钮、hover 遮罩的工具栏 div，还有大量自己的
 * Tailwind 工具类和 `data-streamdown` 属性——这些是 streamdown 自己的
 * 装饰性实现细节，不是下游真正依赖的契约（`CardCodeBlock`/`CodeBlockPre`
 * 依赖的只是 `<pre><code class="language-xxx">` 这一层，已知不复刻的两处
 * UI 简化——表格复制/下载工具栏、图片 hover 遮罩——见 PR 描述）。逐字节
 * 比较装饰性 class 只会让这个测试对无关的样式重构过度敏感。
 *
 * 结构性的硬契约（代码块语言 class、任务列表勾选态、链接安全属性、表格
 * 对齐样式）用专门的用例单独断言，不靠通用 diff。
 *
 * 文字比较也不逐字符较真空白——`textContent` 是 DOM API，会把源码里/
 * streamdown 输出里纯粹用来排版换行的空白字符（比如硬换行 `<br>` 后面
 * 跟着的那个源码换行符）如实带出来，这些空白在真实浏览器里按
 * `white-space: normal` 渲染本来就会被折叠掉，不是读者能感知到的内容
 * 差异，折叠成单个空格再比较才是跟视觉一致的比较口径。
 */
function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function textContentOf(html: string): string {
  const container = document.createElement("div")
  container.innerHTML = html
  return normalizeText(container.textContent ?? "")
}

const FIXTURE_DIR = join(__dirname, "fixtures/markdown-dom")

/** 已知的、有意识做出的内容简化——不复刻这些差异跟"新旧渲染器行为一致"
 * 不矛盾，原因见各条注释。 */
const KNOWN_TEXT_DIFFERENCES: Record<string, string> = {
  // 删除线语法已移除，波浪号按原文显示。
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

/**
 * 聊天正文统一用内置 Web 的代码块后，代码块工具栏在"复制"旁多了一个"下载"按钮：
 * 代码内容本身不变，只在基线文字的工具栏文案处补上它。
 */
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
    // 新渲染器不做 URL 规范化（比如给裸域名补末尾斜杠），原样透传源码里
    // 写的 URL——跟 streamdown 会把 `https://example.com` 规范化成
    // `https://example.com/` 不同，属于已知的、不影响功能的简化。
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
