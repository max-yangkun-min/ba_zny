import { describe, expect, it } from "vitest"
import {
  collapseInlineToolCalls,
  injectCitationRefs,
  normalizeAdjacentUrlFormatting,
} from "../../../src/chat/markdown/MarkdownContent"

describe("normalizeAdjacentUrlFormatting", () => {
  it("makes tightly formatted URLs explicit links", () => {
    expect(normalizeAdjacentUrlFormatting("**https://example.com/path**。"))
      .toBe("**[https://example.com/path](<https://example.com/path>)**。")
    expect(normalizeAdjacentUrlFormatting("*https://example.com/path*"))
      .toBe("*[https://example.com/path](<https://example.com/path>)*")
  })

  it("leaves ordinary and inline-code markdown unchanged", () => {
    expect(normalizeAdjacentUrlFormatting("https://example.com/path"))
      .toBe("https://example.com/path")
    expect(normalizeAdjacentUrlFormatting("`https://example.com/path`"))
      .toBe("`https://example.com/path`")
    expect(normalizeAdjacentUrlFormatting("```\n**https://example.com/path**。\n```"))
      .toBe("```\n**https://example.com/path**。\n```")
    expect(normalizeAdjacentUrlFormatting("**[https://example.com/path](https://example.com/path)**。"))
      .toBe("**[https://example.com/path](https://example.com/path)**。")
    expect(normalizeAdjacentUrlFormatting("_https://example.com/path_。"))
      .toBe("_[https://example.com/path](<https://example.com/path>)_。")
  })
})

describe("collapseInlineToolCalls", () => {
  it("折叠正文中的 malformed tool-call", () => {
    const result = collapseInlineToolCalls("前文 <tool_call>坏的内容</tool_call> 后文")
    expect(result).toMatch(/前文 <blade-malformed-tool-call data-key="[^"]+">malformed-tool-call-/)
    expect(result).toContain("</blade-malformed-tool-call> 后文")
    expect(result).not.toContain("坏的内容")
  })

  it.each([
    ["```xml\n<tool_call>示例</tool_call>\n```", "```xml\n<tool_call>示例</tool_call>\n```"],
    ["~~~xml\n<tool_call>示例</tool_call>\n~~~", "~~~xml\n<tool_call>示例</tool_call>\n~~~"],
    ["`<tool_call>示例</tool_call>`", "`<tool_call>示例</tool_call>`"],
  ])("保护代码区域中的 XML (%s)", (input, expected) => {
    expect(collapseInlineToolCalls(input)).toBe(expected)
  })

  it("只折叠代码区外的 XML", () => {
    const input = "正文 <tool_call>正文调用</tool_call>\n\n```\n<tool_call>代码示例</tool_call>\n```"
    const result = collapseInlineToolCalls(input)
    expect(result).toContain("代码示例")
    expect(result).toContain("<tool_call>代码示例</tool_call>")
    expect(result).not.toContain("正文调用")
  })

  it("未闭合的正文 tool-call 保持原文", () => {
    const input = "<tool_call>尚未结束"
    expect(collapseInlineToolCalls(input)).toBe(input)
  })

  it("折叠 payload 内含行内代码的正文 tool-call", () => {
    const input = '<tool_call>{"command":"echo `date`"}</tool_call>'
    expect(collapseInlineToolCalls(input)).not.toContain("echo `date`")
    expect(collapseInlineToolCalls(input)).toContain("blade-malformed-tool-call")
  })
})

describe("injectCitationRefs", () => {
  const citations = { 1: { title: "Q2.pdf" }, 3: { title: "简历.pdf" } }

  it("把有证据的 [n] 换成可交互标签", () => {
    const result = injectCitationRefs("依据资料 [1] 说明。", citations)
    expect(result).toBe(
      '依据资料 <blade-citation-ref data-n="1"></blade-citation-ref> 说明。',
    )
  })

  it("查不到证据的编号原样保留成纯文本", () => {
    expect(injectCitationRefs("参考 [2] 这段", citations)).toBe("参考 [2] 这段")
  })

  it("没有 citations（未检索）时完全不改动", () => {
    const input = "普通列表 [1] 第一项 [2] 第二项"
    expect(injectCitationRefs(input, null)).toBe(input)
    expect(injectCitationRefs(input, {})).toBe(input)
  })

  it("不误伤真正的 markdown 链接 [1](url) 和引用式链接 [1][2]", () => {
    expect(injectCitationRefs("看这里 [1](https://x.com)", citations)).toBe(
      "看这里 [1](https://x.com)",
    )
    // citations 里没有 2，[1][2] 当成引用式链接处理，两个都不转换。
    expect(injectCitationRefs("看这里 [1][2]", citations)).toBe("看这里 [1][2]")
    expect(injectCitationRefs("[1]: https://x.com", citations)).toBe("[1]: https://x.com")
  })

  it("相邻引用 [1][2] 两个编号都是真实证据时，两个都要转换成可点角标", () => {
    const adjacent = { 1: { title: "Q2.pdf" }, 2: { title: "Q3.pdf" } }
    const result = injectCitationRefs("综合两份资料 [1][2] 可以看出", adjacent)
    expect(result).toBe(
      '综合两份资料 <blade-citation-ref data-n="1"></blade-citation-ref>' +
        '<blade-citation-ref data-n="2"></blade-citation-ref> 可以看出',
    )
  })

  it("相邻引用三连 [1][2][3] 全部真实证据时全部转换", () => {
    const three = { 1: { a: 1 }, 2: { a: 2 }, 3: { a: 3 } }
    const result = injectCitationRefs("[1][2][3]", three)
    expect(result).toBe(
      '<blade-citation-ref data-n="1"></blade-citation-ref>' +
        '<blade-citation-ref data-n="2"></blade-citation-ref>' +
        '<blade-citation-ref data-n="3"></blade-citation-ref>',
    )
  })

  it("相邻引用 [1][2] 里前者真实、后者不是有效证据：前者仍按引用式链接保护，不转换", () => {
    // 2 不在 citations 里，跟原本"不误伤引用式链接"的用例是同一种情形，
    // 只是这里显式覆盖"前面那个编号本身有证据"的分支，确认不会被误转换。
    const result = injectCitationRefs("看 [1][2]", { 1: { title: "Q2.pdf" } })
    expect(result).toBe("看 [1][2]")
  })

  it("不改代码块/行内代码里的 [n]", () => {
    const input = "正文 [1] 之外\n\n```\n数组下标 [1] 取值\n```\n再来 `[1]` 这里"
    const result = injectCitationRefs(input, citations)
    expect(result).toContain('正文 <blade-citation-ref data-n="1"></blade-citation-ref> 之外')
    expect(result).toContain("数组下标 [1] 取值")
    expect(result).toContain("`[1]`")
  })

  it("同一段落里多个证据编号都能命中", () => {
    const result = injectCitationRefs("A [1] B [3] C", citations)
    expect(result).toBe(
      'A <blade-citation-ref data-n="1"></blade-citation-ref> B <blade-citation-ref data-n="3"></blade-citation-ref> C',
    )
  })
})
