import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { createElement, type PropsWithChildren } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import {
  localProjectSelection,
  repositoryFolder,
  WorkspaceImportDialog,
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

vi.mock("@blade-hq/ui/composites/dialog", () => ({
  Dialog: ({ children }: PropsWithChildren) => createElement("div", { role: "dialog" }, children),
  DialogContent: ({ children }: PropsWithChildren) => children,
  DialogTitle: ({ children }: PropsWithChildren) => createElement("h2", null, children),
}))

describe("归档导入", () => {
  it("文件夹和归档共用一个可见上传区，云电脑在第三位", () => {
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client: new QueryClient() },
        createElement(WorkspaceImportDialog, {
          onClose: vi.fn(),
          onImported: vi.fn(),
          onArchiveImported: vi.fn(),
        }),
      ),
    )

    expect(html.match(/role="dialog"/g)).toHaveLength(1)
    expect(html.match(/aria-pressed="(?:true|false)"/g)).toHaveLength(3)
    expect(html).toContain("导入已有项目")
    expect(html).toContain("上传本地项目")
    expect(html).toContain("点击选择或拖入文件夹或文件")
    expect(html).not.toContain("选择软件工厂归档")
    expect(html).toContain("请选择需要上传的本地文件夹或可导入的项目文件")
    expect(html.indexOf("上传本地项目")).toBeLessThan(html.indexOf("从 Git 地址导入"))
    expect(html.indexOf("从 Git 地址导入")).toBeLessThan(html.indexOf("选择云电脑文件夹"))
    expect(html).not.toContain(".BASW.tar.gz")
    expect(html).not.toContain("将直接在 /root 中工作")
  })
})

describe("localProjectSelection", () => {
  it("keeps an archive inside a folder in the ordinary upload flow", () => {
    const archive = new File([""], "backup.BASW.tar.gz")
    expect(localProjectSelection([archive])).toBe("archive")
    Object.defineProperty(archive, "webkitRelativePath", { value: "project/backup.BASW.tar.gz" })
    expect(localProjectSelection([archive])).toBe("folder")
  })

  it("recognizes dropped folder paths and rejects a mixture of unrelated roots", () => {
    const nested = new File([""], "project/src/main.ts")
    expect(localProjectSelection([nested])).toBe("folder")
    expect(localProjectSelection([nested, new File([""], "other/main.ts")])).toBeNull()
  })
})
