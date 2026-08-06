import { describe, expect, it } from "vitest"
import { resolveAskQuestionState } from "./ToolCallBlock"

describe("resolveAskQuestionState", () => {
  it("待作答只看工具状态，不看会话状态", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "awaiting_answer",
        hasAnswerData: false,
        fallbackAnswered: false,
      }),
    ).toEqual({ awaitingAnswer: true, answered: false })
  })

  // 会话在等下一个问题的答案时，历史里已答过的旧提问不能跟着变回可作答。
  // 历史加载不会带回 answerData，只能靠工具状态区分。
  it("已完成的提问保持只读", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "done",
        hasAnswerData: false,
        fallbackAnswered: false,
      }),
    ).toEqual({ awaitingAnswer: false, answered: true })
  })

  it("已有回答数据时不再把问题视为待回答", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "awaiting_answer",
        hasAnswerData: true,
        fallbackAnswered: false,
      }),
    ).toEqual({ awaitingAnswer: false, answered: true })
  })

  it("被取消且没有回答的问题保持只读", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "cancelled",
        hasAnswerData: false,
        fallbackAnswered: false,
      }),
    ).toEqual({ awaitingAnswer: false, answered: true })
  })
})
