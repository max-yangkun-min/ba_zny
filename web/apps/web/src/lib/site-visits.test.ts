import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ record: vi.fn(), summary: vi.fn() }))

vi.mock("@/agent", () => ({
  getBootstrappedClient: () => ({ siteVisits: { record: mocks.record, summary: mocks.summary } }),
}))

/** 超过宽限窗即可，让"停留后被计一次"的断言与具体常量无关。 */
const PAST_GRACE_MS = 5000

function snapshot(asOf: string, todayPv: number) {
  return {
    date: "2026-09-10",
    timezone: "Asia/Shanghai",
    today_uv: 3,
    today_pv: todayPv,
    total_pv: 300,
    as_of: asOf,
  }
}

/**
 * 每个用例都重新加载模块：`site-visits` 里有"上一次路径"、待计页面和跳板标记
 * 这些模块级状态，静态 import 无法把它们重置回初始值，用例之间会互相污染。
 */
async function loadModule() {
  vi.resetModules()
  return await import("./site-visits")
}

beforeEach(() => {
  vi.useFakeTimers()
  mocks.record.mockReset()
  mocks.summary.mockReset()
  mocks.record.mockResolvedValue(snapshot("2026-09-10T08:00:00Z", 45))
  mocks.summary.mockResolvedValue(snapshot("2026-09-10T08:00:00Z", 45))
})

afterEach(() => {
  vi.useRealTimers()
})

describe("计入访问的落地页清单", () => {
  it("产品页面、分享页计入；跳板页、调试页、404 与接口不计入", async () => {
    const { isCountedPage } = await loadModule()

    for (const path of [
      "/chat",
      "/chat/",
      "/chat/2026-0907-1022-dgg6gfb1",
      "/chat/groups/86",
      "/sessions",
      "/skills",
      "/knowledge/kb-1",
      "/projects/templates/acme/demo",
      "/p/86/chat/s1",
      "/p/86/files",
      "/studio/prod_solution",
      "/admin",
      "/sol/app-dev",
      "/sol/app-dev/new",
      "/sol/app-dev/sess/s1",
      "/elite-design/s1",
      "/p/86/elite-design/s1",
      "/app-mirror/s1",
      "/share/share-token",
    ]) {
      expect(isCountedPage(path), path).toBe(true)
    }

    for (const path of [
      // 重定向与创建跳板（落地页在清单里，中间这一跳不计）
      "/",
      "/studio",
      "/studio/unknown-tab",
      "/history",
      "/p/86/service",
      "/p/86/services",
      "/agent-board/86/chat/s1",
      "/open-solution",
      // 旧名分组路由已改成重定向，只算落地页那一次
      "/chat/projects/86",
      "/open-solution/app-dev",
      "/sess/s1/replay/new",
      "/sol/app-dev/sess/s1/replay/new",
      // 内部调试页
      "/chat-dev",
      "/plan-dev",
      "/debug/s1",
      // 404 与接口
      "/debug",
      "/not-a-page",
      "/p/86/git/extra",
      "/api/site-visits",
      "/settings/unknown",
    ]) {
      expect(isCountedPage(path), path).toBe(false)
    }
  })

  it("统计条只在 Chat 的三个入口展示", async () => {
    const { showsSiteVisits } = await loadModule()

    for (const path of ["/chat", "/chat/s1", "/chat/groups/86"]) {
      expect(showsSiteVisits(path), path).toBe(true)
    }
    for (const path of ["/skills", "/sol/app-dev/sess/s1", "/p/86/chat/s1"]) {
      expect(showsSiteVisits(path), path).toBe(false)
    }
  })
})

