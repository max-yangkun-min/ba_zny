import { useQuery } from "@tanstack/react-query"
import { listBackgroundTasks } from "../api/sessions"
import type { BackgroundTask } from "../schemas/background"
import { useBackgroundStore } from "../stores/background-store"

const EMPTY_TASKS: BackgroundTask[] = []

export function useBackgroundTasks(sessionId: string | null | undefined) {
  const setTasks = useBackgroundStore((state) => state.setTasks)
  const tasks = useBackgroundStore((state) => (sessionId ? state.tasks[sessionId] : undefined))

  const query = useQuery({
    queryKey: ["background-tasks", sessionId],
    queryFn: ({ signal }) =>
      listBackgroundTasks(sessionId!, { signal }).then((items) => {
        setTasks(sessionId!, items)
        return items
      }),
    enabled: Boolean(sessionId),
  })

  return {
    data: tasks ?? query.data ?? EMPTY_TASKS,
    loading: query.isLoading,
    error: query.error,
    refetch: query.refetch,
  }
}
