import { getResultText, getStringValue, isPlainObject, parseJsonValue } from "./shared"

/** kb_search 工具结果里的一条命中（与后端 `KnowledgeHit.to_payload` 对齐）。 */
export interface KbSearchHit {
  n: number
  kbName: string
  title: string
  path: string
  page: number | null
  heading: string | null
  text: string
  previewUrl: string | null
}

export interface KbSearchResult {
  summary: string | null
  query: string | null
  hits: KbSearchHit[]
}

export function parseKbSearchResult(result: unknown): KbSearchResult | null {
  const value = parseJsonValue(getResultText(result))
  if (!isPlainObject(value) || !Array.isArray(value.hits)) return null
  const hits = value.hits.filter(isPlainObject).map((hit, index): KbSearchHit => ({
    n: typeof hit.n === "number" ? hit.n : index + 1,
    kbName: getStringValue(hit, "kb_name") ?? "",
    title: getStringValue(hit, "title") ?? getStringValue(hit, "path") ?? "未命名文档",
    path: getStringValue(hit, "path") ?? "",
    page: typeof hit.page === "number" ? hit.page : null,
    heading: getStringValue(hit, "heading"),
    text: getStringValue(hit, "text") ?? "",
    previewUrl: getStringValue(hit, "preview_url"),
  }))
  return {
    summary: getStringValue(value, "summary"),
    query: getStringValue(value, "query"),
    hits,
  }
}

/** 折叠时的标题：「🔍 在《X》检索到 N 条」。结果没回来或出错时退回工具名。 */
export function formatKbSearchLabel(result: unknown): string | null {
  const parsed = parseKbSearchResult(result)
  if (!parsed) return null
  const names = [...new Set(parsed.hits.map((hit) => hit.kbName).filter(Boolean))]
  const scope = names.length > 0 ? names.map((name) => `《${name}》`).join("") : "知识库"
  return `🔍 在${scope}检索到 ${parsed.hits.length} 条`
}
