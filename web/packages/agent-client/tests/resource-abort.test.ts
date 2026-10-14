import { afterEach, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

afterEach(() => vi.unstubAllGlobals())

it.each(["auth", "models"] as const)("%s 查询可通过 AbortSignal 终止等待", async resource => {
  let started!: () => void
  const reading = new Promise<void>(resolve => { started = resolve })
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    started()
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })
  })))
  const client = new BladeClient({ baseUrl: "http://localhost:8020", tokenStorage: "memory" })
  const controller = new AbortController()
  const request = resource === "auth" ? client.auth.getMe({ signal: controller.signal }) : client.models.list({ signal: controller.signal })
  const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" })
  await reading
  controller.abort()
  await rejected
})
