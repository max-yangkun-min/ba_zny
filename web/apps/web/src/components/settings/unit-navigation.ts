import type { PackAction, PackLayoutOperation, PackManifest, ProfileComponent, UnitPatch } from "@blade-hq/agent-client"
import { Store } from "lucide-react"
import { NAV_STORE_GROUP_NAME, NAV_TABS, type NavTabDef, type NavTabOpenMode } from "@/lib/nav-tabs"

export interface UnitNavRow {
  def: NavTabDef | null
  id: string
  visible: boolean
  locked: boolean
  positioned: boolean
  name: string
  icon: string
  openMode: NavTabOpenMode
  url: string
  action?: PackAction
  readOnly?: boolean
}

export const entryTarget = (operation: PackLayoutOperation) => operation.target || operation.component || ""

export function entryRegion(component: ProfileComponent, layout: PackLayoutOperation[] = []): string | undefined {
  return layout.findLast((op) => entryTarget(op) === component.id && (op.op === "add" || op.op === "move"))?.region
    ?? component.regions[0]
}

export function buildUnitNavigation(manifest?: PackManifest, removedAnchors?: Map<number, string>, removed = new Set<string>()): UnitNavRow[] {
  const hidden = new Set(manifest?.locks?.hidden)
  const rows: UnitNavRow[] = NAV_TABS.map((def) => ({
    def, id: `nav.${def.id}`, visible: def.defaultVisible !== false, locked: hidden.has(`nav.${def.id}`),
    positioned: def.defaultVisible !== false, name: "", icon: "", openMode: def.defaultOpenMode ?? "panel", url: "",
  }))
  const store: NavTabDef = {
    id: "store", defaultName: NAV_STORE_GROUP_NAME, defaultIcon: Store, href: "", matchPaths: [],
    description: "把技能、知识库和应用市场收进商店分组", defaultVisible: false,
  }
  rows.push({ id: "nav.store", def: store, name: "", icon: "",
    positioned: false, locked: hidden.has("nav.store"), visible: false, openMode: "panel", url: "" })
  for (const component of manifest?.components ?? []) {
    if (entryRegion(component, manifest?.layout) !== "nav") continue
    rows.push({
      def: null, id: component.id, visible: false, locked: hidden.has(component.id), positioned: false,
      name: component.title, icon: component.icon ?? "", openMode: "window", url: component.url ?? "",
      ...(component.action ? { action: component.action } : {}),
      ...(component.kind !== "link" && component.kind !== "action" ? { readOnly: true } : {}),
    })
  }
  for (const [operationIndex, operation] of (manifest?.layout ?? []).entries()) {
    const id = entryTarget(operation)
    const index = rows.findIndex((row) => row.id === id)
    if (index < 0) continue
    const row = rows[index]
    if (operation.op === "set") {
      row.name = operation.title ?? row.name
      row.icon = operation.icon ?? row.icon
      if (row.def && operation.open_mode) row.openMode = operation.open_mode
      continue
    }
    if (operation.op === "hide" || (operation.region && operation.region !== "nav")) {
      row.visible = false
      continue
    }
    const after = rows.find((item) => item.id === operation.after && item.id !== id && item.positioned && item.visible)
    if (operation.after && !after) continue
    if (after && removed.has(after.id)) {
      const previous = rows.slice(0, rows.indexOf(after)).findLast(
        (item) => item.visible && item.id !== id && !removed.has(item.id),
      )
      removedAnchors?.set(operationIndex, previous?.id ?? "")
    }
    rows.splice(index, 1)
    let destination = operation.first ? 0 : after ? rows.indexOf(after) + 1 : rows.length
    if (id === "nav.store" && operation.op === "show" && !operation.after) {
      const firstMember = rows.findIndex((item) => item.visible && ["nav.skills", "nav.knowledge", "nav.apps"].includes(item.id))
      if (firstMember >= 0) destination = firstMember
    }
    rows.splice(destination, 0, row)
    row.positioned = row.visible = true
  }
  for (const row of rows) if (row.locked) row.visible = false
  return rows.filter((row) => !row.readOnly || row.positioned)
}

