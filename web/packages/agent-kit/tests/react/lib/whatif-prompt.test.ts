import { describe, expect, it } from "vitest"
import { buildWhatIfPrompt, parseWhatIfPrompt } from "../../../src/react/lib/./whatif-prompt"

describe("buildWhatIfPrompt", () => {
  it("round-trips through parseWhatIfPrompt", () => {
    const text = buildWhatIfPrompt({
      fromStep: 5,
      quotes: [
        {
          stepNumber: 5,
          label: "核心结论",
          snapshot: "# 步骤5\n\n- 总弹: 48/48发",
        },
      ],
      userText: "如果不是 48 发，而是 200 发，该如何分配",
    })

    const parsed = parseWhatIfPrompt(text)
    expect(parsed).not.toBeNull()
    expect(parsed?.fromStep).toBe(5)
    expect(parsed?.quotes[0].label).toBe("核心结论")
    expect(parsed?.quotes[0].snapshot).toContain("- 总弹: 48/48发")
    expect(parsed?.userText).toBe("如果不是 48 发，而是 200 发，该如何分配")
  })
})

describe("parseWhatIfPrompt", () => {
  it("returns null for non-whatif text", () => {
    expect(parseWhatIfPrompt("普通消息")).toBeNull()
    expect(parseWhatIfPrompt("")).toBeNull()
  })

  it("parses header + single quote + user text", () => {
    const text = [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step5 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤5 · 卡片]",
      "# 步骤5: 武器-目标分配 — 摘要",
      "",
      "## 核心结论",
      "- 总弹: 48/48发",
      "",
      "[用户输入]",
      "如果不是 48 发，而是 200 发，该如何分配",
    ].join("\n")

    const parsed = parseWhatIfPrompt(text)
    expect(parsed).not.toBeNull()
    expect(parsed?.fromStep).toBe(5)
    expect(parsed?.quotes).toHaveLength(1)
    expect(parsed?.quotes[0].stepNumber).toBe(5)
    expect(parsed?.quotes[0].label).toBe("卡片")
    expect(parsed?.quotes[0].snapshot).toContain("## 核心结论")
    expect(parsed?.quotes[0].snapshot).toContain("- 总弹: 48/48发")
    expect(parsed?.userText).toBe("如果不是 48 发，而是 200 发，该如何分配")
  })

  it("parses multiple quotes", () => {
    const text = [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step4 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤4 · 卡片]",
      "# 步骤4 摘要",
      "内容 A",
      "[步骤5 · 卡片]",
      "# 步骤5 摘要",
      "内容 B",
      "",
      "[用户输入]",
      "升到 5 轴方案",
    ].join("\n")

    const parsed = parseWhatIfPrompt(text)
    expect(parsed?.quotes).toHaveLength(2)
    expect(parsed?.quotes[0].stepNumber).toBe(4)
    expect(parsed?.quotes[0].snapshot).toContain("# 步骤4 摘要")
    expect(parsed?.quotes[0].snapshot).toContain("内容 A")
    expect(parsed?.quotes[1].stepNumber).toBe(5)
    expect(parsed?.quotes[1].snapshot).toContain("# 步骤5 摘要")
    expect(parsed?.quotes[1].snapshot).toContain("内容 B")
    expect(parsed?.userText).toBe("升到 5 轴方案")
  })

  it("handles whatif prompt with no quotes", () => {
    const text = [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step3 开始完整重新推演，不要复用旧结论。",
      "",
      "[用户输入]",
      "改点东西",
    ].join("\n")

    const parsed = parseWhatIfPrompt(text)
    expect(parsed?.fromStep).toBe(3)
    expect(parsed?.quotes).toEqual([])
    expect(parsed?.userText).toBe("改点东西")
  })

  it("preserves markdown structure (headings, tables, blank lines) inside snapshot", () => {
    const text = [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step5 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤5 · 卡片]",
      "# 步骤5",
      "",
      "## 表格",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "后续衔接到 step6",
      "",
      "[用户输入]",
      "新方案: 改为 200 发",
    ].join("\n")

    const parsed = parseWhatIfPrompt(text)
    expect(parsed?.quotes[0].snapshot).toContain("| 1 | 2 |")
    expect(parsed?.quotes[0].snapshot).toContain("后续衔接到 step6")
    expect(parsed?.userText).toBe("新方案: 改为 200 发")
  })

  it("legacy format (no [用户输入] tag) still parses quotes + userText via tail heuristic", () => {
    const text = [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step5 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤5 · 卡片]",
      "# 步骤5",
      "内容",
      "",
      "老格式尾部文本",
    ].join("\n")

    const parsed = parseWhatIfPrompt(text)
    expect(parsed?.fromStep).toBe(5)
    expect(parsed?.quotes).toHaveLength(1)
    expect(parsed?.quotes[0].snapshot).toContain("# 步骤5")
    expect(parsed?.quotes[0].snapshot).toContain("内容")
    expect(parsed?.quotes[0].snapshot).not.toContain("老格式尾部文本")
    expect(parsed?.userText).toBe("老格式尾部文本")
  })

  it("legacy format: markdown 段落间空行 + 末尾用户文本也能切开", () => {
    // 模拟 0421-0850-v60s session 里真实格式
    const text = [
      "以下消息和 step 产物标记为 deprecated_by_rerun，请基于最新用户假设从 step4 开始完整重新推演，不要复用旧结论。",
      "",
      "[引用]",
      "[步骤4 · 卡片]",
      "# 步骤4 摘要",
      "",
      "## 核心结论",
      "- 3 个轴",
      "",
      "## 后续衔接",
      "步骤5 基于阵位确定...",
      "",
      "",
      "这里修改攻击轴为4个，重新推演",
    ].join("\n")
    const parsed = parseWhatIfPrompt(text)
    expect(parsed?.userText).toBe("这里修改攻击轴为4个，重新推演")
    expect(parsed?.quotes[0].snapshot).toContain("## 后续衔接")
    expect(parsed?.quotes[0].snapshot).toContain("步骤5 基于阵位确定...")
  })
})
