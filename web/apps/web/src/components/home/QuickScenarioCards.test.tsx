// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { QuickScenarioCards, BUILTIN_SCENARIOS } from "./QuickScenarioCards"
import { MobileScenarioCards } from "../mobile/MobileScenarioCards"

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  localStorage.clear()
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})
it("keeps built-in prompts, factory and hide/restore without custom entry points", () => {
  const prompt = vi.fn()
  const factory = vi.fn()
  act(() => root.render(<QuickScenarioCards onSelectScenarioPrompt={prompt} onSelectAppDev={factory} />))
  const click = (label: string) => {
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label)
    expect(button).toBeDefined()
    act(() => button!.click())
  }
  for (const item of BUILTIN_SCENARIOS) {
    click(item.label)
    expect(prompt).toHaveBeenLastCalledWith(item.prompt)
  }
  click("软件工厂")
  expect(factory).toHaveBeenCalledOnce()
  expect(container.textContent).not.toContain("自定义常用语")
  act(() => container.querySelector<HTMLButtonElement>('[aria-label="移除内置场景 合同审查"]')!.click())
  expect(container.textContent).not.toContain("合同审查")
  click("恢复默认场景（1）")
  expect(container.textContent).toContain("合同审查")
})
it("mobile dispatches all built-in prompts without a backend/query provider", () => {
  const prompt = vi.fn()
  act(() => root.render(<MobileScenarioCards onSelectPrompt={prompt} />))
  const buttons = [...container.querySelectorAll("button")]
  expect(buttons).toHaveLength(4)
  for (const [index, button] of buttons.entries()) {
    act(() => button.click())
    expect(prompt).toHaveBeenLastCalledWith(BUILTIN_SCENARIOS[index].prompt)
  }
})
