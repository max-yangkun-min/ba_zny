import { describe, expect, it, vi } from "vitest"
import { applyProjectSessionWorkspace } from "./project-session-workspace"

describe("applyProjectSessionWorkspace", () => {
  it("在详情请求完成前把项目列表中的权威路径同步到 session store", () => {
    const patchSession = vi.fn()
    const upsertSession = vi.fn()

    applyProjectSessionWorkspace(
      { session_id: "session-1", workspace_path: "/root/project" },
      patchSession,
      () => true,
      upsertSession,
    )

    expect(patchSession).toHaveBeenCalledWith("session-1", {
      workspace_path: "/root/project",
    })
    expect(upsertSession).not.toHaveBeenCalled()
  })

  it("session 缺失时只插入项目工作目录占位记录", () => {
    const patchSession = vi.fn()
    const upsertSession = vi.fn()
    applyProjectSessionWorkspace(
      { session_id: "session-1", workspace_path: "/root/project" },
      patchSession,
      () => false,
      upsertSession,
    )
    expect(patchSession).not.toHaveBeenCalled()
    expect(upsertSession).toHaveBeenCalledWith(expect.objectContaining({ id: "session-1", workspace_path: "/root/project" }))
  })

  it("插入占位记录时保留协作者只读权限", () => {
    const upsertSession = vi.fn()

    applyProjectSessionWorkspace(
      { session_id: "session-1", workspace_path: "/root/project", viewer_role: "viewer" },
      vi.fn(),
      () => false,
      upsertSession,
    )

    expect(upsertSession).toHaveBeenCalledWith(
      expect.objectContaining({ id: "session-1", viewer_role: "viewer" }),
    )
  })

  it("项目列表没有路径时不覆盖独立会话路径，等待详情刷新", () => {
    const patchSession = vi.fn()

    applyProjectSessionWorkspace({ session_id: "session-1", workspace_path: null }, patchSession, () => true)

    expect(patchSession).not.toHaveBeenCalled()
  })
})
