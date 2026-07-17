import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import {
  collapseInlineToolCalls,
  MarkdownContent,
  resolveCollapsedContent,
} from "../../../../src/react/components/markdown/MarkdownContent"
import { CardContext } from "../../../../src/react/components/card/CardContext"

function renderMarkdown(element: ReactNode): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: new QueryClient() }, element),
  )
}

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

describe("MEDIA file card", () => {
  it("preserves a normalized data attribute for a nested file path", () => {
    const NestedPathProbe = ({
      node,
    }: {
      node?: { properties?: Record<string, unknown> }
    }) =>
      createElement("span", {
        "data-preserved-path": String(node?.properties?.dataRelPath ?? ""),
      })

    const html = renderMarkdown(
      createElement(
        MarkdownContent,
        {
          allowedTags: { "nested-path-probe": ["data-rel-path"] },
          components: { "nested-path-probe": NestedPathProbe as never },
        },
        '<nested-path-probe data-rel-path="folder/index.html">index.html</nested-path-probe>',
      ),
    )

    expect(html).toContain('data-preserved-path="folder/index.html"')
  })

  it("renders a Chinese workspace path as a file card without leaking encoded text", () => {
    const sessionId = "session-1"
    const mediaPath = `/root/智能助手工作空间/${sessionId}/航母打击规划系统/index.html`
    const html = renderMarkdown(
      createElement(
        CardContext.Provider,
        { value: { sessionId } },
        createElement(MarkdownContent, { sessionId }, `成果已生成。\n\nMEDIA:${mediaPath}`),
      ),
    )

    expect(html).toContain("成果已生成。")
    expect(html).toContain('aria-label="打开文件：index.html"')
    expect(html).toContain('aria-label="下载文件：index.html"')
    expect(html).not.toContain("MEDIA:")
    expect(html).not.toContain(encodeURIComponent("航母打击规划系统/index.html"))
  })
})
