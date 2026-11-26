// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { DocxPreview as SharedPreview } from "@blade-hq/ui/previews/DocxPreview"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { describe, expect, it, vi } from "vitest"

import { DocxPreview } from "./DocxPreview"
import { apiFetchResponse } from "@/agent"

vi.mock("@/agent", () => ({ apiFetchResponse: vi.fn(), getBaseUrl: () => "" }))

describe("Word font rendering", () => {
  it.each([true, false])("renders explicit and theme fonts with BA fonts enabled=%s", async enabled => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
    const file = join(dirname(fileURLToPath(import.meta.url)), "fixtures/east-asian-theme.docx")
    const blob = new Blob([new Uint8Array(readFileSync(file))])
    vi.mocked(apiFetchResponse).mockResolvedValue({ blob: async () => blob } as Response)

    const mount = document.createElement("div")
    document.body.appendChild(mount)
    const root = createRoot(mount)
    try {
      await act(async () => root.render(enabled
        ? <DocxPreview src="/sample.docx" />
        : <SharedPreview src="/sample.docx" fetchFile={apiFetchResponse} />))
      const frame = mount.querySelector("iframe")!
      await act(async () => { frame.dispatchEvent(new Event("load")) })
      const doc = frame.contentDocument!
      await vi.waitFor(() => expect(doc.querySelector("section")).toBeTruthy())
      const spans = [...doc.querySelectorAll("span")]
      const fontOf = (text: string) => spans.find(span => span.textContent === text)?.style.fontFamily

      expect(fontOf("显式宋体正文")).toContain("SimSun")
      // Normal uses minorEastAsia with an empty a:ea and a Hans supplement.
      // The title uses majorEastAsia with a non-empty a:ea.
      const styles = [...doc.body.querySelectorAll("style")].map(style => style.textContent).join("\n")
      expect(styles.includes("SimSun")).toBe(enabled)
      expect(fontOf("主题标题")?.includes("方正小标宋简体")).toBe(enabled)
      expect(doc.body.textContent).toContain("主题宋体正文")
    } finally {
      await act(async () => root.unmount())
      mount.remove()
      vi.unstubAllGlobals()
    }
  })
})
