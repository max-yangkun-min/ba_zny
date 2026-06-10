import { describe, expect, it } from "vitest"
import { locateHtmlElementSource } from "../../../src/react/lib/html-source-locator"

describe("locateHtmlElementSource", () => {
  it("locates a unique data-blade-id with high confidence", () => {
    const html = `<main>\n<button data-blade-id="submit-action" class="primary">提交</button>\n</main>`

    const result = locateHtmlElementSource(html, {
      tag: "button",
      attributes: { "data-blade-id": "submit-action" },
      visibleText: "提交",
    })

    expect(result.locatorConfidence).toBe("high")
    expect(result.snippet).toContain("data-blade-id=\"submit-action\"")
    expect(result.startLine).toBe(2)
  })

  it("falls back to visible text with medium confidence", () => {
    const html = "<section><button>取消</button><button>确认发布</button></section>"

    const result = locateHtmlElementSource(html, {
      tag: "button",
      attributes: {},
      visibleText: "确认发布",
    })

    expect(result.locatorConfidence).toBe("medium")
    expect(result.snippet).toContain("确认发布")
  })

  it("returns low confidence anchors when duplicate text cannot locate uniquely", () => {
    const html = "<button>保存</button><button>保存</button>"

    const result = locateHtmlElementSource(html, {
      tag: "button",
      attributes: {},
      visibleText: "保存",
    })

    expect(result.locatorConfidence).toBe("low")
    expect(result.snippet).toBeUndefined()
    expect(result.searchAnchors).toContain('text="保存"')
  })
})
