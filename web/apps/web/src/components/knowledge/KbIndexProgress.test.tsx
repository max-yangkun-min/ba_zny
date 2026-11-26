import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { KnowledgeBaseDocument } from "@/agent/schemas/knowledge-base"
import { KbIndexProgress } from "./KbIndexProgress"

function render(doc: Partial<KnowledgeBaseDocument>) {
  return renderToStaticMarkup(<KbIndexProgress doc={{ id: 1, status: "indexing", ...doc }} />)
}

describe("知识库文档索引进度", () => {
  it.each([
    ["parsing", "正在读取文档"],
    ["ocr", "正在识别扫描文字"],
  ])("%s 随文档推进显示当前页数", (index_stage, label) => {
    for (const processed_pages of [0, 12, 13]) {
      expect(render({ index_stage, processed_pages, total_pages: 40 }))
        .toContain(`${label} ${processed_pages}/40 页`)
    }
    expect(render({ index_stage, total_pages: 40 })).toContain(`${label}</p>`)
    expect(render({ index_stage, processed_pages: 0, total_pages: 0 })).toContain(`${label}</p>`)
  })

  it.each([
    ["chunking", "正在整理内容"],
    ["embedding", "正在准备智能检索"],
    ["saving", "正在保存索引"],
  ])("%s 只展示当前阶段", (index_stage, label) => {
    expect(render({ index_stage, processed_pages: 40, total_pages: 40 })).toContain(`${label}</p>`)
  })

  it.each(["pending", "ready", "failed", "error"])("%s 隐藏残留阶段", (status) => {
    expect(render({ status, index_stage: "ocr", processed_pages: 12, total_pages: 40 })).toBe("")
  })

  it("兼容没有阶段或阶段未知的返回", () => {
    expect(render({})).toBe("")
    expect(render({ index_stage: "unknown" })).toBe("")
  })
})
