import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const queryState = vi.hoisted(() => ({ data: undefined as unknown, isPending: false, isError: false, isFetching: false, refetch: vi.fn() }))
const useQueryMock = vi.hoisted(() => vi.fn(() => queryState))
const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@tanstack/react-query", () => ({ useQuery: useQueryMock }))
vi.mock("@/agent/api/client", () => ({ apiFetch: apiFetchMock }))
vi.mock("wouter", () => ({ useSearch: () => "range=90d&bucket=week", useLocation: () => ["/admin", vi.fn()] }))

import { AdminTrendsPage } from "./AdminTrendsPage"

beforeEach(() => { queryState.data = undefined; queryState.isPending = false; queryState.isError = false; queryState.isFetching = false; queryState.refetch.mockReset(); useQueryMock.mockClear(); apiFetchMock.mockReset() })

describe("管理员趋势页面", () => {
  it("消费单个趋势聚合接口并关闭自动轮询", async () => {
    queryState.data = { data: { series: [] }, cache: { age_s: 0 } }
    renderToStaticMarkup(<AdminTrendsPage />)
    const options = (useQueryMock.mock.calls as unknown as Array<[{ queryFn: () => Promise<unknown>; staleTime: number; refetchOnWindowFocus: boolean }]>)[0]?.[0]
    expect(options).toBeDefined()
    if (!options) return
    expect(options.staleTime).toBe(300_000)
    expect(options.refetchOnWindowFocus).toBe(false)
    await options.queryFn()
    expect(apiFetchMock).toHaveBeenCalledWith("/api/admin/dashboard/trends?range=90d&bucket=week")
  })

  it("无数据时提供可理解的空态", () => {
    queryState.data = { data: { series: [] }, cache: { age_s: 0 } }
    expect(renderToStaticMarkup(<AdminTrendsPage />)).toContain("还没有会话数据")
  })
})
