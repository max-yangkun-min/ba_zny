// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { ToolCallInfo } from "@blade-hq/agent-client/internal"
import { getToolDisplayLabel } from "../../../src/chat/display-utils"
import { KbSearchRenderer } from "../../../src/chat/tool-renderers/KbSearchRenderer"
import { formatKbSearchLabel, parseKbSearchResult } from "../../../src/chat/tool-renderers/kb-search-result"
import { getRenderer } from "../../../src/chat/tool-renderers/registry"

const RESULT = JSON.stringify({
  summary: "在《季度报告库》检索到 2 条相关内容，回答时引用请标注 [n]。",
  query: "Q2 毛利率为什么下降",
  kb_ids: [3],
  hits: [
    {
      n: 1,
      kb_id: 3,
      kb_name: "季度报告库",
      doc_id: 77,
      chunk_id: 9182,
      title: "Q2 经营分析.pdf",
      path: "文档/报告/Q2 经营分析.pdf",
      score: 0.83,
      text: "毛利率环比下降 2.3 个百分点，主因原材料涨价。",
      page: 12,
      heading: "3.2 成本结构",
      preview_url: "http://bos/#/file-preview?path=x&page=12",
    },
    {
      n: 2,
      kb_id: 3,
      kb_name: "季度报告库",
      doc_id: 78,
      chunk_id: 9183,
      title: "Q2 经营分析.pdf",
      path: "文档/报告/Q2 经营分析.pdf",
      score: 0.6,
      text: "销售费用率上升 0.8 个百分点。",
    },
  ],
})

function toolCall(result: unknown, status: ToolCallInfo["status"] = "done"): ToolCallInfo {
  return {
    id: "tc-1",
    name: "kb_search",
    arguments: JSON.stringify({ query: "Q2 毛利率为什么下降" }),
    result,
    status,
  }
}

describe("kb_search 卡片", () => {
  it("kb_search 走专用渲染器", () => {
    expect(getRenderer("kb_search")).toBe(KbSearchRenderer)
    expect(getRenderer("knowledge:kb_search")).toBe(KbSearchRenderer)
  })

  it("折叠标题写成「🔍 在《X》检索到 N 条」；结果没回来时先显示检索词", () => {
    expect(getToolDisplayLabel(toolCall(RESULT))).toBe("🔍 在《季度报告库》检索到 2 条")
    expect(formatKbSearchLabel(RESULT)).toBe("🔍 在《季度报告库》检索到 2 条")
    expect(getToolDisplayLabel(toolCall(undefined, "pending"))).toBe("检索知识库：Q2 毛利率为什么下降")
  })

  it("解析命中：页码 / 标题 / 预览链接", () => {
    const parsed = parseKbSearchResult(RESULT)
    expect(parsed?.hits.map((hit) => [hit.n, hit.page, hit.previewUrl])).toEqual([
      [1, 12, "http://bos/#/file-preview?path=x&page=12"],
      [2, null, null],
    ])
    expect(parseKbSearchResult('{"error":"x"}')).toBeNull()
  })

  it("展开后每条显示编号、标题、页码和摘要；有 preview_url 的标题是新标签页链接", () => {
    const html = renderToStaticMarkup(<KbSearchRenderer toolCall={toolCall(RESULT)} />)
    expect(html).toContain("检索：Q2 毛利率为什么下降")
    expect(html).toContain("[1]")
    expect(html).toContain("[2]")
    expect(html).toContain("第 12 页")
    expect(html).toContain("3.2 成本结构")
    expect(html).toContain("毛利率环比下降 2.3 个百分点")
    expect(html).toContain('href="http://bos/#/file-preview?path=x&amp;page=12"')
    expect(html).toContain('target="_blank"')
    // 第二条没有 preview_url：标题不是链接
    expect(html.match(/<a /g)?.length ?? 0).toBe(1)
  })

  it("没有命中时给出空态说明，出错时显示错误", () => {
    const empty = renderToStaticMarkup(
      <KbSearchRenderer
        toolCall={toolCall(JSON.stringify({ summary: "没有检索到相关内容", query: "x", hits: [] }))}
      />,
    )
    expect(empty).toContain("没有检索到相关内容")
    const failed = renderToStaticMarkup(
      <KbSearchRenderer toolCall={toolCall(JSON.stringify({ error: "知识库检索失败: 超时" }), "error")} />,
    )
    expect(failed).toContain("知识库检索失败: 超时")
  })
})
