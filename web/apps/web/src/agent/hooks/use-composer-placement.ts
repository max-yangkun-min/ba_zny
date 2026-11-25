import { createElement } from "react"
import { Rocket } from "lucide-react"
import type { ComposerAction, ComposerControl, ComposerPlacement } from "@blade-hq/agent-react/rich-input"
import { NAV_TAB_ICONS } from "@/lib/nav-tabs"
import { usePackProfileStore } from "../stores/pack-profile-store"
import { usePackAction } from "./use-pack-action"

const controls = new Set<ComposerControl>(["upload", "reference", "voice", "model", "mode", "workspace"])

export function useComposerPlacement(): ComposerPlacement | undefined {
  const profile = usePackProfileStore((state) => state.profile)
  const runAction = usePackAction()
  if (!profile) return undefined
  const extra: ComposerAction[] = []
  const presentation: NonNullable<ComposerPlacement["presentation"]> = {}
  function entries(region: "direct" | "more", regionId: string): ComposerControl[] {
    const entries: ComposerControl[] = []
    let index = 0
    for (const component of profile?.regions[regionId] ?? []) {
      if (component.kind === "action") {
        extra.push({
          id: component.id,
          title: component.title,
          icon: createElement(NAV_TAB_ICONS[component.icon ?? ""] ?? Rocket, { size: 16, "aria-hidden": true }),
          onSelect: () => void runAction(component),
          region,
          index: index++,
        })
      } else {
        const id = component.id.replace(/^composer\./, "") as ComposerControl
        if (controls.has(id)) {
          entries.push(id)
          index++
          const Icon = NAV_TAB_ICONS[component.icon ?? ""]
          if (component.title_override || Icon) {
            presentation[id] = {
              label: component.title_override ? component.title : undefined,
              icon: Icon ? createElement(Icon, { size: 16, "aria-hidden": true }) : undefined,
            }
          }
        }
      }
    }
    return entries
  }
  const direct = entries("direct", "composer")
  const more = entries("more", "composer.more")
  return { direct, more, ...(extra.length ? { extra } : {}), ...(Object.keys(presentation).length ? { presentation } : {}) }
}
