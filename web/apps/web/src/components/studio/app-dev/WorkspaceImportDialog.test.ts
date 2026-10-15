import { describe, expect, it } from "vitest"
import {
  repositoryFolder,
  workspacePathSegments,
} from "./WorkspaceImportDialog"
import { folderUploadPath, isReservedFolderUploadPath } from "./project-upload"

describe("folderUploadPath", () => {
  it("places the selected folder contents at the project root", () => {
    expect(folderUploadPath("my-app/src/main.ts", "main.ts")).toBe("src/main.ts")
  })

  it("falls back to the file name when a relative path is unavailable", () => {
    expect(folderUploadPath("", "README.md")).toBe("README.md")
  })

  it("normalizes Windows-style relative paths", () => {
    expect(folderUploadPath(String.raw`my-app\src\main.ts`, "main.ts")).toBe(
      "src/main.ts",
    )
  })
})

describe("isReservedFolderUploadPath", () => {
  it("filters project metadata that the platform must not import", () => {
    expect(isReservedFolderUploadPath(".git/config")).toBe(true)
    expect(isReservedFolderUploadPath(".agents/settings.json")).toBe(true)
    expect(isReservedFolderUploadPath("项目资料/旧文件.md")).toBe(true)
    expect(isReservedFolderUploadPath("src/.git-label.ts")).toBe(false)
  })
})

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

describe("workspacePathSegments", () => {
  it("uses the sandbox home as the breadcrumb root", () => {
    expect(workspacePathSegments("/root/projects/portal")).toEqual([
      { label: "Home", path: "/root" },
      { label: "projects", path: "/root/projects" },
      { label: "portal", path: "/root/projects/portal" },
    ])
  })

})
