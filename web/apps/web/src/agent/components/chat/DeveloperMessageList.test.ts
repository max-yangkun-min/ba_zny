import { describe, expect, it } from "vitest"
import { formatDeveloperContent, getDeveloperBlockLabel } from "./DeveloperMessageList"

describe("开发者模式消息块", () => {
  it("使用投影块的真实内容，不伪造展示文本", () => {
    const payload = { source: "role", content: "实际提示词" }
    expect(formatDeveloperContent(payload)).toContain("实际提示词")
    expect(getDeveloperBlockLabel("tool_result")).toBe("工具结果")
    expect(getDeveloperBlockLabel("system_notification")).toBe("系统通知")
  })
})
