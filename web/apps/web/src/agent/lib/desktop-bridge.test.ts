// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }))
vi.mock("../api/client", () => ({ apiFetch, apiFetchResponse: vi.fn() }))
import { connectMachineAfterAuth, usesCustomTitleBar, isDesktopClient } from "./desktop-bridge"

afterEach(() => { Reflect.deleteProperty(window, "desktop"); apiFetch.mockReset() })

describe("desktop identity confirmation", () => {
  it("drops a late daemon key after identity invalidation", async () => {
    const connectMachine = vi.fn()
    Reflect.set(window, "desktop", { connectMachine })
    let resolveKey!: (value: { key: string }) => void
    apiFetch.mockReturnValue(new Promise((resolve) => { resolveKey = resolve }))
    let currentIdentity = true
    const connecting = connectMachineAfterAuth("old-user", () => currentIdentity)
    expect(apiFetch).toHaveBeenCalledOnce()
    currentIdentity = false
    resolveKey({ key: "old-key" })
    await connecting
    expect(connectMachine).not.toHaveBeenCalled()
  })

  it("connects the confirmed identity and skips requests already stale", async () => {
    const connectMachine = vi.fn().mockResolvedValue(undefined)
    Reflect.set(window, "desktop", { connectMachine })
    apiFetch.mockResolvedValue({ key: "current-key" })
    await connectMachineAfterAuth("current-user", () => true)
    expect(connectMachine).toHaveBeenCalledWith({ userId: "current-user", daemonKey: "current-key" })
    apiFetch.mockClear()
    await connectMachineAfterAuth("old-user", () => false)
    expect(apiFetch).not.toHaveBeenCalled()
  })
})

it("reserves a Web title bar only when the desktop host has no native frame", () => {
  expect(usesCustomTitleBar()).toBe(false)
  Reflect.set(window, "desktop", { nativeFrame: true })
  expect(isDesktopClient()).toBe(true)
  expect(usesCustomTitleBar()).toBe(false)
  Reflect.set(window, "desktop", { nativeFrame: false })
  expect(usesCustomTitleBar()).toBe(true)
})
