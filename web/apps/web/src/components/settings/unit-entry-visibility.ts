import type { PackManifest, UnitPatch } from "@blade-hq/agent-client"

export const connectorSections = [
  { id: "composer.connector.plugins", name: "插件" },
  { id: "composer.connector.computers", name: "电脑和手机" },
  { id: "composer.connector.accounts", name: "外部账号" },
] as const

export function unitEntryVisible(settings: PackManifest, id: string, fallback: boolean): boolean {
  if (settings.locks?.hidden?.includes(id)) return false
  const last = settings.layout?.findLast((op) => (op.target || op.component) === id && op.op !== "set")
  return last ? last.op !== "hide" : fallback
}

export function patchUnitEntryVisibility(settings: PackManifest, id: string, visible: boolean, fallback: boolean): UnitPatch {
  const layout = (settings.layout ?? []).filter((op) => (op.target || op.component) !== id || op.op === "set")
  const hidden = (settings.locks?.hidden ?? []).filter((target) => target !== id)
  if (visible !== fallback) {
    if (visible) layout.push({ op: "show", target: id })
    else hidden.push(id)
  }
  return { layout, locks: { ...settings.locks, hidden } }
}
