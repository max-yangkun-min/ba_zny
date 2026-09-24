import { queryOptions, type QueryClient } from "@tanstack/react-query"
import { getUserPreferences } from "./user-preferences"

/**
 * 启动期要读的用户偏好。冷启动时它们原来各发一个 `GET /api/user/preferences/{key}`
 * （请求基线 S1 里 6 个、S2 里 7 个），现在一次批量请求取回，各消费方从同一份缓存里
 * 取自己的 key。新增启动期偏好时加在这里：React 消费方用 `startupPreferencesQueryOptions`
 * 加 `select`，非 React 消费方用 `readStartupPreference`，不要再单独发逐 key 请求。
 *
 * 这里写字面量而不是引用各 hook 文件里的常量：那些文件反过来依赖本模块。
 */
export const STARTUP_PREFERENCE_KEYS = [
  "preferred_model",
  "llm.model_thinking_preferences",
  "ui.nav_store_group",
  "ui.hide_todo",
  "ui.notify_task_done",
  "ui.notify_task_done.system",
  "sandbox.persistent_default",
] as const

export type StartupPreferenceKey = (typeof STARTUP_PREFERENCE_KEYS)[number]
export type StartupPreferences = Record<string, string | null>

export const startupPreferencesQueryKey = ["user-preferences", "startup"] as const

/** 60 秒与原来 `ui.hide_todo` / `ui.nav_store_group` 各自的过期时间一致。 */
export const startupPreferencesQueryOptions = queryOptions({
  queryKey: startupPreferencesQueryKey,
  queryFn: () => getUserPreferences(STARTUP_PREFERENCE_KEYS),
  staleTime: 60_000,
})

function activeQueryClient(): QueryClient | undefined {
  return (globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient
}

/** 非 React 调用方读启动期偏好：复用同一份缓存与在途请求。 */
export async function readStartupPreference(key: StartupPreferenceKey): Promise<string | null> {
  const queryClient = activeQueryClient()
  const values = queryClient
    ? await queryClient.fetchQuery(startupPreferencesQueryOptions)
    : await getUserPreferences(STARTUP_PREFERENCE_KEYS)
  return values[key] ?? null
}

/** 写入成功（或乐观更新）后把新值合并进缓存；缓存还没建立时不凭空造一份。 */
export function setStartupPreferenceCache(
  queryClient: QueryClient,
  key: StartupPreferenceKey,
  value: string | null,
): void {
  queryClient.setQueryData<StartupPreferences>(startupPreferencesQueryKey, (current) =>
    current ? { ...current, [key]: value } : current,
  )
}

/** 非 React 写入方用：把新值合并进当前生效的缓存。 */
export function rememberStartupPreference(key: StartupPreferenceKey, value: string | null): void {
  const queryClient = activeQueryClient()
  if (queryClient) setStartupPreferenceCache(queryClient, key, value)
}
