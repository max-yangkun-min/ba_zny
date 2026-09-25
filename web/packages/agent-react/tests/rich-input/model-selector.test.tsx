// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import { type RichInputServices, RichInputServicesProvider } from "../../src/chat/runtime/input-services"
import { ModelSelector } from "../../src/rich-input/ModelSelector"

const refresh = vi.fn(async () => {})

const services: RichInputServices = {
  useModelCatalog: () => ({
    models: [{ id: "available-model", label: "可用模型", supportsImage: false }],
    defaultModel: "available-model",
    thinkingAvailable: false,
    unavailableProviderIds: [],
    unavailableModelIds: [],
    isLoading: false,
    isFetching: false,
    refresh,
  }),
}

function withServices(node: ReactNode) {
  return <RichInputServicesProvider value={services}>{node}</RichInputServicesProvider>
}

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  refresh.mockClear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe("ModelSelector", () => {
  it("does not change an unavailable model merely by expanding the list", () => {
    const onValueChange = vi.fn()
    act(() => {
      root.render(
        withServices(<ModelSelector value="removed-model" onValueChange={onValueChange} />),
      )
    })

    const trigger = container.querySelector("button")
    act(() => trigger?.dispatchEvent(new MouseEvent("click", { bubbles: true })))

    expect(onValueChange).not.toHaveBeenCalled()
    // 候选列表通过 Popover 挂到 document.body，不在 container 里。
    expect(document.body.textContent).toContain("请在下方选择一个模型")
    expect(container.textContent).toContain("removed-model")
  })

  it("commits the model when the user selects a candidate", () => {
    const onValueChange = vi.fn()
    act(() => {
      root.render(
        withServices(<ModelSelector value="removed-model" onValueChange={onValueChange} />),
      )
    })
    act(() =>
      container.querySelector("button")?.dispatchEvent(
        new MouseEvent("click", { bubbles: true }),
      ),
    )
    const candidate = [...document.body.querySelectorAll("button")].find(
      (button) => button.textContent?.includes("可用模型"),
    )
    act(() => candidate?.dispatchEvent(new MouseEvent("click", { bubbles: true })))

    expect(onValueChange).toHaveBeenCalledWith("available-model")
  })
})
