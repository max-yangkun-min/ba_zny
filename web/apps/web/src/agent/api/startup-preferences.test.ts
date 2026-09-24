import { QueryClient } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  getUserPreferences: vi.fn(async (keys: readonly string[]) =>
    Object.fromEntries(keys.map((key) => [key, key === "ui.notify_task_done" ? "false" : null])),
  ),
}))

vi.mock("./user-preferences", () => ({ getUserPreferences: mocks.getUserPreferences }))

import {
  readStartupPreference,
  rememberStartupPreference,
  STARTUP_PREFERENCE_KEYS,
  startupPreferencesQueryKey,
} from "./startup-preferences"

afterEach(() => {
  ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = undefined
  mocks.getUserPreferences.mockClear()
})

describe("startup preferences", () => {
  // 冷启动时多个消费方几乎同时读不同的 key：必须合成一次批量请求，后到的复用缓存。
  it("shares one batch request between readers", async () => {
    const queryClient = new QueryClient()
    ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient

    const [enabled, system] = await Promise.all([
      readStartupPreference("ui.notify_task_done"),
      readStartupPreference("ui.notify_task_done.system"),
    ])
    const persistent = await readStartupPreference("sandbox.persistent_default")

    expect([enabled, system, persistent]).toEqual(["false", null, null])
    expect(mocks.getUserPreferences).toHaveBeenCalledTimes(1)
    expect(mocks.getUserPreferences).toHaveBeenCalledWith(STARTUP_PREFERENCE_KEYS)

    rememberStartupPreference("sandbox.persistent_default", "true")
    expect(await readStartupPreference("sandbox.persistent_default")).toBe("true")
    expect(queryClient.getQueryData(startupPreferencesQueryKey)).toMatchObject({
      "ui.notify_task_done": "false",
      "sandbox.persistent_default": "true",
    })
    expect(mocks.getUserPreferences).toHaveBeenCalledTimes(1)
  })
})
