import { act, render, waitFor } from "@testing-library/react"
import { BladeClient } from "@blade-hq/agent-client"
import { afterEach, expect, it, vi } from "vitest"
import { MessageImage } from "../src/components/MessageImage"

const src = `/api/sessions/session/media/${"a".repeat(64)}`
afterEach(() => vi.unstubAllGlobals())

it("loads visible images with bearer authentication and releases object URLs", async () => {
  let intersect: (entries: { isIntersecting: boolean }[]) => void = () => {}
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: typeof intersect) { intersect = callback }
    observe() {}
    disconnect() {}
  })
  const create = vi.fn(() => "blob:picture")
  const revoke = vi.fn()
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = create
    static revokeObjectURL = revoke
  })
  const fetchImpl = vi.fn(async () => new Response(new Blob(["image"], { type: "image/png" })))
  const client = new BladeClient({ baseUrl: "https://backend.test", token: "owner", fetchImpl })
  const view = render(<MessageImage src={src} client={client} alt="截图" />)
  expect(fetchImpl).not.toHaveBeenCalled()
  act(() => intersect([{ isIntersecting: true }]))
  await waitFor(() => expect(view.getByAltText("截图").getAttribute("src")).toBe("blob:picture"))
  const request = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit]
  expect(String(request[0])).toBe(`https://backend.test${src}?variant=preview`)
  expect(new Headers(request[1].headers).get("Authorization")).toBe("Bearer owner")
  view.unmount()
  expect(revoke).toHaveBeenCalledWith("blob:picture")
})

it("does not fetch external images through BladeClient", () => {
  const fetchImpl = vi.fn()
  const client = new BladeClient({ baseUrl: "https://backend.test", token: "secret", fetchImpl })
  const view = render(<MessageImage src="https://outside.test/a.png" client={client} alt="外部图片" />)
  expect(view.getByAltText("外部图片").getAttribute("src")).toBe("https://outside.test/a.png")
  expect(fetchImpl).not.toHaveBeenCalled()
})


it("loads token-scoped share images without an owner login", async () => {
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:shared")
    static revokeObjectURL = vi.fn()
  })
  const fetchImpl = vi.fn(async () => new Response(new Blob(["image"])))
  const client = new BladeClient({ baseUrl: "https://backend.test", fetchImpl })
  const source = `/api/share/public-token/media/${"b".repeat(64)}`
  const view = render(<MessageImage src={source} client={client} original alt="分享图片" />)
  await waitFor(() => expect(view.getByAltText("分享图片").getAttribute("src")).toBe("blob:shared"))
  const request = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit]
  expect(String(request[0])).toBe(`https://backend.test${source}`)
  expect(new Headers(request[1].headers).get("Authorization")).toBeNull()
  view.unmount()
})
