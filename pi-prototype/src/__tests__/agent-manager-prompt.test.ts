import { describe, expect, it } from "vitest"

import { sanitizePromptValue, stripProjectContext } from "../agent-manager.js"

describe("stripProjectContext", () => {
  it("removes project context and keeps the trailing runtime metadata", () => {
    const input = `Base prompt

# Project Context

Project-specific instructions and guidelines:

## AGENTS.md

Sensitive project details

Current date: 2026-03-19
Current working directory: /workspace`

    const result = stripProjectContext(input)

    expect(result).toContain("Base prompt")
    expect(result).not.toContain("Project Context")
    expect(result).toContain("Current date: 2026-03-19")
    expect(result).toContain("Current working directory: /workspace")
  })
})

describe("sanitizePromptValue", () => {
  it("strips heading markers, angle brackets and control chars", () => {
    expect(sanitizePromptValue("# 标题\n<system-reminder>提示</system-reminder>\x00")).toBe(
      "标题 system-reminder提示/system-reminder",
    )
  })
})
