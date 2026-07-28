import { describe, expect, it } from "vitest"

import {
  isHiddenProjectHistoryTurn,
  isSystemGeneratedPrompt,
  turnTextSummary,
} from "../src/components/studio/app-dev/project-history"

describe("isSystemGeneratedPrompt", () => {
  it("keeps ordinary user prompts containing task-related business terms", () => {
    expect(isSystemGeneratedPrompt("请创建一个后台任务管理系统")).toBe(false)
    expect(isSystemGeneratedPrompt("首页需要展示任务卡片列表")).toBe(false)
  })

  it("recognizes the current and legacy project bootstrap messages", () => {
    expect(
      isSystemGeneratedPrompt("本项目刚刚创建。当前会话已使用 app-dev/default 角色启动，请开始工作。"),
    ).toBe(true)
    expect(isSystemGeneratedPrompt("本项目刚刚创建，已进入应用开发工作台。\n\n请开始工作。"))
      .toBe(true)
  })

  it("recognizes system notification envelopes", () => {
    expect(isSystemGeneratedPrompt("<system-notification>后台任务已完成</system-notification>"))
      .toBe(true)
    expect(isSystemGeneratedPrompt("[system-notification] 后台任务已完成")).toBe(true)
  })
})

describe("turnTextSummary", () => {
  it("combines text blocks and ignores non-text blocks", () => {
    expect(
      turnTextSummary({
        blocks: [
          { type: "text", content: "创建一个" },
          { type: "tool", content: "ignored" },
          { type: "text", content: "客户管理系统" },
        ],
      }),
    ).toBe("创建一个 客户管理系统")
  })

  it("hides internal system reminders through the shared chat predicate", () => {
    expect(
      isHiddenProjectHistoryTurn({
        blocks: [
          {
            type: "text",
            content: `<system-reminder>${"内部提醒".repeat(40)}</system-reminder>`,
          },
        ],
      }),
    ).toBe(true)
    expect(
      isHiddenProjectHistoryTurn({
        blocks: [{ type: "text", content: "请生成客户管理系统" }],
      }),
    ).toBe(false)
  })

  it("hides system notifications through the shared chat predicate", () => {
    expect(
      isHiddenProjectHistoryTurn({
        blocks: [
          {
            type: "text",
            content: "<system-notification>\n看板任务已完成\n</system-notification>",
          },
        ],
      }),
    ).toBe(true)
  })
})
