// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"
import { type RichInputServices, RichInputServicesProvider } from "../../src/chat/runtime/input-services"
import { ModelSelector } from "../../src/rich-input/ModelSelector"

const refresh = vi.fn(async () => {})

const services = {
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
} satisfies RichInputServices

function withServices(node: ReactNode, inputServices: RichInputServices = services) {
  return <RichInputServicesProvider value={inputServices}>{node}</RichInputServicesProvider>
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
  it("keeps personal models ahead of platform models before and after filtering", () => {
    const models = [
      { id: "platform-b", label: "Match platform B" },
      { id: "personal-b", label: "Match personal B", personal: true },
      { id: "other", label: "Other personal", personal: true },
      { id: "platform-a", label: "Match platform A" },
      { id: "personal-a", label: "Match personal A", personal: true },
    ]
    const inputServices = {
      useModelCatalog: () => ({ ...services.useModelCatalog(), models }),
    }
    act(() => {
      root.render(withServices(
        <ModelSelector value="personal-b" onValueChange={vi.fn()} />,
        inputServices,
      ))
    })
    act(() => container.querySelector("button")?.click())

    const labels = () => [...document.body.querySelectorAll("[data-state] button[title$='支持输入：文本']")]
      .filter((button) => !container.contains(button))
      .map((button) => button.firstElementChild?.textContent)
    expect(labels()).toEqual([
      "Match personal B我的", "Other personal我的", "Match personal A我的",
      "Match platform B", "Match platform A",
    ])

    const filter = document.querySelector<HTMLInputElement>("input[placeholder='筛选模型...']")!
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(filter, "match")
      filter.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(labels()).toEqual([
      "Match personal B我的", "Match personal A我的", "Match platform B", "Match platform A",
    ])
  })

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