export function patchUnitNavigation(rows: UnitNavRow[], manifest?: PackManifest, moved = new Set<string>()): UnitPatch {
  const ids = new Set(rows.map((row) => row.id))
  const removed = new Set((manifest?.components ?? []).filter(
    (c) => (c.kind === "link" || c.kind === "action") && entryRegion(c, manifest?.layout) === "nav" && !ids.has(c.id),
  ).map((c) => c.id))
  const anchors = new Map<number, string>()
  const original = new Map(buildUnitNavigation(manifest, anchors, removed).map((row) => [row.id, row]))
  const components = new Map((manifest?.components ?? []).filter((c) => !removed.has(c.id)).map((c) => [c.id, c]))
  const settings = new Map<string, Pick<PackLayoutOperation, "title" | "icon" | "open_mode">>()
  const hidden = new Set((manifest?.locks?.hidden ?? []).filter((id) => !removed.has(id)))
  const moves: PackLayoutOperation[] = []
  let after = ""
  for (const row of rows) {
    const old = original.get(row.id)
    if (!row.readOnly) {
      if (row.def) {
        const update: Pick<PackLayoutOperation, "title" | "icon" | "open_mode"> = {}
        if (row.name !== old?.name) update.title = row.name || undefined
        if (row.icon !== old?.icon) update.icon = row.icon || undefined
        if (row.openMode !== old?.openMode) update.open_mode = row.openMode === (row.def.defaultOpenMode ?? "panel") ? undefined : row.openMode
        if (Object.keys(update).length) settings.set(row.id, update)
      } else if (!old || row.name !== old.name || row.icon !== old.icon || row.url !== old.url || row.action !== old.action) {
        const existing = components.get(row.id)
        const component: ProfileComponent = {
          ...existing, id: row.id, kind: row.action ? "action" : "link",
          regions: existing?.regions ?? ["nav"], title: row.name, icon: row.icon || undefined,
          ...(row.action ? { action: row.action } : { open_mode: "window", url: row.url }),
        }
        components.set(row.id, component)
        if (old) {
          const update: Pick<PackLayoutOperation, "title" | "icon"> = {}
          if (row.name !== old.name) update.title = undefined
          if (row.icon !== old.icon) update.icon = undefined
          if (Object.keys(update).length) settings.set(row.id, update)
        }
      }
      if (!row.locked) hidden.delete(row.id)
      else hidden.add(row.id)
      const reordered = moved.has(row.id) && row.positioned
      if (row.visible && !old?.visible || reordered) {
        const placement = { region: "nav", ...(after ? { after } : { first: true }) }
        moves.push(old?.positioned || row.def
          ? { op: "move", target: row.id, ...placement }
          : { op: "add", component: row.id, ...placement })
        if (!row.visible && !row.locked) moves.push({ op: "hide", target: row.id })
      }
    }
    if (row.visible) after = row.id
  }

  const layout = (manifest?.layout ?? []).flatMap((operation, index) => {
    const id = entryTarget(operation)
    if (removed.has(id)) return []
    if (operation.op === "set" && settings.has(id)) {
      const changes = settings.get(id)!
      const next = { ...operation }
      // Keep untouched properties even when a later operation overrides the same field.
      for (const field of ["title", "icon", "open_mode"] as const) {
        if (Object.hasOwn(changes, field)) delete next[field]
      }
      return next.title !== undefined || next.icon || next.open_mode ? [next] : []
    }
    if (anchors.has(index)) {
      const anchor = anchors.get(index) || ""
      if (operation.op === "show" && !anchor) return [{ ...operation, op: "move" as const, region: "nav", after: undefined, first: true }]
      return [{ ...operation, after: anchor || undefined, first: anchor ? undefined : true }]
    }
    return [operation]
  })
  for (const [id, change] of settings) {
    if (Object.values(change).some((value) => value !== undefined)) layout.push({ op: "set", target: id, ...change })
  }
  layout.push(...moves)
  return { components: [...components.values()], layout, locks: { ...manifest?.locks, hidden: [...hidden] } }
}
