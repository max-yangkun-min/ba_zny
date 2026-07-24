import { describe, expect, it } from "vitest"
import { resolveAskQuestionState } from "./ToolCallBlock"

describe("resolveAskQuestionState", () => {
  it("会话等待输入时把刚完成的提问工具视为可回答", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "done",
        sessionStatus: "waiting_for_input",
        hasAnswerData: false,
        fallbackAnswered: false,
      }),
    ).toEqual({ awaitingAnswer: true, answered: false })
  })

  it("已有回答数据时不再把问题视为待回答", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "awaiting_answer",
        sessionStatus: "waiting_for_input",
        hasAnswerData: true,
        fallbackAnswered: false,
      }),
    ).toEqual({ awaitingAnswer: false, answered: true })
  })

  it("被取消且没有回答的问题保持只读", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "cancelled",
        sessionStatus: "interrupted",
        hasAnswerData: false,
        fallbackAnswered: false,
      }),
    ).toEqual({ awaitingAnswer: false, answered: true })
  })
})
