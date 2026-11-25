import { useCachedProductName } from "@/agent/api/public-config"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { type CopyKey, resolveCopy } from "./pack-copy-definitions"

export function useCopy(key: CopyKey, fallback?: string): string {
  const value = usePackProfileStore((state) => state.profile?.strings?.[key])
  const productName = useCachedProductName()
  if (value === undefined && fallback !== undefined) return fallback
  return resolveCopy(key, value, productName)
}
