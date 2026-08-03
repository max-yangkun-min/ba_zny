import { describe, expect, it } from "vitest"
import {
  calculateAnchoredScrollTop,
  calculateStickyAwareMargin,
  calculateTrailingSpacerHeight,
  resolveNewUserMessageKey,
} from "./scroll-anchor"

describe("聊天消息滚动锚点", () => {
  it("将目标消息放到容器顶部并保留间距", () => {
    expect(
      calculateAnchoredScrollTop({
        scrollTop: 420,
        containerTop: 100,
        targetTop: 180,
      }),
    ).toBe(476)
  })

  it("将顶部生成状态条的实际高度和间距计入偏移", () => {
    expect(calculateStickyAwareMargin(66, 16)).toBe(106)
    expect(calculateStickyAwareMargin()).toBe(24)
  })

  it("为无法滚到顶部的新消息补足尾部空白", () => {
    expect(
      calculateTrailingSpacerHeight({
        targetScrollTop: 760,
        scrollHeight: 1200,
        clientHeight: 600,
      }),
    ).toBe(160)
  })

  it("内容高度足够时不增加空白", () => {
    expect(
      calculateTrailingSpacerHeight({
        targetScrollTop: 560,
        scrollHeight: 1400,
        clientHeight: 600,
      }),
    ).toBe(0)
  })

  it("仅将真实发送序号或乐观用户消息识别为新发言", () => {
    expect(resolveNewUserMessageKey({ requestedKey: 2, latestEntryId: "turn-2" })).toBe(2)
    expect(resolveNewUserMessageKey({ requestedKey: 0, latestEntryId: "local-user-request-1" })).toBe(1)
    expect(resolveNewUserMessageKey({ requestedKey: 0, latestEntryId: "history-turn-1" })).toBe(0)
  })
})
