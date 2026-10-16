import { useQuery } from "@tanstack/react-query"
import { startupPreferencesQueryOptions } from "../api/startup-preferences"

export const NAV_STORE_GROUP_PREFERENCE_KEY = "ui.nav_store_group"

export function useNavStoreGroupPreference() {
  return useQuery({
    ...startupPreferencesQueryOptions,
    select: (values) => values[NAV_STORE_GROUP_PREFERENCE_KEY] === "true",
  })
}
