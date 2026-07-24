import { describe, expect, it } from "vitest"
import { repositoryFolder } from "./WorkspaceImportDialog"

describe("repositoryFolder", () => {
  it("derives the clone folder from the URL path without credentials", () => {
    expect(
      repositoryFolder(
        "https://alice:secret@example.com/team/blade-agent.git?access_token=hidden#main",
      ),
    ).toBe("blade-agent")
  })

  it("supports SSH-style Git addresses", () => {
    expect(repositoryFolder("git@example.com:team/blade-agent.git")).toBe("blade-agent")
  })
})
