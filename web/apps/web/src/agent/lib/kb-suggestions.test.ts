import { describe, expect, it } from "vitest"
import { filterKbSuggestions, toKbSuggestionItems } from "./kb-suggestions"

const items = toKbSuggestionItems([
  { id: 3, name: "季度报告库", description: "各季度经营分析" },
  { id: 5, name: "制度库", description: null },
])

describe("kb suggestions", () => {
  it("把 /api/kb 的条目整成菜单候选", () => {
    expect(items).toEqual([
      { kind: "kb", kbId: 3, name: "季度报告库", description: "各季度经营分析" },
      { kind: "kb", kbId: 5, name: "制度库", description: "" },
    ])
  })

  it("空 query 全列，按名称或描述子串过滤（不区分大小写）", () => {
    expect(filterKbSuggestions(items, "")).toHaveLength(2)
    expect(filterKbSuggestions(items, "制度").map((item) => item.kbId)).toEqual([5])
    expect(filterKbSuggestions(items, "经营").map((item) => item.kbId)).toEqual([3])
    expect(filterKbSuggestions(items, "不存在")).toEqual([])
  })

  it("用户在翻目录（带路径分隔符）时知识库分组收起", () => {
    expect(filterKbSuggestions(items, "docs/")).toEqual([])
    expect(filterKbSuggestions(items, "C:\\Users")).toEqual([])
  })
})
