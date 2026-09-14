import { describe, expect, it } from "vitest"
import {
  clearEstimatedTokens,
  endStream,
  estimateTokenCount,
  readLiveTokensPerSecond,
  recordStreamTokens,
  takeEstimatedTokens,
  TokenSpeedWindow,
} from "./token-speed"

describe("estimateTokenCount", () => {
  it("中文按字估算，英文按字符数的四分之一", () => {
    // 10 个汉字 × 1.2 = 12
    expect(estimateTokenCount("你好世界一二三四五六")).toBe(12)
    // 8 个字母 ÷ 4 = 2
    expect(estimateTokenCount("abcdefgh")).toBe(2)
  })

  it("空白不计入", () => {
    expect(estimateTokenCount("a b c d")).toBe(estimateTokenCount("abcd"))
  })

  it("空串是 0", () => {
    expect(estimateTokenCount("")).toBe(0)
  })
})

describe("TokenSpeedWindow", () => {
  it("按实际跨度算，不按窗口长度算", () => {
    const window = new TokenSpeedWindow(1_000)
    // 200 token 产在 500ms 里 → 400 tok/s；若错除以固定 1s 会得 200。
    window.recordSpan(1_000, 1_500, 200)
    expect(window.tokensPerSecond(1_500)).toBeCloseTo(400, 0)
  })

  it("没有跨度信息的单批按一个采样粒度计", () => {
    // 开流初期拿不到"上一批"来算跨度，这类批按 MIN_SPAN_MS 计时间，
    // 不会除出一个上万的值，也不会因为读得早就被当成 0。
    const window = new TokenSpeedWindow(10_000)
    window.record(50, 1_000)
    expect(window.tokensPerSecond(1_200)).toBeCloseTo(500, 0)
  })

  it("窗口外的事件过期后不再计入", () => {
    const window = new TokenSpeedWindow(1_000)
    // 两批各 100 token，跨度都给 MIN_SPAN_MS（record 的 spanStart === time）。
    window.record(100, 1_000)
    window.record(100, 2_000)
    // 2_100 时第一批(1_000)已滑出窗口(起点 1_100)，只剩第二批的 100 token
    // 摊在 100ms 上 → 1000 tok/s。
    expect(window.tokensPerSecond(2_100)).toBeCloseTo(1_000, 0)
    expect(window.tokensPerSecond(3_500)).toBe(0)
  })

  it("停顿后一次性 flush 时把停顿计入分母", () => {
    // 生产路径一批只记一次，所以跨度必须由 `recordSpan` 显式给出。原先靠
    // "同一时间戳上凑够两个事件"来猜停顿，一批一笔时永远猜不到，那一大批
    // 500 token 就只会除以 MIN_SPAN_MS，刷出上万 tok/s。
    const window = new TokenSpeedWindow(10_000)
    // 5s 停顿后一次送来 500 token，跨度就是这段停顿。
    window.recordSpan(1_000, 6_000, 500)
    // 整段都在窗口内，按自己的跨度算 → 500 / 5s = 100 tok/s。
    expect(window.tokensPerSecond(6_000)).toBeCloseTo(100, 0)
  })

  it("批的产出时间横跨窗口边界时，分子分母都只算窗口内那部分", () => {
    // 这是 Codex 指出的口径错误：旧写法"分子全额、分母夹到窗口起点"会把
    // 一批 240 token 覆盖 3s 停顿的情况算成 240 tok/s，而真实是 80。
    // 窗口 1s、批跨度 6s：窗口内只占 1/6。
    const window = new TokenSpeedWindow(1_000)
    window.recordSpan(0, 6_000, 600)
    // 分子 600 × (1s/6s) = 100 token，分母 1s → 100 tok/s。
    expect(window.tokensPerSecond(6_000)).toBeCloseTo(100, 0)
  })

  it("批的 token 按窗口内的时间占比折算，不把窗口外的算成已产出", () => {
    // Codex 指出：旧写法是"分子全额保留、分母夹到窗口起点"，一批 240 token
    // 覆盖 3s 停顿、窗口 1s 时算成 240 tok/s，真实是 80。分子分母都按交集。
    const window = new TokenSpeedWindow(1_000)
    // 6s 里产出 600 token，窗口只覆盖最后 1s → 窗口内 100 token / 1s。
    window.recordSpan(0, 6_000, 600)
    expect(window.tokensPerSecond(6_000)).toBeCloseTo(100, 0)
  })

  it("空窗口返回 0", () => {
    expect(new TokenSpeedWindow().tokensPerSecond(1_000)).toBe(0)
  })

  it("prune 丢掉窗口外事件后结果不变", () => {
    const window = new TokenSpeedWindow(1_000)
    window.record(100, 1_000)
    window.record(100, 2_000)
    window.prune(2_100)
    // 1_000 那批已过期被丢掉，2_000 那批仍在窗口内，读数与不 prune 时一致。
    expect(window.tokensPerSecond(2_100)).toBeCloseTo(1_000, 0)
  })
})

