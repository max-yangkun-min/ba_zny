import { describe, expect, it } from "vitest"

import {
  chatErrorForDisplay,
  isHiddenInternalMessage,
  parseSkillMessage,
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

describe("parseSkillMessage", () => {
  it("reads consecutive 2610 prefixes and inline markers", () => {
    expect(parseSkillMessage("请使用 report skill 完成任务\r\n请先运行 blade hub skill use org/chart 加载技能，然后完成任务：\n<skill>report</skill>请画图")).toEqual({
      skills: [{ id: "report" }, { id: "org/chart" }],
      body: "请画图",
    })
    expect(parseSkillMessage("该技能尚未安装。请先运行 blade hub skill install org/chart 安装，再运行 blade hub skill use org/chart 加载，然后使用它完成任务")).toEqual({
      skills: [{ id: "org/chart" }],
      body: "",
    })
  })

  it("keeps literal skill tags inside inline code and backtick or tilde fences", () => {
    const code = [
      "`<skill>inline</skill>` and ``a ` <skill>inline-too</skill>``",
      "",
      "````xml",
      "<skill>fenced</skill>",
      "```",
      "<skill>still-fenced</skill>",
      "````",
      "",
      "~~~xml",
      "<skill>tilde</skill>",
    ].join("\n")
    expect(parseSkillMessage(`<skill>used</skill>${code}`)).toEqual({
      skills: [{ id: "used" }],
      body: code,
    })
  })

  it("consumes only the first prose mention for each reference", () => {
    const text = "`@周报` @周报，请保留 @周报 和 @org/report"
    expect(parseSkillMessage(text, [{ provider: "skill", id: "org/report", label: "周报" }])).toEqual({
      skills: [{ id: "org/report", label: "周报" }],
      body: "`@周报` ，请保留 @周报 和 @org/report",
    })
  })

  it("recognizes current mentions by their refs and preserves unrelated text", () => {
    const text = "@报表 (A) @chart，请发给 team@example.com"
    expect(parseSkillMessage(text)).toEqual({ skills: [], body: text })
    expect(parseSkillMessage(text, [
      { provider: "skill", id: "report", label: "报表 (A)" },
      { provider: "skill", id: "chart", label: "图表" },
    ])).toEqual({
      skills: [{ id: "report", label: "报表 (A)" }, { id: "chart", label: "图表" }],
      body: " ，请发给 team@example.com",
    })
  })
})
