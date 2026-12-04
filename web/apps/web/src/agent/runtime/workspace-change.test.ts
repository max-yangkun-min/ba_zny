// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
const { notifyWorkspaceFilesChanged } = await import("./session-effects")

const SESSION = "s-1"
let queryClient: QueryClient

function seedTree(...dirs: string[]) {
  for (const dir of dirs) queryClient.setQueryData(["file-tree", SESSION, dir], [])
}

function invalidatedDirs() {
  return queryClient
    .getQueryCache()
    .getAll()
    .filter((query) => query.queryKey[0] === "file-tree" && query.state.isInvalidated)
    .map((query) => query.queryKey[query.queryKey.length - 1])
    .sort()
}

beforeEach(() => {
  vi.useFakeTimers()
  queryClient = new QueryClient()
  ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = queryClient
})

afterEach(() => {
  vi.useRealTimers()
  ;(globalThis as { __agentQueryClient?: QueryClient }).__agentQueryClient = undefined
})

describe("notifyWorkspaceFilesChanged", () => {
  it("连续事件合并成一次通知，只失效变化文件所在目录与变化的目录本身", () => {
    seedTree(".", "src", "src/lib", "docs")
    const events: Array<{ filePath?: string }> = []
    const listener = (event: Event) => events.push((event as CustomEvent).detail)
    window.addEventListener("blade:workspace-files-changed", listener)

    notifyWorkspaceFilesChanged(SESSION, { paths: ["src/a.ts"] })
    notifyWorkspaceFilesChanged(SESSION, { filePath: "./src/lib/" })
    expect(invalidatedDirs()).toEqual([])
    vi.advanceTimersByTime(200)

    expect(invalidatedDirs()).toEqual(["src", "src/lib"])
    expect(events).toHaveLength(1)
    expect(events[0].filePath).toBeUndefined()
    window.removeEventListener("blade:workspace-files-changed", listener)
  })

  it("批内有一个事件不知道变了什么，就整会话失效；只有一个路径时通知带上它", () => {
    seedTree(".", "src", "docs")
    const events: Array<{ filePath?: string }> = []
    const listener = (event: Event) => events.push((event as CustomEvent).detail)
    window.addEventListener("blade:workspace-files-changed", listener)

    notifyWorkspaceFilesChanged(SESSION, { paths: ["top.md"] })
    vi.advanceTimersByTime(200)
    expect(invalidatedDirs()).toEqual(["."])
    expect(events.at(-1)?.filePath).toBe("top.md")

    seedTree(".", "src", "docs")
    notifyWorkspaceFilesChanged(SESSION, { paths: ["src/b.ts"] })
    notifyWorkspaceFilesChanged(SESSION, {})
    notifyWorkspaceFilesChanged(SESSION, { filePath: "src/c.ts" })
    vi.advanceTimersByTime(200)
    expect(invalidatedDirs()).toEqual([".", "docs", "src"])
    expect(events.at(-1)?.filePath).toBeUndefined()
    window.removeEventListener("blade:workspace-files-changed", listener)
  })

  it("150ms 内的数百条路径都进入一次通知，窗口结束后重新聚合", () => {
    const dirs = Array.from({ length: 256 }, (_, index) => `dir-${index}`)
    seedTree("unrelated", ...dirs)
    const listener = vi.fn()
    window.addEventListener("blade:workspace-files-changed", listener)
    for (const dir of dirs) notifyWorkspaceFilesChanged(SESSION, { filePath: `${dir}/file.md` })

    vi.advanceTimersByTime(149)
    expect(listener).not.toHaveBeenCalled()
    expect(invalidatedDirs()).toEqual([])
    vi.advanceTimersByTime(1)
    expect(invalidatedDirs()).toEqual(dirs.sort())
    expect(listener).toHaveBeenCalledTimes(1)

    notifyWorkspaceFilesChanged(SESSION, { filePath: "unrelated/next.md" })
    vi.advanceTimersByTime(150)
    expect(listener.mock.lastCall?.[0].detail).toMatchObject({ filePath: "unrelated/next.md" })
    window.removeEventListener("blade:workspace-files-changed", listener)
  })
})
