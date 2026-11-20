import type { ComposerControl, ComposerPlacement } from "@blade-hq/agent-react/rich-input"
import { usePackProfileStore } from "../stores/pack-profile-store"

const controls = new Set<ComposerControl>(["upload", "reference", "voice", "model", "mode", "workspace"])
export function useComposerPlacement(): ComposerPlacement | undefined {
  const profile = usePackProfileStore((state) => state.profile)
  if (!profile) return undefined
  const entries = (region: string): ComposerControl[] => (profile.regions[region] ?? []).flatMap((c) => {
    const id = c.id.replace(/^composer\./, "") as ComposerControl
    return controls.has(id) ? [id] : []
  })
  return { direct: entries("composer"), more: entries("composer.more") }
}
