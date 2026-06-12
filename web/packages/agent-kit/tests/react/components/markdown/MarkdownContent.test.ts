import { describe, expect, it } from "vitest"
import {
  collapseInlineToolCalls,
  resolveCollapsedContent,
} from "../../../../src/react/components/markdown/MarkdownContent"

describe("collapseInlineToolCalls", () => {
  it("wraps the full inline tool_call XML in a collapsed markdown html block", () => {
    const content = `准备写文件。
<tool_call>
<function=Write>
<parameter=file_path>
frontend/package.json
</parameter>
<parameter=content>
{
  "name": "war-db-query-frontend",
  "scripts": {
    "dev": "vite"
  }
}

</parameter>
</function>
</tool_call>
继续说明。`

    const collapsed = collapseInlineToolCalls(content)
    const key = collapsed.match(/data-key="([^"]+)"/)?.[1]

    expect(collapsed).toContain("<blade-malformed-tool-call data-key=")
    expect(collapsed).toContain("</blade-malformed-tool-call>")
    expect(key).toBeDefined()
    const raw = resolveCollapsedContent({ children: key })
    expect(raw).toContain("<tool_call>")
    expect(raw).toContain("<function=Write>")
    expect(raw).toContain('"name": "war-db-query-frontend"')
    expect(raw).toContain("\n\n</parameter>")
    expect(raw).toContain("</tool_call>")
    expect(collapsed).toContain("准备写文件。")
    expect(collapsed).toContain("继续说明。")
  })

  it("resolves encoded content from react props or markdown node properties", () => {
    const raw = "<tool_call>\n<function=Write></function>\n</tool_call>"
    const encoded = encodeURIComponent(raw)
    const collapsed = collapseInlineToolCalls(raw)
    const key = collapsed.match(/data-key="([^"]+)"/)?.[1]

    expect(resolveCollapsedContent({ children: key })).toBe(raw)
    expect(resolveCollapsedContent({ dataKey: key })).toBe(raw)
    expect(
      resolveCollapsedContent({
        node: { properties: { "data-key": key } } as never,
      }),
    ).toBe(raw)
    expect(resolveCollapsedContent({ dataRaw: encoded })).toBe(raw)
    expect(
      resolveCollapsedContent({
        node: { properties: { "data-raw": encoded } } as never,
      }),
    ).toBe(raw)
    expect(
      resolveCollapsedContent({
        node: { properties: { dataRaw: encoded } } as never,
      }),
    ).toBe(raw)
  })
})
