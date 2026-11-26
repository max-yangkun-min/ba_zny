// @vitest-environment jsdom
import { DocxPreview as SharedPreview } from "@blade-hq/ui/previews/DocxPreview"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { DocxPreview } from "./DocxPreview"

vi.mock("@/agent", () => ({ apiFetchResponse: vi.fn(), getBaseUrl: vi.fn() }))

function framePolicy(element: React.ReactElement) {
  const parser = new DOMParser()
  const frame = parser.parseFromString(renderToStaticMarkup(element), "text/html").querySelector("iframe")!
  expect(frame.getAttribute("sandbox")).toBe("allow-same-origin")
  return parser.parseFromString(frame.srcdoc, "text/html").querySelector("meta[http-equiv]")?.getAttribute("content")
}

const basePolicy = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; base-uri 'none'; form-action 'none'"

describe("Word preview font policy", () => {
  it("adds only the BA document font directory", () => {
    expect(framePolicy(<DocxPreview src="/sample.docx" />)).toBe(
      basePolicy.replace("font-src data: blob:", `font-src data: blob: ${location.origin}/fonts/documents/`),
    )
  })

  it.each([undefined, "/", "//other.test/fonts/", "/fonts/../", "/fonts/;"])(
    "keeps the default host policy for directory %s",
    (directory) => {
      const fonts = directory ? { directory, css: "" } : undefined
      expect(framePolicy(<SharedPreview src="/sample.docx" fetchFile={fetch} fonts={fonts} />)).toBe(basePolicy)
    },
  )
})
