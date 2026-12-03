import { describe, expect, it, vi } from "vitest"

vi.mock("@/agent", () => ({
  apiFetchResponse: vi.fn(),
  getBaseUrl: () => "https://backend.example",
}))

import { isProjectArchiveFilename, resolveExportDownloadUrl, resolveImportProjectFolder } from "./ProjectImportExport"

describe("resolveImportProjectFolder", () => {
  it("uses the archive's recorded project directory", () => {
    expect(resolveImportProjectFolder("/root/customer-portal", "Other name")).toBe("customer-portal")
  })

  it("falls back to the project name when the archive only points at Home", () => {
    expect(resolveImportProjectFolder("/root", "Customer Portal")).toBe("customer-portal")
  })
})

describe("resolveExportDownloadUrl", () => {
  it("uses the configured backend origin", () => {
    expect(resolveExportDownloadUrl("token/with space")).toBe(
      "https://backend.example/api/agent-board/projects/export/download/token%2Fwith%20space",
    )
  })
})

describe("isProjectArchiveFilename", () => {
  it.each(["项目.BASW.tar.gz", "项目.basw.TAR.GZ", "旧项目.tar.gz", "旧项目.TGZ"])("accepts %s for content preview", (filename) => {
    expect(isProjectArchiveFilename(filename)).toBe(true)
  })

  it("rejects unrelated file types", () => {
    expect(isProjectArchiveFilename("project.BASW.tar.gz.zip")).toBe(false)
  })
})
