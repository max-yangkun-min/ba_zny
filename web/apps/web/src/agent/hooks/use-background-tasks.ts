import { useQuery } from "@tanstack/react-query"
import { listBackgroundTasks } from "../api/sessions"
import type { BackgroundTask } from "../schemas/background"

const EMPTY_TASKS: BackgroundTask[] = []

export function backgroundTasksQueryKey(sessionId: string) {
  return ["background-tasks", sessionId] as const
}

/**
 * Background tasks for one session.
 *
 * Single source of truth: the server. Socket events invalidate this query
 * rather than writing into a parallel store, so there is no ordering to
 * reconcile and a refetch always wins.
 */
export function useBackgroundTasks(sessionId: string | null | undefined) {
  const query = useQuery({
    queryKey: backgroundTasksQueryKey(sessionId ?? ""),
    queryFn: ({ signal }) => listBackgroundTasks(sessionId!, { signal }),
    enabled: Boolean(sessionId),
  })

  return {
    data: query.data ?? EMPTY_TASKS,
    loading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  }
}
