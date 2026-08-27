import { describe, expect, it } from "vitest"

import {
  chatErrorForDisplay,
  isHiddenInternalMessage,
} from "../src/schemas/message-utils"

describe("chatErrorForDisplay", () => {
  it("keeps actionable business errors", () => {
    expect(chatErrorForDisplay("模型“local/model”当前不可用，请重新选择")).toBe(
      "模型“local/model”当前不可用，请重新选择",
    )
  })

  it("hides ordinary diagnostics but keeps developer details", () => {
    const diagnostics = [
      "ENOENT: /root/private/workspace/secret.txt",
      "[Errno 2] No such file or directory: '/app/workspace/private.txt'",
      "[Errno 111] Connection refused",
      "read ECONNRESET",
      "connect ETIMEDOUT 10.0.0.1:443",
    ]

    for (const diagnostic of diagnostics) {
      expect(chatErrorForDisplay(diagnostic)).toBe("消息发送失败，请重试。")
      expect(chatErrorForDisplay(diagnostic, true)).toBe(diagnostic)
    }
  })

  it("keeps useful upstream errors that do not expose diagnostics", () => {
    expect(chatErrorForDisplay("最终请求断开")).toBe("最终请求断开")
    expect(chatErrorForDisplay("工具调用超过 1 轮")).toBe("工具调用超过 1 轮")
    expect(chatErrorForDisplay("证书校验失败：证书无效或已过期")).toBe(
      "证书校验失败：证书无效或已过期",
    )
  })

  it("keeps curated business copy while hiding its diagnostic suffix", () => {
    const sandboxError =
      "沙盒运行环境暂时不可用，请稍后重试。\n\n错误详情：ENOENT: /root/private/workspace"
    const modelError =
      "模型服务暂时不可用，请检查模型配置后重试。\n\n错误详情：ENOENT: /root/private/model"

    expect(chatErrorForDisplay(sandboxError)).toBe("沙盒运行环境暂时不可用，请稍后重试。")
    expect(chatErrorForDisplay(modelError)).toBe(
      "模型服务暂时不可用，请检查模型配置后重试。",
    )
    expect(chatErrorForDisplay(sandboxError, true)).toBe(sandboxError)
    expect(chatErrorForDisplay(modelError, true)).toBe(modelError)
  })
})

describe("isHiddenInternalMessage", () => {
  it("hides complete system notification envelopes", () => {
    expect(
      isHiddenInternalMessage({
        role: "user",
        content: "<system-notification>\n看板任务已完成\n</system-notification>",
      }),
    ).toBe(true)
  })

  it("keeps ordinary user messages mentioning system notifications", () => {
    expect(
      isHiddenInternalMessage({
        role: "user",
        content: "这里没有隐藏 system notification",
      }),
    ).toBe(false)
    expect(
      isHiddenInternalMessage({
        role: "user",
        content: "[system-notification] 是什么意思？",
      }),
    ).toBe(false)
  })

  it("can preserve legacy fork context for developer diagnostics", () => {
    const content = [
      "父智能体在派生你之前已经完成了一些操作。",
      "可通过 `read_file` 读取。",
      "# 你的任务",
    ].join("\n")

    expect(isHiddenInternalMessage({ role: "user", content })).toBe(true)
    expect(
      isHiddenInternalMessage(
        { role: "user", content },
        { includeLegacyForkContext: false },
      ),
    ).toBe(false)
  })
})
