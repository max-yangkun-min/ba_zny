// @vitest-environment jsdom

import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionInfo } from "../schemas/session"
import * as sessionsApi from "../api/sessions"

vi.hoisted(() => {
  // session-cache 间接拉到 ui-store 的系统主题监听，jsdom 默认没有 matchMedia。
  if (typeof window !== "undefined" && !window.matchMedia) {
    // biome-ignore lint/suspicious/noExplicitAny: 测试用的最小 stub，不需要完整类型
    ;(window as any).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })
  }
})

import { registerCreatedSession } from "./session-actions"
import {
  deleteSessionEverywhere,
  fetchSessionDetail,
  fetchSessionDetailForHub,
  patchSessionCaches,
  reconcileSidebarSessionPage,
  rememberCreatedSessionListRefresh,
  upsertKnownSession,
  upsertSessionDetail,
} from "./session-cache"

function session(overrides: Partial<SessionInfo>): SessionInfo {
  return {
    id: "sess-1",
    intent: "",
    status: "created",
    created_at: "2026-08-18T00:00:00Z",
    updated_at: "2026-08-18T00:00:00Z",
    ...overrides,
  }
}

type Pages = { pages: Array<{ items: SessionInfo[] }>; pageParams: number[] }

let queryClient: QueryClient

beforeEach(() => {
  queryClient = new QueryClient()
  ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
})

