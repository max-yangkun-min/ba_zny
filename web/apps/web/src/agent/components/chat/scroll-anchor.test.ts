import { describe, expect, it } from "vitest"
import {
  NEW_TURN_SCROLL_DURATION_MS,
  calculateAnchoredScrollTop,
  calculateAnimatedScrollTop,
  calculateStickyAwareMargin,
  calculateTrailingSpacerHeight,
  resolveNewUserMessageKey,
  shouldAnimateNewTurnScroll,
  shouldHandOverToFollow,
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

  it("空白不会收到把当前滚动位置挤出可滚动范围", () => {
    // 内容高 1200、视口 600，最多滚到 600；当前已经滚到 700，
    // 空白至少要留 100，否则浏览器会把页面拽回去。
    expect(
      calculateTrailingSpacerHeight({
        targetScrollTop: 0,
        scrollHeight: 1200,
        clientHeight: 600,
        currentScrollTop: 700,
      }),
    ).toBe(100)
  })

  it("空白收完时按用户所在位置决定要不要交还跟随", () => {
    // 还停在顶置位置：交还，让回复继续跟随到底
    expect(
      shouldHandOverToFollow({ currentScrollTop: 760, targetScrollTop: 760 }),
    ).toBe(true)
    // 落位取整带来的小误差不算“用户翻上去了”
    expect(
      shouldHandOverToFollow({ currentScrollTop: 748, targetScrollTop: 760 }),
    ).toBe(true)
    // 自己往下滚过：本来就想跟随
    expect(
      shouldHandOverToFollow({ currentScrollTop: 900, targetScrollTop: 760 }),
    ).toBe(true)
    // 自己往上翻去看前文：不打扰，也不把人拽到底部
    expect(
      shouldHandOverToFollow({ currentScrollTop: 400, targetScrollTop: 760 }),
    ).toBe(false)
  })

  it("只在距离适中且用户未关闭动效时播放滚动动画", () => {
    const base = { fromScrollTop: 0, clientHeight: 600 }
    expect(shouldAnimateNewTurnScroll({ ...base, targetScrollTop: 400 })).toBe(true)
    // 距离太小，看不出动画
    expect(shouldAnimateNewTurnScroll({ ...base, targetScrollTop: 4 })).toBe(false)
    // 距离超过 3 屏，滚过去只会晕
    expect(shouldAnimateNewTurnScroll({ ...base, targetScrollTop: 2400 })).toBe(false)
    expect(
      shouldAnimateNewTurnScroll({
        ...base,
        targetScrollTop: 400,
        prefersReducedMotion: true,
      }),
    ).toBe(false)
  })

  it("按缓出曲线推进滚动位置，到时间落在目标上", () => {
    const base = { fromScrollTop: 100, targetScrollTop: 900 }
    expect(calculateAnimatedScrollTop({ ...base, elapsedMs: 0 })).toBe(100)
    expect(
      calculateAnimatedScrollTop({ ...base, elapsedMs: NEW_TURN_SCROLL_DURATION_MS }),
    ).toBe(900)
    expect(
      calculateAnimatedScrollTop({ ...base, elapsedMs: NEW_TURN_SCROLL_DURATION_MS * 2 }),
    ).toBe(900)
    // 缓出：前半程已经走过一大半路程
    const half = calculateAnimatedScrollTop({
      ...base,
      elapsedMs: NEW_TURN_SCROLL_DURATION_MS / 2,
    })
    expect(half).toBeGreaterThan(500)
    expect(half).toBeLessThan(900)
  })

  it("仅将真实发送序号或乐观用户消息识别为新发言", () => {
    expect(resolveNewUserMessageKey({ requestedKey: 2, latestEntryId: "turn-2" })).toBe(2)
    expect(resolveNewUserMessageKey({ requestedKey: 0, latestEntryId: "local-user-request-1" })).toBe(1)
    expect(resolveNewUserMessageKey({ requestedKey: 0, latestEntryId: "history-turn-1" })).toBe(0)
  })
})
