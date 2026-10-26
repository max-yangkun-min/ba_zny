import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { version as reactVersion } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { QuestionnaireQuestionBlock } from "../src/chat/QuestionnaireQuestionBlock"

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

const oneQuestion = { questions: [{ question: "是否继续", options: [
  { label: "继续", description: "按当前方案执行" }, { label: "停止", description: "保留草稿" },
] }] }

// The optional questions entry follows @shadcn/react's React 19+ contract.
// React 18 compatibility remains covered by the existing ChatView question tests.
describe.skipIf(Number(reactVersion.split(".")[0]) < 19)("QuestionnaireQuestionBlock", () => {
  it("使用官方Questionnaire的必答分页，不提供跳过", () => {
    const onAnswer = vi.fn()
    render(<QuestionnaireQuestionBlock data={{ questions: [...oneQuestion.questions, { question: "何时交付", options: [{ label: "明天", description: "" }] }] }} answered={false} toolCallId="required" sessionStatus="waiting_for_input" onAnswer={onAnswer} />)
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("1")
    expect((screen.getByRole("button", { name: "下一题" }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole("button", { name: /跳过|Skip/ })).toBeNull()
    expect(screen.queryByRole("radio", { name: "明天" })).toBeNull()
    fireEvent.submit(screen.getByRole("radio", { name: /继续/ }).closest("form")!)
    expect(onAnswer).not.toHaveBeenCalled()
    expect(screen.getByRole("alert").textContent).toContain("请选择")
  })

  it("提交时缩进多行自填回答并保留后续问题边界", async () => {
    const onAnswer = vi.fn()
    render(<QuestionnaireQuestionBlock data={{ questions: [
      { question: "请列出原因", options: [{ label: "无需补充", description: "使用默认说明" }] },
      oneQuestion.questions[0],
    ] }} answered={false} toolCallId="ask-2" sessionStatus="waiting_for_input" onAnswer={onAnswer} />)
    fireEvent.change(screen.getAllByLabelText("自定义回答")[0], { target: { value: "第一项\n- 第二项" } })
    fireEvent.click(screen.getByRole("button", { name: "下一题" }))
    fireEvent.click(screen.getByRole("radio", { name: /继续\s+按当前方案执行/ }))
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确认提交" })) })
    expect(onAnswer).toHaveBeenCalledWith(
      "关于需要确认的问题，用户的回答如下：\n- 请列出原因 -> 第一项\n  - 第二项\n- 是否继续 -> 继续", "ask-2",
      { selections: { 1: [0] }, custom: { 0: "第一项\n- 第二项" } },
    )
  })

  it("三题前后导航保留单选、多选、自填和补充说明，提交一次原生答案", async () => {
    const onAnswer = vi.fn()
    render(<QuestionnaireQuestionBlock data={{ questions: [oneQuestion.questions[0],
      { question: "需要哪些材料", multiSelect: true, options: [{ label: "报告", description: "" }, { label: "演示稿", description: "" }] },
      { question: "何时交付", options: [{ label: "明天", description: "" }] },
    ] }} answered={false} toolCallId="paged" sessionStatus="waiting_for_input" onAnswer={onAnswer} />)
    fireEvent.click(screen.getByRole("radio", { name: /停止/ }))
    fireEvent.click(screen.getByRole("button", { name: "下一题" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "报告" }))
    fireEvent.click(screen.getByRole("checkbox", { name: "演示稿" }))
    fireEvent.click(screen.getByRole("button", { name: "下一题" }))
    fireEvent.change(screen.getAllByLabelText("自定义回答")[2], { target: { value: "下周一" } })
    fireEvent.click(screen.getByRole("button", { name: "上一题" }))
    expect((screen.getByRole("checkbox", { name: "报告" }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole("checkbox", { name: "演示稿" }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "上一题" }))
    expect((screen.getByRole("radio", { name: /停止/ }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "下一题" }))
    fireEvent.click(screen.getByRole("button", { name: "下一题" }))
    fireEvent.change(screen.getByLabelText("补充说明"), { target: { value: "附上来源" } })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确认提交" })) })
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer.mock.calls[0][2]).toEqual({ selections: { 0: [1], 1: [0, 1] }, custom: { 2: "下周一" }, note: "附上来源" })
    expect((screen.getByRole("button", { name: "正在提交…" }) as HTMLButtonElement).disabled).toBe(true)
  })

  it("提交失败后保留选择，可以重试相同原生答案", async () => {
    const onAnswer = vi.fn()
    const props = { data: oneQuestion, answered: false, toolCallId: "retry", onAnswer }
    const { rerender } = render(<QuestionnaireQuestionBlock {...props} sessionStatus="waiting_for_input" />)
    fireEvent.click(screen.getByRole("radio", { name: /继续/ }))
    fireEvent.change(screen.getByLabelText("补充说明"), { target: { value: "预算再压一点" } })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确认提交" })) })
    rerender(<QuestionnaireQuestionBlock {...props} sessionStatus="failed" />)
    await waitFor(() => expect((screen.getByRole("button", { name: "确认提交" }) as HTMLButtonElement).disabled).toBe(false))
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确认提交" })) })
    expect(onAnswer).toHaveBeenCalledTimes(2)
    expect(onAnswer.mock.calls[1]).toEqual(onAnswer.mock.calls[0])
  })

  it("从自填切换为单选时只提交当前选项，空补充不入答案", async () => {
    const onAnswer = vi.fn()
    render(<QuestionnaireQuestionBlock data={oneQuestion} answered={false} toolCallId="choice" sessionStatus="waiting_for_input" onAnswer={onAnswer} />)
    fireEvent.change(screen.getByLabelText("自定义回答"), { target: { value: "先修改" } })
    fireEvent.click(screen.getByRole("radio", { name: /继续/ }))
    fireEvent.change(screen.getByLabelText("补充说明"), { target: { value: "   " } })
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "确认提交" })) })
    expect(onAnswer.mock.calls[0][2]).toEqual({ selections: { 0: [0] }, custom: {} })
  })

  it("已回答展示紧凑摘要和补充说明，不再展示可操作表单", () => {
    render(<QuestionnaireQuestionBlock data={oneQuestion} answered toolCallId="answered" sessionStatus="completed" answerData={{ selections: {}, custom: { 0: "先修改主题\n再发送" }, note: "再压一点" }} />)
    expect(screen.getByText("先修改主题 再发送").textContent).toBe("先修改主题\n再发送")
    expect(screen.getByLabelText("补充说明").textContent).toBe("再压一点")
    expect(screen.queryByRole("radio")).toBeNull()
    expect(screen.queryByRole("textbox")).toBeNull()
    expect(screen.queryByRole("button", { name: "确认提交" })).toBeNull()
  })
})