describe("页面访问上报", () => {
  it("同一路径的连续通知只计一次，宽限窗到期后才发出", async () => {
    const { reportPageView } = await loadModule()

    reportPageView("/chat")
    // 严格模式的 effect 重放与路由内部的重复通知都不是新的访问。
    reportPageView("/chat")
    expect(mocks.record).not.toHaveBeenCalled()

    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(1)
  })

  it("继续导航时立刻补计上一页：A → B → A 是三次访问", async () => {
    const { reportPageView } = await loadModule()

    reportPageView("/chat")
    reportPageView("/skills")
    expect(mocks.record).toHaveBeenCalledTimes(1)

    reportPageView("/chat")
    expect(mocks.record).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(3)
  })

  it("不计入的页面同样推进上一次路径，从调试页回到 /chat 仍算一次访问", async () => {
    const { reportPageView } = await loadModule()

    reportPageView("/chat")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(1)

    reportPageView("/debug/s1")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(1)

    reportPageView("/chat")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(2)
  })

  it("被标记为中间页的路径不计，只计最终落地页", async () => {
    const { markHopNavigation, reportPageView } = await loadModule()

    // 草稿会话地址被自动改写成项目会话地址：只发一次 PV。
    reportPageView("/sol/app-dev/sess/s1")
    markHopNavigation("/sol/app-dev/sess/s1")
    reportPageView("/p/86/chat/s1")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(1)

    // 会话地址被改写成 /sol/... 的规范地址：同样只发一次。
    reportPageView("/chat/s2")
    markHopNavigation("/chat/s2")
    reportPageView("/sol/app-dev/sess/s2")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(2)
  })

  it("跳板标记早于页面登记（子组件 effect 先于父组件）时同样不计中间页", async () => {
    const { markHopNavigation, reportPageView } = await loadModule()

    // 桥接组件在父组件的观察入口之前就判定了要改写：中间路径根本没被登记，
    // 也不能计；只有最终落地页计一次。
    markHopNavigation("/chat/s3")
    reportPageView("/chat/s3")
    expect(mocks.record).not.toHaveBeenCalled()

    reportPageView("/sol/app-dev/sess/s3")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(1)
  })

  it("跳板标记只影响紧接着的一次路径变化", async () => {
    const { markHopNavigation, reportPageView } = await loadModule()

    reportPageView("/chat")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(1)

    // 宽限窗已过，这一页早已计过，迟到的标记不再回撤任何计数。
    markHopNavigation("/chat")
    reportPageView("/skills")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    expect(mocks.record).toHaveBeenCalledTimes(2)
  })

  it("上报返回的快照直接进入共享状态，上报失败也不抛错", async () => {
    const { reportPageView, useSiteVisitsStore } = await loadModule()
    mocks.record.mockResolvedValueOnce(snapshot("2026-09-10T08:00:00Z", 45))
    reportPageView("/chat")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    await vi.waitFor(() => {
      expect(useSiteVisitsStore.getState().summary?.today_pv).toBe(45)
    })

    mocks.record.mockRejectedValueOnce(new Error("503"))
    reportPageView("/skills")
    vi.advanceTimersByTime(PAST_GRACE_MS)
    await vi.waitFor(() => {
      expect(mocks.record).toHaveBeenCalledTimes(2)
    })
    expect(useSiteVisitsStore.getState().summary?.today_pv).toBe(45)
  })
})

describe("只读刷新", () => {
  it("不增加计数，首次失败保持隐藏，之后失败保留上一次成功值", async () => {
    const { refreshSiteVisits, useSiteVisitsStore } = await loadModule()

    mocks.summary.mockRejectedValueOnce(new Error("503"))
    await refreshSiteVisits()
    expect(useSiteVisitsStore.getState().summary).toBeNull()
    expect(mocks.record).not.toHaveBeenCalled()

    mocks.summary.mockResolvedValueOnce(snapshot("2026-09-10T08:00:00Z", 45))
    await refreshSiteVisits()
    expect(useSiteVisitsStore.getState().summary?.today_pv).toBe(45)

    mocks.summary.mockRejectedValueOnce(new Error("503"))
    await refreshSiteVisits()
    expect(useSiteVisitsStore.getState().summary?.today_pv).toBe(45)
    expect(mocks.record).not.toHaveBeenCalled()
  })

  it("乱序到达的旧快照不覆盖新快照", async () => {
    const { refreshSiteVisits, useSiteVisitsStore } = await loadModule()

    mocks.summary.mockResolvedValueOnce(snapshot("2026-09-10T08:00:00Z", 45))
    await refreshSiteVisits()
    mocks.summary.mockResolvedValueOnce(snapshot("2026-09-10T07:59:00Z", 40))
    await refreshSiteVisits()
    expect(useSiteVisitsStore.getState().summary?.today_pv).toBe(45)

    mocks.summary.mockResolvedValueOnce(snapshot("2026-09-10T08:01:00Z", 48))
    await refreshSiteVisits()
    expect(useSiteVisitsStore.getState().summary?.today_pv).toBe(48)
  })
})
