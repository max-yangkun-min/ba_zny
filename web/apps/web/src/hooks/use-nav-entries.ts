import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { useAgentAppearance } from "@/agent/api/public-config"
import { useMemo } from "react"
import { useRuntimeFeaturesStore } from "@/agent/stores/runtime-features-store"
import { resolveNavEntries, type NavEntry } from "@/lib/nav-tabs"

export function useNavEntries(): NavEntry[] {
  const { softwareFactoryTitle } = useAgentAppearance()
  const profile = usePackProfileStore((state) => state.profile)
  const hubEnabled = useRuntimeFeaturesStore((state) => state.hubEnabled)
  return useMemo(
    () => resolveNavEntries(profile, { hubEnabled, softwareFactoryTitle }),
    [profile, hubEnabled, softwareFactoryTitle],
  )
}
