// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
const ui = vi.hoisted(() => ({ setStyleTheme: vi.fn() }))
vi.mock("../stores/ui-store", () => ui)
vi.mock("./styles/win98.css?url", () => ({ default: "/win98.css" }))
vi.mock("./styles/military.css?url", () => ({ default: "/military.css" }))
vi.mock("./styles/zny.css?url", () => ({ default: "/zny.css" }))
import { applyStyleTheme } from "./style-theme"
afterEach(() => { document.documentElement.removeAttribute("data-style-theme"); for (const n of document.querySelectorAll("link[data-style-theme]")) n.remove(); vi.clearAllMocks() })

it.each(["military", "win98", "zny"])("loads only %s while retaining the mounted content", (theme) => {
  const cleanup = applyStyleTheme("default", vi.fn())
  expect(document.querySelector("link[data-style-theme]")).toBeNull()
  cleanup()
  const content = document.createElement("textarea")
  content.value = "未发送的内容"
  document.body.append(content)
  const stop = applyStyleTheme(theme, vi.fn())
  const link = document.querySelector<HTMLLinkElement>("link[data-style-theme]")!
  expect(document.documentElement.dataset.styleTheme).toBeUndefined()
  link.dispatchEvent(new Event("load"))
  expect(document.documentElement.dataset.styleTheme).toBe(theme)
  expect(document.querySelectorAll("link[data-style-theme]")).toHaveLength(1)
  expect(content.value).toBe("未发送的内容")
  stop()
  expect(document.documentElement.dataset.styleTheme).toBeUndefined()
  expect(document.querySelector("link[data-style-theme]")).toBeNull()
  content.remove()
})
it("cancels a pending appearance when the host leaves and reports load failures", () => {
  const error = vi.fn()
  const stop = applyStyleTheme("military", error)
  const link = document.querySelector<HTMLLinkElement>("link[data-style-theme]")!
  stop()
  link.dispatchEvent(new Event("load"))
  expect(document.documentElement.dataset.styleTheme).toBeUndefined()
  const cleanup = applyStyleTheme("military", error)
  document.querySelector("link[data-style-theme]")!.dispatchEvent(new Event("error"))
  expect(error).toHaveBeenCalledOnce()
  expect(document.documentElement.dataset.styleTheme).toBeUndefined()
  cleanup()
})
