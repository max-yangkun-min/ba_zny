// @vitest-environment jsdom
import { act, useState, type ComponentProps } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { ComposerAddMenu } from "../../src/rich-input/ComposerAddMenu"
import { RichInputServicesProvider } from "../../src/rich-input/services"
import { ChatTestProviders } from "../chat/test-harness"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let mount: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  mount = document.createElement("div")
  document.body.append(mount)
  root = createRoot(mount)
})

afterEach(() => {
  act(() => root.unmount())
  mount.remove()
  vi.unstubAllGlobals()
})

function Menu(props: Partial<ComponentProps<typeof ComposerAddMenu>>) {
  const [open, onOpenChange] = useState(false)
  return <ComposerAddMenu editor={null} onUploadFiles={() => {}} onUploadFolder={() => {}}
    mode={{ planning: false, onChange() {} }} onSelectSkill={() => {}} renderMode="normal" connector={{ sessionId: null }}
    open={open} onOpenChange={onOpenChange} {...props} />
}

function render(props: Partial<ComponentProps<typeof ComposerAddMenu>> = {}, withDevices = false) {
  act(() => root.render(<ChatTestProviders><RichInputServicesProvider value={withDevices ? {
    ConnectorDevicesSection: () => <p>添加设备…</p>,
  } : {}}><Menu {...props} /></RichInputServicesProvider></ChatTestProviders>))
}

function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((button) => (button.getAttribute("aria-label") ?? button.textContent) === label)
  expect(button).toBeDefined()
  act(() => button?.click())
}

it.each([true, false])("shows defaults according to host capabilities (devices: %s)", (withDevices) => {
  render({}, withDevices)
  click("添加内容")
  const menu = document.querySelector('[role="dialog"][aria-label="添加内容"]')
  expect([...menu!.querySelectorAll("button")].map((button) => button.textContent)).toEqual(
    withDevices ? ["添加文件", "模式", "技能", "连接器", "设备"] : ["添加文件", "模式", "技能", "连接器"],
  )
  if (withDevices) {
    click("设备")
    expect(document.body.textContent).toContain("添加设备…")
  }
})

it("keeps ordered unit actions inside the menu and closes it on selection", () => {
  const onSelect = vi.fn()
  render({ placement: { items: [], actions: [{ id: "a", title: "润色公文", onSelect }, { id: "b", title: "会议纪要", onSelect }] } })
  expect(mount.textContent).not.toContain("润色公文")
  click("添加内容")
  expect(document.body.textContent).toContain("快捷操作润色公文会议纪要")
  click("会议纪要")
  expect(onSelect).toHaveBeenCalledOnce()
  expect(document.querySelector('[role="dialog"][aria-label="添加内容"]')).toBeNull()
})

it("omits the trigger when all entries are hidden", () => {
  render({ placement: { items: [] } }, true)
  expect(mount.querySelector('[aria-label="添加内容"]')).toBeNull()
})

it("disables open mode choices as soon as the composer becomes busy", () => {
  const onChange = vi.fn()
  render({ mode: { planning: false, onChange, disabled: false } })
  click("添加内容")
  click("模式")
  render({ mode: { planning: false, onChange, disabled: true } })
  const option = [...document.querySelectorAll("button")].find((button) => button.textContent === "先规划再执行")
  expect(option?.disabled).toBe(true)
  option?.click()
  expect(onChange).not.toHaveBeenCalled()
})
