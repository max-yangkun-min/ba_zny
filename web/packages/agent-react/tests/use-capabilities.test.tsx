// @vitest-environment jsdom
import type { BladeClient, CapabilitySnapshot } from "@blade-hq/agent-client"
import { act, renderHook } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { useCapabilities } from "../src/hooks/use-capabilities"

afterEach(() => vi.useRealTimers())
it("preserves a valid snapshot during refresh and removes allow on failure", async () => {
  vi.useFakeTimers()
  let reject!: (error: Error) => void
  const get = vi.fn().mockResolvedValueOnce({ status: "known", capabilities: ["browser.use"], expires_at: new Date(Date.now() + 30_000).toISOString() } satisfies CapabilitySnapshot)
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
  const client = { token: "alice", capabilities: { get } } as unknown as BladeClient
  const view = renderHook(() => useCapabilities(client))
  await act(async () => { await Promise.resolve() })
  expect(view.result.current?.capabilities).toEqual(["browser.use"])
  await act(async () => { await vi.advanceTimersByTimeAsync(25_000) })
  expect(get).toHaveBeenCalledTimes(2)
  expect(view.result.current?.capabilities).toEqual(["browser.use"])
  await act(async () => { reject(new Error("offline")); await Promise.resolve() })
  expect(view.result.current?.status).toBe("unknown")
  expect(view.result.current?.capabilities).toEqual([])
  view.unmount()
})
