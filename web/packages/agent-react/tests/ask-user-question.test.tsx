import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AskUserQuestionBlock, parseAskUserQuestion, parseAskUserQuestionError } from "../src/chat/AskUserQuestionBlock"

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe("AskUserQuestionBlock", () => {
  it.each([
    ["合法旧历史", { questions: [{ question: "是否继续？", options: ["继续", "停止"] }] }, null],
    ["缺 question", { questions: [{ options: [{ label: "继续" }] }] }, "第 1 个问题缺少问题文本"],
    ["缺 options", { questions: [{ question: "是否继续？" }] }, "收到的交互数据不完整"],
    [
      "questions 中误放 option 对象",
      { questions: [{ label: "继续", description: "继续执行" }] },
      "收到的交互数据不完整",
    ],
    [
      "后端 error result",
      { error: "第 1 个问题缺少问题文本", error_code: "invalid_questions" },
      "第 1 个问题缺少问题文本",
    ],
  ])("兼容%s的解析结果", (_label, payload, expectedError) => {
    const raw = JSON.stringify(payload)
    if (expectedError === null) {
      expect(parseAskUserQuestion(raw)?.questions).toHaveLength(1)
    } else if (payload && "error" in payload) {
      expect(parseAskUserQuestionError(raw)?.detail).toBe(expectedError)
    } else {
      expect(parseAskUserQuestion(raw)).toBeNull()
    }
  })

  it("宽度变化后重新计算多行回答的高度", async () => {
    let resizeCallback: ResizeObserverCallback | undefined
    class ResizeObserverMock {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = callback
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverMock)

    let scrollHeight = 40
    vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(
      () => scrollHeight,
    )

    render(
      <AskUserQuestionBlock
        data={{
          questions: [
            {
              question: "请说明原因",
              options: [{ label: "无需补充", description: "使用默认说明" }],
            },
          ],
        }}
        answered
        toolCallId="ask-1"
        sessionStatus="completed"
        answerData={{ selections: {}, custom: { 0: "这是一段已经提交的多行回答" } }}
      />,
    )

    const textarea = screen.getByLabelText("自定义回答")
    await waitFor(() => expect(textarea.style.height).toBe("40px"))
    expect((textarea as HTMLTextAreaElement).readOnly).toBe(true)
    expect((textarea as HTMLTextAreaElement).disabled).toBe(false)
    textarea.focus()
    expect(document.activeElement).toBe(textarea)

    scrollHeight = 120
    act(() => {
      resizeCallback?.(
        [{ target: textarea, contentRect: { width: 240 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      )
    })

    expect(textarea.style.height).toBe("120px")
  })

  it("提交时缩进多行回答并保留后续问题边界", () => {
    const onAnswer = vi.fn()
    render(
      <AskUserQuestionBlock
        data={{
          questions: [
            {
              question: "请列出原因",
              options: [{ label: "无需补充", description: "使用默认说明" }],
            },
            {
              question: "是否继续",
              options: [{ label: "继续", description: "按当前方案执行" }],
            },
          ],
        }}
        answered={false}
        toolCallId="ask-2"
        sessionStatus="waiting_for_input"
        onAnswer={onAnswer}
      />,
    )

    const textarea = screen.getAllByLabelText("自定义回答")[0]
    fireEvent.focus(textarea)
    fireEvent.change(textarea, { target: { value: "第一项\n- 第二项" } })
    fireEvent.click(screen.getByRole("button", { name: /继续\s+按当前方案执行/ }))
    fireEvent.click(screen.getByRole("button", { name: "确认" }))

    expect(onAnswer).toHaveBeenCalledWith(
      "关于需要确认的问题，用户的回答如下：\n- 请列出原因 -> 第一项\n  - 第二项\n- 是否继续 -> 继续",
      "ask-2",
      { selections: { 1: [0] }, custom: { 0: "第一项\n- 第二项" } },
      expect.any(AbortSignal),
    )
  })

  it("选完选项后可附带补充说明", () => {
    const onAnswer = vi.fn()
    render(
      <AskUserQuestionBlock
        data={{
          questions: [
            {
              question: "是否继续",
              options: [{ label: "继续", description: "按当前方案执行" }],
            },
          ],
        }}
        answered={false}
        toolCallId="ask-3"
        sessionStatus="waiting_for_input"
        onAnswer={onAnswer}
      />,
    )

    fireEvent.click(screen.getByRole("button", { name: /继续\s+按当前方案执行/ }))
    fireEvent.change(screen.getByLabelText("补充说明"), {
      target: { value: "预算再压一点\n- 下周内完成" },
    })
    fireEvent.click(screen.getByRole("button", { name: "确认" }))

    expect(onAnswer).toHaveBeenCalledWith(
      "关于需要确认的问题，用户的回答如下：\n- 是否继续 -> 继续\n补充说明：预算再压一点\n  - 下周内完成",
      "ask-3",
      { selections: { 0: [0] }, custom: {}, note: "预算再压一点\n- 下周内完成" },
      expect.any(AbortSignal),
    )
  })

  it("补充说明空着就不提交", () => {
    const onAnswer = vi.fn()
    render(
      <AskUserQuestionBlock
        data={{
          questions: [
            {
              question: "是否继续",
              options: [{ label: "继续", description: "按当前方案执行" }],
            },
          ],
        }}
        answered={false}
        toolCallId="ask-4"
        sessionStatus="waiting_for_input"
        onAnswer={onAnswer}
      />,
    )

    fireEvent.click(screen.getByRole("button", { name: /继续\s+按当前方案执行/ }))
    fireEvent.change(screen.getByLabelText("补充说明"), { target: { value: "   " } })
    fireEvent.click(screen.getByRole("button", { name: "确认" }))

    expect(onAnswer).toHaveBeenCalledWith(
      "关于需要确认的问题，用户的回答如下：\n- 是否继续 -> 继续",
      "ask-4",
      { selections: { 0: [0] }, custom: {} },
      expect.any(AbortSignal),
    )
  })

  it("已作答且没有补充说明时不展示补充框", () => {
    render(
      <AskUserQuestionBlock
        data={{
          questions: [
            {
              question: "是否继续",
              options: [{ label: "继续", description: "按当前方案执行" }],
            },
          ],
        }}
        answered
        toolCallId="ask-5"
        sessionStatus="completed"
        answerData={{ selections: { 0: [0] }, custom: {} }}
      />,
    )

    expect(screen.queryByLabelText("补充说明")).toBeNull()
  })

  it("已作答时展示补充说明", () => {
    render(
      <AskUserQuestionBlock
        data={{
          questions: [
            {
              question: "是否继续",
              options: [{ label: "继续", description: "按当前方案执行" }],
            },
          ],
        }}
        answered
        toolCallId="ask-6"
        sessionStatus="completed"
        answerData={{ selections: { 0: [0] }, custom: {}, note: "再压一点" }}
      />,
    )

    const textarea = screen.getByLabelText("补充说明") as HTMLTextAreaElement
    expect(textarea.value).toBe("再压一点")
    expect(textarea.readOnly).toBe(true)
  })
})
