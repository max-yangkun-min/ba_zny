// @vitest-environment jsdom
import { BladeClient } from "@blade-hq/agent-client"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { ImageLightbox } from "../../src/chat/ImageLightbox"
import { BladeProvider } from "../../src/context"

const state = { client: null as BladeClient | null }
let root: Root | undefined
let container: HTMLDivElement | undefined
afterEach(async () => {
  await act(async () => root?.unmount())
  container?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it("downloads and opens the authenticated original without navigating to the protected URL", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL = vi.fn(() => "blob:original")
    static revokeObjectURL = vi.fn()
  })
  const fetchImpl = vi.fn(async () => new Response(new Blob(["image"], { type: "image/png" })))
  state.client = new BladeClient({ baseUrl: "https://backend.test", token: "owner", fetchImpl })
  const src = `/api/sessions/session/media/${"a".repeat(64)}`
  const downloads: string[] = []
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    downloads.push(this.href)
  })
  const open = vi.spyOn(window, "open").mockReturnValue(null)
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(
      <BladeProvider client={state.client!}>
        <ImageLightbox open onOpenChange={() => {}} images={[{ src, alt: "截图" }]} />
      </BladeProvider>,
    )
  })
  const image = document.querySelector('img[alt="截图"]')!
  expect(image.getAttribute("src")).toBe("blob:original")
  await act(async () => image.dispatchEvent(new Event("load")))
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[title="下载图片"]')!.click()
    document.querySelector<HTMLButtonElement>('[title="新标签页打开"]')!.click()
  })
  expect(downloads).toEqual(["blob:original"])
  expect(open).toHaveBeenCalledWith("blob:original", "_blank", "noopener,noreferrer")
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  const request = fetchImpl.mock.calls[0] as unknown as [URL, RequestInit]
  expect(String(request[0])).toBe(`https://backend.test${src}`)
  expect(new Headers(request[1].headers).get("Authorization")).toBe("Bearer owner")
})
