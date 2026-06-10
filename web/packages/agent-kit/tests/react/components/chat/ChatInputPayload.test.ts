import { describe, expect, it } from "vitest"
import { buildSubmitPayload } from "../../../../src/react/components/chat/ChatInput"

describe("buildSubmitPayload", () => {
  it("sends selected-context screenshots as image_url parts", () => {
    const imageUrl = "data:image/png;base64,AAA"
    const payload = buildSubmitPayload("请修改选中区域", [], [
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
})
