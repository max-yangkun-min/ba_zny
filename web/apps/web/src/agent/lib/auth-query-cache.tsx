import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
} from "@tanstack/react-query"
import { type ReactNode, useSyncExternalStore } from "react"

const LOGOUT_PERSISTED_QUERY_KEYS: QueryKey[] = [["runtime-config"]]
const subscribers = new Set<() => void>()

export function getActiveQueryClient(): QueryClient {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient
  if (!queryClient) throw new Error("QueryClient 尚未初始化")
  return queryClient
}

function subscribe(listener: () => void): () => void {
  subscribers.add(listener)
  return () => subscribers.delete(listener)
}

export function AuthQueryClientProvider({ children }: { children: ReactNode }) {
  const queryClient = useSyncExternalStore(subscribe, getActiveQueryClient, getActiveQueryClient)
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

export function clearAuthenticatedQueryCache(): void {
  const queryClient = getActiveQueryClient()
  queryClient.removeQueries({
    predicate: (query) => query.queryKey[0] !== "runtime-config",
  })
  queryClient.getMutationCache().clear()
}

export function replaceAuthenticatedQueryClient(): void {
  const previous = getActiveQueryClient()
  const next = new QueryClient({ defaultOptions: previous.getDefaultOptions() })

  for (const queryKey of LOGOUT_PERSISTED_QUERY_KEYS) {
    const state = previous.getQueryState(queryKey)
    if (state?.status === "success") {
      next.setQueryData(queryKey, state.data, { updatedAt: state.dataUpdatedAt })
    }
  }

  ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = next
  for (const notify of subscribers) notify()
  previous.clear()
}
