import { describe, expect, it } from "vitest"
import { getConnectionPrompt, parseConnectionProvider } from "./connection-prompts"

describe("connection prompts", () => {
  it("guides GitHub login entirely inside the new chat", () => {
    const prompt = getConnectionPrompt("github")
    expect(prompt).toContain("gh auth status")
    expect(prompt).toContain("gh auth login --web")
    expect(prompt).toContain("BgBash")
    expect(prompt).toContain("lazy_tool_search")
    expect(prompt).toContain("lazy_tool_run 调用 platform:background/logs，传入 task_id 和 tail=40")
    expect(prompt).not.toContain("blade bg")
    expect(prompt).toContain("最多 5 次、每次间隔 1 秒的有上限轮询")
    expect(prompt).toContain("完成授权，然后结束本轮回复")
    expect(prompt).toContain("用户回复“已授权”也可作为未收到通知时的兜底")
    expect(prompt).toContain("gh auth setup-git")
    expect(prompt).not.toContain("/api/connections")
  })

  it("uses the managed Feishu connection page", () => {
    const prompt = getConnectionPrompt("feishu")
    expect(prompt).toContain("/connectors")
    expect(prompt).toContain("SuperWork")
    expect(prompt).toContain("机器人")
    expect(prompt).not.toContain("lark-cli")
    expect(prompt).not.toContain("device_code")
  })

  it("guides WeCom link-based login", () => {
    const prompt = getConnectionPrompt("wecom")
    expect(prompt).toContain("wecom-cli auth show --status")
    expect(prompt).toContain("lazy_tool_search")
    expect(prompt).toContain("lazy_tool_run 调用 platform:background/logs，传入 task_id 和 tail=80")
    expect(prompt).not.toContain("blade bg")
    expect(prompt).toContain("wecom-cli auth init --noninteractive --no-browser")
    expect(prompt).toContain("完整授权链接")
    expect(prompt).toContain("BgBash")
    expect(prompt).toContain("不要展示终端 Unicode/ASCII 二维码")
    expect(prompt).toContain("只检查消息权限")
    expect(prompt).toContain("只复检消息权限")
    expect(prompt).not.toContain("消息、文档、通讯录")
  })

  it("accepts only supported connection providers", () => {
    expect(parseConnectionProvider("github")).toBe("github")
    expect(parseConnectionProvider("feishu")).toBe("feishu")
    expect(parseConnectionProvider("wecom")).toBe("wecom")
    expect(parseConnectionProvider("gitlab")).toBeNull()
    expect(parseConnectionProvider(null)).toBeNull()
  })
})
