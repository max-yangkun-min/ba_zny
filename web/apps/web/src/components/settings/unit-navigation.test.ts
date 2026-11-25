import type { PackManifest } from "@blade-hq/agent-client"
import { describe, expect, it } from "vitest"
import { buildUnitNavigation, patchUnitNavigation } from "./unit-navigation"

describe("unit navigation settings", () => {
  it("reads migrated order, lock, title, icon and opening mode and preserves unrelated settings", () => {
    const manifest: PackManifest = {
      name: "unit", kind: "unit", version: "1", title: "单位",
      locks: { style: true, hidden: ["nav.apps", "right.phone"] },
      components: [
        { id: "unit.portal", kind: "link", title: "办公", open_mode: "window", url: "https://oa.example", regions: ["nav"] },
        { id: "unit.prompt", kind: "action", title: "提问", action: { type: "new_chat" }, regions: ["composer"] },
      ],
      layout: [
        { op: "set", target: "nav.factory", title: "智能工厂", icon: "rocket", open_mode: "panel" },
        { op: "move", target: "nav.factory", region: "nav", first: true },
        { op: "add", component: "unit.portal", region: "nav", after: "nav.factory" },
        { op: "add", component: "unit.prompt", region: "composer" },
      ],
    }
    const rows = buildUnitNavigation(manifest)
    expect(rows.slice(0, 2)).toMatchObject([
      { id: "nav.factory", name: "智能工厂", icon: "rocket", openMode: "panel", visible: true },
      { id: "unit.portal", name: "办公", url: "https://oa.example", openMode: "window", visible: true },
    ])
    expect(rows.find((row) => row.id === "nav.apps")).toMatchObject({ locked: true, visible: false })
    rows[0] = { ...rows[0], name: "自助工厂" }
    const patch = patchUnitNavigation(rows, manifest)
    expect(patch.locks).toEqual({ style: true, hidden: ["nav.apps", "right.phone"] })
    expect(patch.components).toContainEqual(manifest.components![1])
    expect(patch.layout).toContainEqual({ op: "add", component: "unit.prompt", region: "composer" })
    expect(buildUnitNavigation({ ...manifest, ...patch })).toEqual(rows)
  })

  it("keeps a package-authored anchor when changing only a name", () => {
    const manifest: PackManifest = {
      name: "unit", kind: "unit", version: "1", title: "单位",
      components: [
        { id: "unit.start", kind: "action", title: "开始", action: { type: "new_chat" }, regions: ["nav"] },
      ],
      layout: [
        { op: "add", component: "unit.start", region: "nav", after: "nav.connectors" },
        { op: "move", target: "nav.factory", region: "nav", after: "unit.start" },
      ],
    }
    const rows = buildUnitNavigation(manifest)
    const row = rows.find((item) => item.id === "nav.factory")!
    row.name = "智能工厂"
    expect(patchUnitNavigation(rows, manifest).layout).toEqual([
      ...manifest.layout!,
      { op: "set", target: "nav.factory", title: "智能工厂" },
    ])
  })

  it("retains actions, pages and dependent links when moving a native entry", () => {
    const manifest: PackManifest = {
      name: "unit", kind: "unit", version: "1", title: "单位",
      components: [
        { id: "unit.start", kind: "action", title: "开始", action: { type: "new_chat" }, regions: ["nav"] },
        { id: "unit.page", kind: "iframe", title: "页面", entry: "board.html", regions: ["nav"] },
        { id: "unit.portal", kind: "link", title: "办公", url: "https://oa.example", regions: ["nav"] },
      ],
      layout: [
        { op: "add", component: "unit.start", region: "nav", after: "nav.connectors" },
        { op: "add", component: "unit.page", region: "nav", after: "unit.start" },
        { op: "add", component: "unit.portal", region: "nav", after: "unit.page" },
      ],
    }
    const rows = buildUnitNavigation(manifest)
    expect(rows.slice(0, 4).map((row) => [row.id, row.visible])).toEqual([
      ["nav.connectors", true], ["unit.start", true], ["unit.page", true], ["unit.portal", true],
    ])
    const skills = rows.findIndex((row) => row.id === "nav.skills")
    rows.unshift(...rows.splice(skills, 1))
    const patch = patchUnitNavigation(rows, manifest, new Set(["nav.skills"]))
    expect(patch.components).toEqual(manifest.components)
    expect(patch.layout).toEqual([
      ...manifest.layout!, { op: "move", target: "nav.skills", region: "nav", first: true },
    ])
    expect(buildUnitNavigation({ ...manifest, ...patch })).toEqual(rows)
  })

  it("keeps a page whose link placement anchor is deleted", () => {
    const manifest: PackManifest = {
      name: "unit", kind: "unit", version: "1", title: "单位",
      components: [
        { id: "unit.portal", kind: "link", title: "办公", url: "https://oa.example", regions: ["nav"] },
        { id: "unit.page", kind: "iframe", title: "页面", entry: "board.html", regions: ["nav"] },
      ],
      layout: [
        { op: "add", component: "unit.portal", region: "nav", after: "nav.connectors" },
        { op: "add", component: "unit.page", region: "nav", after: "unit.portal" },
      ],
    }
    const rows = buildUnitNavigation(manifest).filter((row) => row.id !== "unit.portal")
    const patch = patchUnitNavigation(rows, manifest)
    expect(patch.layout).toMatchObject([{ op: "add", component: "unit.page", after: "nav.connectors" }])
    expect(buildUnitNavigation({ ...manifest, ...patch })).toEqual(rows)
  })

  it("leaves the native collaboration entry opt-in when saving other rows", () => {
    const rows = buildUnitNavigation()
    const patch = patchUnitNavigation(rows)
    expect(patch.locks?.hidden).not.toContain("nav.group-chat")
    expect(patch.layout?.some((operation) => operation.target === "nav.group-chat")).toBe(false)
  })
})
