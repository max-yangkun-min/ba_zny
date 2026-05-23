import { describe, expect, it } from "vitest"
import { parseAskUserQuestion } from "../../../../src/react/components/chat/./AskUserQuestionBlock"

describe("parseAskUserQuestion", () => {
  it("rejects malformed question items", () => {
    expect(parseAskUserQuestion('{"questions":["foo"]}')).toBeNull()
    expect(parseAskUserQuestion('{"questions":[{}]}')).toBeNull()
    expect(parseAskUserQuestion('{"questions":[{"question":"确认？","options":[{}]}]}')).toBeNull()
  })

  it("accepts valid questions", () => {
    const parsed = parseAskUserQuestion(
      '{"questions":[{"question":"确认订单？","options":[{"label":"确认","description":"继续处理"}]}]}',
    )

    expect(parsed?.questions[0]?.question).toBe("确认订单？")
  })
})
