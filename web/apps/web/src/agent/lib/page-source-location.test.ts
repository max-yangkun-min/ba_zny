import { beforeEach, describe, expect, it, vi } from "vitest"

import { apiFetchText } from "../api/client"
import { listDir } from "../api/sessions"
import { isSafePageSourcePath, resolvePageSourceLocation } from "./page-source-location"

vi.mock("../api/client", () => ({ apiFetchText: vi.fn() }))
vi.mock("../api/sessions", () => ({ listDir: vi.fn() }))

describe("page source location", () => {
  beforeEach(() => {
    vi.mocked(apiFetchText).mockReset()
    vi.mocked(listDir).mockReset().mockResolvedValue([])
  })

  it.each(["/src/App.tsx", "../App.tsx", "src/.env.tsx", "node_modules/x.tsx", "src/App.ts"])(
    "rejects unsafe source paths: %s",
    (path) => expect(isSafePageSourcePath(path)).toBe(false),
  )

  it("returns a checked source snippet from the authenticated session file API", async () => {
    vi.mocked(apiFetchText).mockResolvedValue("one\ntwo\nconst App = () => <main />\nfour")

    await expect(
      resolvePageSourceLocation("session-1", { path: "project/src/App.tsx", line: 3, column: 7 }),
    ).resolves.toEqual({
      path: "project/src/App.tsx",
      line: 3,
      column: 7,
      snippet: "1: one\n2: two\n3: const App = () => <main />\n4: four",
    })
    expect(apiFetchText).toHaveBeenCalledWith(
      "/api/sessions/session-1/files/project%2Fsrc%2FApp.tsx",
    )
  })

  it("drops locations outside the real file", async () => {
    vi.mocked(apiFetchText).mockResolvedValue("short")
    await expect(
      resolvePageSourceLocation("session-1", { path: "src/App.tsx", line: 2 }),
    ).resolves.toBeNull()
  })

  it("resolves React Grab basename hints only when the workspace match is unique", async () => {
    vi.mocked(apiFetchText)
      .mockRejectedValueOnce(new Error("not found"))
      .mockResolvedValueOnce("export function SaveButton() {\n  return <button />\n}")
    vi.mocked(listDir)
      .mockResolvedValueOnce([
        { name: "src", path: "src", is_dir: true, created_at: 0 },
      ])
      .mockResolvedValueOnce([
        { name: "SaveButton.tsx", path: "src/components/SaveButton.tsx", is_dir: false, created_at: 0 },
      ])

    await expect(
      resolvePageSourceLocation("session-1", { path: "src/SaveButton.tsx", line: 2 }),
    ).resolves.toMatchObject({ path: "src/components/SaveButton.tsx", line: 2 })
  })

  it("drops basename hints when the bounded workspace scan is incomplete", async () => {
    vi.mocked(apiFetchText).mockRejectedValue(new Error("not found"))
    vi.mocked(listDir).mockResolvedValueOnce([
      { name: "SaveButton.tsx", path: "src/SaveButton.tsx", is_dir: false, created_at: 0 },
      ...Array.from({ length: 500 }, (_, index) => ({
        name: `file-${index}.tsx`,
        path: `src/file-${index}.tsx`,
        is_dir: false,
        created_at: 0,
      })),
    ])

    await expect(
      resolvePageSourceLocation("session-1", { path: "SaveButton.tsx", line: 1 }),
    ).resolves.toBeNull()
  })

  it("never treats a guessed src file as an exact match for a basename hint", async () => {
    vi.mocked(apiFetchText).mockResolvedValue("export default function Page() { return <main /> }")
    vi.mocked(listDir)
      .mockResolvedValueOnce([
        { name: "src", path: "src", is_dir: true, created_at: 0 },
        { name: "pages", path: "pages", is_dir: true, created_at: 0 },
      ])
      .mockResolvedValueOnce([
        { name: "index.tsx", path: "src/index.tsx", is_dir: false, created_at: 0 },
      ])
      .mockResolvedValueOnce([
        { name: "index.tsx", path: "pages/index.tsx", is_dir: false, created_at: 0 },
      ])

    await expect(
      resolvePageSourceLocation("session-1", { path: "index.tsx", line: 1 }),
    ).resolves.toBeNull()
    expect(apiFetchText).not.toHaveBeenCalled()
  })
})
