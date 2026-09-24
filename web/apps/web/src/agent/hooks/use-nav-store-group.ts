import { useQuery } from "@tanstack/react-query"
import { startupPreferencesQueryOptions } from "../api/startup-preferences"

/** 侧栏导航把「技能 / 知识库 / 应用市场」收进「商店」分组。默认关闭，见 @/lib/nav-tabs。 */
export const NAV_STORE_GROUP_PREFERENCE_KEY = "ui.nav_store_group"

export function useNavStoreGroupPreference() {
  return useQuery({
    ...startupPreferencesQueryOptions,
    select: (values) => values[NAV_STORE_GROUP_PREFERENCE_KEY] === "true",
  })
}
