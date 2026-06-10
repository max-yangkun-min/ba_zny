import { describe, expect, it } from "vitest"
import { buildHtmlElementSelectionContext } from "../../../src/react/lib/html-element-selection"

describe("buildHtmlElementSelectionContext", () => {
  it("builds a text-first pending context for selected HTML elements", () => {
    const result = buildHtmlElementSelectionContext({
      filePath: "reports/approval.html",
      fileName: "approval.html",
      title: "approval.html",
      selectedAt: "2026-06-09T00:00:00.000Z",
      html: `<button data-blade-id="approval-submit-button">提交审批</button>`,
      selection: {
        tag: "button",
        role: "button",
        visibleText: "提交审批",
        accessibleName: "提交审批",
        attributes: { "data-blade-id": "approval-submit-button", class: "primary" },
        rect: { x: 10, y: 20, width: 80, height: 32 },
        style: { color: "rgb(255, 255, 255)", backgroundColor: "rgb(37, 99, 235)" },
      },
    })

    expect(result.label).toBe("HTML 选中项：按钮「提交审批」")
    expect(result.content).toContain("文件：`reports/approval.html`")
    expect(result.content).toContain("源 HTML 片段")
    expect(result.content).toContain("approval-submit-button")
    expect(result.context.source.locator_confidence).toBe("high")
  })

  it("redacts sensitive attributes and strips URL secrets", () => {
    const result = buildHtmlElementSelectionContext({
      filePath: "index.html",
      html: `<a href="/download?token=secret#hash" data-token="secret">下载</a>`,
      selection: {
        tag: "a",
        visibleText: "下载",
        attributes: {
          href: "/download?token=secret#hash",
          "data-token": "secret",
          value: "typed user text",
        },
      },
    })

    expect(result.context.element.attributes.href).toBe("/download")
    expect(result.context.element.attributes["data-token"]).toBe("[已脱敏]")
    expect(result.context.element.attributes.value).toBe("[已脱敏]")
    expect(result.context.limits.omitted_sensitive_fields).toContain("data-token")
    expect(result.context.limits.omitted_sensitive_fields).toContain("value")
  })
  it("returns an image URL when the selection carries a screenshot", () => {
    const imageUrl = "data:image/png;base64,AAA"
    const result = buildHtmlElementSelectionContext({
      filePath: "index.html",
      html: "<button>提交</button>",
      selection: {
        tag: "button",
        visibleText: "提交",
        attributes: {},
        screenshotDataUrl: imageUrl,
      },
    })

    expect(result.imageUrl).toBe(imageUrl)
    expect(result.context.screenshot?.included).toBe(true)
    expect(result.content).toContain("选中区域截图")
    expect(result.content).toContain("非多模态")
  })

  it("records screenshot failure diagnostics when capture does not produce an image", () => {
    const result = buildHtmlElementSelectionContext({
      filePath: "index.html",
      html: "<button>提交</button>",
      selection: {
        tag: "button",
        visibleText: "提交",
        attributes: {},
        screenshotStatus: "failed",
        screenshotError: "canvas_tainted",
      },
    })

    expect(result.imageUrl).toBeUndefined()
    expect(result.context.screenshot?.included).toBe(false)
    expect(result.context.screenshot?.reason).toBe("canvas_tainted")
    expect(result.content).toContain("截图生成失败")
    expect(result.content).toContain("canvas_tainted")
  })

  it("builds a running-page context without requiring source HTML", () => {
    const result = buildHtmlElementSelectionContext({
      filePath: "http://localhost:5173/#/orders",
      fileName: "订单页面",
      title: "订单页面",
      pageUrl: "http://localhost:5173/#/orders",
      sourceKind: "running_page",
      selection: {
        tag: "button",
        role: "button",
        visibleText: "提交订单",
        accessibleName: "提交订单",
        attributes: { class: "primary" },
        rect: { x: 20, y: 30, width: 100, height: 36 },
      },
    })

    expect(result.context.source_kind).toBe("running_page")
    expect(result.context.preview.mode).toBe("running_page")
    expect(result.context.preview.url).toBe("http://localhost:5173/#/orders")
    expect(result.content).toContain("右侧预览")
    expect(result.content).toContain("页面：`http://localhost:5173/#/orders`")
    expect(result.content).toContain("运行页面未提供源 HTML")
  })
})
