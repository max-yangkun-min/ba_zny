import { describe, expect, it } from "vitest"
import { collapseInlineToolCalls } from "./MarkdownContent"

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
