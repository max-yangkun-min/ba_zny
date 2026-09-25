import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ComposerAttachmentViewport } from "../../src/rich-input/ComposerAttachmentViewport"

describe("ComposerAttachmentViewport", () => {
  it("附件过多时限制高度并在区域内滚动", () => {
    const html = renderToStaticMarkup(
      <ComposerAttachmentViewport className="border-b">
        <span>附件</span>
      </ComposerAttachmentViewport>,
    )

    expect(html).toContain("max-h-40")
    expect(html).toContain("overflow-y-auto")
    expect(html).toContain("overscroll-contain")
    expect(html).toContain("border-b")
  })
})
