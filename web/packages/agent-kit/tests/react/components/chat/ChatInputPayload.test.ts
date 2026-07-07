import { describe, expect, it } from "vitest"
import { buildSubmitPayload } from "../../../../src/react/components/chat/ChatInput"

describe("buildSubmitPayload", () => {
  it("sends selected-context screenshots as image_url parts", async () => {
    const imageUrl = "data:image/png;base64,AAA"
    const payload = await buildSubmitPayload("请修改选中区域", [], [
      {
        label: "HTML 选中项：按钮「提交」",
        content: "这是用户选中的 HTML 内容。",
        imageUrl,
      },
    ])

    expect(payload).toEqual([
      {
        type: "text",
        text: "[上下文: HTML 选中项：按钮「提交」]\n这是用户选中的 HTML 内容。",
      },
      {
        type: "image_url",
        image_url: { url: imageUrl },
      },
      {
        type: "text",
        text: "请修改选中区域",
      },
    ])
  })

  it("awaits async send hooks before returning the payload", async () => {
    const order: string[] = []
    const payload = await buildSubmitPayload("继续处理", [], [], async (content) => {
      order.push("hook:start")
      await Promise.resolve()
      order.push("hook:end")
      return content
    })

    expect(payload).toBe("继续处理")
    expect(order).toEqual(["hook:start", "hook:end"])
  })
})
