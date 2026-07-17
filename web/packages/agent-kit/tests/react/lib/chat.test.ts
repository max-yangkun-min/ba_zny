import { describe, expect, it } from "vitest"
import {
  extractTextAttachments,
  isHiddenInternalMessage,
} from "../../../src/react/lib/chat"

describe("extractTextAttachments", () => {
  it("preserves user-authored line breaks in visible text", () => {
    const text = "\n第一行\n第二行\n\n第三行\n"

    expect(extractTextAttachments(text).cleanText).toBe(text)
  })

  it("preserves line breaks around removed attachment markers", () => {
    const result = extractTextAttachments("第一行\n[附件: 需求.md]\n第二行")

    expect(result.cleanText).toBe("第一行\n\n第二行")
    expect(result.attachments).toEqual([{ name: "需求.md", uploadedPath: undefined }])
  })
})

describe("isHiddenInternalMessage", () => {
  it("hides current and legacy project bootstrap prompts", () => {
    for (const content of [
      "本项目刚刚创建，已进入应用开发工作台。\n\n- 项目 ID：7",
      "本项目刚刚创建。当前会话已使用 app-dev/default 角色启动，请开始工作。",
      "项目已进入应用开发工作台。代码仓库会自动创建并完成初始化。",
    ]) {
      expect(isHiddenInternalMessage({ role: "user", content })).toBe(true)
    }
  })

  it("keeps ordinary user messages visible", () => {
    expect(
      isHiddenInternalMessage({ role: "user", content: "请开发一个项目管理工作台" }),
    ).toBe(false)
  })
})
