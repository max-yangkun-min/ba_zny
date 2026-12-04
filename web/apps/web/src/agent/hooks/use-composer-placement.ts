import { createElement } from "react"
import { Rocket } from "lucide-react"
import { composerMenuItems, type ComposerMenuPlacement } from "@blade-hq/agent-react/rich-input"
import { NAV_TAB_ICONS } from "@/lib/nav-tabs"
import { usePackProfileStore } from "../stores/pack-profile-store"
import { usePackAction } from "./use-pack-action"

export function useComposerPlacement(): ComposerMenuPlacement | undefined {
  const profile = usePackProfileStore((state) => state.profile)
  const runAction = usePackAction()
  if (!profile) return undefined

  const items = (profile.regions.composer ?? []).flatMap((component) => {
    const item = composerMenuItems.find((item) => component.id === `composer.${item}`)
    return item ? [item] : []
  })
  const toolbar = profile.regions["composer.toolbar"] ?? []
  const actions = (profile.regions["composer.more"] ?? [])
    .filter((component) => component.kind === "action")
    .map((component) => ({
      id: component.id,
      title: component.title,
      icon: createElement(NAV_TAB_ICONS[component.icon ?? ""] ?? Rocket, { size: 16, "aria-hidden": true }),
      onSelect: () => void runAction(component),
    }))
  return {
    items,
    toolbar: {
      model: toolbar.some((component) => component.id === "composer.model"),
      voice: toolbar.some((component) => component.id === "composer.voice"),
    },
    actions,
  }
}
