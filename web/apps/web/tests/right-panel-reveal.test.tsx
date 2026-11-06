// @vitest-environment jsdom
import { beforeEach as beforeProfileTest } from "vitest"
import { seedOriginalProfile } from "../src/agent/test/pack-profile-fixture"
// @vitest-environment-options { "url": "http://localhost/" }

import { act, useCallback, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/agent", async () => {
  const { create } = await import("zustand")
  return {
    useUiStore: create<{ rightTabActivationId: number }>()(() => ({
      rightTabActivationId: 0,
    })),
  }
})

import { useUiStore } from "@/agent"
import { useRightPanelReveal } from "../src/components/layout/use-right-panel-reveal"

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean
}
reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true

function RevealHarness({ enabled = true }: { enabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const reveal = useCallback(() => setOpen(true), [])
  useRightPanelReveal(reveal, enabled)
  return <div data-open={open} />
}

describe("right panel reveal", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    useUiStore.setState({
      rightTabActivationId: 0,
    })
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it("keeps the panel closed for its initial activation state", () => {
    act(() => root.render(<RevealHarness />))

    expect(container.firstElementChild?.getAttribute("data-open")).toBe("false")
  })

  it("reveals the factory shell when a blade ui preview activates the right panel", () => {
    act(() => root.render(<RevealHarness />))

    act(() => {
      useUiStore.setState((state) => ({
        rightTabActivationId: state.rightTabActivationId + 1,
      }))
    })

    expect(container.firstElementChild?.getAttribute("data-open")).toBe("true")
  })

  it("does not reveal the panel outside a conversation view", () => {
    act(() => root.render(<RevealHarness enabled={false} />))

    act(() => {
      useUiStore.setState((state) => ({
        rightTabActivationId: state.rightTabActivationId + 1,
      }))
    })

    expect(container.firstElementChild?.getAttribute("data-open")).toBe("false")
  })
})

beforeProfileTest(seedOriginalProfile)
