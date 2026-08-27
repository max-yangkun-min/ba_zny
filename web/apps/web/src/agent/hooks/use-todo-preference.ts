import { useQuery } from "@tanstack/react-query"
import { getUserPreference } from "../api/user-preferences"

export const HIDE_TODO_PREFERENCE_KEY = "ui.hide_todo"
export const HIDE_TODO_QUERY_KEY = ["user-preference", HIDE_TODO_PREFERENCE_KEY] as const

export function useHideTodoPreference() {
  return useQuery({
    queryKey: HIDE_TODO_QUERY_KEY,
    queryFn: () => getUserPreference(HIDE_TODO_PREFERENCE_KEY),
    select: (value) => value === "true",
    staleTime: 60_000,
  })
}
