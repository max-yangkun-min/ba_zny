import { describe, expect, it } from "vitest"
import {
  repositoryFolder,
  resolveBrowseRoot,
  runtimePathSegments,
} from "./WorkspaceImportDialog"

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
