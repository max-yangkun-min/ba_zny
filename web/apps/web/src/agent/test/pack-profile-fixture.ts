import original from "../../../../../../builtin/packs/original/pack.json"
import type { PackProfile } from "@blade-hq/agent-client"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"

export function originalProfile(): PackProfile {
  return {
    version: "original-test",
    regions: Object.fromEntries(Object.entries(original.regions).map(([region, ids]) => [region,
      ids.map((id) => original.components.find((component) => component.id === id)!),
    ])),
    packs: [], hidden: [], warnings: [], agent: { hooks: [], persona: [], collections: [] },
  }
}
export function seedOriginalProfile() { usePackProfileStore.setState({ profile: originalProfile(), error: null }) }
