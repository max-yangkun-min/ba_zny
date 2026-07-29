import { describe, expect, it } from "vitest"
import { shouldFallbackToPreviewProxy } from "./AppDevPreviewPanel"

describe("shouldFallbackToPreviewProxy", () => {
  it("keeps a successfully loaded direct preview even when the selection bridge is unavailable", () => {
    expect(
      shouldFallbackToPreviewProxy({
        reachable: true,
        browserReachable: true,
        iframeLoaded: true,
        requiresProxy: false,
        selectionBridgeReady: false,
        useProxyPreview: false,
      }),
    ).toBe(false)
  })

  it("falls back while a reachable direct preview has not loaded", () => {
    expect(
      shouldFallbackToPreviewProxy({
        reachable: true,
        browserReachable: true,
        iframeLoaded: false,
        requiresProxy: false,
        selectionBridgeReady: false,
        useProxyPreview: false,
      }),
    ).toBe(true)
  })

  it("does not schedule another fallback after switching to the proxy", () => {
    expect(
      shouldFallbackToPreviewProxy({
        reachable: true,
        browserReachable: true,
        iframeLoaded: false,
        requiresProxy: false,
        selectionBridgeReady: false,
        useProxyPreview: true,
      }),
    ).toBe(false)
  })

  it("falls back when the browser cannot reach a server-reachable preview", () => {
    expect(
      shouldFallbackToPreviewProxy({
        reachable: true,
        browserReachable: false,
        iframeLoaded: true,
        requiresProxy: false,
        selectionBridgeReady: false,
        useProxyPreview: false,
      }),
    ).toBe(true)
  })

  it("falls back when upstream headers block iframe embedding", () => {
    expect(
      shouldFallbackToPreviewProxy({
        reachable: true,
        browserReachable: true,
        iframeLoaded: true,
        requiresProxy: true,
        selectionBridgeReady: false,
        useProxyPreview: false,
      }),
    ).toBe(true)
  })
})
