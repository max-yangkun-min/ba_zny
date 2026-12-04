import original from "../../../../../../builtin/packs/original/pack.json"
import type { PackManifest, UnitPatch } from "@blade-hq/agent-client"

export const composerEntries = (["composer", "composer.toolbar", "home"] as const).flatMap((region) =>
  original.regions[region].flatMap((id) => {
    const component = original.components.find((entry) => entry.id === id)
    return component && id.startsWith("composer.") && !component.reserved
      ? [{ id, name: component.title, region }]
      : []
  }),
)

export function unitEntryVisible(settings: PackManifest, id: string, fallback: boolean, region?: string): boolean {
  if (settings.locks?.hidden?.includes(id)) return false
  const last = settings.layout?.findLast((op) => (op.target || op.component) === id && op.op !== "set" && (!region || !op.region || op.region === region))
  return last ? last.op !== "hide" : fallback
}

export function patchUnitEntryVisibility(settings: PackManifest, id: string, visible: boolean, fallback: boolean): UnitPatch {
  const layout = (settings.layout ?? []).filter((op) => (op.target || op.component) !== id || op.op === "set" || op.op === "move")
  const hidden = (settings.locks?.hidden ?? []).filter((target) => target !== id)
  if (visible !== fallback) {
    if (visible) layout.push({ op: "show", target: id })
    else hidden.push(id)
  }
  return { layout, locks: { ...settings.locks, hidden } }
}
