import { describe, expect, it } from "vitest"
import type { ToolCallInfo } from "../schemas/message"
import { buildCitationsFromToolCalls } from "./citations"

function kbSearchCall(overrides: Partial<ToolCallInfo> & { hits?: unknown[] }): ToolCallInfo {
  const { hits, ...rest } = overrides
  return {
    id: "tc-1",
    name: "kb_search",
    arguments: "{}",
    status: "done",
    result: JSON.stringify({
      summary: "在《季度报告库》检索到 1 条相关内容，回答时引用请标注 [n]。",
      query: "毛利率",
      kb_ids: [1],
      hits: hits ?? [
        {
          n: 1,
          kb_id: 1,
          kb_name: "季度报告库",
          title: "Q2.pdf",
          path: "Q2.pdf",
          text: "毛利率环比下降",
          page: 12,
          preview_url: "http://bos/preview?path=Q2.pdf",
        },
      ],
    }),
    ...rest,
  }
}

describe("buildCitationsFromToolCalls", () => {
  it("从成功的 kb_search 调用抽取 n -> 证据", () => {
    const map = buildCitationsFromToolCalls([kbSearchCall({})])
    expect(map[1]).toMatchObject({
      n: 1,
      title: "Q2.pdf",
      page: 12,
      previewUrl: "http://bos/preview?path=Q2.pdf",
    })
  })

  it("识别带 provider 前缀的工具名（如 knowledge:kb_search）", () => {
    const map = buildCitationsFromToolCalls([kbSearchCall({ name: "knowledge:kb_search" })])
    expect(map[1]).toMatchObject({ n: 1, title: "Q2.pdf" })
  })

  it("没有工具调用时返回空 map", () => {
    expect(buildCitationsFromToolCalls(undefined)).toEqual({})
    expect(buildCitationsFromToolCalls([])).toEqual({})
  })

  it("忽略非 kb_search 工具与未完成/失败的调用", () => {
    const calls: ToolCallInfo[] = [
      { id: "t1", name: "Bash", arguments: "{}", status: "done", result: "ls" },
      kbSearchCall({ id: "t2", status: "pending" }),
      kbSearchCall({ id: "t3", status: "error", result: '{"error":"boom"}' }),
    ]
    expect(buildCitationsFromToolCalls(calls)).toEqual({})
  })

  it("同一轮多次 kb_search：只用最后一次的结果，编号从这次重新开始", () => {
    const first = kbSearchCall({
      id: "t1",
      hits: [{ n: 1, kb_id: 1, kb_name: "A", title: "旧文档.pdf", path: "旧文档.pdf", text: "旧的" }],
    })
    const second = kbSearchCall({
      id: "t2",
      hits: [{ n: 1, kb_id: 2, kb_name: "B", title: "新文档.pdf", path: "新文档.pdf", text: "新的" }],
    })
    const map = buildCitationsFromToolCalls([first, second])
    expect(Object.keys(map)).toEqual(["1"])
    expect(map[1].title).toBe("新文档.pdf")
  })

  it("结果解析不出 hits（形状不对）时返回空 map，不抛异常", () => {
    const bad = kbSearchCall({ result: "not json" })
    expect(buildCitationsFromToolCalls([bad])).toEqual({})
  })
})