afterEach(() => {
  vi.restoreAllMocks()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

describe("会话请求与实时事件的合并", () => {
  const oldDetail = session({
    intent: "旧标题",
    pinned_at: "2026-08-18T00:00:00Z",
    model: "旧模型",
    workspace_path: "/workspace",
  })
  const oldPage = { items: [oldDetail], total: 1, limit: 30, offset: 0 }
  const detailKey = ["sessions", oldDetail.id, "detail"]

  it("慢详情与分页响应保留被 21 次状态更新隔开的标题和显式清空字段", async () => {
    const response = deferred<SessionInfo>()
    const page = deferred<typeof oldPage>()
    vi.spyOn(sessionsApi, "getSession").mockReturnValue(response.promise)
    upsertSessionDetail(oldDetail)
    const detailRequest = fetchSessionDetail(oldDetail.id)
    const listRequest = reconcileSidebarSessionPage(page.promise)

    patchSessionCaches(oldDetail.id, { intent: "新标题", pinned_at: null, model: undefined })
    for (let i = 0; i < 21; i += 1) {
      patchSessionCaches(oldDetail.id, { status: i % 2 === 0 ? "running" : "waiting_for_input" })
    }
    const updatedAt = queryClient.getQueryData<SessionInfo>(detailKey)?.updated_at
    expect(updatedAt).not.toBe(oldDetail.updated_at)
    response.resolve(oldDetail)
    page.resolve(oldPage)

    for (const result of [await detailRequest, (await listRequest).items[0]]) {
      expect(result).toMatchObject({
        intent: "新标题",
        status: "running",
        pinned_at: null,
        workspace_path: "/workspace",
        updated_at: updatedAt,
      })
      expect(result).toHaveProperty("model", undefined)
    }
    expect(await fetchSessionDetailForHub(oldDetail.id, { fresh: false })).toMatchObject({ intent: "新标题" })
  })

  it("账号切换后拒绝旧详情和列表响应，同 ID 的新请求只应用新账号的事件", async () => {
    const previousClient = queryClient
    const response = deferred<SessionInfo>()
    const page = deferred<typeof oldPage>()
    vi.spyOn(sessionsApi, "getSession").mockReturnValue(response.promise)
    const detailRequest = fetchSessionDetail(oldDetail.id)
    const listRequest = reconcileSidebarSessionPage(page.promise)
    patchSessionCaches(oldDetail.id, { intent: "上一账号的标题" })

    queryClient = new QueryClient()
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
    const nextRequest = reconcileSidebarSessionPage(page.promise)
    patchSessionCaches(oldDetail.id, { status: "running" })
    response.resolve(oldDetail)
    page.resolve(oldPage)

    await expect(detailRequest).rejects.toMatchObject({ name: "AbortError" })
    await expect(listRequest).rejects.toMatchObject({ name: "AbortError" })
    expect(await nextRequest).toMatchObject({ items: [{ intent: oldDetail.intent, status: "running" }] })
    expect(previousClient.getQueryData(detailKey)).toBeUndefined()
    expect(queryClient.getQueryData(detailKey)).toBeUndefined()
  })

  it("删除后拦截旧 Hub 详情和分页中的已删行，保留分页元数据和其他行", async () => {
    const response = deferred<SessionInfo>()
    const page = deferred<typeof oldPage>()
    const other = session({ id: "other" })
    const stalePage = { ...oldPage, items: [oldDetail, other], total: 2 }
    vi.spyOn(sessionsApi, "getSession").mockReturnValue(response.promise)
    vi.spyOn(sessionsApi, "deleteSession").mockResolvedValue({ deleted: true })
    upsertSessionDetail(oldDetail)
    const detailRequest = fetchSessionDetailForHub(oldDetail.id, { fresh: true })
    const listRequest = reconcileSidebarSessionPage(page.promise)
    patchSessionCaches(oldDetail.id, { intent: "删除前的标题" })
    await deleteSessionEverywhere(oldDetail.id)
    response.resolve(oldDetail)
    page.resolve(stalePage)

    await expect(detailRequest).rejects.toMatchObject({ name: "AbortError" })
    expect(await listRequest).toEqual({ ...stalePage, items: [other] })
    expect(queryClient.getQueryData(detailKey)).toBeUndefined()
  })
})

describe("按事件就地改写会话列表缓存", () => {
  const listKey = ["sessions", "home-sidebar", "user-1"]
  const groupKey = ["chat-groups", "sessions", "group-1", "sidebar"]

  beforeEach(() => {
    const page = (items: SessionInfo[], offset: number) => ({ items, total: 2, limit: 1, offset })
    const data = {
      pages: [page([session({ id: "other" })], 0), page([session({})], 1)],
      pageParams: [0, 1],
    }
    queryClient.setQueryData(listKey, data)
    queryClient.setQueryData(groupKey, data)
  })

  it("运行状态更新已加载的分页行且不改变服务端分页顺序", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    patchSessionCaches("sess-1", { status: "running" })

    expect(invalidateSpy).not.toHaveBeenCalled()
    const data = queryClient.getQueryData<Pages>(listKey)!
    expect(data.pages.flatMap((page) => page.items).map((item) => item.id)).toEqual(["other", "sess-1"])
    expect(data.pages[1].items[0].status).toBe("running")
    expect(data.pageParams).toEqual([0, 1])
    expect(queryClient.getQueryData<Pages>(groupKey)?.pages[1].items[0].status).toBe("running")
  })

  it("等待输入和结束态也更新缓存，不发列表请求", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    patchSessionCaches("sess-1", { status: "waiting_for_input" })
    patchSessionCaches("sess-1", { status: "completed" })

    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<Pages>(listKey)?.pages[1].items[0].status).toBe("completed")
  })

  it("首次分页请求晚于状态事件返回时保留新状态，不受浏览器与服务端时钟差影响", async () => {
    queryClient.removeQueries({ queryKey: listKey })
    upsertSessionDetail(session({}))
    const oldPage = { items: [session({ status: "created", updated_at: "2099-01-01T00:00:00Z" })], total: 1, limit: 1, offset: 0 }
    let resolveOld!: (value: typeof oldPage) => void
    const olderQuery = queryClient.fetchQuery({
      queryKey: listKey,
      queryFn: async () => ({
        pages: [await reconcileSidebarSessionPage(new Promise<typeof oldPage>((resolve) => { resolveOld = resolve }))],
        pageParams: [0],
      }),
    })

    patchSessionCaches("sess-1", { status: "running" })
    resolveOld(oldPage)
    await olderQuery

    const data = queryClient.getQueryData<Pages>(listKey)!
    expect(data.pages[0].items[0].status).toBe("running")
    expect((await reconcileSidebarSessionPage(Promise.resolve(oldPage))).items[0].status).toBe("created")
  })

  it("会话没有详情缓存时，列表页晚到也保留请求期间事件写入的状态与标题", async () => {
    queryClient.removeQueries({ queryKey: listKey })
    const oldPage = { items: [session({ id: "no-detail", status: "created", intent: "旧标题" })], total: 1, limit: 1, offset: 0 }
    let resolveOld!: (value: typeof oldPage) => void
    const pending = reconcileSidebarSessionPage(new Promise<typeof oldPage>((resolve) => { resolveOld = resolve }))

    patchSessionCaches("no-detail", { status: "running" })
    patchSessionCaches("no-detail", { intent: "新标题" })
    resolveOld(oldPage)

    const item = (await pending).items[0]
    expect(item.status).toBe("running")
    expect(item.intent).toBe("新标题")
  })

  it("改写详情时保持原有新鲜度：不完整的种子不会被当成新鲜的完整详情", () => {
    upsertSessionDetail(session({}))
    const before = queryClient.getQueryState(["sessions", "sess-1", "detail"])
    patchSessionCaches("sess-1", { status: "running" })
    const after = queryClient.getQueryState(["sessions", "sess-1", "detail"])
    expect(after?.dataUpdatedAt).toBe(before?.dataUpdatedAt)
    expect((after?.data as SessionInfo).status).toBe("running")
  })

  it("会话移动分组时重新获取列表成员", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    patchSessionCaches("sess-1", { chat_group_id: "group-2" })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "mobile-drawer"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["chat-groups", "sessions"] })
  })
})

