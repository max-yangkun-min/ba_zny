// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  DEFAULT_FRONTEND_CONFIG,
  getStoredConfigSnapshot,
  readConfig,
  writeConfig,
} from "./webdav-config"

const LOCAL_STORAGE_KEY = "blade-agent.frontend-config"

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("前端配置只认仍在使用中的字段", () => {
  it("旧 settings.json 里的 backendUrl 被忽略，browserUrl 照常生效", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ backendUrl: "https://elsewhere.example", browserUrl: "https://preview.example" })),
    )

    await expect(readConfig()).resolves.toEqual({ browserUrl: "https://preview.example" })

    // 回写本地缓存时也不能把它带回来
    expect(JSON.parse(window.localStorage.getItem(LOCAL_STORAGE_KEY) ?? "{}")).toEqual({
      browserUrl: "https://preview.example",
    })
  })

  it("本地缓存里的旧 backendUrl 不参与读取", () => {
    window.localStorage.setItem(
      LOCAL_STORAGE_KEY,
      JSON.stringify({ backendUrl: "https://elsewhere.example", browserUrl: "https://preview.example" }),
    )

    expect(getStoredConfigSnapshot()).toEqual({ browserUrl: "https://preview.example" })
  })

  it("保存偏好只写出 browserUrl，不会清掉 browserUrl 本身", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(null, 204))
    vi.stubGlobal("fetch", fetchMock)

    await writeConfig({ browserUrl: "https://preview.example" })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }]
    expect(url).toBe("/frontend_config/settings.json")
    expect(JSON.parse(init.body)).toEqual({ browserUrl: "https://preview.example" })
    expect(getStoredConfigSnapshot()).toEqual({ browserUrl: "https://preview.example" })
  })

  it("没有任何配置时给出空默认值", () => {
    expect(getStoredConfigSnapshot()).toEqual(DEFAULT_FRONTEND_CONFIG)
  })
})
