// @vitest-environment jsdom
import { BladeClient } from "@blade-hq/agent-client"
import { act, useState } from "react"
import { Dialog } from "radix-ui"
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


it("keeps image controls interactive inside a parent dialog and restores its focus", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  function Parent() {
    const [open, setOpen] = useState(false)
    return <Dialog.Root defaultOpen><Dialog.Portal><Dialog.Content aria-describedby={undefined}>
      <Dialog.Title>工具详情</Dialog.Title>
      <button type="button" onClick={() => setOpen(true)}>查看图片</button>
      <ImageLightbox open={open} onOpenChange={setOpen} images={[{src:"data:image/png;base64,AA==",alt:"示例图片"}]} />
    </Dialog.Content></Dialog.Portal></Dialog.Root>
  }
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(<Parent />))
  const opener = document.querySelector<HTMLButtonElement>("button")!
  opener.focus()
  await act(async () => opener.click())
  const dialogs = document.querySelectorAll('[role="dialog"]')
  expect(dialogs).toHaveLength(2)
  expect(getComputedStyle(dialogs[1]).pointerEvents).toBe("auto")
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="放大图片"]')!.click())
  expect(document.body.textContent).toContain("150%")
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2)
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关闭图片预览"]')!.click())
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  await vi.waitFor(() => expect(document.activeElement).toBe(opener))
  await act(async () => opener.click())
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
})