describe("登记会话", () => {
  it("在共享的注册路径里统一失效侧栏缓存，任何创建会话的入口都不需要各自记得调用——见 PR #1769 review 意见：Software Factory / Solution builder 等入口曾经漏掉手动加的调用", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    registerCreatedSession(session({ id: "sess-new" }))
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
  })

  it("创建广播已经刷新过的会话，本地登记不再失效一次", () => {
    rememberCreatedSessionListRefresh("sess-broadcast")
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    registerCreatedSession(session({ id: "sess-broadcast" }))
    expect(invalidateSpy).not.toHaveBeenCalled()
  })

  it("fresh=false（恢复已存在的会话）不触发失效——服务端列表里本来就有，不用多打一次请求", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    registerCreatedSession(session({ id: "sess-existing" }), "executing", { fresh: false })
    expect(invalidateSpy).not.toHaveBeenCalled()
  })

  it("本地第一次见到这个 session 时失效——SolutionShell 等布局只登记详情（不走 registerCreatedSession），漏了这条路径会让新会话同样不实时出现在侧栏（见 PR #1772 review 意见）", () => {
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    upsertKnownSession(session({ id: "sess-new" }))
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["sessions", "home-sidebar"] })
  })

  it("已经见过的会话再次登记（刷新详情）不重复失效——避免用户反复打开同一个已有会话时频繁多打请求", () => {
    upsertKnownSession(session({ id: "sess-existing" }))
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    upsertKnownSession(session({ id: "sess-existing", intent: "更新后的标题" }))
    expect(invalidateSpy).not.toHaveBeenCalled()
    expect(queryClient.getQueryData<SessionInfo>(["sessions", "sess-existing", "detail"])?.intent).toBe("更新后的标题")
  })
})

it("Hub fresh detail starts a new observation instead of sharing a pre-replay request", async () => {
  let release!: (detail: SessionInfo & { history_busy?: boolean }) => void
  const api = vi.spyOn(sessionsApi, "getSession")
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    .mockResolvedValueOnce({ ...session({ id: "fresh-observe" }), history_busy: true })
  try {
    const older = fetchSessionDetail("fresh-observe")
    const observation = fetchSessionDetailForHub("fresh-observe", { fresh: true })
    release({ ...session({ id: "fresh-observe" }), history_busy: false })
    await older
    expect((await observation).history_busy).toBe(true)
    expect(api).toHaveBeenCalledTimes(2)
  } finally {
    api.mockRestore()
  }
})

it("discards fresh detail after an identity/cache change", async () => {
  let release!: (detail: SessionInfo) => void
  const api = vi.spyOn(sessionsApi, "getSession").mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const original = queryClient
  const next = new QueryClient()
  try {
    const observation = fetchSessionDetailForHub("previous-user-private", { fresh: true })
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = next
    release(session({ id: "previous-user-private" }))
    await expect(observation).rejects.toMatchObject({ name: "AbortError" })
    expect(next.getQueryData(["sessions", "previous-user-private", "detail"])).toBeUndefined()
    expect(original.getQueryData(["sessions", "previous-user-private", "detail"])).toBeUndefined()
  } finally {
    api.mockRestore()
  }
})
