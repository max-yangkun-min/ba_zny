import { describe, expect, it } from "vitest"

import { isHiddenInternalMessage } from "../src/schemas/message-utils"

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
})
