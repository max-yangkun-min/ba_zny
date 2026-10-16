import { queryOptions, type QueryClient } from "@tanstack/react-query"
import { getUserPreferences } from "./user-preferences"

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

export const startupPreferencesQueryOptions = queryOptions({
  queryKey: startupPreferencesQueryKey,
  queryFn: () => getUserPreferences(STARTUP_PREFERENCE_KEYS),
  staleTime: 60_000,
})

function activeQueryClient(): QueryClient | undefined {
  return (globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient
}

export async function readStartupPreference(key: StartupPreferenceKey): Promise<string | null> {
  const queryClient = activeQueryClient()
  const values = queryClient
    ? await queryClient.fetchQuery(startupPreferencesQueryOptions)
    : await getUserPreferences(STARTUP_PREFERENCE_KEYS)
  return values[key] ?? null
}

export function setStartupPreferenceCache(
  queryClient: QueryClient,
  key: StartupPreferenceKey,
  value: string | null,
): void {
  queryClient.setQueryData<StartupPreferences>(startupPreferencesQueryKey, (current) =>
    current ? { ...current, [key]: value } : current,
  )
}

export function rememberStartupPreference(key: StartupPreferenceKey, value: string | null): void {
  const queryClient = activeQueryClient()
  if (queryClient) setStartupPreferenceCache(queryClient, key, value)
}
