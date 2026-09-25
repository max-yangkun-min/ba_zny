/**
 * 富输入默认实现用的小型请求缓存（按 BladeClient 隔离）：同一个键在有效期内只请求一次，
 * 并发请求合并成一个，多个组件共享结果。内置 Web 在需要和 React Query 缓存打通的地方
 * 用自己的实现覆盖（见 `RichInputServices`），插件等其他宿主直接用这里。
 */
import type { BladeClient } from "@blade-hq/agent-client"
import { useCallback, useEffect, useSyncExternalStore } from "react"
import { onInputCachesReset } from "../../chat/runtime/input-cache-reset"
import { useBladeClient } from "../../context"

export interface ClientQueryState<T> {
  data: T | undefined
  error: unknown
  /** 还没有任何结果（首次加载中）。 */
  isLoading: boolean
  /** 正在请求（含已有结果时的刷新）。 */
  isFetching: boolean
}

interface Entry<T> {
  snapshot: ClientQueryState<T>
  fetchedAt: number
  request: Promise<T> | null
  listeners: Set<() => void>
}

const EMPTY: ClientQueryState<never> = { data: undefined, error: null, isLoading: false, isFetching: false }
const caches = new WeakMap<BladeClient, Map<string, Entry<unknown>>>()

function entryFor<T>(client: BladeClient, key: string): Entry<T> {
  let cache = caches.get(client)
  if (!cache) {
    const created = new Map<string, Entry<unknown>>()
    cache = created
    caches.set(client, created)
    // 换身份：丢掉上一个身份的结果，正在显示的组件按新身份重新请求
    onInputCachesReset(client, () => {
      for (const [key, entry] of created) {
        entry.request = null
        entry.fetchedAt = 0
        update(entry, EMPTY)
        const load = loadersFor(client).get(key)
        if (load && entry.listeners.size > 0) void fetchClientQuery(client, key, load, { force: true }).catch(() => {})
      }
    })
  }
  let entry = cache.get(key) as Entry<T> | undefined
  if (!entry) {
    entry = { snapshot: EMPTY, fetchedAt: 0, request: null, listeners: new Set() }
    cache.set(key, entry as Entry<unknown>)
  }
  return entry
}

function update<T>(entry: Entry<T>, patch: Partial<ClientQueryState<T>>) {
  entry.snapshot = { ...entry.snapshot, ...patch }
  for (const listener of [...entry.listeners]) listener()
}

/** 请求（有效期内且已有结果时直接复用）；失败不留结果，下次重试。 */
export function fetchClientQuery<T>(
  client: BladeClient,
  key: string,
  load: (client: BladeClient) => Promise<T>,
  { staleMs = 30_000, force = false }: { staleMs?: number; force?: boolean } = {},
): Promise<T> {
  const entry = entryFor<T>(client, key)
  if (entry.request) return entry.request
  if (!force && entry.snapshot.data !== undefined && Date.now() - entry.fetchedAt < staleMs) {
    return Promise.resolve(entry.snapshot.data)
  }
  // 加载函数同步抛错时也按失败处理（统一成被拒绝的 Promise）
  const request = Promise.resolve().then(() => load(client))
  entry.request = request
  update(entry, { isFetching: true, isLoading: entry.snapshot.data === undefined })
  request.then(
    (data) => {
      // 身份重置后作废的旧请求不写回
      if (entry.request !== request) return
      entry.request = null
      entry.fetchedAt = Date.now()
      update(entry, { data, error: null, isFetching: false, isLoading: false })
    },
    (error: unknown) => {
      if (entry.request !== request) return
      entry.request = null
      update(entry, { error, isFetching: false, isLoading: false })
    },
  )
  return request
}

/** 直接改缓存里的值（乐观更新）；还没有结果时不凭空造一份。 */
export function setClientQueryData<T>(client: BladeClient, key: string, updater: (current: T) => T): void {
  const entry = entryFor<T>(client, key)
  if (entry.snapshot.data === undefined) return
  update(entry, { data: updater(entry.snapshot.data) })
}

/**
 * 读一个键的缓存，挂载（或键变化、过期）时自动请求。`key` 为 null 时不请求。
 * `load` 只在真正发请求时调用，不必是稳定引用。
 */
export function useClientQuery<T>(
  key: string | null,
  load: (client: BladeClient) => Promise<T>,
  { staleMs = 30_000 }: { staleMs?: number } = {},
): ClientQueryState<T> & { refetch: () => Promise<T | undefined> } {
  const client = useBladeClient()
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!key) return () => {}
      const entry = entryFor<T>(client, key)
      entry.listeners.add(listener)
      return () => {
        entry.listeners.delete(listener)
      }
    },
    [client, key],
  )
  const snapshot = useSyncExternalStore(
    subscribe,
    () => (key ? entryFor<T>(client, key).snapshot : EMPTY),
    () => (key ? entryFor<T>(client, key).snapshot : EMPTY),
  )
  // 加载函数不必是稳定引用：登记最近一次的，请求时从登记处取
  if (key) loadersFor(client).set(key, load as (client: BladeClient) => Promise<unknown>)
  useEffect(() => {
    if (!key) return
    const registered = loadersFor(client).get(key) as ((client: BladeClient) => Promise<T>) | undefined
    if (registered) void fetchClientQuery(client, key, registered, { staleMs }).catch(() => {})
  }, [client, key, staleMs])
  const refetch = useCallback(async () => {
    if (!key) return undefined
    const registered = loadersFor(client).get(key) as ((client: BladeClient) => Promise<T>) | undefined
    if (!registered) return undefined
    return fetchClientQuery(client, key, registered, { force: true }).catch(() => undefined)
  }, [client, key])
  return { ...snapshot, refetch }
}

// 过期后「有组件在用就重新请求」需要知道怎么请求：记下每个键最近一次用的加载函数。
const loaderRegistry = new WeakMap<BladeClient, Map<string, (client: BladeClient) => Promise<unknown>>>()
function loadersFor(client: BladeClient) {
  let loaders = loaderRegistry.get(client)
  if (!loaders) {
    loaders = new Map()
    loaderRegistry.set(client, loaders)
  }
  return loaders
}

/** 让缓存过期并用登记的加载函数重新请求（有组件在用时）。 */
export function refreshClientQuery(client: BladeClient, key: string): void {
  const entry = caches.get(client)?.get(key)
  if (!entry) return
  entry.fetchedAt = 0
  const load = loadersFor(client).get(key)
  if (load && entry.listeners.size > 0) void fetchClientQuery(client, key, load, { force: true }).catch(() => {})
}
