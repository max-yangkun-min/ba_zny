import { describe, expect, it } from "vitest"
import {
  contextProjectionData,
  getContextDisplayState,
} from "../src/schemas/context"

function context(kind: string) {
  const value = contextProjectionData({
    context_kind: kind,
    context_key: "key",
    context_name: kind,
    context_order: 100,
    context_action: "published",
    context_revision: "sha256:1",
    sources: [],
  })
  if (!value) throw new Error("invalid Context fixture")
  return value
}

describe("Context display mapping", () => {
  it.each([
    ["agent-instructions", "项目说明"],
    ["skill-catalog", "可用能力"],
    ["runtime-context", "当前工作环境"],
    ["workspace-context", "当前工作区环境"],
  ])("maps %s to business title", (kind, title) => {
    const display = getContextDisplayState(context(kind))

    expect(display.title).toBe(title)
    expect(`${display.title}${display.summary}${display.detail}`).not.toMatch(
      /source\.kind|revision|role merge|published|retained/,
    )
  })
})
