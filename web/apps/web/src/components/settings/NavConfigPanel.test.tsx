// @vitest-environment jsdom
import type { PackManifest, UnitPatch } from "@blade-hq/agent-client"
import { act, useState } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { NavConfigPanel } from "./NavConfigPanel"

vi.mock("@/agent/api/public-config", () => ({ useAgentAppearance: () => ({ softwareFactoryTitle: "软件工厂" }) }))

it("uses visible switches, ghost icon buttons, and the shared shortcut checkbox", async () => {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  const actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
  const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true
  function Draft() {
    const [settings, setSettings] = useState<PackManifest>({
      name: "unit",
      kind: "unit",
      title: "单位设置",
      version: "1",
      components: [{
        id: "unit.shortcut", kind: "action", title: "写周报", regions: ["nav"],
        action: { type: "new_chat", prompt: "写一份周报" },
      }],
      layout: [{ op: "add", region: "nav", component: "unit.shortcut" }],
    })
    return <NavConfigPanel settings={settings} busy={false} update={(patch) => setSettings((current) => ({ ...current, ...patch }))} />
  }
  const control = (role: string, label: string) => container.querySelector<HTMLButtonElement>(`[role="${role}"][aria-label="${label}"]`)!
  try {
    await act(async () => root.render(<Draft />))
    const version = control("switch", "版本号")
    const visits = control("switch", "访问统计")
    const nav = control("switch", "写周报显隐")
    for (const badge of [version, visits]) {
      expect(badge.className).toBe(nav.className)
      expect(badge.firstElementChild?.className).toBe(nav.firstElementChild?.className)
    }
    expect(version.getAttribute("aria-checked")).toBe("true")
    expect(visits.getAttribute("aria-checked")).toBe("false")
    await act(async () => version.click())
    await act(async () => visits.click())
    expect(version.getAttribute("aria-checked")).toBe("false")
    expect(visits.getAttribute("aria-checked")).toBe("true")

    for (const label of ["上移「写周报」", "下移「写周报」", "删除「写周报」"]) {
      expect(container.querySelector(`button[aria-label="${label}"]`)?.getAttribute("data-variant")).toBe("ghost")
    }
    expect(container.textContent).toContain("还没有快捷按钮")
    expect(container.textContent).not.toContain("右侧打开")
    const more = container.querySelector<HTMLButtonElement>('button[aria-label="更多设置「连接器」"]')!
    await act(async () => more.click())
    expect(container.textContent).toContain("右侧打开")
    await act(async () => more.click())
    expect(container.textContent).not.toContain("右侧打开")

    const edit = container.querySelector<HTMLButtonElement>('button[aria-label="编辑「写周报」"]')!
    expect(edit.getAttribute("aria-expanded")).toBe("false")
    expect(container.querySelector("textarea")).toBeNull()
    expect(container.textContent).not.toContain("写一份周报")
    await act(async () => edit.click())
    expect(edit.getAttribute("aria-expanded")).toBe("true")
    expect(container.querySelector("textarea")?.value).toBe("写一份周报")
    const label = Array.from(container.querySelectorAll("label")).find((item) => item.textContent === "点击后直接发送")
    const send = label?.control
    expect(send?.getAttribute("data-slot")).toBe("checkbox")
    expect(send?.getAttribute("aria-checked")).toBe("false")
    await act(async () => send?.click())
    expect(send?.getAttribute("aria-checked")).toBe("true")
    await act(async () => edit.click())
    expect(container.querySelector("textarea")).toBeNull()
  } finally {
    await act(async () => root.unmount())
    container.remove()
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  }
})


it("shows the current composer entries and preserves existing ordering when hiding one", async () => {
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  const actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
  const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = true
  const move = { op: "move" as const, target: "composer.mode", region: "composer", first: true }
  const legacy = { op: "move" as const, target: "composer.model", region: "composer.more" }
  const settings: PackManifest = {
    name: "unit", kind: "unit", title: "单位设置", version: "1",
    layout: [move, legacy], locks: { hidden: ["composer.connector.accounts"] },
  }
  const update = vi.fn<(patch: UnitPatch) => void>()
  try {
    await act(async () => root.render(<NavConfigPanel settings={settings} busy={false} update={update} />))
    const section = [...container.querySelectorAll("fieldset")].find((node) => node.querySelector("h3")?.textContent === "输入框")
    const switches = [...section!.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
    expect(switches.map((control) => control.getAttribute("aria-label"))).toEqual([
      "显示添加文件", "显示模式", "显示技能", "显示连接器", "显示设备", "显示模型", "显示语音", "显示工作空间",
    ])
    expect(switches.every((control) => !control.disabled)).toBe(true)
    await act(async () => switches[1].click())
    expect(update).toHaveBeenCalledWith({
      layout: [move, legacy],
      locks: { hidden: ["composer.connector.accounts", "composer.mode"] },
    })
    expect(container.textContent).toContain("显示在输入框「＋」菜单底部")
  } finally {
    await act(async () => root.unmount())
    container.remove()
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  }
})
