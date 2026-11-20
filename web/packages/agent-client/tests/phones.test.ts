import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import { phoneState, sortPhones, type PhoneDevice } from "../src/resources/phones"

function phone(overrides: Partial<PhoneDevice> = {}): PhoneDevice {
  return {
    id: "pmd_1",
    label: "Pixel 8",
    machine_id: "SN-1",
    created_at: "2026-10-23T12:00:00+00:00",
    online: true,
    enabled: false,
    ...overrides,
  }
}

describe("phoneState", () => {
  it.each([
    ["在线未启用", { online: true, enabled: false }, "idle"],
    ["离线未启用", { online: false, enabled: false }, "offline"],
    ["在线已启用", { online: true, enabled: true }, "enabled"],
    ["离线已启用", { online: false, enabled: true }, "enabled"],
  ] as const)("%s", (_name, patch, expected) => {
    // 与 computerState 同一套优先级：启用优先于在线，界面据此决定要不要显示
    // 勾选后的状态，而不是因为设备掉线就把用户的勾选丢掉。
    expect(phoneState(phone(patch))).toBe(expected)
  })
})

describe("sortPhones", () => {
  const at = (n: number) => `2026-10-23T0${n}:00:00+00:00`

  it("按接入时间排，不因在线状态重排", () => {
    const sorted = sortPhones([
      phone({ id: "c", created_at: at(3) }),
      phone({ id: "a", created_at: at(1), online: false }),
      phone({ id: "b", created_at: at(2) }),
    ])
    expect(sorted.map((p) => p.id)).toEqual(["a", "b", "c"])
  })

  it("接入时间相同时按名字排", () => {
    const sorted = sortPhones([
      phone({ id: "b", label: "zeta", created_at: at(1) }),
      phone({ id: "a", label: "alpha", created_at: at(1) }),
    ])
    expect(sorted.map((p) => p.id)).toEqual(["a", "b"])
  })
})

it("通过会话电脑接口读取安卓设备并更新启用状态", async () => {
  const android = phone({ id: "android/1", os: "Android 15", enabled: false })
  const updated = { ...android, enabled: true }
  const client = new BladeClient({ baseUrl: "https://blade.example" })
  const json = vi.spyOn(client, "json")
    .mockResolvedValueOnce({ computers: [android, phone({ os: "linux" }), phone({ os: null })] })
    .mockResolvedValueOnce(updated)

  await expect(client.phones.listForSession("chat/1")).resolves.toEqual({ phones: [android] })
  await expect(client.phones.setEnabled("chat/1", android.id, true)).resolves.toEqual(updated)
  expect(json).toHaveBeenNthCalledWith(1, "GET", "/api/sessions/chat%2F1/computers")
  expect(json).toHaveBeenNthCalledWith(2, "PUT", "/api/sessions/chat%2F1/computers/android%2F1/enabled", { enabled: true })
})
