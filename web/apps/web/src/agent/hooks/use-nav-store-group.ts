import { useQuery } from "@tanstack/react-query"
import { getUserPreference } from "../api/user-preferences"

/** 侧栏导航把「技能 / 知识库 / 应用市场」收进「商店」分组。默认关闭，见 @/lib/nav-tabs。 */
export const NAV_STORE_GROUP_PREFERENCE_KEY = "ui.nav_store_group"
export const NAV_STORE_GROUP_QUERY_KEY = [
  "user-preference",
  NAV_STORE_GROUP_PREFERENCE_KEY,
] as const

export function useNavStoreGroupPreference() {
  return useQuery({
    queryKey: NAV_STORE_GROUP_QUERY_KEY,
    queryFn: () => getUserPreference(NAV_STORE_GROUP_PREFERENCE_KEY),
    select: (value) => value === "true",
    staleTime: 60_000,
  })
}
