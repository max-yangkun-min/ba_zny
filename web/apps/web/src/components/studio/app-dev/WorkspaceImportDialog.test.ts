import { describe, expect, it } from "vitest"
import {
  repositoryFolder,
  resolveBrowseRoot,
  runtimePathSegments,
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

describe("runtimePathSegments", () => {
  it("uses the sandbox home as the breadcrumb root", () => {
    expect(runtimePathSegments("/root", "/root/projects/portal")).toEqual([
      { label: "Home", path: "/root" },
      { label: "projects", path: "/root/projects" },
      { label: "portal", path: "/root/projects/portal" },
    ])
  })

  it("uses a Linux daemon home instead of assuming /root", () => {
    expect(
      runtimePathSegments("/opt/blade-workspace", "/opt/blade-workspace/projects/portal"),
    ).toEqual([
      { label: "Home", path: "/opt/blade-workspace" },
      { label: "projects", path: "/opt/blade-workspace/projects" },
      { label: "portal", path: "/opt/blade-workspace/projects/portal" },
    ])
  })

  it("supports Windows daemon paths", () => {
    expect(
      runtimePathSegments(
        String.raw`C:\Users\alice`,
        String.raw`C:\Users\alice\projects\portal`,
      ),
    ).toEqual([
      { label: "Home", path: String.raw`C:\Users\alice` },
      { label: "projects", path: String.raw`C:\Users\alice\projects` },
      { label: "portal", path: String.raw`C:\Users\alice\projects\portal` },
    ])
  })

  it("preserves an absolute Windows drive root", () => {
    expect(runtimePathSegments("C:\\", String.raw`C:\projects\portal`)).toEqual([
      { label: "Home", path: "C:\\" },
      { label: "projects", path: String.raw`C:\projects` },
      { label: "portal", path: String.raw`C:\projects\portal` },
    ])
  })
})

describe("resolveBrowseRoot", () => {
  it("uses the first daemon-authorized root instead of assuming Home", () => {
    expect(resolveBrowseRoot(["/mnt/projects", "/srv/shared"], "")).toBe("/mnt/projects")
  })

  it("resets a stale daemon root after switching to sandbox", () => {
    expect(resolveBrowseRoot(["/root"], "/mnt/projects")).toBe("/root")
  })

  it("keeps the selected root while it remains authorized", () => {
    expect(resolveBrowseRoot(["/mnt/projects", "/srv/shared"], "/srv/shared")).toBe(
      "/srv/shared",
    )
  })
})
