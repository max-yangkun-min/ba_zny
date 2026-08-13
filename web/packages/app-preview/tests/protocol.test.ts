import { describe, expect, it } from "vitest"

import {
  createBladePreviewEnvelope,
  parseBladePreviewEnvelope,
  parseTrustedBladePreviewMessage,
} from "../src/runtime/protocol"

describe("preview protocol", () => {
  it("accepts the fixed start envelope", () => {
    const envelope = createBladePreviewEnvelope("host-to-preview", "start", { requestId: "request-1" })
    expect(parseBladePreviewEnvelope(envelope)).toEqual(envelope)
  })

  it("rejects extra or sensitive selected fields", () => {
    const envelope = createBladePreviewEnvelope("preview-to-host", "selected", {
      requestId: "request-1",
      tag: "button",
      snippet: "secret",
    })
    expect(parseBladePreviewEnvelope(envelope)).toBeNull()
  })

  it("rejects invalid direction and unbounded fields", () => {
    expect(
      parseBladePreviewEnvelope(
        createBladePreviewEnvelope("host-to-preview", "ready", {}),
      ),
    ).toBeNull()
    expect(
      parseBladePreviewEnvelope(
        createBladePreviewEnvelope("preview-to-host", "selected", {
          requestId: "x",
          tag: "a".repeat(65),
        }),
      ),
    ).toBeNull()
  })

  it("requires the exact iframe window and origin", () => {
    const expectedSource = {} as Window
    const envelope = createBladePreviewEnvelope("preview-to-host", "ready", {})
    expect(
      parseTrustedBladePreviewMessage(
        { data: envelope, origin: "https://preview.example", source: expectedSource },
        expectedSource,
        "https://preview.example",
      ),
    ).toEqual(envelope)
    expect(
      parseTrustedBladePreviewMessage(
        { data: envelope, origin: "https://evil.example", source: expectedSource },
        expectedSource,
        "https://preview.example",
      ),
    ).toBeNull()
    expect(
      parseTrustedBladePreviewMessage(
        { data: envelope, origin: "https://preview.example", source: {} as Window },
        expectedSource,
        "https://preview.example",
      ),
    ).toBeNull()
  })
})
