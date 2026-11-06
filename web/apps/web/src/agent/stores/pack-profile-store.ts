import { create } from "zustand"
import type { PackProfile } from "@blade-hq/agent-client"

/** No browser-side composition or saved layout: the account profile is authoritative. */
export const usePackProfileStore = create<{
  profile: PackProfile | null
  error: string | null
}>()(() => ({ profile: null, error: null }))
