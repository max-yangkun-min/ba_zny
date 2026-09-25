import { describe, expect, it } from "vitest"
import type { ToolCallInfo } from "../schemas/message"
import { buildCitationsFromToolCalls } from "@blade-hq/agent-react/internal"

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

  it("一轮两次 kb_search（后端保证编号连续不重叠），引用较早那次的 [n] 也能指向正确文档", () => {
    // 模拟后端 allocate_kb_citation_range 的真实行为：第二次调用的编号接着第一次
    // 继续分配，不会归零——第一次命中 2 条编号 1、2，第二次命中 2 条编号 3、4。
    const first = kbSearchCall({
      id: "t1",
      hits: [
        { n: 1, kb_id: 1, kb_name: "季度报告库", title: "Q1.pdf", path: "Q1.pdf", text: "Q1 数据" },
        { n: 2, kb_id: 1, kb_name: "季度报告库", title: "Q2.pdf", path: "Q2.pdf", text: "Q2 数据" },
      ],
    })
    const second = kbSearchCall({
      id: "t2",
      hits: [
        { n: 3, kb_id: 1, kb_name: "季度报告库", title: "Q3.pdf", path: "Q3.pdf", text: "Q3 数据" },
        { n: 4, kb_id: 1, kb_name: "季度报告库", title: "Q4.pdf", path: "Q4.pdf", text: "Q4 数据" },
      ],
    })
    const map = buildCitationsFromToolCalls([first, second])
    // 回答引用较早那次搜索的 [1]、[2]：必须指向第一次调用的证据，不能被第二次
    // 调用（同一轮里更晚发生，但编号不重叠）覆盖或错配。
    expect(map[1]).toMatchObject({ n: 1, title: "Q1.pdf" })
    expect(map[2]).toMatchObject({ n: 2, title: "Q2.pdf" })
    // 较晚那次搜索的 [3]、[4] 同样各自指向正确文档。
    expect(map[3]).toMatchObject({ n: 3, title: "Q3.pdf" })
    expect(map[4]).toMatchObject({ n: 4, title: "Q4.pdf" })
  })

  it("同一轮多次 kb_search，编号不冲突时汇总成一份 map（不只看最后一次）", () => {
    const first = kbSearchCall({
      id: "t1",
      hits: [{ n: 1, kb_id: 1, kb_name: "A", title: "旧文档.pdf", path: "旧文档.pdf", text: "旧的" }],
    })
    const second = kbSearchCall({
      id: "t2",
      hits: [
        { n: 1, kb_id: 2, kb_name: "B", title: "新文档.pdf", path: "新文档.pdf", text: "新的" },
        { n: 2, kb_id: 2, kb_name: "B", title: "新文档2.pdf", path: "新文档2.pdf", text: "新的2" },
      ],
    })
    // 两次调用的 n=1 指向不同证据——真冲突，剔除；n=2 只在第二次出现，不冲突，保留。
    const map = buildCitationsFromToolCalls([first, second])
    expect(Object.keys(map)).toEqual(["2"])
    expect(map[2].title).toBe("新文档2.pdf")
  })

  it("同一编号在不同调用间指向不同证据（真冲突）：宁可不可点，也不给错链接", () => {
    const first = kbSearchCall({
      id: "t1",
      hits: [{ n: 1, kb_id: 1, kb_name: "A", title: "旧文档.pdf", path: "旧文档.pdf", text: "旧的" }],
    })
    const second = kbSearchCall({
      id: "t2",
      hits: [{ n: 1, kb_id: 2, kb_name: "B", title: "新文档.pdf", path: "新文档.pdf", text: "新的" }],
    })
    const map = buildCitationsFromToolCalls([first, second])
    expect(map[1]).toBeUndefined()
  })

  it("同一编号在不同调用间指向完全相同的证据：不算冲突，正常保留", () => {
    const call = kbSearchCall({})
    // 模拟同一条命中在这轮里被搜到两次（比如换词重搜命中同一篇文档）。
    const map = buildCitationsFromToolCalls([call, { ...call, id: "t2" }])
    expect(map[1]).toMatchObject({ n: 1, title: "Q2.pdf" })
  })

  it("结果解析不出 hits（形状不对）时返回空 map，不抛异常", () => {
    const bad = kbSearchCall({ result: "not json" })
    expect(buildCitationsFromToolCalls([bad])).toEqual({})
  })
})
