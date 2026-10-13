// @vitest-environment jsdom

import { PUBLIC_ASSET_RECOVERY_INTERVAL } from "@/lib/public-assets"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RecoverableImage } from "./RecoverableImage"

let container: HTMLDivElement
let root: Root | null

function image(): HTMLImageElement {
  const result = container.querySelector("img")
  if (!result) throw new Error("expected an image")
  return result
}

function failCurrentImage() {
  act(() => image().dispatchEvent(new Event("error")))
}

describe("RecoverableImage", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement("div")
    root = createRoot(container)
  })

  afterEach(() => {
    if (root) act(() => root?.unmount())
    root = null
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it("falls back after an error and retries the configured image on schedule", () => {
    act(() =>
      root?.render(
        <RecoverableImage src="/configured.png" fallbackSrc="/built-in.png" alt="" />,
      ),
    )

    failCurrentImage()
    expect(image().getAttribute("src")).toBe("/built-in.png")

    act(() => vi.advanceTimersByTime(PUBLIC_ASSET_RECOVERY_INTERVAL - 1))
    expect(image().getAttribute("src")).toBe("/built-in.png")

    act(() => vi.advanceTimersByTime(1))
    expect(image().getAttribute("src")).toBe("/configured.png")
  })

  it("uses a changed configured URL immediately and cancels the old retry", () => {
    act(() =>
      root?.render(<RecoverableImage src="/old.png" fallbackSrc="/built-in.png" alt="" />),
    )
    failCurrentImage()
    expect(vi.getTimerCount()).toBe(1)

    act(() =>
      root?.render(<RecoverableImage src="/new.png" fallbackSrc="/built-in.png" alt="" />),
    )

    expect(image().getAttribute("src")).toBe("/new.png")
    expect(vi.getTimerCount()).toBe(0)
  })

  it("cancels a pending retry when unmounted", () => {
    act(() =>
      root?.render(
        <RecoverableImage src="/configured.png" fallbackSrc="/built-in.png" alt="" />,
      ),
    )
    failCurrentImage()
    expect(vi.getTimerCount()).toBe(1)

    act(() => root?.unmount())
    root = null
    expect(vi.getTimerCount()).toBe(0)
  })
})
