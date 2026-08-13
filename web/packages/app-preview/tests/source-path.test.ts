import { describe, expect, it } from "vitest"

import { normalizeSourceLocation } from "../src/runtime/source-path"

const options = { viteRoot: "/workspace/project", workspaceRoot: "/workspace" }

describe("source path normalization", () => {
  it.each([
    ["src/App.tsx?t=1", "project/src/App.tsx"],
    ["App.tsx", "App.tsx"],
    ["/@fs//workspace/project/src/App.jsx#x", "project/src/App.jsx"],
    ["file:///workspace/project/src/App.tsx", "project/src/App.tsx"],
    ["/workspace/project/src/App.tsx", "project/src/App.tsx"],
    ["/src/App.tsx", "project/src/App.tsx"],
  ])("normalizes %s", (input, expected) => {
    expect(normalizeSourceLocation(input, 3, 4, options)).toEqual({
      path: expected,
      line: 3,
      column: 4,
    })
  })

  it.each([
    "/workspace/projectish/App.tsx",
    "/workspace/other/App.tsx",
    "../../secret.tsx",
    "src/App.js",
    "src/%2e%2e/secret.tsx",
  ])("rejects paths outside the Vite project or unsupported source: %s", (input) => {
    expect(normalizeSourceLocation(input, 1, 1, options)).toBeUndefined()
  })
})
