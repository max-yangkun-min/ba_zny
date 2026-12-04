import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ComposerControls, hasCustomComposerPlacement, isComposerControlShown, type ComposerPlacement } from "../../src/rich-input/ComposerControls"
let container: HTMLDivElement
let root: Root
beforeEach(() => { container = document.createElement("div"); document.body.append(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove() })
function render(placement?: ComposerPlacement) {
  act(() => root.render(<ComposerControls placement={placement} controls={{upload: <button type="button">上传文件</button>, model: <button type="button">选择模型</button>, mode: <button type="button">选择模式</button>}}><button type="button">原有入口</button></ComposerControls>))
}
describe("host composer placement", () => {
  it("keeps extension/embed defaults and the original arrangement unchanged", () => {
    render(); expect(container.textContent).toBe("原有入口")
    render({direct: ["upload", "reference", "voice", "model", "mode", "workspace"], more: []})
    expect(container.textContent).toBe("原有入口")
  })
  it("keeps the compact menu when controls are only hidden", () => {
    const hidden = { direct: ["upload", "reference", "voice", "model", "mode"], more: [] } as ComposerPlacement
    render(hidden)
    expect(container.textContent).toBe("原有入口")
    expect(isComposerControlShown(hidden, "workspace")).toBe(false)
    expect(isComposerControlShown(hidden, "model")).toBe(true)
    expect(isComposerControlShown(undefined, "workspace")).toBe(true)
    expect(hasCustomComposerPlacement({ direct: ["reference", "upload"], more: [] })).toBe(true)
  })
  it("orders direct controls, hides removed entries and opens more with actual controls", async () => {
    render({ direct: ["mode"], more: ["model"] })
    expect(container.textContent).toContain("选择模式")
    expect(document.body.textContent).not.toContain("上传文件")
    expect(document.body.querySelector('[data-composer-control="model"]')).toBeNull()
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="更多"]')!.click())
    expect(document.body.querySelector('[data-composer-control="model"]')?.textContent).toBe("选择模型")
    expect(document.body.querySelector('[aria-label="更多"]')?.getAttribute("aria-expanded")).toBe("true")
  })
})
