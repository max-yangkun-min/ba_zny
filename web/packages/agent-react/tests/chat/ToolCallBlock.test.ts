import { describe, expect, it } from "vitest"
import { getFilePreviewName, resolveAskQuestionState } from "../../src/chat/ToolCallBlock"
import { getRenderer } from "../../src/chat/tool-renderers/registry"
import { FileEditRenderer } from "../../src/chat/tool-renderers/FileEditRenderer"

describe("getFilePreviewName", () => {
  it("Windows 路径传给预览页签时只保留文件名", () => {
    expect(getFilePreviewName("C:\\Users\\reports\\报告.pdf")).toBe("报告.pdf")
  })
})

describe("普通工具详情 renderer", () => {
  it("MultiEdit 复用隐藏路径的文件编辑详情", () => {
    expect(getRenderer("MultiEdit")).toBe(FileEditRenderer)
  })
})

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

  it("暂停会话中的 pending 提问可作答", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "pending",
        hasAnswerData: false,
        fallbackAwaiting: true,
      }),
    ).toEqual({ awaitingAnswer: true, answered: false })
  })

  it("普通 pending 工具不会被误判为待回答", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "pending",
        hasAnswerData: false,
        fallbackAwaiting: false,
      }),
    ).toEqual({ awaitingAnswer: false, answered: false })
  })

  it("非当前 pending 提问不会因会话等待输入而可作答", () => {
    expect(
      resolveAskQuestionState({
        toolStatus: "pending",
        hasAnswerData: false,
        fallbackAwaiting: false,
      }),
    ).toEqual({ awaitingAnswer: false, answered: false })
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