describe("会话级实时窗口", () => {
  it("未开始的会话没有实时值", () => {
    expect(readLiveTokensPerSecond("none", Date.now())).toBeNull()
  })

  it("记录后能读到速度，结束后清空", () => {
    const now = Date.now()
    recordStreamTokens("session-a", "root", 100, now)
    expect(readLiveTokensPerSecond("session-a", now + 1_000)).toBeGreaterThan(0)
    endStream("session-a")
    expect(readLiveTokensPerSecond("session-a", now + 1_000)).toBeNull()
  })

  it("会话之间互不串数据", () => {
    const now = Date.now()
    recordStreamTokens("session-b", "root", 100, now)
    expect(readLiveTokensPerSecond("session-c", now)).toBeNull()
    endStream("session-b")
  })
})

describe("流式速度不应取决于分片边界", () => {
  it("逐字符估完再相加会把拉丁文算成 0，必须先拼接再估", () => {
    // provider 逐字符吐拉丁文时，每个片段的商是 0.25、四舍五入成 0，
    // 8 个单字符片段"逐个估再相加"得到 0；把 "abcdefgh" 当一整段是 2。
    // 事件处理器必须先按类型拼接再估，否则显示的速度取决于分片边界。
    const chars = "abcdefgh".split("")
    const perFragment = chars.reduce((sum, ch) => sum + estimateTokenCount(ch), 0)
    expect(perFragment).toBe(0)
    expect(estimateTokenCount("abcdefgh")).toBe(2)
  })
})

describe("跨批次累计零头", () => {
  it("多个小批量的累计等于把文本连起来估一次", () => {
    // 先取整再相加会让结果取决于分片边界：拉丁文 4 字符 ≈ 1 token，
    // 每批 2 字符是 0.5，各自取整后 4 批都记 0；连起来 8 字符是 2。
    let accumulated = 0
    for (let index = 0; index < 4; index += 1) {
      accumulated += takeEstimatedTokens("k-carry-basic", "ab")
    }
    expect(accumulated).toBe(estimateTokenCount("abababab"))
    clearEstimatedTokens("k-carry-basic")
  })

  it("零头按 key 分开，不会被别的 key 或别的会话吃掉", () => {
    // 一个标签页可以同时开着多个会话；混在一起会把 A 的零头算到 B 头上，
    // 清理时也会互相误删。
    takeEstimatedTokens("session-a\u0001content", "ab")
    expect(takeEstimatedTokens("session-b\u0001content", "ab")).toBe(0)
    // A 自己的零头还在，凑齐第二批就到 1。
    expect(takeEstimatedTokens("session-a\u0001content", "ab")).toBe(1)
    clearEstimatedTokens("session-a\u0001content")
    clearEstimatedTokens("session-b\u0001content")
  })

  it("清理只影响给定的 key", () => {
    takeEstimatedTokens("keep-me", "ab")
    takeEstimatedTokens("drop-me", "ab")
    clearEstimatedTokens("drop-me")
    // drop-me 清干净了：再来两批才够 1。
    expect(takeEstimatedTokens("drop-me", "ab")).toBe(0)
    // keep-me 的零头没被动过，下一批就到 1。
    expect(takeEstimatedTokens("keep-me", "ab")).toBe(1)
    clearEstimatedTokens("keep-me")
    clearEstimatedTokens("drop-me")
  })
})

describe("一轮结束要清掉零头", () => {
  it("endStream 清掉该会话所有类型的零头，别人不受影响", () => {
    // "流结束"有好几条路径（终态 turn:events、native 的 chat:end、删会话、
    // reset）。清理只做在其中一条上，零头就会跨轮存活、被算进下一轮。
    takeEstimatedTokens("s-end\u0001content", "ab")
    takeEstimatedTokens("s-end\u0001thinking", "ab")
    takeEstimatedTokens("s-other\u0001content", "ab")

    endStream("s-end")

    // s-end 的零头没了：再来两批才够 1。
    expect(takeEstimatedTokens("s-end\u0001content", "ab")).toBe(0)
    expect(takeEstimatedTokens("s-end\u0001thinking", "ab")).toBe(0)
    // 别的会话的零头还在，下一批就到 1。
    expect(takeEstimatedTokens("s-other\u0001content", "ab")).toBe(1)

    endStream("s-other")
  })
})
