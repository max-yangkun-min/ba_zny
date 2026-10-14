import { describe, expect, it } from "vitest"
import { getConnectionPrompt, parseConnectionProvider } from "./connection-prompts"

describe("connection prompts", () => {
  it("guides GitHub login entirely inside the new chat", () => {
    const prompt = getConnectionPrompt("github")
    expect(prompt).toContain("gh auth status")
    expect(prompt).toContain("gh auth login --web")
    expect(prompt).toContain("BgBash")
    expect(prompt).toContain("lazy_tool_inspect")
    expect(prompt).toContain("lazy_tool_run 调用 platform:background/logs，传入 task_id 和 tail=40")
    expect(prompt).not.toContain("blade bg")
    expect(prompt).toContain("最多 5 次、每次间隔 1 秒的有上限轮询")
    expect(prompt).toContain("完成授权，然后结束本轮回复")
    expect(prompt).toContain("用户回复“已授权”也可作为未收到通知时的兜底")
    expect(prompt).toContain("gh auth setup-git")
    expect(prompt).not.toContain("/api/connections")
  })

  it("guides first-time Feishu configuration and login", () => {
    const prompt = getConnectionPrompt("feishu")
    expect(prompt).toContain("lark-cli auth status")
    expect(prompt).toContain("lazy_tool_inspect")
    expect(prompt).toContain("lazy_tool_run 调用 platform:background/logs，传入 task_id 和 tail=80")
    expect(prompt).not.toContain("blade bg")
    expect(prompt).toContain("不会在聊天中索取 App Secret")
    expect(prompt).toContain("lark-cli auth login --recommend --no-wait --json")
    expect(prompt).toContain("部署管理员在该沙盒启动前完成 lark-cli config init 配置")
    expect(prompt).toContain("二维码内容")
    expect(prompt).toContain("必须立刻停止调用工具")
    expect(prompt).toContain("不要继续轮询到超时")
    expect(prompt).not.toContain("npm install")
  })

  it("guides WeCom link-based login", () => {
    const prompt = getConnectionPrompt("wecom")
    expect(prompt).toContain("wecom-cli auth show --status")
    expect(prompt).toContain("lazy_tool_inspect")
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
