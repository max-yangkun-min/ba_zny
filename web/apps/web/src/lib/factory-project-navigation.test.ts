import { describe, expect, it } from "vitest"
import {
  factoryProjectPath,
  factoryProjectSessionPath,
} from "./factory-project-navigation"

describe("factory project navigation", () => {
  it("uses the project root as the project home", () => {
    expect(factoryProjectPath(42)).toBe("/p/42")
  })

  it("keeps a project session on the session route", () => {
    expect(factoryProjectSessionPath(42, "session/one", { focus: "start" })).toBe(
      "/p/42/chat/session%2Fone?focus=start",
    )
  })

  it("preserves a turn anchor when opening a project session", () => {
    expect(
      factoryProjectSessionPath("project one", "session one", {
        turnId: "turn/one",
      }),
    ).toBe("/p/project%20one/chat/session%20one?turn=turn%2Fone")
  })
})
