import { describe, expect, it } from "vitest"

import { projectRefetchInterval, shouldRefetchProjectOnCodeTab } from "../src/pages/project-refresh"

describe("projectRefetchInterval", () => {
  it("polls the project while the code tab is waiting for the repo binding", () => {
    expect(projectRefetchInterval({ activeTab: "code", hasRepo: false })).toBe(2_000)
  })

  it("stops polling after the repo binding is available", () => {
    expect(projectRefetchInterval({ activeTab: "code", hasRepo: true })).toBe(false)
  })

  it("does not poll other project tabs", () => {
    expect(projectRefetchInterval({ activeTab: "chat", hasRepo: false })).toBe(false)
  })

  it("refetches immediately when entering the code tab before the repo binding is loaded", () => {
    expect(shouldRefetchProjectOnCodeTab({ activeTab: "code", hasRepo: false })).toBe(true)
    expect(shouldRefetchProjectOnCodeTab({ activeTab: "code", hasRepo: true })).toBe(false)
    expect(shouldRefetchProjectOnCodeTab({ activeTab: "chat", hasRepo: false })).toBe(false)
  })
})
