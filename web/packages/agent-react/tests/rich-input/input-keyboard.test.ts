import { describe, expect, it } from "vitest"
import {
  isImeCompositionKey,
  shouldHandleHistoryKey,
  shouldSubmitChatInput,
} from "../../src/rich-input/input-keyboard"

function key(
  overrides: Partial<Parameters<typeof shouldSubmitChatInput>[0]> = {},
) {
  return {
    key: "Enter",
    shiftKey: false,
    isComposing: false,
    ...overrides,
  }
}

describe("聊天输入键盘边界", () => {
  it("IME 合成期 Enter（含 keyCode 229）不提交", () => {
    expect(isImeCompositionKey(key({ isComposing: true }))).toBe(true)
    expect(isImeCompositionKey(key({ keyCode: 229 }))).toBe(true)
    expect(shouldSubmitChatInput(key({ isComposing: true }), false)).toBe(false)
    expect(shouldSubmitChatInput(key({ keyCode: 229 }), false)).toBe(false)
  })

  it("菜单打开时 Enter 不提交，Shift+Enter 也不提交", () => {
    expect(shouldSubmitChatInput(key(), true)).toBe(false)
    expect(shouldSubmitChatInput(key({ shiftKey: true }), false)).toBe(false)
    expect(shouldSubmitChatInput(key(), false)).toBe(true)
  })

  it("补全或菜单打开时方向键不进入历史导航", () => {
    expect(shouldHandleHistoryKey(key({ key: "ArrowUp" }), true)).toBe(false)
    expect(shouldHandleHistoryKey(key({ key: "ArrowDown" }), true)).toBe(false)
    expect(shouldHandleHistoryKey(key({ key: "ArrowUp" }), false)).toBe(true)
    expect(shouldHandleHistoryKey(key({ key: "ArrowUp", keyCode: 229 }), false)).toBe(false)
  })
})
