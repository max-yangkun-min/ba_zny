import { describe, expect, it } from "vitest"
import { phoneState, sortPhones, type PhoneDevice } from "../src/resources/phones"

function phone(overrides: Partial<PhoneDevice> = {}): PhoneDevice {
  return {
    id: "pmd_1",
    label: "Pixel 8",
    serial: "SN-1",
    created_at: "2026-10-23T12:00:00+00:00",
    online: true,
    adb_online: true,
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
