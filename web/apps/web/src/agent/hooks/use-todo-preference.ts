import { useQuery } from "@tanstack/react-query"
import { startupPreferencesQueryOptions } from "../api/startup-preferences"

export const HIDE_TODO_PREFERENCE_KEY = "ui.hide_todo"

export function useHideTodoPreference() {
  return useQuery({
    ...startupPreferencesQueryOptions,
    select: (values) => values[HIDE_TODO_PREFERENCE_KEY] === "true",
  })
}
