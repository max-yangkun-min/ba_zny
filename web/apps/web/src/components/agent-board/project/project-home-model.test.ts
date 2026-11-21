import { describe, expect, it } from "vitest"
import {
  buildProjectHomeStats,
  getRepositoryState,
} from "./project-home-model"

describe("project home model", () => {
  it("summarizes project-level activity without counting worker sessions as conversations", () => {
    expect(
      buildProjectHomeStats({
        sessions: [
          { session_type: "conversation" },
          { session_type: "requirements" },
          { session_type: "agent_board_task" },
        ],
        tasks: [{ status: "running" }, { status: "ended" }],
        publishedApps: [{ status: "running" }, { status: "exited" }],
        gitChanges: [{}, {}, {}],
      }),
    ).toEqual({
      conversationCount: 2,
      taskCount: 2,
      runningTaskCount: 1,
      runningAppCount: 1,
      gitChangeCount: 3,
    })
  })

  it("counts every change even when the server truncated the list", () => {
    expect(
      buildProjectHomeStats({
        sessions: [],
        tasks: [],
        publishedApps: [],
        gitChanges: [{}, {}, {}],
        gitChangeTotal: 240122,
      }).gitChangeCount,
    ).toBe(240122)
  })

  it("distinguishes repository loading, error, non-git, local and remote states", () => {
    expect(getRepositoryState({ loading: true, error: false })).toBe("loading")
    expect(getRepositoryState({ loading: false, error: true })).toBe("error")
    expect(getRepositoryState({ loading: false, error: false, isGit: false })).toBe("not_git")
    expect(getRepositoryState({ loading: false, error: false, isGit: true })).toBe("local")
    expect(
      getRepositoryState({
        loading: false,
        error: false,
        isGit: true,
        hasRemote: true,
      }),
    ).toBe("remote")
  })
})
