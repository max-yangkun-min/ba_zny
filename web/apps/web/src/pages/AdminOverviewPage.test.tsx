import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const queryState = vi.hoisted(() => ({
  data: undefined as unknown,
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}))
const useQueryMock = vi.hoisted(() => vi.fn(() => queryState))
const apiFetchMock = vi.hoisted(() => vi.fn())

vi.mock("@tanstack/react-query", () => ({ useQuery: useQueryMock }))
vi.mock("@/agent/api/client", () => ({ apiFetch: apiFetchMock }))

import {
  AdminOverviewPage,
  type AdminOverviewResponse,
  OverviewContent,
} from "./AdminOverviewPage"

const response: AdminOverviewResponse = {
  generated_at: "2026-09-03T01:02:03+00:00",
  tz: "Asia/Shanghai",
  data_delay_s: 0,
  cache: { hit: false, age_s: 0 },
  degraded: false,
  unavailable: [],
  data: {
    range: "7d",
    period: { from: "2026-08-27T01:02:03+00:00", to: "2026-09-03T01:02:03+00:00" },
    sessions_total: 1200,
    sessions_created: 81,
    sessions_created_today: 9,
    sessions_active: 3,
    sessions_completed: 70,
    sessions_failed: 2,
    sessions_interrupted: 9,
    llm_calls: 4567,
    llm_errors: 12,
    llm_error_rate: 0.0026,
    active_users: 18,
  },
  definitions: {
    sessions_total: "数据库中已有的会话总数",
    sessions_active: "当前 status 为 created 或 running 的会话数",
    sessions_created: "所选范围内新建的会话数",
    active_users: "所选范围内至少完成一次 LLM 调用的去重用户数",
    llm_error_rate: "LLM 错误调用占比",
  },
}

beforeEach(() => {
  queryState.data = undefined
  queryState.isPending = false
  queryState.isError = false
  queryState.isFetching = false
  queryState.refetch.mockReset()
  useQueryMock.mockClear()
  apiFetchMock.mockReset()
})

describe("管理员总览页面", () => {
  it("只通过一个聚合接口加载，并使用统一低频刷新", async () => {
    queryState.data = response
    renderToStaticMarkup(<AdminOverviewPage />)

    const calls = useQueryMock.mock.calls as unknown as Array<[
      {
      refetchInterval: number
      refetchIntervalInBackground: boolean
      queryFn: () => Promise<AdminOverviewResponse>
      },
    ]>
    const options = calls[0]?.[0]
    expect(options).toBeDefined()
    if (!options) return
    expect(options.refetchInterval).toBe(60_000)
    expect(options.refetchIntervalInBackground).toBe(false)

    await options.queryFn()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(apiFetchMock).toHaveBeenCalledWith("/api/admin/dashboard/summary?range=7d")
  })

  it("展示指标、健康和异常摘要", () => {
    const html = renderToStaticMarkup(<OverviewContent response={response} />)

    expect(html).toContain("会话总量")
    expect(html).toContain("1,200")
    expect(html).toContain("数据采集正常")
    expect(html).toContain("异常摘要")
    expect(html).toContain("LLM 错误")
  })

  it("首屏加载时展示与内容区对应的骨架", () => {
    queryState.isPending = true

    const html = renderToStaticMarkup(<AdminOverviewPage />)

    expect(html).toContain("正在加载总览")
    expect(html).not.toContain("总览数据加载失败")
  })

  it("无活动时展示空态", () => {
    const emptyResponse = {
      ...response,
      data: {
        ...response.data,
        sessions_created: 0,
        sessions_completed: 0,
        sessions_failed: 0,
        sessions_interrupted: 0,
        llm_calls: 0,
        llm_errors: 0,
        llm_error_rate: null,
        active_users: 0,
      },
    }

    expect(renderToStaticMarkup(<OverviewContent response={emptyResponse} />)).toContain(
      "所选范围内暂无活动数据",
    )
  })

  it("异常数据部分不可用时不显示无异常结论", () => {
    const partialResponse = {
      ...response,
      degraded: true,
      unavailable: ["sessions_failed"],
      data: { ...response.data, sessions_failed: null, llm_errors: 0 },
    }

    const html = renderToStaticMarkup(<OverviewContent response={partialResponse} />)

    expect(html).toContain("部分异常指标暂不可用")
    expect(html).not.toContain("没有失败、中断或 LLM 错误记录")
  })

  it("加载失败时提供重试入口", () => {
    queryState.isError = true

    const html = renderToStaticMarkup(<AdminOverviewPage />)

    expect(html).toContain("总览数据加载失败")
    expect(html).toContain("重新加载")
  })

  it("刷新失败时保留最近一次成功数据", () => {
    queryState.data = response
    queryState.isError = true

    const html = renderToStaticMarkup(<AdminOverviewPage />)

    expect(html).toContain("刷新失败，仍显示上次成功数据")
    expect(html).toContain("1,200")
  })
})
