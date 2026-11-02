import type { BladeClient, SessionPlugin } from "@blade-hq/agent-client/internal"
import { fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SessionPluginIcon, sessionPluginLabel } from "../src/components/SessionPluginIcon"

const plugin: SessionPlugin = {
  name: "crm",
  display_name: "客户系统",
  icon: "d1",
  installed: true,
  active: true,
  projected: true,
  status: "valid",
}

function stubObjectUrls() {
  let counter = 0
  const revoked: string[] = []
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    writable: true,
    value: () => {
      counter += 1
      return `blob:stub-${counter}`
    },
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    writable: true,
    value: (url: string) => {
      revoked.push(url)
    },
  })
  return { revoked }
}

function clientFor(fetchSessionPluginIcon: (sessionId: string, name: string) => Promise<Blob>) {
  return { sessions: { fetchSessionPluginIcon } } as unknown as BladeClient
}

describe("sessionPluginLabel", () => {
  it("声明了显示名就用显示名，否则回退技术 ID", () => {
    expect(sessionPluginLabel({ name: "crm", display_name: "客户系统" })).toBe("客户系统")
    expect(sessionPluginLabel({ name: "crm", display_name: "   " })).toBe("crm")
    expect(sessionPluginLabel({ name: "crm", display_name: null })).toBe("crm")
    expect(sessionPluginLabel({ name: "crm" })).toBe("crm")
  })
})

describe("SessionPluginIcon", () => {
  it("不同客户端不共享图片缓存，解码失败也回退占位", async () => {
    stubObjectUrls()
    const firstFetch = vi.fn().mockResolvedValue(new Blob(["invalid"], { type: "image/png" }))
    const secondFetch = vi.fn().mockResolvedValue(new Blob(["other"], { type: "image/png" }))
    const first = render(<SessionPluginIcon client={clientFor(firstFetch)} sessionId="same" plugin={plugin} />)
    await waitFor(() => expect(first.container.querySelector("img")).toBeTruthy())
    fireEvent.error(first.container.querySelector("img")!)
    expect(first.container.querySelector('[data-plugin-icon="placeholder"]')).toBeTruthy()
    const second = render(<SessionPluginIcon client={clientFor(secondFetch)} sessionId="same" plugin={plugin} />)
    await waitFor(() => expect(second.container.querySelector("img")).toBeTruthy())
    expect(secondFetch).toHaveBeenCalledTimes(1)
  })

  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("没有图标声明时直接给出通用占位，不发起请求", async () => {
    const fetch = vi.fn()
    const { container } = render(
      <SessionPluginIcon client={clientFor(fetch)} sessionId="s1" plugin={{ ...plugin, name: "no-icon", icon: null }} />,
    )
    await Promise.resolve()
    expect(container.querySelector('[data-plugin-icon="placeholder"]')).toBeTruthy()
    expect(fetch).not.toHaveBeenCalled()
  })

  it("图标加载成功后渲染图片，卸载时释放对象 URL", async () => {
    const { revoked } = stubObjectUrls()
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" })
    const fetch = vi.fn().mockResolvedValue(blob)
    const { container, unmount } = render(
      <SessionPluginIcon client={clientFor(fetch)} sessionId="s1" plugin={{ ...plugin, name: "loaded" }} />,
    )

    await waitFor(() => expect(container.querySelector("img")).toBeTruthy())
    expect(container.querySelector("img")?.getAttribute("src")).toMatch(/^blob:stub-/)
    expect(container.querySelector('[data-plugin-icon="image"]')).toBeTruthy()
    expect(fetch).toHaveBeenCalledWith("s1", "loaded")
    unmount()
    expect(revoked).toHaveLength(1)
  })

  it("图标请求失败时保持占位与固定尺寸，不抛错也不改状态", async () => {
    stubObjectUrls()
    const fetch = vi.fn().mockRejectedValue(new Error("offline"))
    const { container } = render(
      <SessionPluginIcon
        client={clientFor(fetch)}
        sessionId="s1"
        plugin={{ ...plugin, name: "broken" }}
        className="extra"
      />,
    )

    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    const placeholder = container.querySelector<HTMLElement>('[data-plugin-icon="placeholder"]')
    expect(placeholder).toBeTruthy()
    expect(placeholder?.style.width).toBe("20px")
    expect(placeholder?.style.height).toBe("20px")
    expect(placeholder?.className).toContain("extra")
    expect(container.querySelector("img")).toBeNull()
  })

  it("失败不会被缓存，重新挂载可以再试一次", async () => {
    stubObjectUrls()
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(new Blob([new Uint8Array([7])], { type: "image/png" }))
    const client = clientFor(fetch)

    const first = render(
      <SessionPluginIcon client={client} sessionId="retry" plugin={{ ...plugin, name: "retryable" }} />,
    )
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    expect(first.container.querySelector("img")).toBeNull()
    first.unmount()

    const second = render(
      <SessionPluginIcon client={client} sessionId="retry" plugin={{ ...plugin, name: "retryable" }} />,
    )
    await waitFor(() => expect(second.container.querySelector("img")).toBeTruthy())
    expect(fetch).toHaveBeenCalledTimes(2)
    second.unmount()
  })

  it("同一个图标在多个挂载之间复用同一份 blob", async () => {
    stubObjectUrls()
    const fetch = vi.fn().mockResolvedValue(new Blob([new Uint8Array([9])], { type: "image/png" }))
    const client = clientFor(fetch)

    const first = render(
      <SessionPluginIcon client={client} sessionId="dedup" plugin={{ ...plugin, name: "dedup" }} />,
    )
    await waitFor(() => expect(first.container.querySelector("img")).toBeTruthy())
    first.unmount()
    const second = render(
      <SessionPluginIcon client={client} sessionId="dedup" plugin={{ ...plugin, name: "dedup" }} />,
    )
    await waitFor(() => expect(second.container.querySelector("img")).toBeTruthy())
    second.unmount()

    expect(fetch).toHaveBeenCalledTimes(1)
  })
})


it("连接器复用包内 data 图片，不请求插件安装接口，解码失败回退占位", () => {
  const fetchIcon = vi.fn()
  const fetchSessionPluginIcon = vi.fn()
  const client = { plugins: { fetchIcon }, sessions: { fetchSessionPluginIcon } } as unknown as BladeClient
  const icon = "data:image/png;base64,iVBORw0KGgo="
  const { container } = render(<SessionPluginIcon client={client} sessionId={null} plugin={{ name: "connector.builtin.github", icon }} />)
  expect(container.querySelector("img")?.getAttribute("src")).toBe(icon)
  expect(fetchIcon).not.toHaveBeenCalled()
  expect(fetchSessionPluginIcon).not.toHaveBeenCalled()
  fireEvent.error(container.querySelector("img")!)
  expect(container.querySelector('[data-plugin-icon="placeholder"]')).toBeTruthy()
})
