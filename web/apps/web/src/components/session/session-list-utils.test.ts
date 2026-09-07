import type { SessionInfo } from "@/agent"
import { describe, expect, it } from "vitest"
import {
  filterSessionsBySelectedSolution,
  getSelectedSolutionFromSession,
  getSessionFileRoute,
  getSessionRoute,
  groupSessionsByTime,
} from "./session-list-utils"

function session(id: string, solutionId: string): SessionInfo {
  return {
    id,
    intent: id,
    status: "created",
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-01T00:00:00Z",
    solution_id: solutionId,
    solution_ref: {
      source: "hub",
      org: solutionId.split("/")[0],
      name: solutionId.split("/")[1],
    },
  }
}

describe("selected Solution sessions", () => {
  it("filters same-name packages by the full registry coordinate", () => {
    const orgA = session("org-a-session", "org-a/foo")
    const orgB = session("org-b-session", "org-b/foo")

    expect(
      filterSessionsBySelectedSolution(
        [orgA, orgB],
        getSelectedSolutionFromSession(orgB),
      ),
    ).toEqual([orgB])
    expect(getSelectedSolutionFromSession(orgA)).toEqual({
      kind: "published",
      solutionId: "org-a/foo",
      solutionRef: { source: "hub", org: "org-a", name: "foo" },
    })
    expect(getSessionRoute(orgA)).toBe("/sol/org-a%2Ffoo/sess/org-a-session")
    expect(getSessionFileRoute(orgA, "输出/报告.md", "报告.md")).toBe(
      "/sol/org-a%2Ffoo/sess/org-a-session?file=%E8%BE%93%E5%87%BA%2F%E6%8A%A5%E5%91%8A.md&name=%E6%8A%A5%E5%91%8A.md",
    )
  })

  it("does not mix a snapshot-only session into a Hub Solution scope", () => {
    const published = session("published", "org-a/foo")
    const temporaryUpload = { ...session("temporary", "org-a/foo"), solution_ref: null }

    expect(
      filterSessionsBySelectedSolution(
        [published, temporaryUpload],
        getSelectedSolutionFromSession(published),
      ),
    ).toEqual([published])
  })

  it("keeps a snapshot-only selection tied to its source session", () => {
    const temporaryUpload = { ...session("temporary", "draft"), solution_ref: null }

    expect(getSelectedSolutionFromSession(temporaryUpload)).toEqual({
      kind: "snapshot",
      solutionId: "draft",
      snapshotSessionId: "temporary",
    })
  })
})

describe("groupSessionsByTime older-month groups", () => {
  function sessionAt(id: string, isoDate: string): SessionInfo {
    return {
      id,
      intent: id,
      status: "created",
      created_at: isoDate,
      updated_at: isoDate,
      solution_id: null,
      solution_ref: null,
    }
  }

  it("keeps older sessions accessible in month groups", () => {
    // 相对"现在"（session-utils 内部拿系统时间）足够久远的两个不同月份，
    // 保证都落进 older 桶而不是 today/yesterday/week。
    const groups = groupSessionsByTime(
      [sessionAt("a", "2020-01-15T00:00:00Z"), sessionAt("b", "2020-02-15T00:00:00Z")],
      { monthGroupOlder: true },
    )

    expect(groups.map((group) => group.label)).toEqual(["2020-02", "2020-01"])
    expect(groups.flatMap((group) => group.sessions.map((item) => item.id))).toEqual(["b", "a"])
  })

  it("keeps current sessions in the existing time groups", () => {
    const groups = groupSessionsByTime([sessionAt("today", new Date().toISOString())], {
      monthGroupOlder: true,
    })

    expect(groups).toHaveLength(1)
    expect(groups[0].key).toBe("today")
  })
})
