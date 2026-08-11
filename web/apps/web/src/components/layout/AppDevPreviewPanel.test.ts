import { describe, expect, it } from "vitest"
import {
  canSelectPageElements,
  hasRenderedContent,
  shouldFallbackToPreviewProxy,
} from "./AppDevPreviewPanel"

const fallbackBase = {
  reachable: true,
  browserReachable: true as boolean | undefined,
  iframeLoaded: true,
  requiresProxy: false,
  selectionBridgeReady: false,
  useProxyPreview: false,
  proxyBreaksPage: false,
}

describe("shouldFallbackToPreviewProxy", () => {
  it("keeps a successfully loaded direct preview even when the selection bridge is unavailable", () => {
    expect(shouldFallbackToPreviewProxy(fallbackBase)).toBe(false)
  })

  it("falls back while a reachable direct preview has not loaded", () => {
    expect(shouldFallbackToPreviewProxy({ ...fallbackBase, iframeLoaded: false })).toBe(true)
  })

  it("does not schedule another fallback after switching to the proxy", () => {
    expect(
      shouldFallbackToPreviewProxy({ ...fallbackBase, iframeLoaded: false, useProxyPreview: true }),
    ).toBe(false)
  })

  it("falls back when the browser cannot reach a server-reachable preview", () => {
    expect(shouldFallbackToPreviewProxy({ ...fallbackBase, browserReachable: false })).toBe(true)
  })

  it("falls back when upstream headers block iframe embedding", () => {
    expect(shouldFallbackToPreviewProxy({ ...fallbackBase, requiresProxy: true })).toBe(true)
  })

  it("stops falling back once the proxy is known to blank this page", () => {
    // 探测已经证明代理会让这个页面白掉，自动切过去同样只会白屏。
    expect(
      shouldFallbackToPreviewProxy({
        ...fallbackBase,
        requiresProxy: true,
        iframeLoaded: false,
        proxyBreaksPage: true,
      }),
    ).toBe(false)
  })
})

describe("canSelectPageElements", () => {
  it("allows an attempt on a loaded preview so the proxy can be probed once", () => {
    expect(
      canSelectPageElements({
        selectionBridgeReady: false,
        iframeLoaded: true,
        proxyBreaksPage: false,
      }),
    ).toBe(true)
  })

  it("stops offering selection once the proxy is known to blank this page", () => {
    expect(
      canSelectPageElements({
        selectionBridgeReady: false,
        iframeLoaded: true,
        proxyBreaksPage: true,
      }),
    ).toBe(false)
  })

  it("stays unavailable before the preview has loaded", () => {
    expect(
      canSelectPageElements({
        selectionBridgeReady: false,
        iframeLoaded: false,
        proxyBreaksPage: false,
      }),
    ).toBe(false)
  })

  it("trusts a page that already reported its selection bridge", () => {
    // 桥接的首次 ready 可能早于父页面注册监听而丢失，所以 iframeLoaded 也要参与判定，
    // 否则按钮会永久灰死。
    expect(
      canSelectPageElements({
        selectionBridgeReady: true,
        iframeLoaded: false,
        proxyBreaksPage: false,
      }),
    ).toBe(true)
  })
})

const box = (width: number, height: number) => ({ getBoundingClientRect: () => ({ width, height }) })

describe("hasRenderedContent", () => {
  it("treats visible text as rendered", () => {
    expect(hasRenderedContent({ innerText: "全部任务", querySelectorAll: () => [] })).toBe(true)
  })

  it("treats an empty shell as not rendered", () => {
    // 现代前端应用的 HTML 是空壳，脚本挂掉时 body 里只剩一个空容器。
    expect(hasRenderedContent({ innerText: "  \n ", querySelectorAll: () => [] })).toBe(false)
  })

  it("treats a text-free page with a visible image as rendered", () => {
    expect(hasRenderedContent({ innerText: "", querySelectorAll: () => [box(320, 200)] })).toBe(true)
  })

  it("does not let a hidden icon pass a broken page off as rendered", () => {
    expect(hasRenderedContent({ innerText: "", querySelectorAll: () => [box(0, 0)] })).toBe(false)
  })

  it("treats an unreadable document as not rendered", () => {
    expect(hasRenderedContent(null)).toBe(false)
    expect(hasRenderedContent(undefined)).toBe(false)
  })
})
