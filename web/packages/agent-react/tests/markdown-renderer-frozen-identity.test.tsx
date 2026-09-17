import { render } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { MarkdownRenderer } from "../src/components/markdown"

/**
 * 冻结块的 DOM 节点身份保留（对齐 design.md"渲染层缓存"那一节）——冻结
 * 之后同一个块跨帧不能重新挂载，否则会有不必要的重渲染、动画重播（比如
 * 任务列表的勾选框会闪一下）。按对象引用缓存渲染结果理论上能保证这一点，
 * 但之前没有专门测过"真的是同一个 DOM 节点"，只测过内容正确——调研
 * streamdown/DeepSeek Harness 的测试套件时发现这是两边都专门验证的一点，
 * 补上。
 */
describe("MarkdownRenderer 冻结块 DOM 节点身份", () => {
  it("已经冻结的块跨帧保持同一个 DOM 节点引用，不会被重新挂载", () => {
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming">
        {"# 标题\n\n第一段内容\n\n第二段"}
      </MarkdownRenderer>,
    )
    const headingBefore = container.querySelector("h1")
    const firstParagraphBefore = container.querySelectorAll("p")[0]
    expect(headingBefore).not.toBeNull()
    expect(firstParagraphBefore).not.toBeNull()

    // 继续追加内容——"标题"和"第一段内容"后面已经跟了两个以上的块，
    // 应该已经冻结；新增内容只影响还在增长的最后那个块。
    rerender(
      <MarkdownRenderer mode="streaming">
        {"# 标题\n\n第一段内容\n\n第二段继续增长的文字"}
      </MarkdownRenderer>,
    )

    const headingAfter = container.querySelector("h1")
    const firstParagraphAfter = container.querySelectorAll("p")[0]
    expect(headingAfter).toBe(headingBefore)
    expect(firstParagraphAfter).toBe(firstParagraphBefore)
  })

  it("任务列表勾选框冻结后不重新挂载——不会闪一下", () => {
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming">
        {"- [x] 已完成\n\n第二段\n\n第三段"}
      </MarkdownRenderer>,
    )
    const checkboxBefore = container.querySelector('input[type="checkbox"]')
    expect(checkboxBefore).not.toBeNull()

    rerender(
      <MarkdownRenderer mode="streaming">
        {"- [x] 已完成\n\n第二段\n\n第三段继续写"}
      </MarkdownRenderer>,
    )
    const checkboxAfter = container.querySelector('input[type="checkbox"]')
    expect(checkboxAfter).toBe(checkboxBefore)
  })

  it("段落被空行终结时，如果标记始终没有真正闭合，应该立刻按字面量展示，不能污染到后面的段落——回归用例：旧实现对整段尾部文本（可能跨好几个段落）一起补闭合符，闭合符加在整段文本的最末尾而不是未闭合标记真正所在的段落末尾，会把 `**` 错误地'借'到后面无关的段落里去闭合，两段都渲染错误", () => {
    const { container, rerender } = render(<MarkdownRenderer mode="streaming">{"First **bold"}</MarkdownRenderer>)
    // 这一段还是当前唯一/最后一个块，真正的前沿——按最终形态（加粗）
    // 提前展示，打 pending 标记，这是这套机制本来要做到的效果。
    expect(container.querySelector("strong")?.textContent).toBe("bold")
    expect(container.querySelector("strong")?.getAttribute("data-markdown-pending")).toBe("true")

    // 空行到达，第一段被终结——它内部这个 `**` 永远不会再有机会真正闭合
    // （行内格式化的作用域不跨越空行），应该立刻确定按字面量展示，不能
    // 继续显示成加粗，也不能把这个 `**` 泄露到 Second 段落里。
    rerender(<MarkdownRenderer mode="streaming">{"First **bold\n\nSecond"}</MarkdownRenderer>)
    expect(container.querySelector("strong")).toBeNull()
    expect(container.textContent).toContain("First **bold")
    expect(container.textContent).toContain("Second")

    // 继续往后追加更多段落，直到第一段跨过冻结边界——字面量展示应该
    // 全程保持不变，不会又变回加粗，也不会让 Second 段落被污染。
    rerender(<MarkdownRenderer mode="streaming">{"First **bold\n\nSecond\n\nThird"}</MarkdownRenderer>)
    expect(container.querySelector("strong")).toBeNull()
    expect(container.textContent).toContain("First **bold")

    rerender(<MarkdownRenderer mode="streaming">{"First **bold\n\nSecond\n\nThird\n\nFourth"}</MarkdownRenderer>)
    expect(container.querySelector("strong")).toBeNull()
    expect(container.textContent).toContain("First **bold")
  })

  it("真正闭合的加粗跨越冻结边界后保持已确认状态，DOM 节点身份不变", () => {
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming">{"第一段**已经闭合**结束。\n\n第二段。"}</MarkdownRenderer>,
    )
    const strongBefore = container.querySelector("strong")
    expect(strongBefore?.textContent).toBe("已经闭合")
    expect(strongBefore?.getAttribute("data-markdown-pending")).toBeNull()

    // 追加更多段落，让第一段跨过冻结边界。
    rerender(
      <MarkdownRenderer mode="streaming">
        {"第一段**已经闭合**结束。\n\n第二段。\n\n第三段。\n\n第四段。"}
      </MarkdownRenderer>,
    )
    const strongAfter = container.querySelector("strong")
    expect(strongAfter?.textContent).toBe("已经闭合")
    expect(strongAfter).toBe(strongBefore)
  })
})
