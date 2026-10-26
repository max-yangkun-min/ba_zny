import { QueryClient } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { sessionListQueryOptions } from "./session-list-query"

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0, gcTime: 0 } } })
}

describe("会话列表故障恢复", () => {
  it("503 后自动重试并恢复分页内容，覆盖全局关闭重试的配置", async () => {
    const queryClient = client()
    const page = { items: [{ id: "s1" }], total: 1 }
    const queryFn = vi.fn().mockRejectedValueOnce({ status: 503 }).mockResolvedValue(page)
    const result = await queryClient.fetchInfiniteQuery({
      ...sessionListQueryOptions,
      queryKey: ["sessions", "home-sidebar"],
      queryFn,
      initialPageParam: 0,
      getNextPageParam: () => undefined,
    })
    expect(result.pages).toEqual([page])
    expect(queryFn).toHaveBeenCalledTimes(2)
    queryClient.clear()
  })

  it.each([401, 403, 503])("持续 %i 时有限失败，服务恢复后可手动重试", async (status) => {
    const queryClient = client()
    const queryFn = vi.fn().mockRejectedValue({ status })
    const options = { ...sessionListQueryOptions, queryKey: ["chat-groups", "sessions", "g1"], queryFn }
    await expect(queryClient.fetchQuery(options)).rejects.toEqual({ status })
    expect(queryFn).toHaveBeenCalledTimes(status === 503 ? 3 : 1)
    queryFn.mockResolvedValue({ items: [{ id: "s1" }] })
    await expect(queryClient.fetchQuery(options)).resolves.toEqual({ items: [{ id: "s1" }] })
    queryClient.clear()
  })
})
