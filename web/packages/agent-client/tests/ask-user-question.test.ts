import { describe, expect, it } from "vitest"
import { formatAskUserAnswer, parseAskUserQuestion } from "../src/schemas/ask-user-question"

describe("parseAskUserQuestion", () => {
  it("preserves native tool questions and source metadata", () => {
    const source = { loop_name: "agent:research", description: "查找资料" }
    expect(parseAskUserQuestion(JSON.stringify({
      questions: [{ question: "是否继续？", options: [{ label: "继续", description: "执行方案" }, { label: "停止" }], multiSelect: true }],
      source_loop: source,
    }))).toEqual({
      questions: [{ question: "是否继续？", options: [{ label: "继续", description: "执行方案" }, { label: "停止", description: "" }], multiSelect: true }],
      source_loop: source,
    })
  })

  it("normalizes stringified questions, string options and the multi_select spelling", () => {
    expect(parseAskUserQuestion(JSON.stringify({ questions: JSON.stringify([
      { question: "交付哪些内容？", options: ["报告", "表格"], multi_select: true },
    ]) }))).toEqual({
      questions: [{ question: "交付哪些内容？", options: [{ label: "报告", description: "" }, { label: "表格", description: "" }], multiSelect: true }],
    })
  })

  it.each([
    undefined, null, "", "invalid", "null", "{}", '{"questions":[]}',
    '{"questions":"invalid"}', '{"questions":[{"options":[]}]}',
    '{"questions":[{"question":"继续？"}]}',
    '{"questions":[{"question":"继续？","options":[{}]}]}',
    '{"error":"invalid questions","error_code":"invalid_questions"}',
  ])("rejects an incomplete tool payload: %s", raw => {
    expect(parseAskUserQuestion(raw)).toBeNull()
  })
})

describe("formatAskUserAnswer", () => {
  it("orders selected options and preserves multiline custom answers and notes", () => {
    const data = parseAskUserQuestion(JSON.stringify({ questions: [
      { question: "交付哪些内容？", options: ["报告", "表格"], multiSelect: true },
      { question: "请说明原因", options: ["默认", "其他"] },
    ] }))!
    expect(formatAskUserAnswer(data, {
      selections: { 0: [1, 0], 1: [0] },
      custom: { 1: " 第一项\n- 第二项 " },
      note: " 补充\n第二行 ",
    })).toBe("关于需要确认的问题，用户的回答如下：\n- 交付哪些内容？ -> 报告, 表格\n- 请说明原因 -> 第一项\n  - 第二项\n补充说明：补充\n  第二行")
  })

  it("omits an empty optional note", () => {
    const data = parseAskUserQuestion('{"questions":[{"question":"是否继续？","options":["继续","停止"]}]}')!
    expect(formatAskUserAnswer(data, { selections: { 0: [0] }, custom: {}, note: " " }))
      .toBe("关于需要确认的问题，用户的回答如下：\n- 是否继续？ -> 继续")
  })
})
