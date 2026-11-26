import type { KnowledgeBaseDocument } from "@/agent/schemas/knowledge-base"

const stageLabels = new Map([
  ["parsing", "正在读取文档"],
  ["ocr", "正在识别扫描文字"],
  ["chunking", "正在整理内容"],
  ["embedding", "正在准备智能检索"],
  ["saving", "正在保存索引"],
])

export function KbIndexProgress({ doc }: { doc: KnowledgeBaseDocument }) {
  if (doc.status !== "indexing") return null
  const stage = doc.index_stage
  const label = stageLabels.get(stage ?? "")
  if (!label) return null

  const total = doc.total_pages
  const done = doc.processed_pages
  const showPages = (stage === "parsing" || stage === "ocr")
    && total != null && total > 0 && done != null && done >= 0
  return (
    <p className="mt-1 whitespace-normal text-xs text-muted-foreground">
      {label}{showPages && ` ${Math.min(done, total)}/${total} 页`}
    </p>
  )
}
